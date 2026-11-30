import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { folderDetails, normalized, copyName } from './personal-folders.ts';
import { PersonalFolderError } from './personal-contracts.ts';
import { RecycleError, recycleConflict as conflict } from './recycle-contracts.ts';

type Batch = {
  id: string;
  owner_id: string;
  kind: 'file' | 'folder';
  root_item_id: string | null;
  root_folder_id: string | null;
  original_parent_id: string | null;
  state: string;
  stamp: string;
  expiry: string;
};
type FrozenFolder = {
  batch_id: string;
  owner_id: string;
  folder_id: string;
  parent_id: string | null;
  name: string;
  name_key: string;
  display_depth: number;
};
type FrozenItem = {
  batch_id: string;
  owner_id: string;
  item_id: string;
  folder_id: string | null;
  asset_id: string;
  name: string;
  name_key: string;
};
type Snapshot = { batches: Batch[]; folders: FrozenFolder[]; items: FrozenItem[] };
export type PersonalRestoreItem = {
  batchId: string;
  kind: 'file' | 'folder';
  libraryItemId?: string;
  folderId?: string;
  actualParentId: string | null;
  actualPath: string[];
  actualName: string;
  renamed: boolean;
  fallbackToRoot: boolean;
  restoredAt: string;
};

/** Old history-only installations remain usable; partial personal migrations fail closed. */
export async function personalRecycleAvailable(client: PoolClient) {
  const { rows } = await client.query<{
    n: number;
  }>(`SELECT count(*)::integer AS n FROM unnest(ARRAY[
    to_regclass('mio_personal_recycle_batches'),to_regclass('mio_personal_recycle_folders'),
    to_regclass('mio_personal_recycle_items')]) t(id) WHERE id IS NOT NULL`);
  if (rows[0]!.n !== 0 && rows[0]!.n !== 3) throw new Error('PERSONAL_RECYCLE_SCHEMA_INCOMPLETE');
  return rows[0]!.n === 3;
}

export async function readPersonalRecycle(
  client: PoolClient,
  owner: string,
  ids: string[],
  lock = false,
): Promise<Snapshot> {
  const batches = (
    await client.query<Batch>(
      `SELECT id,owner_id,kind,root_item_id,root_folder_id,original_parent_id,state,
      deleted_at::text AS stamp,expires_at::text AS expiry FROM mio_personal_recycle_batches
      WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id` + (lock ? ' FOR UPDATE' : ''),
      [owner, ids],
    )
  ).rows;
  const batchIds = batches.map((b) => b.id);
  const folders = (
    await client.query<FrozenFolder>(
      `SELECT batch_id,owner_id,folder_id,parent_id,name,name_key,display_depth
      FROM mio_personal_recycle_folders WHERE owner_id=$1 AND batch_id=ANY($2::uuid[])
      ORDER BY batch_id,folder_id LIMIT 1001` + (lock ? ' FOR UPDATE' : ''),
      [owner, batchIds],
    )
  ).rows;
  const items = (
    await client.query<FrozenItem>(
      `SELECT batch_id,owner_id,item_id,folder_id,asset_id,name,name_key
      FROM mio_personal_recycle_items WHERE owner_id=$1 AND batch_id=ANY($2::uuid[])
      ORDER BY batch_id,item_id LIMIT 1001` + (lock ? ' FOR UPDATE' : ''),
      [owner, batchIds],
    )
  ).rows;
  if (folders.length + items.length > 1000)
    throw new RecycleError(HTTP_STATUS.CONFLICT, 'RECYCLE_MEMBER_LIMIT_EXCEEDED');
  return { batches, folders, items };
}

function validName(row: { name: string; name_key: string }) {
  try {
    const value = normalized(row.name);
    return value.name === row.name && value.key === row.name_key;
  } catch {
    return false;
  }
}

function validateTree(snapshot: Snapshot, owner: string) {
  const folderIds = new Set<string>(),
    itemIds = new Set<string>();
  for (const batch of snapshot.batches) {
    if (!['open', 'emptying'].includes(batch.state)) conflict();
    const folders = snapshot.folders.filter((f) => f.batch_id === batch.id);
    const items = snapshot.items.filter((i) => i.batch_id === batch.id);
    const byFolder = new Map(folders.map((f) => [f.folder_id, f]));
    if (batch.kind === 'file') {
      if (
        folders.length ||
        items.length !== 1 ||
        items[0]!.item_id !== batch.root_item_id ||
        items[0]!.folder_id !== batch.original_parent_id
      )
        conflict();
    } else {
      const root = byFolder.get(batch.root_folder_id!);
      if (
        !root ||
        root.parent_id !== batch.original_parent_id ||
        byFolder.has(root.parent_id!) ||
        (root.parent_id === null ? root.display_depth !== 2 : root.display_depth < 3)
      )
        conflict();
      const names = new Set<string>();
      for (const folder of folders) {
        if (
          folder.folder_id !== batch.root_folder_id &&
          byFolder.get(folder.parent_id!)?.display_depth !== folder.display_depth - 1
        )
          conflict();
        const key = JSON.stringify([folder.parent_id, folder.name_key]);
        if (names.has(key)) conflict();
        names.add(key);
      }
      if (items.some((i) => !byFolder.has(i.folder_id!))) conflict();
    }
    for (const folder of folders) {
      if (folder.owner_id !== owner || !validName(folder) || folderIds.has(folder.folder_id))
        conflict();
      folderIds.add(folder.folder_id);
    }
    for (const item of items) {
      if (item.owner_id !== owner || !validName(item) || itemIds.has(item.item_id)) conflict();
      itemIds.add(item.item_id);
    }
  }
}

