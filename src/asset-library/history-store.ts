import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { Pool, PoolClient } from 'pg';
import { AssetLibraryError } from './contracts.ts';
import type { HistoryContext, HistoryDeletion, HistoryQuery } from './contracts.ts';
import type { HistoryRow } from './history.ts';
import { lockAssetOwner } from './references.ts';

export interface HistoryDeletionResult {
  readonly items: readonly { historyId: string; recycleBatchId: string }[];
}

export class HistoryStore {
  private readonly pool: Pool;
  constructor(pool: Pool) {
    this.pool = pool;
  }

  async list(
    ownerId: string,
    query: HistoryQuery,
    context?: HistoryContext,
  ): Promise<HistoryRow[]> {
    const cursor = query.cursor;
    return (
      await this.pool.query<HistoryRow>(
        `SELECT id,asset_id,media_type,history_seq,
        to_char(completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS completed_at,
        display_prompt,transcript,display_name,source_snapshot,source_deleted,width,height,duration_seconds
       FROM mio_asset_history WHERE owner_id=$1 AND state='active'
        AND ($2::text IS NULL OR media_type=$2)
        AND ($3::bigint IS NULL OR
          ($4::timestamptz IS NOT NULL AND (completed_at<$4::timestamptz
            OR (completed_at=$4::timestamptz AND history_seq<$3) OR completed_at IS NULL))
          OR ($4::timestamptz IS NULL AND completed_at IS NULL AND history_seq<$3))
        AND ($5::uuid IS NULL OR (project_id=$5 AND context_type=$6 AND context_id=$7))
       ORDER BY completed_at DESC NULLS LAST,history_seq DESC LIMIT $8`,
        [
          ownerId,
          query.mediaType,
          cursor?.historySeq ?? null,
          cursor?.completedAt ?? null,
          context?.projectId ?? null,
          context?.contextType ?? null,
          context?.contextId ?? null,
          query.limit + 1,
        ],
      )
    ).rows;
  }

  async delete(ownerId: string, input: HistoryDeletion): Promise<HistoryDeletionResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await lockAssetOwner(client, ownerId);
      const prior = (
        await client.query<{ same: boolean; response: HistoryDeletionResult }>(
          `SELECT input=$4::jsonb AS same,response FROM mio_asset_library_requests
          WHERE owner_id=$1 AND scope=$2 AND request_id=$3`,
          [ownerId, 'history.deletions', input.requestId, JSON.stringify(input.historyIds)],
        )
      ).rows[0];
      if (prior && !prior.same)
        throw new AssetLibraryError(HTTP_STATUS.CONFLICT, 'IDEMPOTENCY_CONFLICT');
      const result = prior
        ? prior.response
        : await deleteHistoryRows(client, ownerId, input.historyIds);
      if (!prior)
        await client.query(
          `INSERT INTO mio_asset_library_requests(owner_id,scope,request_id,input,response)
          VALUES($1,'history.deletions',$2,$3,$4)`,
          [ownerId, input.requestId, JSON.stringify(input.historyIds), JSON.stringify(result)],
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
}

async function deleteHistoryRows(
  client: PoolClient,
  ownerId: string,
  ids: readonly string[],
): Promise<HistoryDeletionResult> {
  const { rows } = await client.query<HistoryRow & { state: string }>(
    `SELECT * FROM mio_asset_history WHERE owner_id=$1 AND id=ANY($2::uuid[])
      ORDER BY id FOR UPDATE`,
    [ownerId, ids],
  );
  if (rows.length !== ids.length)
    throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'HISTORY_NOT_FOUND');
  if (rows.some((row) => row.state !== 'active'))
    throw new AssetLibraryError(HTTP_STATUS.CONFLICT, 'HISTORY_NOT_ACTIVE');
  const byId = new Map(rows.map((row) => [row.id, row]));
  const records = ids.map((id) => {
    const row = byId.get(id)!;
    return {
      history_id: id,
      batch_id: createId(),
      asset_id: row.asset_id,
      snapshot: { displayName: row.display_name, source: row.source_snapshot },
    };
  });
  const args = [ownerId, JSON.stringify(records)];
  const members = `jsonb_to_recordset($2::jsonb)
    AS r(history_id uuid,batch_id uuid,asset_id uuid,snapshot jsonb)`;
  await client.query(
    `INSERT INTO mio_recycle_batches(id,owner_id,root_kind,root_id,state,deleted_at,expires_at,original_snapshot)
      SELECT batch_id,$1,'history',history_id,'open',statement_timestamp(),
        statement_timestamp()+interval '30 days',snapshot FROM ${members}`,
    args,
  );
  await client.query(
    `INSERT INTO mio_recycle_members(owner_id,batch_id,member_kind,member_id,asset_id,original_snapshot)
      SELECT $1,batch_id,'history',history_id,asset_id,snapshot FROM ${members}`,
    args,
  );
  // Add the batch holds before releasing history. Round trips stay constant for up to 200 rows.
  await client.query(
    `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      SELECT $1,asset_id,'recycle_batch',batch_id::text FROM ${members}`,
    args,
  );
  await client.query(
    `UPDATE mio_asset_history h SET state='recycled',recycle_batch_id=r.batch_id
      FROM ${members} WHERE h.owner_id=$1 AND h.id=r.history_id`,
    args,
  );
  await client.query(
    `DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='history'
      AND holder_id=ANY($2::text[])`,
    [ownerId, ids],
  );
  return {
    items: records.map((row) => ({ historyId: row.history_id, recycleBatchId: row.batch_id })),
  };
}
