import type { Pool, PoolClient } from 'pg';
import { createId, isUuidV4 } from '@mio/foundation/identifiers';
import { sha256Utf8 } from '@mio/foundation/hash';
import { HttpError } from '@mio/foundation/errors';
import type { PersonalSelection, PersonalTree } from './personal-contracts.ts';

export class DeletionError extends HttpError<string> {}
export type HistoryDeletionSelection = { historyId: string; revision: string };
type DeletedItem = {
  batchId: string;
  kind: 'history' | 'file' | 'folder';
  historyId?: string;
  libraryItemId?: string;
  folderId?: string;
  memberCount: number;
  deletedAt: string;
  expiresAt: string;
};
type DeletionResult = { items: DeletedItem[] };
const fail = (code: string) => {
  throw new DeletionError(409, code);
};

function inputHash(requestId: string, items: unknown, personal: boolean) {
  if (
    typeof requestId !== 'string' ||
    !isUuidV4(requestId) ||
    !Array.isArray(items) ||
    !items.length ||
    items.length > 100
  )
    throw new DeletionError(400, 'BODY_INVALID');
  const ids = new Set<string>();
  const canonical = items.map((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw new DeletionError(400, 'BODY_INVALID');
    const row = item as Record<string, unknown>;
    const kind = personal ? row.kind : 'history';
    const field =
      kind === 'history' ? 'historyId' : kind === 'folder' ? 'folderId' : 'libraryItemId';
    const keys = personal ? ['kind', field, 'revision'] : [field, 'revision'];
    if (
      !['history', 'folder', 'file'].includes(kind as string) ||
      (personal && kind === 'history') ||
      Object.keys(row).length !== keys.length ||
      Object.keys(row).some((key) => !keys.includes(key)) ||
      typeof row[field] !== 'string' ||
      !isUuidV4(row[field]) ||
      typeof row.revision !== 'string' ||
      !/^(0|[1-9][0-9]{0,18})$/.test(row.revision) ||
      BigInt(row.revision) > 9223372036854775807n ||
      ids.has(`${kind}:${row[field]}`)
    )
      throw new DeletionError(400, 'BODY_INVALID');
    ids.add(`${kind}:${row[field]}`);
    return [kind, row[field], row.revision];
  });
  return sha256Utf8(JSON.stringify(canonical));
}

async function deletionTransaction(
  pool: Pool,
  owner: string,
  requestId: string,
  hash: string,
  personal: boolean,
  action: (client: PoolClient) => Promise<DeletedItem[]>,
): Promise<DeletionResult> {
  const client = await pool.connect();
  // Table names are fixed server constants, never request input.
  const table = personal ? 'mio_personal_deletion_requests' : 'mio_library_deletion_requests';
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='10s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,72849713))', [owner]);
    const prior = (
      await client.query<{ input_hash: string; response_body: string }>(
        `SELECT input_hash,response_body FROM ${table} WHERE owner_id=$1 AND request_id=$2`,
        [owner, requestId],
      )
    ).rows[0];
    if (prior) {
      if (prior.input_hash !== hash) fail('REQUEST_CONFLICT');
      await client.query('COMMIT');
      return JSON.parse(prior.response_body) as DeletionResult;
    }
    const result = { items: await action(client) };
    await client.query(
      `INSERT INTO ${table}(owner_id,request_id,input_hash,response_body,deleted_at,expires_at)
       SELECT $1,$2,$3,$4,t,t+interval '30 days' FROM (SELECT clock_timestamp() AS t) stamp`,
      [owner, requestId, hash, JSON.stringify(result)],
    );
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function deletionClock(client: PoolClient) {
  return (
    await client.query<{ stamp: string; deleted_at: Date; expires_at: Date }>(
      `WITH t AS MATERIALIZED (SELECT clock_timestamp() AS stamp)
     SELECT stamp::text,stamp AS deleted_at,stamp+interval '30 days' AS expires_at FROM t`,
    )
  ).rows[0]!;
}

