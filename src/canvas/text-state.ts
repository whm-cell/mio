import type { PoolClient } from 'pg';
import { lockAssetOwner } from '../asset-library/references.ts';
import { transaction } from '../generations/transaction.ts';
import type { ModelObservation } from '../providers/contracts.ts';
import type { ExecutionRow } from './execution-contracts.ts';
import type { CanvasStore } from './store.ts';

/** The mark is a one-way boundary: a later lease holder may reconcile, never send it twice. */
export async function beginTextExecution(store: CanvasStore, row: ExecutionRow): Promise<boolean> {
  const result = await store.pool.query(
    `UPDATE mio_canvas_executions e SET status='running',updated_at=now()
      WHERE id=$1 AND owner_id=$2 AND lease_id=$3 AND status='queued' AND NOT cancel_requested
        AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=e.owner_id)`,
    [row.id, row.owner_id, row.lease_id],
  );
  return Boolean(result.rowCount);
}

/**
 * Linearize handoff with a committed cancellation. Hold the row only through immediate local
 * runtime admission; observe and await the model after that transaction releases the locks.
 */
export async function dispatchTextIfCurrent<T>(
  store: CanvasStore,
  row: ExecutionRow,
  launch: () => Promise<T> | undefined,
): Promise<{ cancelled: boolean; result?: Promise<T> }> {
  let result: Promise<T> | undefined;
  try {
    return await transaction(store.pool, async (client) => {
      await lockAssetOwner(client, row.owner_id);
      const live = (
        await client.query<{ cancel_requested: boolean; text_abort_cause: string | null }>(
          `SELECT cancel_requested,text_abort_cause FROM mio_canvas_executions
          WHERE owner_id=$1 AND id=$2 AND lease_id=$3 AND status='running'
            AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=$1) FOR UPDATE`,
          [row.owner_id, row.id, row.lease_id],
        )
      ).rows[0];
      if (!live || live.text_abort_cause === 'shutdown') return { cancelled: false };
      if (live.cancel_requested) return { cancelled: true };
      result = launch();
      // If the gate connection fails after handoff, the model Promise remains authoritative.
      if (result) void result.catch(() => undefined);
      return result ? { cancelled: false, result } : { cancelled: false };
    });
  } catch (error) {
    if (!result) throw error;
    return { cancelled: false, result };
  }
}

export async function recordTextObservation(
  store: CanvasStore,
  row: ExecutionRow,
  observation: ModelObservation,
) {
  const result = await store.pool.query(
    `UPDATE mio_canvas_executions e SET model_observation=$4::jsonb
      WHERE id=$1 AND owner_id=$2 AND lease_id=$3 AND status='running'`,
    [row.id, row.owner_id, row.lease_id, JSON.stringify(observation)],
  );
  if (!result.rowCount) throw new Error('CANVAS_TEXT_LEASE_LOST');
}

/** Queued cancellations complete immediately. Running tasks stop through the native AbortSignal. */
export async function requestTextCancellation(
  client: PoolClient,
  owner: string,
  canvasId: string,
  target: { executionId: string } | { nodeIds: readonly string[] },
) {
  const exact = 'executionId' in target;
  const where = exact ? 'id=$3' : 'node_id=ANY($3::text[])';
  const result = await client.query<
    Pick<ExecutionRow, 'id' | 'status' | 'cancel_requested' | 'text_abort_cause' | 'updated_at'>
  >(
    `UPDATE mio_canvas_executions SET cancel_requested=true,text_abort_cause='user',
      status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END,
      lease_id=CASE WHEN status='queued' THEN NULL ELSE lease_id END,
      lease_until=CASE WHEN status='queued' THEN NULL ELSE lease_until END,updated_at=now()
      WHERE owner_id=$1 AND canvas_id=$2 AND ${where}
        AND operation='text.generate' AND status IN ('queued','running') AND NOT cancel_requested
        AND text_abort_cause IS NULL AND (model_observation->>'finish') IS DISTINCT FROM 'stop'
      RETURNING id,status,cancel_requested,text_abort_cause,updated_at`,
    [owner, canvasId, exact ? target.executionId : target.nodeIds],
  );
  return result.rows;
}

export async function readTextControls(store: CanvasStore, rows: readonly ExecutionRow[]) {
  if (rows.length === 0) return new Map<string, { active: boolean; cancel: boolean }>();
  const ids = rows.map((row) => row.id);
  const leases = rows.map((row) => row.lease_id);
  await store.pool.query(
    `UPDATE mio_canvas_executions e SET lease_until=now()+interval '5 minutes'
      FROM unnest($1::uuid[],$2::uuid[]) a(id,lease_id)
      WHERE e.id=a.id AND e.lease_id=a.lease_id AND e.lease_until<now()+interval '1 minute'
        AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=e.owner_id)`,
    [ids, leases],
  );
  const { rows: controls } = await store.pool.query<{
    id: string;
    active: boolean;
    cancel: boolean;
  }>(
    `SELECT e.id,(e.lease_id=a.lease_id AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=e.owner_id)) IS TRUE AS active,
      e.cancel_requested AS cancel FROM mio_canvas_executions e
      JOIN unnest($1::uuid[],$2::uuid[]) a(id,lease_id) ON a.id=e.id`,
    [ids, leases],
  );
  return new Map(controls.map(({ id, active, cancel }) => [id, { active, cancel }]));
}

/** First durable abort intent wins, even when the process stops before its next control poll. */
export async function markTextShutdown(store: CanvasStore, rows: readonly ExecutionRow[]) {
  if (rows.length === 0) return new Set<string>();
  const ids = rows.map((row) => row.id);
  const leases = rows.map((row) => row.lease_id);
  const updated = await store.pool.query<{ id: string; text_abort_cause: 'user' | 'shutdown' }>(
    `UPDATE mio_canvas_executions e SET text_abort_cause=COALESCE(e.text_abort_cause,'shutdown')
      FROM unnest($1::uuid[],$2::uuid[]) a(id,lease_id)
      WHERE e.id=a.id AND e.lease_id=a.lease_id AND e.status='running'
        AND (e.model_observation->>'finish') IS DISTINCT FROM 'stop'
        AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=e.owner_id)
      RETURNING e.id,e.text_abort_cause`,
    [ids, leases],
  );
  return new Set(updated.rows.flatMap((row) => (row.text_abort_cause === 'user' ? [row.id] : [])));
}
