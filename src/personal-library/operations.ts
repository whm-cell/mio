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

type FrozenItem = Pick<ItemRow, 'id' | 'folder_id' | 'name'>;
interface PersonalRestore {
  readonly batchId: string;
  readonly root: FolderRow | FrozenItem;
  readonly folders: readonly FolderRow[];
}

const restorePlacement = `jsonb_to_recordset($2::jsonb) p(batch_id uuid,root_id uuid,is_folder boolean,
  parent_id uuid,root_name text,root_depth integer,depth_delta integer)`;

function originalParentId(root: PersonalRestore['root']) {
  return 'parent_id' in root ? root.parent_id : root.folder_id;
}

/** Normalize the bounded set of truncation lengths with the same PostgreSQL expression as the index. */
async function normalizedNameTemplates(client: PoolClient, names: readonly string[]) {
  const samples = [0, 1, ...Array.from({ length: 10 }, (_, i) => (i === 0 ? 2 : 10 ** i))];
  const { rows } = await client.query<{ name: string }>(
    'SELECT lower(btrim(name)) AS name FROM unnest($1::text[]) WITH ORDINALITY n(name,ord) ORDER BY ord',
    [names.flatMap((name) => samples.map((suffix) => copyFolderName(name, suffix)))],
  );
  return new Map(
    names.map((name, index) => [
      name,
      rows.slice(index * samples.length, (index + 1) * samples.length).map((row) => row.name),
    ]),
  );
}

function restoredFolderName(
  name: string,
  normalized: readonly string[],
  occupied: Set<string>,
  suffixes: Map<string, number>,
) {
  // Each truncation width must yield the same keys before two names can reuse a cursor.
  const template = JSON.stringify(normalized);
  for (let suffix = suffixes.get(template) ?? 0; ; suffix++) {
    const digits = String(suffix);
    const key =
      suffix < 2
        ? normalized[suffix]!
        : normalized[1 + digits.length]!.slice(0, -digits.length) + digits;
    if (occupied.has(key)) continue;
    occupied.add(key);
    suffixes.set(template, suffix + 1);
    return copyFolderName(name, suffix);
  }
}

