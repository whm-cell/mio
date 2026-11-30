import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { sha256Utf8 } from '@mio/foundation/hash';
import { publicSource } from './source-view.ts';

import { RecycleError, recycleConflict as conflict } from './recycle-contracts.ts';
import {
  personalRecycleAvailable,
  readPersonalRecycle,
  validatePersonalRecycle,
  restorePersonalRecycle,
} from './personal-recycle.ts';
import type { PersonalRestoreItem } from './personal-recycle.ts';
export { RecycleError } from './recycle-contracts.ts';
type HistoryRestoreItem = {
  batchId: string;
  kind: 'history';
  historyIds: string[];
  restoredAt: string;
};
type RestoreItem = HistoryRestoreItem | (PersonalRestoreItem & { historyIds?: never });

/** Read the overdue backlog without changing batches or granting permission to purge them. */
export async function readRecycleExpiryBacklog(pool: Pool) {
  const client = await pool.connect();
  let disconnected = false;
  const connectionError = () => {
    disconnected = true;
  };
  client.on('error', connectionError);
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const personal = await personalRecycleAvailable(client);
    const result = await client.query<{
      as_of: Date;
      kind: string;
      count: string;
      oldest: Date | null;
    }>(
      `WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS at), batches AS (
        SELECT 'history'::text AS kind,expires_at FROM mio_library_recycle_batches WHERE state='open'
        ${personal ? "UNION ALL SELECT kind,expires_at FROM mio_personal_recycle_batches WHERE state='open'" : ''}
      )
      SELECT stamp.at AS as_of,k.kind,count(b.expires_at)::text AS count,min(b.expires_at) AS oldest
      FROM stamp CROSS JOIN (VALUES ('history'),('file'),('folder')) k(kind)
      LEFT JOIN batches b ON b.kind=k.kind AND b.expires_at<=stamp.at
      GROUP BY stamp.at,k.kind ORDER BY k.kind`,
    );
    await client.query('COMMIT');
    return {
      asOf: result.rows[0]!.as_of.toISOString(),
      items: result.rows.map((row) => ({
        kind: row.kind,
        count: Number(row.count),
        oldestExpiresAt: row.oldest?.toISOString() ?? null,
      })),
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release(disconnected);
    client.off('error', connectionError);
  }
}
const invalid = () => {
  throw new RecycleError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
};
const mac = (secret: string, owner: string, body: string) =>
  createHmac('sha256', secret)
    .update(JSON.stringify(['history-recycle-v1', owner, body]))
    .digest();

function cursorId(value: string, secret: string, owner: string) {
  try {
    if (value.length > 512) throw new Error();
    const [body, signature, ...extra] = value.split('.');
    if (
      !body ||
      !signature ||
      extra.length ||
      ![body, signature].every((part) => /^[A-Za-z0-9_-]+$/.test(part))
    )
      throw new Error();
    const bytes = Buffer.from(body, 'base64url'),
      actual = Buffer.from(signature, 'base64url'),
      expected = mac(secret, owner, body);
    if (
      bytes.toString('base64url') !== body ||
      actual.toString('base64url') !== signature ||
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    )
      throw new Error();
    const id: unknown = JSON.parse(bytes.toString('utf8'));
    if (
      typeof id !== 'string' ||
      !isUuidV4(id) ||
      Buffer.from(JSON.stringify(id)).toString('base64url') !== body
    )
      throw new Error();
    return id;
  } catch {
    throw new RecycleError(HTTP_STATUS.BAD_REQUEST, 'CURSOR_INVALID');
  }
}
type Batch = {
  id: string;
  history_id: string;
  state: string;
  deleted_at: Date;
  stamp: string;
  expires_at: Date;
  member_ids: string[];
  members_valid: boolean;
};
const membersSQL = `ARRAY(SELECT history_id FROM (
  SELECT b.history_id UNION SELECT m.history_id FROM mio_library_recycle_batch_items m
  WHERE m.batch_id=b.id AND m.owner_id=b.owner_id
) frozen ORDER BY history_id)::uuid[]`;

