import type { Pool, PoolClient } from 'pg';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { RecycleError, recycleConflict } from './recycle-contracts.ts';
import {
  personalRecycleAvailable,
  readPersonalRecycle,
  validatePersonalRecycle,
} from './personal-recycle.ts';

export type FinalizedBatch = {
  batchId: string;
  kind: string;
  memberCount: number;
  purgedAt: string;
};

export function validateRecycleRequest(requestId: string, ids?: string[]) {
  if (
    typeof requestId !== 'string' ||
    !isUuidV4(requestId) ||
    (ids !== undefined &&
      (!Array.isArray(ids) ||
        ids.length < 1 ||
        ids.length > 100 ||
        ids.some((id) => typeof id !== 'string' || !isUuidV4(id)) ||
        new Set(ids).size !== ids.length))
  )
    throw new RecycleError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
}

/** Same owner/asset/output/row lock order as deletion and restoration. No media I/O. */
export async function recycleTransaction<T>(
  pool: Pool,
  owner: string,
  action: (client: PoolClient) => Promise<T>,
) {
  const client = await pool.connect();
  let disconnected = false;
  const connectionError = () => {
    disconnected = true;
  };
  client.on('error', connectionError);
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query("SET LOCAL statement_timeout='10s'");
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,72849713))', [owner]);
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release(disconnected);
    client.off('error', connectionError);
  }
}