export async function deleteHistoryItems(
  pool: Pool,
  owner: string,
  requestId: string,
  items: HistoryDeletionSelection[],
) {
  const hash = inputHash(requestId, items, false);
  return deletionTransaction(pool, owner, requestId, hash, false, async (client) => {
    type Row = { id: string; asset_id: string; output_id: string; revision: string };
    const ids = items.map((item) => item.historyId);
    const read = (lock: boolean) =>
      client.query<Row>(
        `SELECT id,asset_id,output_id,revision FROM mio_library_history
       WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND deleted_at IS NULL ORDER BY id${lock ? ' FOR UPDATE' : ''}`,
        [owner, ids],
      );
    const before = (await read(false)).rows;
    if (before.length !== items.length) fail('SOURCE_NOT_FOUND');
    const assetIds = [...new Set(before.map((row) => row.asset_id))].sort();
    const assets = await client.query(
      "SELECT id FROM mio_assets WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND state='ready' AND raw_key<>'' ORDER BY id FOR UPDATE",
      [owner, assetIds],
    );
    if (assets.rowCount !== assetIds.length) fail('SOURCE_NOT_FOUND');
    const outputs = (
      await client.query<{ id: string; asset_id: string }>(
        'SELECT id,asset_id FROM mio_library_outputs WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
        [owner, before.map((row) => row.output_id)],
      )
    ).rows;
    const current = (await read(true)).rows;
    const expected = new Map(items.map((item) => [item.historyId, item.revision]));
    const byOutput = new Map(outputs.map((row) => [row.id, row.asset_id]));
    if (
      current.length !== before.length ||
      current.some(
        (row, i) =>
          row.asset_id !== before[i]!.asset_id ||
          row.output_id !== before[i]!.output_id ||
          byOutput.get(row.output_id) !== row.asset_id,
      )
    )
      fail('SOURCE_NOT_FOUND');
    if (current.some((row) => row.revision !== expected.get(row.id))) fail('REVISION_CONFLICT');
    const invalid = await client.query(
      `SELECT 1 FROM mio_library_history h WHERE h.owner_id=$1 AND h.id=ANY($2::uuid[]) AND (
      EXISTS(SELECT 1 FROM mio_library_history_tombstones t WHERE t.output_id=h.output_id) OR
      EXISTS(SELECT 1 FROM mio_library_recycle_batch_items m JOIN mio_library_recycle_batches b ON b.id=m.batch_id
        WHERE m.history_id=h.id AND b.state='open') OR
      EXISTS(SELECT 1 FROM mio_library_recycle_batches b WHERE b.history_id=h.id AND b.state='open'))`,
      [owner, ids],
    );
    if (invalid.rowCount) fail('RECYCLE_CONFLICT');
    const time = await deletionClock(client);
    const result: DeletedItem[] = [];
    for (const item of items) {
      const batchId = createId();
      await client.query(
        `INSERT INTO mio_library_recycle_batches(id,owner_id,history_id,state,deleted_at,expires_at)
        VALUES($1,$2,$3,'open',$4::timestamptz,$4::timestamptz+interval '30 days')`,
        [batchId, owner, item.historyId, time.stamp],
      );
      await client.query(
        'INSERT INTO mio_library_recycle_batch_items(id,batch_id,owner_id,history_id,ordinal) VALUES($1,$2,$3,$4,0)',
        [createId(), batchId, owner, item.historyId],
      );
      result.push({
        batchId,
        kind: 'history',
        historyId: item.historyId,
        memberCount: 1,
        deletedAt: time.deleted_at.toISOString(),
        expiresAt: time.expires_at.toISOString(),
      });
    }
    await client.query(
      'UPDATE mio_library_history SET deleted_at=$3::timestamptz,revision=revision+1 WHERE owner_id=$1 AND id=ANY($2::uuid[])',
      [owner, ids, time.stamp],
    );
    return result;
  });
}