/** All migrated recycle domains share one database-precision keyset and read snapshot. */
export async function listHistoryRecycle(
  pool: Pool,
  secret: string,
  owner: string,
  options: { limit: number; cursor?: string },
) {
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100)
    throw new RecycleError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  const anchor = options.cursor === undefined ? null : cursorId(options.cursor, secret, owner);
  const client = await pool.connect();
  let disconnected = false;
  const connectionError = () => {
    disconnected = true;
  };
  client.on('error', connectionError);
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const stamp = (
      await client.query<{ at: Date; precise: string }>(
        'WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS at) SELECT at, at::text AS precise FROM stamp',
      )
    ).rows[0]!;
    const personal = await personalRecycleAvailable(client);
    if (
      personal &&
      (
        await client.query(
          `SELECT 1 FROM mio_library_recycle_batches h
           JOIN mio_personal_recycle_batches p ON p.id=h.id AND p.owner_id=h.owner_id
           WHERE h.owner_id=$1 LIMIT 1`,
          [owner],
        )
      ).rowCount
    )
      conflict();
    const anchors = `SELECT id,owner_id,deleted_at FROM mio_library_recycle_batches${
      personal ? ' UNION ALL SELECT id,owner_id,deleted_at FROM mio_personal_recycle_batches' : ''
    }`;
    if (
      anchor &&
      (
        await client.query(
          `WITH anchors AS (${anchors}) SELECT id FROM anchors WHERE owner_id=$1 AND id=$2`,
          [owner, anchor],
        )
      ).rowCount !== 1
    )
      throw new RecycleError(HTTP_STATUS.BAD_REQUEST, 'CURSOR_INVALID');
    const history = `SELECT b.id,b.owner_id,'history'::text AS kind,b.history_id,
      NULL::uuid AS root_item_id,NULL::uuid AS root_folder_id,NULL::uuid AS original_parent_id,
      h.display_name AS name,h.media_type,h.source_snapshot,b.deleted_at,b.expires_at,
      cardinality(${membersSQL}) AS member_count
      FROM mio_library_recycle_batches b JOIN mio_library_history h ON h.id=b.history_id AND h.owner_id=b.owner_id
      WHERE b.owner_id=$1 AND b.state='open'`;
    const personalRows = personal
      ? ` UNION ALL SELECT b.id,b.owner_id,b.kind,NULL::uuid,
      b.root_item_id,b.root_folder_id,b.original_parent_id,coalesce(f.name,i.name),NULL::text,NULL::jsonb,
      b.deleted_at,b.expires_at,
      ((SELECT count(*) FROM mio_personal_recycle_folders m WHERE m.batch_id=b.id)+
       (SELECT count(*) FROM mio_personal_recycle_items m WHERE m.batch_id=b.id))::integer
      FROM mio_personal_recycle_batches b
      LEFT JOIN mio_personal_recycle_folders f ON f.batch_id=b.id AND f.folder_id=b.root_folder_id AND f.owner_id=b.owner_id
      LEFT JOIN mio_personal_recycle_items i ON i.batch_id=b.id AND i.item_id=b.root_item_id AND i.owner_id=b.owner_id
      WHERE b.owner_id=$1 AND b.state='open'`
      : '';
    const rows = (
      await client.query<{
        id: string;
        kind: 'history' | 'file' | 'folder';
        history_id: string;
        root_item_id: string;
        root_folder_id: string;
        original_parent_id: string | null;
        name: string;
        media_type: string;
        source_snapshot: unknown;
        deleted_at: Date;
        expires_at: Date;
        remaining_days: number;
        member_count: number;
      }>(
        `WITH recycle AS (${history}${personalRows}), anchors AS (${anchors})
      SELECT r.*,greatest(0,ceil(extract(epoch FROM r.expires_at-$4::timestamptz)/86400))::integer AS remaining_days
      FROM recycle r WHERE ($2::uuid IS NULL OR (r.deleted_at,r.id)<
        ((SELECT deleted_at FROM anchors WHERE owner_id=$1 AND id=$2),$2::uuid))
      ORDER BY r.deleted_at DESC,r.id DESC LIMIT $3`,
        [owner, anchor, options.limit + 1, stamp.precise],
      )
    ).rows;
    if (rows.some((row) => row.name === null)) conflict();
    const page = rows.slice(0, options.limit);
    const last = rows.length > options.limit ? page.at(-1) : undefined;
    const body = last ? Buffer.from(JSON.stringify(last.id)).toString('base64url') : null;
    await client.query('COMMIT');
    return {
      items: page.map((row) => ({
        batchId: row.id,
        ...(row.kind === 'history'
          ? {
              kind: 'history' as const,
              historyId: row.history_id,
              name: row.name,
              mediaType: row.media_type,
              sourceSnapshot: publicSource(row.source_snapshot),
            }
          : {
              kind: row.kind,
              name: row.name,
              originalParentId: row.original_parent_id,
              ...(row.kind === 'file'
                ? { libraryItemId: row.root_item_id }
                : { folderId: row.root_folder_id }),
            }),
        deletedAt: row.deleted_at.toISOString(),
        expiresAt: row.expires_at.toISOString(),
        remainingDays: row.remaining_days,
        memberCount: row.member_count,
      })),
      nextCursor: body ? body + '.' + mac(secret, owner, body).toString('base64url') : null,
      asOf: stamp.at.toISOString(),
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release(disconnected);
    client.off('error', connectionError);
  }
}