/** Permanent logical tombstones retain FK identities, never grant permission to delete COS. */
export async function finalizeRecycleBatches(
  client: PoolClient,
  owner: string,
  ids: string[],
  expected: 'open' | 'emptying',
  terminal: 'purged' | 'expired',
): Promise<FinalizedBatch[]> {
  type HistoryBatch = {
    id: string;
    history_id: string;
    stamp: string;
    state: string;
    members: string[];
    valid: boolean;
  };
  const read = (lock: boolean) =>
    client.query<HistoryBatch>(
      `SELECT b.id,b.history_id,b.deleted_at::text AS stamp,b.state,
    ARRAY(SELECT history_id FROM (SELECT b.history_id UNION SELECT m.history_id
      FROM mio_library_recycle_batch_items m WHERE m.batch_id=b.id) frozen ORDER BY history_id) AS members,
    NOT EXISTS(SELECT 1 FROM mio_library_recycle_batch_items m WHERE m.batch_id=b.id AND m.owner_id<>b.owner_id) AS valid
    FROM mio_library_recycle_batches b WHERE b.owner_id=$1 AND b.id=ANY($2::uuid[]) ORDER BY b.id${lock ? ' FOR UPDATE OF b' : ''}`,
      [owner, ids],
    );
  const observed = (await read(false)).rows;
  const personal = (await personalRecycleAvailable(client))
    ? await readPersonalRecycle(client, owner, ids)
    : { batches: [], folders: [], items: [] };
  const found = [...observed, ...personal.batches];
  if (found.length !== ids.length || new Set(found.map((row) => row.id)).size !== ids.length)
    throw new RecycleError(HTTP_STATUS.NOT_FOUND, 'RECYCLE_NOT_FOUND');
  if (found.some((row) => row.state !== expected) || observed.some((row) => !row.valid))
    recycleConflict();
  const historyIds = [...new Set(observed.flatMap((row) => row.members))].sort();
  const before = (
    await client.query<{ id: string; asset_id: string; output_id: string; stamp: string }>(
      'SELECT id,asset_id,output_id,deleted_at::text AS stamp FROM mio_library_history WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id',
      [owner, historyIds],
    )
  ).rows;
  if (before.length !== historyIds.length) recycleConflict();
  const assetIds = [
    ...new Set([
      ...before.map((row) => row.asset_id),
      ...personal.items.map((row) => row.asset_id),
    ]),
  ].sort();
  const assets = await client.query(
    'SELECT id FROM mio_assets WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
    [owner, assetIds],
  );
  if (assets.rowCount !== assetIds.length) recycleConflict();
  const outputs = (
    await client.query<{ id: string; asset_id: string }>(
      'SELECT id,asset_id FROM mio_library_outputs WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
      [owner, before.map((row) => row.output_id)],
    )
  ).rows;
  const histories = (
    await client.query<{ id: string; asset_id: string; output_id: string; stamp: string }>(
      'SELECT id,asset_id,output_id,deleted_at::text AS stamp FROM mio_library_history WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
      [owner, historyIds],
    )
  ).rows;
  if (
    JSON.stringify(before) !== JSON.stringify(histories) ||
    JSON.stringify(observed) !== JSON.stringify((await read(true)).rows)
  )
    recycleConflict();
  const byHistory = new Map(histories.map((row) => [row.id, row]));
  const byOutput = new Map(outputs.map((row) => [row.id, row.asset_id]));
  if (
    histories.some((row) => byOutput.get(row.output_id) !== row.asset_id) ||
    observed.some((batch) => batch.members.some((id) => byHistory.get(id)?.stamp !== batch.stamp))
  )
    recycleConflict();
  const overlaps = await client.query(
    `SELECT history_id FROM (
    SELECT b.id,b.history_id FROM mio_library_recycle_batches b WHERE b.state IN ('open','emptying') AND b.history_id=ANY($1::uuid[])
    UNION SELECT b.id,m.history_id FROM mio_library_recycle_batches b JOIN mio_library_recycle_batch_items m ON m.batch_id=b.id
      WHERE b.state IN ('open','emptying') AND m.history_id=ANY($1::uuid[])
    ) members GROUP BY history_id HAVING count(*)>1 LIMIT 1`,
    [historyIds],
  );
  if (overlaps.rowCount) recycleConflict();
  if (personal.batches.length) await validatePersonalRecycle(client, owner, personal);
  // Expiry must still be due after lock acquisition. No JS clock or rounded timestamp decides it.
  if (terminal === 'expired') {
    const due = await client.query(
      `SELECT id FROM mio_library_recycle_batches WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND expires_at<=clock_timestamp()
      ${personal.batches.length ? 'UNION ALL SELECT id FROM mio_personal_recycle_batches WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND expires_at<=clock_timestamp()' : ''}`,
      [owner, ids],
    );
    if (due.rowCount !== ids.length) recycleConflict();
  }
  const stamp = (await client.query<{ at: string }>('SELECT clock_timestamp()::text AS at'))
    .rows[0]!.at;
  await client.query(
    `INSERT INTO mio_library_history_tombstones(output_id,deleted_at)
    SELECT output_id,$3::timestamptz FROM mio_library_history WHERE owner_id=$1 AND id=ANY($2::uuid[])
    ON CONFLICT(output_id) DO NOTHING`,
    [owner, historyIds, stamp],
  );
  await client.query(
    `UPDATE mio_library_history SET display_name='已彻底删除',source_snapshot='{}'::jsonb,revision=revision+1
    WHERE owner_id=$1 AND id=ANY($2::uuid[])`,
    [owner, historyIds],
  );
  // Release only exact personal positions. A canvas, task, material or independent copy survives.
  if (personal.batches.length)
    await client.query(
      `DELETE FROM mio_library_references r USING mio_personal_recycle_items i
    WHERE i.owner_id=$1 AND i.batch_id=ANY($2::uuid[]) AND r.owner_id=i.owner_id AND r.asset_id=i.asset_id
      AND r.consumer_kind='personal-library-item' AND r.resource_id=i.item_id::text AND r.position_key='source'`,
      [owner, personal.batches.map((row) => row.id)],
    );
  await client.query(
    `UPDATE mio_library_recycle_batches SET state=$3,finalized_at=$4::timestamptz
    WHERE owner_id=$1 AND id=ANY($2::uuid[])`,
    [owner, observed.map((row) => row.id), terminal, stamp],
  );
  if (personal.batches.length)
    await client.query(
      `UPDATE mio_personal_recycle_batches SET state=$3,finalized_at=$4::timestamptz
    WHERE owner_id=$1 AND id=ANY($2::uuid[])`,
      [owner, personal.batches.map((row) => row.id), terminal, stamp],
    );
  const results = new Map<string, FinalizedBatch>();
  for (const row of observed)
    results.set(row.id, {
      batchId: row.id,
      kind: 'history',
      memberCount: row.members.length,
      purgedAt: new Date(stamp).toISOString(),
    });
  const counts = new Map<string, number>();
  for (const row of [...personal.folders, ...personal.items])
    counts.set(row.batch_id, (counts.get(row.batch_id) ?? 0) + 1);
  for (const row of personal.batches)
    results.set(row.id, {
      batchId: row.id,
      kind: row.kind,
      memberCount: counts.get(row.id)!,
      purgedAt: new Date(stamp).toISOString(),
    });
  return ids.map((id) => results.get(id)!);
}
