import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { replaceAssetHolders } from '../asset-library/references.ts';
import { PERSONAL_MAX_DEPTH, PersonalLibraryError } from './contracts.ts';
import type { RestoredPosition } from '../asset-library/recycle-contracts.ts';
import type { OperationResult } from './contracts.ts';
import { activeFolder, breadcrumbs, folderAncestors, folderView, itemView } from './tree.ts';
import type { FolderRow, ItemRow, SelectedTree } from './tree.ts';

function placement(tree: SelectedTree, target: string | null) {
  const targetDepth = target === null ? 1 : activeFolder(tree.ancestors, target).display_depth;
  if (target !== null && tree.folders.some((f) => f.id === target))
    throw new PersonalLibraryError(HTTP_STATUS.CONFLICT, 'TREE_CYCLE');
  const byId = new Map(tree.folders.map((f) => [f.id, f]));
  const roots = new Set(tree.roots.flatMap((s) => (s.kind === 'folder' ? [s.folderId] : [])));
  const folders = tree.folders.map((folder) => {
    let root = folder;
    while (!roots.has(root.id)) root = byId.get(root.parent_id!)!;
    const depth = folder.display_depth + targetDepth + 1 - root.display_depth;
    if (depth > PERSONAL_MAX_DEPTH)
      throw new PersonalLibraryError(HTTP_STATUS.CONFLICT, 'DEPTH_EXCEEDED');
    return {
      ...folder,
      parent_id: roots.has(folder.id) ? target : folder.parent_id,
      display_depth: depth,
    };
  });
  return { folders, roots };
}

export async function moveTree(
  client: PoolClient,
  ownerId: string,
  tree: SelectedTree,
  target: string | null,
): Promise<OperationResult> {
  const { folders } = placement(tree, target);
  const directItems = new Set(
    tree.roots.flatMap((s) => (s.kind === 'item' ? [s.libraryItemId] : [])),
  );
  const movedFolders = (
    await client.query<FolderRow>(
      `UPDATE mio_personal_folders f SET parent_id=r.parent_id,display_depth=r.display_depth,revision=f.revision+1
      FROM jsonb_to_recordset($2::jsonb) r(id uuid,parent_id uuid,display_depth integer)
      WHERE f.owner_id=$1 AND f.id=r.id RETURNING f.*`,
      [ownerId, JSON.stringify(folders)],
    )
  ).rows;
  const movedItems = (
    await client.query<ItemRow>(
      `UPDATE mio_personal_items i SET folder_id=r.folder_id,revision=i.revision+1
      FROM jsonb_to_recordset($2::jsonb) r(id uuid,folder_id uuid)
      WHERE i.owner_id=$1 AND i.id=r.id RETURNING i.*`,
      [
        ownerId,
        JSON.stringify(
          tree.items.map((i) => ({
            id: i.id,
            folder_id: directItems.has(i.id) ? target : i.folder_id,
          })),
        ),
      ],
    )
  ).rows;
  return {
    folders: movedFolders.map(folderView),
    items: movedItems.map(itemView),
    recycleBatchIds: [],
  };
}

function copyFolderName(name: string, suffix: number): string {
  const ending = suffix === 0 ? '' : ` 副本${suffix === 1 ? '' : ` ${suffix}`}`;
  return `${name.slice(0, 255 - ending.length).replace(/[\uD800-\uDBFF]$/, '')}${ending}`;
}

export async function copyTree(
  client: PoolClient,
  ownerId: string,
  tree: SelectedTree,
  target: string | null,
): Promise<OperationResult> {
  const { folders, roots } = placement(tree, target);
  const ids = new Map(folders.map((f) => [f.id, createId()]));
  const copies: FolderRow[] = [];
  // Parent-first inserts satisfy the same-owner FK. Only selected roots can collide at the target.
  for (const folder of [...folders].sort(
    (a, b) => a.display_depth - b.display_depth || a.id.localeCompare(b.id),
  )) {
    const parent = roots.has(folder.id) ? target : ids.get(folder.parent_id!)!;
    let suffix = 0;
    for (;;) {
      const name = copyFolderName(folder.name, suffix);
      const result = await client.query<FolderRow>(
        `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,display_depth)
          VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING *`,
        [ids.get(folder.id), ownerId, parent, name, folder.display_depth],
      );
      if (result.rows[0]) {
        copies.push(result.rows[0]);
        break;
      }
      suffix += 1;
    }
  }
  const records = tree.items.map((i) => ({
    ...i,
    id: createId(),
    folder_id: i.folder_id !== null && ids.has(i.folder_id) ? ids.get(i.folder_id)! : target,
    source: { kind: 'copy', libraryItemId: i.id },
  }));
  const items = await insertItems(client, ownerId, records);
  return { folders: copies.map(folderView), items: items.map(itemView), recycleBatchIds: [] };
}