/** Restore frozen history and personal rows in one transaction, without changing media or holds. */
export async function restoreHistoryBatches(
  pool: Pool,
  owner: string,
  requestId: string,
  batchIds: string[],
) {
  if (
    typeof requestId !== 'string' ||
    !isUuidV4(requestId) ||
    !Array.isArray(batchIds) ||
    !batchIds.length ||
    batchIds.some((id) => typeof id !== 'string' || !isUuidV4(id)) ||
    new Set(batchIds).size !== batchIds.length
  )
    invalid();
  const hash = sha256Utf8(JSON.stringify(batchIds));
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
    // Match the existing personal-library owner lock, with limits set BEFORE waiting.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 72849713))', [owner]);
    const prior = (
      await client.query<{
        input_hash: string;
        response: {
          items: RestoreItem[];
        };
      }>(
        'SELECT input_hash,response FROM mio_library_restore_requests WHERE owner_id=$1 AND request_id=$2',
        [owner, requestId],
      )
    ).rows[0];
    if (prior) {
      if (prior.input_hash !== hash)
        throw new RecycleError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
      await client.query('COMMIT');
      return prior.response;
    }
    const read = async (lock: boolean) =>
      (
        await client.query<Batch>(
          `SELECT b.id,b.history_id,b.state,b.deleted_at,b.deleted_at::text AS stamp,b.expires_at,${membersSQL} AS member_ids,
       NOT EXISTS(SELECT 1 FROM mio_library_recycle_batch_items m WHERE m.batch_id=b.id AND m.owner_id IS DISTINCT FROM b.owner_id) AS members_valid
       FROM mio_library_recycle_batches b WHERE b.owner_id=$1 AND b.id=ANY($2::uuid[]) ORDER BY b.id` +
            (lock ? ' FOR UPDATE OF b' : ''),
          [owner, batchIds],
        )
      ).rows;
    const observed = await read(false);
    const personalAvailable = await personalRecycleAvailable(client);
    const personal = personalAvailable
      ? await readPersonalRecycle(client, owner, batchIds)
      : { batches: [], folders: [], items: [] };
    const foundIds = [...observed.map((b) => b.id), ...personal.batches.map((b) => b.id)];
    if (new Set(foundIds).size !== foundIds.length) conflict();
    if (foundIds.length !== batchIds.length)
      throw new RecycleError(HTTP_STATUS.NOT_FOUND, 'RECYCLE_NOT_FOUND');
    if (
      observed.some((row) => row.state !== 'open' || !row.members_valid) ||
      personal.batches.some((row) => row.state !== 'open')
    )
      conflict();
    const historyIds = [...new Set(observed.flatMap((row) => row.member_ids))].sort();
    const before = (
      await client.query<{ id: string; asset_id: string; output_id: string }>(
        'SELECT id,asset_id,output_id FROM mio_library_history WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id',
        [owner, historyIds],
      )
    ).rows;
    if (before.length !== historyIds.length) conflict();
    const assetIds = [
      ...new Set([
        ...before.map((row) => row.asset_id),
        ...personal.items.map((row) => row.asset_id),
      ]),
    ].sort();
    const assets = (
      await client.query<{ id: string }>(
        "SELECT id FROM mio_assets WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND state='ready' AND raw_key<>'' ORDER BY id FOR UPDATE",
        [owner, assetIds],
      )
    ).rows;
    if (assets.length !== assetIds.length)
      throw new RecycleError(HTTP_STATUS.CONFLICT, 'RECYCLE_SOURCE_UNAVAILABLE');
    const outputs = (
      await client.query<{ id: string; asset_id: string }>(
        'SELECT id,asset_id FROM mio_library_outputs WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
        [owner, before.map((row) => row.output_id)],
      )
    ).rows;
    const histories = (
      await client.query<{ id: string; asset_id: string; output_id: string; stamp: string | null }>(
        'SELECT id,asset_id,output_id,deleted_at::text AS stamp FROM mio_library_history WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE',
        [owner, historyIds],
      )
    ).rows;
    const batches = await read(true),
      byHistory = new Map(histories.map((row) => [row.id, row])),
      byOutput = new Map(outputs.map((row) => [row.id, row]));
    if (
      histories.length !== before.length ||
      batches.length !== observed.length ||
      batches.some((row, index) => {
        const old = observed[index]!;
        return (
          row.state !== 'open' ||
          !row.members_valid ||
          row.stamp !== old.stamp ||
          row.history_id !== old.history_id ||
          row.expires_at.getTime() !== old.expires_at.getTime() ||
          JSON.stringify(row.member_ids) !== JSON.stringify(old.member_ids)
        );
      }) ||
      before.some((row) => {
        const current = byHistory.get(row.id),
          output = byOutput.get(row.output_id);
        return (
          !current ||
          current.asset_id !== row.asset_id ||
          current.output_id !== row.output_id ||
          !output ||
          output.asset_id !== row.asset_id
        );
      }) ||
      batches.some((batch) =>
        batch.member_ids.some((id) => byHistory.get(id)?.stamp !== batch.stamp),
      )
    )
      conflict();
    // Open and emptying batches both own frozen members, even when only one was requested.
    // UNION removes the valid duplicate where a batch explicitly lists its own root.
    if (
      (
        await client.query(
          `SELECT history_id FROM (
            SELECT b.id AS batch_id,b.history_id FROM mio_library_recycle_batches b
              WHERE b.owner_id=$1 AND b.state IN ('open','emptying') AND b.history_id=ANY($2::uuid[])
            UNION
            SELECT b.id,m.history_id FROM mio_library_recycle_batches b
              JOIN mio_library_recycle_batch_items m ON m.batch_id=b.id
              WHERE b.owner_id=$1 AND b.state IN ('open','emptying') AND m.history_id=ANY($2::uuid[])
          ) memberships GROUP BY history_id HAVING count(*)>1 LIMIT 1`,
          [owner, historyIds],
        )
      ).rowCount
    )
      conflict();
    if (
      (
        await client.query(
          'SELECT output_id FROM mio_library_history_tombstones WHERE output_id=ANY($1::uuid[])',
          [before.map((row) => row.output_id)],
        )
      ).rowCount
    )
      conflict();
    if (personal.batches.length) await validatePersonalRecycle(client, owner, personal);
    const personalItems = personal.batches.length
      ? await restorePersonalRecycle(client, owner, personal, batchIds)
      : [];
    const restored = (
      await client.query<{ id: string; restored_at: Date }>(
        `WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS at)
       UPDATE mio_library_recycle_batches b SET state='restored',restored_at=stamp.at FROM stamp
       WHERE b.owner_id=$1 AND b.id=ANY($2::uuid[]) AND b.state='open' AND b.expires_at>stamp.at
       RETURNING b.id,b.restored_at`,
        [owner, observed.map((b) => b.id)],
      )
    ).rows;
    if (restored.length !== batches.length)
      throw new RecycleError(HTTP_STATUS.CONFLICT, 'RECYCLE_EXPIRED');
    if (personal.batches.length) {
      const changed = (
        await client.query<{ id: string; restored_at: Date }>(
          `WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS at)
         UPDATE mio_personal_recycle_batches b SET state='restored',restored_at=stamp.at FROM stamp
         WHERE b.owner_id=$1 AND b.id=ANY($2::uuid[]) AND b.state='open' AND b.expires_at>stamp.at
         RETURNING b.id,b.restored_at`,
          [owner, personal.batches.map((b) => b.id)],
        )
      ).rows;
      if (changed.length !== personal.batches.length)
        throw new RecycleError(HTTP_STATUS.CONFLICT, 'RECYCLE_EXPIRED');
      const times = new Map(changed.map((b) => [b.id, b.restored_at.toISOString()]));
      for (const item of personalItems) item.restoredAt = times.get(item.batchId)!;
    }
    const updated = await client.query(
      'UPDATE mio_library_history SET deleted_at=NULL,revision=revision+1 WHERE owner_id=$1 AND id=ANY($2::uuid[]) RETURNING id',
      [owner, historyIds],
    );
    if (updated.rowCount !== historyIds.length) conflict();
    const times = new Map(restored.map((row) => [row.id, row.restored_at.toISOString()])),
      members = new Map(batches.map((row) => [row.id, row.member_ids]));
    const personalById = new Map(personalItems.map((item) => [item.batchId, item]));
    const response = {
      items: batchIds.map(
        (id): RestoreItem =>
          personalById.get(id) ?? {
            batchId: id,
            kind: 'history' as const,
            historyIds: members.get(id)!,
            restoredAt: times.get(id)!,
          },
      ),
    };
    await client.query(
      'INSERT INTO mio_library_restore_requests(owner_id,request_id,input_hash,response) VALUES($1,$2,$3,$4::jsonb)',
      [owner, requestId, hash, JSON.stringify(response)],
    );
    await client.query('COMMIT');
    return response;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release(disconnected);
    client.off('error', connectionError);
  }
}