/** Asset locks are acquired by the caller across BOTH history and personal sources first. */
export async function validatePersonalRecycle(client: PoolClient, owner: string, before: Snapshot) {
  validateTree(before, owner);
  const ids = before.batches.map((b) => b.id);
  const folderIds = before.folders.map((f) => f.folder_id),
    itemIds = before.items.map((i) => i.item_id);
  const folders = (
    await client.query<FrozenFolder & { id: string; stamp: string }>(
      `SELECT id,parent_id,name,name_key,display_depth,owner_id,deleted_at::text AS stamp
     FROM mio_personal_folders WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
      [folderIds],
    )
  ).rows;
  const items = (
    await client.query<FrozenItem & { id: string; stamp: string }>(
      `SELECT id,folder_id,asset_id,name,name_key,owner_id,deleted_at::text AS stamp
     FROM mio_personal_items WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
      [itemIds],
    )
  ).rows;
  const current = await readPersonalRecycle(client, owner, ids, true);
  if (JSON.stringify(current) !== JSON.stringify(before)) conflict();
  const stamps = new Map(before.batches.map((b) => [b.id, b.stamp]));
  const byFolder = new Map(folders.map((f) => [f.id, f])),
    byItem = new Map(items.map((i) => [i.id, i]));
  if (
    before.folders.some((f) => {
      const row = byFolder.get(f.folder_id);
      return (
        !row ||
        row.owner_id !== owner ||
        row.stamp !== stamps.get(f.batch_id) ||
        row.parent_id !== f.parent_id ||
        row.name !== f.name ||
        row.name_key !== f.name_key ||
        row.display_depth !== f.display_depth
      );
    }) ||
    before.items.some((i) => {
      const row = byItem.get(i.item_id);
      return (
        !row ||
        row.owner_id !== owner ||
        row.stamp !== stamps.get(i.batch_id) ||
        row.folder_id !== i.folder_id ||
        row.asset_id !== i.asset_id ||
        row.name !== i.name ||
        row.name_key !== i.name_key
      );
    })
  )
    conflict();
  const holds = (
    await client.query<{ resource_id: string; asset_id: string; owner_id: string }>(
      `SELECT resource_id,asset_id,owner_id FROM mio_library_references
     WHERE owner_id=$2 AND consumer_kind='personal-library-item' AND position_key='source' AND resource_id=ANY($1::text[])
     ORDER BY asset_id,resource_id FOR UPDATE`,
      [itemIds, owner],
    )
  ).rows;
  const byHold = new Map(holds.map((h) => [h.resource_id, h]));
  if (
    before.items.some(
      (i) =>
        byHold.get(i.item_id)?.asset_id !== i.asset_id || byHold.get(i.item_id)?.owner_id !== owner,
    )
  )
    conflict();
  // Roots also count: an unselected open batch must never share a selected member.
  if (
    (
      await client.query(
        `SELECT id FROM (
    SELECT b.id AS batch_id,'folder' AS kind,b.root_folder_id AS id FROM mio_personal_recycle_batches b
      WHERE b.state IN ('open','emptying') AND b.root_folder_id=ANY($1::uuid[])
    UNION SELECT b.id,'file',b.root_item_id FROM mio_personal_recycle_batches b
      WHERE b.state IN ('open','emptying') AND b.root_item_id=ANY($2::uuid[])
    UNION SELECT m.batch_id,'folder',m.folder_id FROM mio_personal_recycle_folders m
      JOIN mio_personal_recycle_batches b ON b.id=m.batch_id WHERE b.state IN ('open','emptying') AND m.folder_id=ANY($1::uuid[])
    UNION SELECT m.batch_id,'file',m.item_id FROM mio_personal_recycle_items m
      JOIN mio_personal_recycle_batches b ON b.id=m.batch_id WHERE b.state IN ('open','emptying') AND m.item_id=ANY($2::uuid[])
  ) memberships GROUP BY kind,id HAVING count(*)>1 LIMIT 1`,
        [folderIds, itemIds],
      )
    ).rowCount
  )
    conflict();
  // Check children against current rows as well as snapshots. Earlier independently deleted rows
  // are excluded, while active or same/later-deletion children without snapshots block the request.
  for (const batch of before.batches.filter((b) => b.kind === 'folder')) {
    const members = before.folders.filter((f) => f.batch_id === batch.id).map((f) => f.folder_id);
    const children = (
      await client.query<{ kind: string; id: string }>(
        `SELECT 'folder' AS kind,id FROM mio_personal_folders WHERE parent_id=ANY($1::uuid[])
        AND (deleted_at IS NULL OR deleted_at>=$2::timestamptz)
       UNION ALL SELECT 'file',id FROM mio_personal_items WHERE folder_id=ANY($1::uuid[])
        AND (deleted_at IS NULL OR deleted_at>=$2::timestamptz) LIMIT 1001`,
        [members, batch.stamp],
      )
    ).rows;
    const expectedFolders = new Set(members.filter((id) => id !== batch.root_folder_id));
    const expectedItems = new Set(
      before.items.filter((i) => i.batch_id === batch.id).map((i) => i.item_id),
    );
    if (
      children.length !== expectedFolders.size + expectedItems.size ||
      children.some((c) => !(c.kind === 'folder' ? expectedFolders : expectedItems).has(c.id))
    )
      conflict();
  }
}

