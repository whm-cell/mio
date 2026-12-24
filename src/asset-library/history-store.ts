import { createLogger } from '@mio/foundation/logging';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { Pool, PoolClient } from 'pg';
import { AssetLibraryError } from './contracts.ts';
import type {
  HistoryClear,
  HistoryDeletion,
  HistoryQuery,
  ProjectHistoryContext,
} from './contracts.ts';
import type { RecycleQuery, RecycleSelection } from './recycle-contracts.ts';
import { restorePersonalPositions } from '../personal-library/operations.ts';
import type { FolderRow, ItemRow } from '../personal-library/tree.ts';
import type { HistoryRow } from './history.ts';
import { lockAssetOwner, replaceAssetHolders } from './references.ts';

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
    context?: ProjectHistoryContext,
  ): Promise<HistoryRow[]> {
    const cursor = query.cursor;
    return (
      await this.pool.query<HistoryRow>(
        `SELECT id,asset_id,media_type,history_seq,producer_kind,business_task_id,output_index,
        to_char(completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS completed_at,
        display_prompt,transcript,display_name,source_snapshot,source_deleted,width,height,duration_seconds
       FROM mio_asset_history WHERE owner_id=$1 AND state='active'
        AND ($2::text IS NULL OR media_type=$2)
        ${query.source === 'workbench' ? "AND context_type='workbench'" : ''}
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

  delete(ownerId: string, input: HistoryDeletion): Promise<HistoryDeletionResult> {
    return libraryWrite(this.pool, ownerId, (client) =>
      replayLibraryWrite(
        client,
        ownerId,
        'history.deletions',
        input.requestId,
        input.historyIds,
        () => deleteHistoryRows(client, ownerId, input.historyIds),
      ),
    );
  }

  clear(ownerId: string, { requestId, ...filter }: HistoryClear) {
    return libraryWrite(this.pool, ownerId, (client) =>
      replayLibraryWrite(client, ownerId, 'history.clear', requestId, filter, async () => {
        const { rows } = await client.query<{ count: number }>(
          `${recycleHistoryRowsSQL("context_type='workbench' AND media_type=$2")}
          SELECT count(*)::integer AS count FROM histories`,
          [ownerId, filter.mediaType],
        );
        return { clearedCount: rows[0]!.count };
      }),
    );
  }
}

async function libraryWrite<T>(
  pool: Pool,
  ownerId: string,
  run: (client: PoolClient) => Promise<T>,
  expiry = false,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (expiry) {
      await client.query("SET LOCAL lock_timeout='250ms'");
      const { rows } = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_xact_lock_shared(hashtextextended('mio:closed-account:'||$1,0)) AS acquired",
        [ownerId],
      );
      if (!rows[0]!.acquired) throw new Error('RECYCLE_OWNER_BUSY');
      await client.query(
        'SELECT owner_id FROM mio_storage_usage WHERE owner_id=$1 FOR UPDATE NOWAIT',
        [ownerId],
      );
    } else await lockAssetOwner(client, ownerId);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function replayLibraryWrite<T>(
  client: PoolClient,
  ownerId: string,
  scope: string,
  requestId: string,
  input: unknown,
  run: () => Promise<T>,
): Promise<T> {
  const args = [ownerId, scope, requestId, JSON.stringify(input)];
  const prior = (
    await client.query<{ same: boolean; response: T }>(
      `SELECT input=$4::jsonb AS same,response FROM mio_asset_library_requests
      WHERE owner_id=$1 AND scope=$2 AND request_id=$3`,
      args,
    )
  ).rows[0];
  if (prior) {
    if (!prior.same) throw new AssetLibraryError(HTTP_STATUS.CONFLICT, 'IDEMPOTENCY_CONFLICT');
    return prior.response;
  }
  const result = await run();
  await client.query(
    `INSERT INTO mio_asset_library_requests(owner_id,scope,request_id,input,response)
      VALUES($1,$2,$3,$4,$5)`,
    [...args, JSON.stringify(result)],
  );
  return result;
}

function recycleHistoryRowsSQL(filter: string): string {
  return `WITH targets AS MATERIALIZED (
      SELECT id,asset_id,gen_random_uuid() AS batch_id,
        jsonb_build_object('displayName',display_name,'source',source_snapshot) AS snapshot
      FROM mio_asset_history WHERE owner_id=$1 AND state='active' AND ${filter}
    ), batches AS (
      INSERT INTO mio_recycle_batches(id,owner_id,root_kind,root_id,state,deleted_at,expires_at,original_snapshot)
      SELECT batch_id,$1,'history',id,'open',statement_timestamp(),
        statement_timestamp()+interval '30 days',snapshot FROM targets
      RETURNING id
    ), members AS (
      INSERT INTO mio_recycle_members(owner_id,batch_id,member_kind,member_id,asset_id,original_snapshot)
      SELECT $1,t.batch_id,'history',t.id,t.asset_id,t.snapshot FROM targets t JOIN batches b ON b.id=t.batch_id
    ), batch_holds AS (
      INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      SELECT $1,t.asset_id,'recycle_batch',t.batch_id::text FROM targets t JOIN batches b ON b.id=t.batch_id
      RETURNING holder_id
    ), histories AS (
      UPDATE mio_asset_history h SET state='recycled',recycle_batch_id=t.batch_id
      FROM targets t JOIN batch_holds bh ON bh.holder_id=t.batch_id::text
      WHERE h.owner_id=$1 AND h.id=t.id RETURNING h.id,h.recycle_batch_id
    ), released AS (
      DELETE FROM mio_asset_holders h USING histories r
      WHERE h.owner_id=$1 AND h.holder_type='history' AND h.holder_id=r.id::text
    )`;
}

async function deleteHistoryRows(
  client: PoolClient,
  ownerId: string,
  ids: readonly string[],
): Promise<HistoryDeletionResult> {
  const args = [ownerId, ids];
  const { rows } = await client.query<{ state: string }>(
    `SELECT state FROM mio_asset_history WHERE owner_id=$1 AND id=ANY($2::uuid[])
      ORDER BY id FOR UPDATE`,
    args,
  );
  if (rows.length !== ids.length)
    throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'HISTORY_NOT_FOUND');
  if (rows.some((row) => row.state !== 'active'))
    throw new AssetLibraryError(HTTP_STATUS.CONFLICT, 'HISTORY_NOT_ACTIVE');
  const recycled = await client.query<{ id: string; recycle_batch_id: string }>(
    `${recycleHistoryRowsSQL('id=ANY($2::uuid[])')}
      SELECT id,recycle_batch_id FROM histories`,
    args,
  );
  const batches = new Map(recycled.rows.map((row) => [row.id, row.recycle_batch_id]));
  return {
    items: ids.map((historyId) => ({ historyId, recycleBatchId: batches.get(historyId)! })),
  };
}

type RecycleKind = 'history' | 'library_item' | 'folder';
interface RecycleBatch {
  readonly id: string;
  readonly root_kind: RecycleKind;
  readonly root_id: string;
  readonly state: 'open' | 'restored' | 'purged';
  readonly expired: boolean;
}
interface RecycleListRow extends Pick<RecycleBatch, 'id' | 'root_kind' | 'root_id'> {
  readonly deleted_at: string;
  readonly expires_at: string;
  readonly remaining_days: number;
  readonly original_snapshot: Readonly<Record<string, unknown>> & {
    name?: string;
    displayName?: string;
  };
}
type RecycledHistory = Pick<
  HistoryRow,
  | 'asset_id'
  | 'media_type'
  | 'completed_at'
  | 'display_prompt'
  | 'transcript'
  | 'width'
  | 'height'
  | 'duration_seconds'
> & { readonly batch_id: string } & (
    | { readonly raw_key: string; readonly content_type: string }
    | { readonly raw_key: null; readonly content_type: null }
  );
type FrozenMember = { readonly batch_id: string; readonly member_id: string } & (
  | {
      readonly member_kind: 'history';
      readonly asset_id: string;
      readonly original_snapshot: { displayName: string };
    }
  | {
      readonly member_kind: 'folder';
      readonly asset_id: null;
      readonly original_snapshot: FolderRow;
    }
  | {
      readonly member_kind: 'library_item';
      readonly asset_id: string;
      readonly original_snapshot: ItemRow;
    }
);

const expiryBatchSize = 200;
const log = createLogger('app', 'recycle-bin');

export class RecycleStore {
  private readonly pool: Pool;
  constructor(pool: Pool) {
    this.pool = pool;
  }

  async list(ownerId: string, query: RecycleQuery) {
    const { rows } = await this.pool.query<RecycleListRow>(
      `SELECT id,root_kind,root_id,original_snapshot,
        to_char(deleted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS deleted_at,
        to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at,
        GREATEST(0,ceil(extract(epoch FROM expires_at-statement_timestamp())/86400))::integer AS remaining_days
      FROM mio_recycle_batches WHERE owner_id=$1 AND state='open'
        AND ($2::timestamptz IS NULL OR (mio_recycle_batches.deleted_at,id)<($2::timestamptz,$3::uuid))
      ORDER BY mio_recycle_batches.deleted_at DESC,id DESC LIMIT $4`,
      [ownerId, query.cursor?.deletedAt ?? null, query.cursor?.batchId ?? null, query.limit + 1],
    );
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map((row) => ({
        recycleBatchId: row.id,
        kind: row.root_kind,
        rootId: row.root_id,
        name: row.original_snapshot.displayName ?? row.original_snapshot.name!,
        snapshot: row.original_snapshot,
        deletedAt: row.deleted_at,
        expiresAt: row.expires_at,
        remainingDays: row.remaining_days,
      })),
      nextCursor:
        rows.length > query.limit && last
          ? Buffer.from(
              JSON.stringify({ ownerId, deletedAt: last.deleted_at, batchId: last.id }),
            ).toString('base64url')
          : null,
    };
  }

  /** Only the frozen output may be previewed, never an input from the source snapshot. */
  async historyOutputs(ownerId: string, batchIds: readonly string[]) {
    if (!batchIds.length) return [];
    const { rows } = await this.pool.query<RecycledHistory>(
      `SELECT b.id AS batch_id,h.asset_id,h.media_type,h.display_prompt,h.transcript,
        to_char(h.completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS completed_at,
        h.width,h.height,h.duration_seconds,a.raw_key,a.content_type
      FROM mio_recycle_batches b
      JOIN mio_recycle_members m ON m.owner_id=b.owner_id AND m.batch_id=b.id
        AND m.member_kind='history' AND m.member_id=b.root_id
      JOIN mio_asset_history h ON h.owner_id=m.owner_id AND h.id=m.member_id
        AND h.state='recycled' AND h.recycle_batch_id=m.batch_id AND h.asset_id=m.asset_id
      LEFT JOIN mio_assets a ON a.owner_id=h.owner_id AND a.id=h.asset_id
        AND b.expires_at>statement_timestamp() AND a.state='ready' AND a.raw_key IS NOT NULL
        AND lower(a.content_type) LIKE h.media_type||'/%'
        AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
          AND gc.state IN ('pending','deleting','deleted'))
      WHERE b.owner_id=$1 AND b.id=ANY($2::uuid[]) AND b.root_kind='history' AND b.state='open'`,
      [ownerId, batchIds],
    );
    return rows;
  }

  restore(ownerId: string, input: RecycleSelection) {
    return libraryWrite(this.pool, ownerId, (client) =>
      replayLibraryWrite(
        client,
        ownerId,
        'recycle.restores',
        input.requestId,
        input.batchIds,
        async () => {
          const batches = await lockRecycleBatches(client, ownerId, input.batchIds);
          if (batches.some((batch) => batch.expired))
            throw new AssetLibraryError(HTTP_STATUS.CONFLICT, 'RECYCLE_BATCH_EXPIRED');
          return restoreBatches(client, ownerId, batches, input.batchIds);
        },
      ),
    );
  }

  purge(ownerId: string, input: RecycleSelection) {
    return libraryWrite(this.pool, ownerId, (client) =>
      replayLibraryWrite(
        client,
        ownerId,
        'recycle.purges',
        input.requestId,
        input.batchIds,
        async () => {
          await lockRecycleBatches(client, ownerId, input.batchIds);
          return purgeBatches(client, ownerId, input.batchIds);
        },
      ),
    );
  }

  empty(ownerId: string, requestId: string) {
    return libraryWrite(this.pool, ownerId, (client) =>
      replayLibraryWrite(client, ownerId, 'recycle.empty', requestId, {}, () =>
        purgeBatches(client, ownerId, null),
      ),
    );
  }

  /** Drain the fixed due snapshot in small pages. A busy owner cannot block the next page. */
  async expire(signal?: AbortSignal) {
    if (signal?.aborted) return 0;
    const { rows } = await this.pool.query<{ cutoff: string }>(
      'SELECT statement_timestamp()::text AS cutoff',
    );
    const cutoff = rows[0]!.cutoff;
    let cursor: { expires_at: string; id: string } | undefined;
    let count = 0;
    while (!signal?.aborted) {
      const page = await this.pool.query<{ id: string; owner_id: string; expires_at: string }>(
        `SELECT id,owner_id,expires_at::text FROM mio_recycle_batches b
        WHERE state='open' AND b.expires_at<=$1::timestamptz
          AND ($2::timestamptz IS NULL OR (b.expires_at,id)>($2::timestamptz,$3::uuid))
        ORDER BY b.expires_at,id LIMIT $4`,
        [cutoff, cursor?.expires_at ?? null, cursor?.id ?? null, expiryBatchSize],
      );
      const owners = new Map<string, string[]>();
      for (const row of page.rows) {
        const ids = owners.get(row.owner_id) ?? [];
        ids.push(row.id);
        owners.set(row.owner_id, ids);
      }
      for (const [owner, ids] of owners) {
        if (signal?.aborted) return count;
        try {
          const result = await libraryWrite(
            this.pool,
            owner,
            (client) => purgeBatches(client, owner, ids, true),
            true,
          );
          count += result.purgedBatchCount;
        } catch {
          log.warn('RECYCLE_EXPIRY_OWNER_DEFERRED');
        }
      }
      if (page.rows.length < expiryBatchSize) break;
      cursor = page.rows.at(-1)!;
      await yieldToRequests();
    }
    return count;
  }
}

async function lockRecycleBatches(client: PoolClient, ownerId: string, ids: readonly string[]) {
  const { rows } = await client.query<RecycleBatch>(
    `WITH locked AS MATERIALIZED (
      SELECT id,root_kind,root_id,state,expires_at FROM mio_recycle_batches
      WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE
    ) SELECT *,expires_at<=clock_timestamp() AS expired FROM locked`,
    [ownerId, ids],
  );
  if (rows.length !== ids.length)
    throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'RECYCLE_BATCH_NOT_FOUND');
  if (rows.some((batch) => batch.state !== 'open'))
    throw new AssetLibraryError(HTTP_STATUS.CONFLICT, 'RECYCLE_BATCH_NOT_OPEN');
  return rows;
}

async function purgeBatches(
  client: PoolClient,
  ownerId: string,
  ids: readonly string[] | null,
  dueOnly = false,
) {
  // This one statement freezes the open set, including when the caller is emptying the entire bin.
  const { rows } = await client.query<{ count: number }>(
    `WITH purged AS (
      UPDATE mio_recycle_batches SET state='purged'
      WHERE owner_id=$1 AND state='open' AND ($2::uuid[] IS NULL OR id=ANY($2::uuid[]))
        AND (NOT $3::boolean OR expires_at<=statement_timestamp()) RETURNING id
    ), histories AS (
      UPDATE mio_asset_history SET state='purged',asset_id=NULL
      WHERE owner_id=$1 AND state='recycled' AND recycle_batch_id IN(SELECT id FROM purged) RETURNING id
    ), folders AS (
      UPDATE mio_personal_folders SET state='purged',revision=revision+1
      WHERE owner_id=$1 AND state='recycled' AND recycle_batch_id IN(SELECT id FROM purged)
    ), items AS (
      UPDATE mio_personal_items SET state='purged',revision=revision+1
      WHERE owner_id=$1 AND state='recycled' AND recycle_batch_id IN(SELECT id FROM purged)
    ), members AS (
      DELETE FROM mio_recycle_members WHERE owner_id=$1 AND batch_id IN(SELECT id FROM purged)
    ), holds AS (
      DELETE FROM mio_asset_holders WHERE owner_id=$1 AND (
        (holder_type='recycle_batch' AND holder_id IN(SELECT id::text FROM purged))
        OR (holder_type='history_input' AND holder_id IN(SELECT id::text FROM histories))
      )
    ) SELECT count(*)::integer AS count FROM purged`,
    [ownerId, ids, dueOnly],
  );
  return { purgedBatchCount: rows[0]!.count };
}

async function restoreBatches(
  client: PoolClient,
  ownerId: string,
  batches: readonly RecycleBatch[],
  ids: readonly string[],
) {
  const { rows } = await client.query<FrozenMember>(
    `SELECT batch_id,member_kind,member_id,asset_id,original_snapshot FROM mio_recycle_members
      WHERE owner_id=$1 AND batch_id=ANY($2::uuid[])`,
    [ownerId, ids],
  );
  const members = new Map<string, FrozenMember[]>();
  for (const row of rows) {
    const entries = members.get(row.batch_id) ?? [];
    entries.push(row);
    members.set(row.batch_id, entries);
  }
  const roots = batches.map((batch) => {
    const entries = members.get(batch.id)!;
    const root = entries.find(
      (member) => member.member_kind === batch.root_kind && member.member_id === batch.root_id,
    )!;
    return { batch, root, entries };
  });
  await replaceAssetHolders(
    client,
    ownerId,
    rows.flatMap((row) =>
      row.asset_id === null
        ? []
        : [
            {
              type: row.member_kind === 'history' ? 'history' : 'personal_item',
              id: row.member_id,
              assetIds: [row.asset_id],
            },
          ],
    ),
    undefined,
    { source: 'recycle_batch' },
  );
  const folderBatches = new Map(
    rows.filter((row) => row.member_kind === 'folder').map((row) => [row.member_id, row.batch_id]),
  );
  const byBatch = new Map(roots.map((entry) => [entry.batch.id, entry]));
  const ordered: typeof roots = [];
  const visited = new Set<string>();
  const pending = new Set<string>();
  function visit(id: string): void {
    if (visited.has(id)) return;
    if (pending.has(id)) throw new Error('RECYCLE_MEMBER_DEPENDENCY_CYCLE');
    const entry = byBatch.get(id)!;
    const { root } = entry;
    pending.add(id);
    const parent =
      root.member_kind === 'folder'
        ? root.original_snapshot.parent_id
        : root.member_kind === 'library_item'
          ? root.original_snapshot.folder_id
          : null;
    const prior = parent === null ? undefined : folderBatches.get(parent);
    if (prior !== undefined) visit(prior);
    pending.delete(id);
    visited.add(id);
    ordered.push(entry);
  }
  for (const id of ids) visit(id);

  const restored = await restorePersonalPositions(
    client,
    ownerId,
    ordered.flatMap(({ batch, root, entries }) =>
      root.member_kind === 'history'
        ? []
        : [
            {
              batchId: batch.id,
              root: root.original_snapshot,
              folders: entries.flatMap((entry) =>
                entry.member_kind === 'folder' ? [entry.original_snapshot] : [],
              ),
            },
          ],
    ),
  );
  const historyBatches = roots.flatMap(({ batch, root }) => {
    if (root.member_kind !== 'history') return [];
    restored.set(batch.id, {
      actualParentId: null,
      actualPath: [],
      actualName: root.original_snapshot.displayName,
      renamed: false,
      fallbackToRoot: false,
    });
    return [{ batch_id: batch.id, member_id: root.member_id }];
  });
  if (historyBatches.length > 0)
    await client.query(
      `UPDATE mio_asset_history h SET state='active',recycle_batch_id=NULL
        FROM jsonb_to_recordset($2::jsonb) r(batch_id uuid,member_id uuid)
        WHERE h.owner_id=$1 AND h.id=r.member_id AND h.recycle_batch_id=r.batch_id AND h.state='recycled'`,
      [ownerId, JSON.stringify(historyBatches)],
    );

  await client.query(
    `UPDATE mio_recycle_batches SET state='restored' WHERE owner_id=$1 AND id=ANY($2::uuid[])`,
    [ownerId, ids],
  );
  await client.query(
    `DELETE FROM mio_recycle_members WHERE owner_id=$1 AND batch_id=ANY($2::uuid[])`,
    [ownerId, ids],
  );
  await client.query(
    `DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='recycle_batch' AND holder_id=ANY($2::text[])`,
    [ownerId, ids],
  );
  return {
    items: ids.map((id) => ({
      recycleBatchId: id,
      kind: byBatch.get(id)!.batch.root_kind,
      ...restored.get(id)!,
    })),
  };
}