/** Reused by explicit saves and copies: all logical identities and holds commit together. */
export async function insertItems(
  client: PoolClient,
  ownerId: string,
  records: readonly Omit<ItemRow, 'revision' | 'state'>[],
): Promise<ItemRow[]> {
  await replaceAssetHolders(
    client,
    ownerId,
    records.map((i) => ({ type: 'personal_item', id: i.id, assetIds: [i.asset_id] })),
  );
  return (
    await client.query<ItemRow>(
      `INSERT INTO mio_personal_items(id,owner_id,folder_id,name,asset_id,media_type,source,width,height,duration_seconds,transcript)
      SELECT id,$1,folder_id,name,asset_id,media_type,source,width,height,duration_seconds,transcript
      FROM jsonb_to_recordset($2::jsonb) r(id uuid,folder_id uuid,name text,asset_id uuid,media_type text,source jsonb,
        width integer,height integer,duration_seconds double precision,transcript text) RETURNING *`,
      [ownerId, JSON.stringify(records)],
    )
  ).rows;
}

export async function deleteTree(
  client: PoolClient,
  ownerId: string,
  tree: SelectedTree,
): Promise<OperationResult> {
  const folderById = new Map(tree.folders.map((f) => [f.id, f]));
  const itemById = new Map(tree.items.map((i) => [i.id, i]));
  const rootBatches = new Map(
    tree.roots.map((root) => [
      root.kind === 'folder' ? root.folderId : root.libraryItemId,
      createId(),
    ]),
  );
  const folderBatch = (id: string): string => {
    let row = folderById.get(id)!;
    while (!rootBatches.has(row.id)) row = folderById.get(row.parent_id!)!;
    return rootBatches.get(row.id)!;
  };
  const batches = tree.roots.map((s) => {
    const id = s.kind === 'folder' ? s.folderId : s.libraryItemId;
    const row = s.kind === 'folder' ? folderById.get(id)! : itemById.get(id)!;
    const parentId =
      s.kind === 'folder' ? (row as FolderRow).parent_id : (row as ItemRow).folder_id;
    return {
      id: rootBatches.get(id),
      root_kind: s.kind === 'folder' ? 'folder' : 'library_item',
      root_id: id,
      snapshot: { ...row, path: breadcrumbs(tree.ancestors, parentId) },
    };
  });
  const members = [
    ...tree.folders.map((f) => ({
      batch_id: folderBatch(f.id),
      member_kind: 'folder',
      member_id: f.id,
      asset_id: null,
      snapshot: f,
    })),
    ...tree.items.map((i) => ({
      batch_id: rootBatches.get(i.id) ?? folderBatch(i.folder_id!),
      member_kind: 'library_item',
      member_id: i.id,
      asset_id: i.asset_id,
      snapshot: i,
    })),
  ];
  await client.query(
    `INSERT INTO mio_recycle_batches(id,owner_id,root_kind,root_id,state,deleted_at,expires_at,original_snapshot)
      SELECT id,$1,root_kind,root_id,'open',statement_timestamp(),statement_timestamp()+interval '30 days',snapshot
      FROM jsonb_to_recordset($2::jsonb) r(id uuid,root_kind text,root_id uuid,snapshot jsonb)`,
    [ownerId, JSON.stringify(batches)],
  );
  await client.query(
    `INSERT INTO mio_recycle_members(owner_id,batch_id,member_kind,member_id,asset_id,original_snapshot)
      SELECT $1,batch_id,member_kind,member_id,asset_id,snapshot
      FROM jsonb_to_recordset($2::jsonb) r(batch_id uuid,member_kind text,member_id uuid,asset_id uuid,snapshot jsonb)`,
    [ownerId, JSON.stringify(members)],
  );
  const batchHolders = batches.map((b) => ({
    type: 'recycle_batch',
    id: b.id!,
    assetIds: members.flatMap((m) =>
      m.batch_id === b.id && m.asset_id !== null ? [m.asset_id] : [],
    ),
  }));
  // Install recycle holds before removing active holds; never touch unrelated business references.
  await replaceAssetHolders(client, ownerId, batchHolders);
  for (const [table, kind] of [
    ['mio_personal_folders', 'folder'],
    ['mio_personal_items', 'library_item'],
  ] as const)
    await client.query(
      `UPDATE ${table} t SET state='recycled',recycle_batch_id=r.batch_id,revision=t.revision+1
        FROM jsonb_to_recordset($2::jsonb) r(batch_id uuid,member_id uuid,member_kind text)
        WHERE t.owner_id=$1 AND t.id=r.member_id AND r.member_kind=$3`,
      [ownerId, JSON.stringify(members), kind],
    );
  await client.query(
    `DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='personal_item' AND holder_id=ANY($2::text[])`,
    [ownerId, tree.items.map((i) => i.id)],
  );
  return { folders: [], items: [], recycleBatchIds: batches.map((b) => b.id!) };
}