export async function restorePersonalRecycle(
  client: PoolClient,
  owner: string,
  snapshot: Snapshot,
  requestedIds: string[],
): Promise<PersonalRestoreItem[]> {
  // Process in request order so dependent batches restore deterministically; retries use receipts.
  const byBatch = new Map(snapshot.batches.map((b) => [b.id, b]));
  const response: PersonalRestoreItem[] = [];
  for (const id of requestedIds) {
    const batch = byBatch.get(id);
    if (!batch) continue;
    let parent = batch.original_parent_id;
    let path: string[] = [],
      depth = 1;
    if (parent) {
      try {
        const details = await folderDetails(client, owner, parent);
        path = details.breadcrumbs.map((f) => f.name);
        depth = details.folder.displayDepth;
      } catch (error) {
        if (!(error instanceof PersonalFolderError) || error.code !== 'FOLDER_NOT_FOUND')
          throw error;
        parent = null;
      }
    }
    const folders = snapshot.folders.filter((f) => f.batch_id === id);
    const items = snapshot.items.filter((i) => i.batch_id === id);
    const root =
      batch.kind === 'folder'
        ? folders.find((f) => f.folder_id === batch.root_folder_id)!
        : items[0]!;
    let name = root.name;
    if (batch.kind === 'folder') {
      const rootFolder = root as FrozenFolder;
      const delta = depth + 1 - rootFolder.display_depth;
      if (folders.some((f) => f.display_depth + delta > 10))
        throw new RecycleError(HTTP_STATUS.CONFLICT, 'RECYCLE_DEPTH_EXCEEDED');
      const used = (
        await client.query<{ name_key: string }>(
          'SELECT name_key FROM mio_personal_folders WHERE owner_id=$1 AND parent_id IS NOT DISTINCT FROM $2::uuid AND deleted_at IS NULL',
          [owner, parent],
        )
      ).rows;
      name = copyName(name, new Set(used.map((f) => f.name_key)));
      const plan = folders.map((f) => ({
        id: f.folder_id,
        parent_id: f.folder_id === batch.root_folder_id ? parent : f.parent_id,
        name: f.folder_id === batch.root_folder_id ? name : f.name,
        name_key: f.folder_id === batch.root_folder_id ? name.toLowerCase() : f.name_key,
        display_depth: f.display_depth + delta,
      }));
      const updated = await client.query(
        `UPDATE mio_personal_folders f SET parent_id=p.parent_id,
        name=p.name,name_key=p.name_key,display_depth=p.display_depth,deleted_at=NULL,revision=f.revision+1,updated_at=clock_timestamp()
        FROM jsonb_to_recordset($2::jsonb) p(id uuid,parent_id uuid,name text,name_key text,display_depth integer)
        WHERE f.owner_id=$1 AND f.id=p.id RETURNING f.id`,
        [owner, JSON.stringify(plan)],
      );
      if (updated.rowCount !== folders.length) conflict();
      path.push(name);
    }
    const itemPlan = items.map((i) => ({
      id: i.item_id,
      folder_id: batch.kind === 'file' ? parent : i.folder_id,
    }));
    const updated = await client.query(
      `UPDATE mio_personal_items i SET folder_id=p.folder_id,deleted_at=NULL,
      revision=i.revision+1,updated_at=clock_timestamp() FROM jsonb_to_recordset($2::jsonb) p(id uuid,folder_id uuid)
      WHERE i.owner_id=$1 AND i.id=p.id RETURNING i.id`,
      [owner, JSON.stringify(itemPlan)],
    );
    if (updated.rowCount !== items.length) conflict();
    response.push({
      batchId: id,
      kind: batch.kind,
      ...(batch.kind === 'file'
        ? { libraryItemId: batch.root_item_id! }
        : { folderId: batch.root_folder_id! }),
      actualParentId: parent,
      actualPath: path,
      actualName: name,
      renamed: name !== root.name,
      fallbackToRoot: parent !== batch.original_parent_id,
      restoredAt: '',
    });
  }
  return response;
}