export async function deletePersonalItems(
  pool: Pool,
  owner: string,
  requestId: string,
  items: PersonalSelection[],
  expand: (client: PoolClient) => Promise<PersonalTree>,
) {
  const hash = inputHash(requestId, items, true);
  return deletionTransaction(pool, owner, requestId, hash, true, async (client) => {
    const tree = await expand(client);
    const assetIds = [...new Set(tree.files.map((row) => row.asset_id))].sort();
    const assets = await client.query(
      "SELECT id FROM mio_assets WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND state='ready' AND raw_key<>'' ORDER BY id FOR UPDATE",
      [owner, assetIds],
    );
    if (assets.rowCount !== assetIds.length) fail('SOURCE_NOT_FOUND');
    // Retain these holds through the recovery window; restore validates the same identities.
    const holds = (
      await client.query<{ resource_id: string; asset_id: string }>(
        `SELECT resource_id,asset_id FROM mio_library_references WHERE owner_id=$1
       AND consumer_kind='personal-library-item' AND position_key='source' AND resource_id=ANY($2::text[]) FOR SHARE`,
        [owner, tree.files.map((row) => row.id)],
      )
    ).rows;
    const byItem = new Map(holds.map((row) => [row.resource_id, row.asset_id]));
    if (tree.files.some((row) => byItem.get(row.id) !== row.asset_id))
      fail('REFERENCE_PROTECTION_REQUIRED');
    const folderIds = tree.folders.map((row) => row.id),
      fileIds = tree.files.map((row) => row.id);
    const overlapping = await client.query(
      `SELECT 1 FROM mio_personal_recycle_batches b WHERE b.state='open' AND (
      EXISTS(SELECT 1 FROM mio_personal_recycle_folders f WHERE f.batch_id=b.id AND f.folder_id=ANY($1::uuid[])) OR
      EXISTS(SELECT 1 FROM mio_personal_recycle_items i WHERE i.batch_id=b.id AND i.item_id=ANY($2::uuid[]))) LIMIT 1`,
      [folderIds, fileIds],
    );
    if (overlapping.rowCount) fail('RECYCLE_CONFLICT');
    // selectedTree is parent-first; assign each member to its normalized selected root in O(n).
    const membership = new Map<string, string>();
    const batches = new Map(tree.roots.map((root) => [root.id, createId()]));
    const time = await deletionClock(client);
    const result: DeletedItem[] = [];
    const folders = new Map(tree.folders.map((row) => [row.id, row]));
    const files = new Map(tree.files.map((row) => [row.id, row]));
    for (const root of tree.roots) {
      const folder = folders.get(root.id);
      const file = files.get(root.id);
      await client.query(
        `INSERT INTO mio_personal_recycle_batches(id,owner_id,kind,root_item_id,root_folder_id,original_parent_id,deleted_at,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7::timestamptz,$7::timestamptz+interval '30 days')`,
        [
          batches.get(root.id),
          owner,
          root.kind,
          file?.id ?? null,
          folder?.id ?? null,
          folder?.parent_id ?? file?.folder_id ?? null,
          time.stamp,
        ],
      );
    }
    for (const folder of tree.folders) {
      const batch = batches.get(folder.id) ?? membership.get(folder.parent_id!)!;
      membership.set(folder.id, batch);
      await client.query(
        `INSERT INTO mio_personal_recycle_folders(batch_id,owner_id,folder_id,parent_id,name,name_key,display_depth)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [
          batch,
          owner,
          folder.id,
          folder.parent_id,
          folder.name,
          folder.name_key,
          folder.display_depth,
        ],
      );
    }
    const counts = new Map<string, number>();
    for (const batch of membership.values()) counts.set(batch, (counts.get(batch) ?? 0) + 1);
    for (const file of tree.files) {
      const batch = batches.get(file.id) ?? membership.get(file.folder_id!)!;
      await client.query(
        `INSERT INTO mio_personal_recycle_items(batch_id,owner_id,item_id,folder_id,asset_id,name,name_key)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [batch, owner, file.id, file.folder_id, file.asset_id, file.name, file.name_key],
      );
      counts.set(batch, (counts.get(batch) ?? 0) + 1);
    }
    for (const root of tree.roots)
      result.push({
        batchId: batches.get(root.id)!,
        kind: root.kind,
        ...(root.kind === 'folder' ? { folderId: root.id } : { libraryItemId: root.id }),
        memberCount: counts.get(batches.get(root.id)!)!,
        deletedAt: time.deleted_at.toISOString(),
        expiresAt: time.expires_at.toISOString(),
      });
    await client.query(
      'UPDATE mio_personal_folders SET deleted_at=$3::timestamptz,revision=revision+1,updated_at=$3::timestamptz WHERE owner_id=$1 AND id=ANY($2::uuid[])',
      [owner, folderIds, time.stamp],
    );
    await client.query(
      'UPDATE mio_personal_items SET deleted_at=$3::timestamptz,revision=revision+1,updated_at=$3::timestamptz WHERE owner_id=$1 AND id=ANY($2::uuid[])',
      [owner, fileIds, time.stamp],
    );
    return result;
  });
}