type FrozenFolder = Pick<FolderRow, 'id' | 'parent_id' | 'name' | 'display_depth'>;
type FrozenItem = Pick<ItemRow, 'id' | 'folder_id' | 'name'>;

/** Writes only the members tagged with this batch, under the caller's owner and batch locks. */
export async function restorePersonalPosition(
  client: PoolClient,
  ownerId: string,
  batchId: string,
  root: FrozenFolder | FrozenItem,
  deepestFolder: number,
): Promise<RestoredPosition> {
  const originalParent = 'parent_id' in root ? root.parent_id : root.folder_id;
  const ancestors = await folderAncestors(
    client,
    ownerId,
    originalParent === null ? [] : [originalParent],
    true,
  );
  const parent = originalParent === null ? undefined : ancestors.get(originalParent);
  const fits =
    !('display_depth' in root) ||
    !parent ||
    deepestFolder + parent.display_depth + 1 - root.display_depth <= PERSONAL_MAX_DEPTH;
  const actualParentId = parent?.state === 'active' && fits ? parent.id : null;
  let actualName = root.name;
  if ('display_depth' in root) {
    const rootDepth = actualParentId === null ? 2 : parent!.display_depth + 1;
    actualName = await restoreFolderRoot(client, ownerId, batchId, root, actualParentId, rootDepth);
    await client.query(
      `UPDATE mio_personal_folders SET state='active',recycle_batch_id=NULL,
        display_depth=display_depth+$3,revision=revision+1
      WHERE owner_id=$1 AND recycle_batch_id=$2 AND state='recycled'`,
      [ownerId, batchId, rootDepth - root.display_depth],
    );
  }
  await client.query(
    `UPDATE mio_personal_items SET state='active',recycle_batch_id=NULL,revision=revision+1,
      folder_id=CASE WHEN $5::boolean AND id=$3 THEN $4::uuid ELSE folder_id END
    WHERE owner_id=$1 AND recycle_batch_id=$2 AND state='recycled'`,
    [ownerId, batchId, root.id, actualParentId, 'folder_id' in root],
  );
  return {
    actualParentId,
    actualPath: breadcrumbs(ancestors, actualParentId),
    actualName,
    renamed: actualName !== root.name,
    fallbackToRoot: actualParentId !== originalParent,
  };
}

async function restoreFolderRoot(
  client: PoolClient,
  ownerId: string,
  batchId: string,
  root: FrozenFolder,
  parentId: string | null,
  depth: number,
): Promise<string> {
  for (let suffix = 0; ; suffix += 1) {
    const name = copyFolderName(root.name, suffix);
    // Same-owner directory writers are excluded. The uniqueness index is still the final arbiter.
    const { rows } = await client.query<{ collision: boolean; restored: boolean }>(
      `WITH collision AS (
        SELECT 1 FROM mio_personal_folders sibling WHERE sibling.owner_id=$1
          AND sibling.parent_id IS NOT DISTINCT FROM $4::uuid AND sibling.state='active'
          AND lower(btrim(sibling.name))=lower(btrim($5))
      ), restored AS (
        UPDATE mio_personal_folders SET parent_id=$4,name=$5,display_depth=$6,
          state='active',recycle_batch_id=NULL,revision=revision+1
        WHERE owner_id=$1 AND recycle_batch_id=$2 AND id=$3 AND state='recycled'
          AND NOT EXISTS(SELECT 1 FROM collision) RETURNING id
      ) SELECT EXISTS(SELECT 1 FROM collision) AS collision,
        EXISTS(SELECT 1 FROM restored) AS restored`,
      [ownerId, batchId, root.id, parentId, name, depth],
    );
    if (rows[0]!.restored) return name;
    if (!rows[0]!.collision) throw new Error('RECYCLE_FOLDER_MEMBER_MISSING');
  }
}