/** All placements use the caller's owner lock. Ordered frozen members are planned before either update. */
export async function restorePersonalPositions(
  client: PoolClient,
  ownerId: string,
  entries: readonly PersonalRestore[],
): Promise<Map<string, RestoredPosition>> {
  const restored = new Map<string, RestoredPosition>();
  if (entries.length === 0) return restored;

  const parentIds = [
    ...new Set(
      entries.flatMap(({ root }) => {
        const parentId = originalParentId(root);
        return parentId === null ? [] : [parentId];
      }),
    ),
  ];
  const ancestors =
    parentIds.length > 0
      ? await folderAncestors(client, ownerId, parentIds, true)
      : new Map<string, FolderRow>();
  const folderParents = new Set<string | null>();
  const placements = entries.map(({ batchId, root, folders }) => {
    const originalParent = originalParentId(root);
    const parent = originalParent === null ? undefined : ancestors.get(originalParent);
    const isFolder = 'parent_id' in root;
    const deepest = folders.reduce((depth, folder) => Math.max(depth, folder.display_depth), 0);
    const fits =
      !isFolder ||
      !parent ||
      deepest + parent.display_depth + 1 - root.display_depth <= PERSONAL_MAX_DEPTH;
    const actualParent = parent?.state === 'active' && fits ? parent.id : null;
    const depth = actualParent === null ? 2 : parent!.display_depth + 1;
    const delta = isFolder ? depth - root.display_depth : 0;
    if (isFolder) {
      folderParents.add(actualParent);
      ancestors.set(root.id, {
        ...root,
        parent_id: actualParent,
        display_depth: depth,
        state: 'active',
      });
      for (const folder of folders)
        if (folder.id !== root.id)
          ancestors.set(folder.id, {
            ...folder,
            display_depth: folder.display_depth + delta,
            state: 'active',
          });
    }
    return {
      batch_id: batchId,
      root_id: root.id,
      is_folder: isFolder,
      parent_id: actualParent,
      root_name: root.name,
      root_depth: depth,
      depth_delta: delta,
    };
  });

  const folderPlacements = placements.filter((placement) => placement.is_folder);
  if (folderPlacements.length > 0) {
    const { rows } = await client.query<{
      id: string;
      parent_id: string | null;
      normalized: string;
      state: FolderRow['state'];
    }>(
      `SELECT id,parent_id,lower(btrim(name)) AS normalized,state FROM mio_personal_folders
       WHERE owner_id=$1 AND (($3::boolean AND parent_id IS NULL) OR parent_id=ANY($2::uuid[]))
         AND (state='active' OR (state='recycled' AND recycle_batch_id=ANY($4::uuid[])))`,
      [
        ownerId,
        [...folderParents].filter((id) => id !== null),
        folderParents.has(null),
        folderPlacements.map((entry) => entry.batch_id),
      ],
    );
    const occupied = new Map(
      [...folderParents].map((parentId) => [
        parentId,
        { names: new Set<string>(), suffixes: new Map<string, number>() },
      ]),
    );
    const releasedNames = new Map<string, string>();
    for (const row of rows) {
      if (row.state === 'active') occupied.get(row.parent_id)!.names.add(row.normalized);
      else releasedNames.set(row.id, row.normalized);
    }
    const templates = await normalizedNameTemplates(client, [
      ...new Set(folderPlacements.map((placement) => placement.root_name)),
    ]);
    for (const [index, placement] of placements.entries()) {
      if (!placement.is_folder) continue;
      const parent = occupied.get(placement.parent_id)!;
      const name = placement.root_name;
      placement.root_name = restoredFolderName(
        name,
        templates.get(name)!,
        parent.names,
        parent.suffixes,
      );
      const root = ancestors.get(placement.root_id)!;
      ancestors.set(root.id, { ...root, name: placement.root_name });
      for (const folder of entries[index]!.folders) {
        if (folder.id === placement.root_id) continue;
        const normalized = releasedNames.get(folder.id);
        if (normalized !== undefined) occupied.get(folder.parent_id)!.names.add(normalized);
      }
    }
  }

  for (const [index, placement] of placements.entries()) {
    const { root } = entries[index]!;
    restored.set(placement.batch_id, {
      actualParentId: placement.parent_id,
      actualPath: breadcrumbs(ancestors, placement.parent_id),
      actualName: placement.root_name,
      renamed: placement.root_name !== root.name,
      fallbackToRoot: placement.parent_id !== originalParentId(root),
    });
  }
  const args = [ownerId, JSON.stringify(placements)];
  if (folderPlacements.length > 0) {
    const { rows } = await client.query<{ count: number }>(
      `WITH restored AS (
        UPDATE mio_personal_folders f SET
          parent_id=CASE WHEN f.id=p.root_id THEN p.parent_id ELSE f.parent_id END,
          name=CASE WHEN f.id=p.root_id THEN p.root_name ELSE f.name END,
          display_depth=CASE WHEN f.id=p.root_id THEN p.root_depth ELSE f.display_depth+p.depth_delta END,
          state='active',recycle_batch_id=NULL,revision=f.revision+1
        FROM ${restorePlacement}
        WHERE p.is_folder AND f.owner_id=$1 AND f.recycle_batch_id=p.batch_id AND f.state='recycled'
        RETURNING (f.id=p.root_id) AS root
      ) SELECT count(*) FILTER (WHERE root)::integer AS count FROM restored`,
      args,
    );
    if (rows[0]!.count !== folderPlacements.length)
      throw new Error('RECYCLE_FOLDER_MEMBER_MISSING');
  }
  await client.query(
    `UPDATE mio_personal_items i SET state='active',recycle_batch_id=NULL,revision=i.revision+1,
      folder_id=CASE WHEN NOT p.is_folder AND i.id=p.root_id THEN p.parent_id ELSE i.folder_id END
    FROM ${restorePlacement}
    WHERE i.owner_id=$1 AND i.recycle_batch_id=p.batch_id AND i.state='recycled'`,
    args,
  );
  return restored;
}
