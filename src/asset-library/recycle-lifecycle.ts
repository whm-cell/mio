import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { createId, isUuidV4 } from '@mio/foundation/identifiers';
import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import { RecycleError } from './recycle-contracts.ts';
import {
  finalizeRecycleBatches,
  recycleTransaction,
  validateRecycleRequest,
} from './recycle-finalize.ts';
import { checkRecycleLifecycleSchema } from './recycle-lifecycle-schema.ts';

const log = createLogger('app', 'recycle-lifecycle');
const disabled = () => {
  throw new RecycleError(HTTP_STATUS.CONFLICT, 'RECYCLE_DISABLED');
};
const errorCode = (error: unknown) =>
  error instanceof RecycleError ? error.code : 'RECYCLE_RETRY_REQUIRED';

async function operationView(client: Pick<PoolClient, 'query'>, owner: string, id: string) {
  if (!isUuidV4(id)) throw new RecycleError(HTTP_STATUS.NOT_FOUND, 'OPERATION_NOT_FOUND');
  const row = (
    await client.query<{
      id: string;
      state: string;
      created_at: Date;
      completed_at: Date | null;
      total: number;
      processed: number;
      failed: number;
    }>(
      `SELECT o.id,o.state,o.created_at,o.completed_at,count(b.batch_id)::integer AS total,
    count(b.processed_at)::integer AS processed,
    count(*) FILTER(WHERE b.error_code IS NOT NULL AND b.processed_at IS NULL)::integer AS failed
    FROM mio_recycle_operations o LEFT JOIN mio_recycle_operation_batches b ON b.operation_id=o.id
    WHERE o.owner_id=$1 AND o.id=$2 GROUP BY o.id`,
      [owner, id],
    )
  ).rows[0];
  if (!row) throw new RecycleError(HTTP_STATUS.NOT_FOUND, 'OPERATION_NOT_FOUND');
  const failures = (
    await client.query<{ batchId: string; code: string }>(
      `SELECT batch_id AS "batchId",error_code AS code FROM mio_recycle_operation_batches
     WHERE operation_id=$1 AND owner_id=$2 AND processed_at IS NULL AND error_code IS NOT NULL ORDER BY batch_id LIMIT 20`,
      [id, owner],
    )
  ).rows;
  return {
    operationId: row.id,
    kind: 'recycle-empty' as const,
    state: row.state,
    totalCount: row.total,
    processedCount: row.processed,
    failedCount: row.failed,
    physicalDeletion: false as const,
    createdAt: row.created_at.toISOString(),
    completedAt: row.completed_at?.toISOString() ?? null,
    errorCode: row.failed ? 'RECYCLE_RETRY_REQUIRED' : null,
    failures,
  };
}

/** Durable DB work: each frozen batch and its progress commit together; process death rolls both back. */
export async function createRecycleLifecycle(
  databaseURL: string,
  personal: boolean,
  enabled = false,
) {
  const pool = new Pool({ connectionString: databaseURL, max: 3, connectionTimeoutMillis: 5000 });
  pool.on('error', () => log.error('RECYCLE_DATABASE_CONNECTION_ERROR'));
  try {
    if (enabled) await checkRecycleLifecycleSchema(pool, personal);
  } catch (error) {
    await pool.end();
    throw error;
  }
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  const batchTables = [
    'mio_library_recycle_batches',
    ...(personal ? ['mio_personal_recycle_batches'] : []),
  ];
  async function processEmpty(owner: string, operationId: string, batchId: string) {
    try {
      await recycleTransaction(pool, owner, async (client) => {
        const pending = await client.query(
          `SELECT batch_id FROM mio_recycle_operation_batches
          WHERE owner_id=$1 AND operation_id=$2 AND batch_id=$3 AND processed_at IS NULL
          AND (retry_at IS NULL OR retry_at<=clock_timestamp()) FOR UPDATE`,
          [owner, operationId, batchId],
        );
        if (!pending.rowCount) return;
        await finalizeRecycleBatches(client, owner, [batchId], 'emptying', 'purged');
        await client.query(
          `UPDATE mio_recycle_operation_batches SET processed_at=clock_timestamp(),error_code=NULL,retry_at=NULL
          WHERE owner_id=$1 AND operation_id=$2 AND batch_id=$3`,
          [owner, operationId, batchId],
        );
        await client.query(
          `UPDATE mio_recycle_operations SET state=CASE WHEN EXISTS(
          SELECT 1 FROM mio_recycle_operation_batches WHERE operation_id=$2 AND processed_at IS NULL) THEN 'processing' ELSE 'succeeded' END,
          completed_at=CASE WHEN NOT EXISTS(SELECT 1 FROM mio_recycle_operation_batches WHERE operation_id=$2 AND processed_at IS NULL)
            THEN clock_timestamp() ELSE NULL END WHERE owner_id=$1 AND id=$2`,
          [owner, operationId],
        );
      });
    } catch (error) {
      await recycleTransaction(pool, owner, async (client) => {
        await client.query(
          `UPDATE mio_recycle_operation_batches SET error_code=$4,retry_at=clock_timestamp()+interval '5 minutes'
          WHERE owner_id=$1 AND operation_id=$2 AND batch_id=$3 AND processed_at IS NULL`,
          [owner, operationId, batchId, errorCode(error)],
        );
        await client.query(
          "UPDATE mio_recycle_operations SET state='processing' WHERE owner_id=$1 AND id=$2 AND state<>'succeeded'",
          [owner, operationId],
        );
      });
    }
  }
  async function sweep(limit = 20) {
    if (!enabled) return;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new Error('RECYCLE_SWEEP_LIMIT_INVALID');
    const pending = (
      await pool.query<{ owner_id: string; operation_id: string; batch_id: string }>(
        `SELECT b.owner_id,b.operation_id,b.batch_id FROM mio_recycle_operation_batches b JOIN mio_recycle_operations o ON o.id=b.operation_id
       WHERE b.processed_at IS NULL AND (b.retry_at IS NULL OR b.retry_at<=clock_timestamp())
       ORDER BY o.created_at,o.id,b.batch_id LIMIT $1`,
        [limit],
      )
    ).rows;
    for (const row of pending) await processEmpty(row.owner_id, row.operation_id, row.batch_id);
    const due = (
      await pool.query<{ owner_id: string; id: string; kind: string }>(
        `SELECT * FROM (
      SELECT owner_id,id,'history'::text AS kind,expires_at FROM mio_library_recycle_batches
      WHERE state='open' AND expires_at<=clock_timestamp() AND (finalize_retry_at IS NULL OR finalize_retry_at<=clock_timestamp())
      ${personal ? "UNION ALL SELECT owner_id,id,kind,expires_at FROM mio_personal_recycle_batches WHERE state='open' AND expires_at<=clock_timestamp() AND (finalize_retry_at IS NULL OR finalize_retry_at<=clock_timestamp())" : ''}
      ) due ORDER BY expires_at,id LIMIT $1`,
        [limit],
      )
    ).rows;
    for (const row of due) {
      try {
        await recycleTransaction(pool, row.owner_id, async (client) => {
          const table = row.kind === 'history' ? batchTables[0]! : batchTables[1]!;
          const current = await client.query(
            `SELECT id FROM ${table} WHERE owner_id=$1 AND id=$2 AND state='open' AND expires_at<=clock_timestamp()`,
            [row.owner_id, row.id],
          );
          if (current.rowCount)
            await finalizeRecycleBatches(client, row.owner_id, [row.id], 'open', 'expired');
        });
      } catch (error) {
        const table = row.kind === 'history' ? batchTables[0]! : batchTables[1]!;
        await pool.query(
          `UPDATE ${table} SET finalize_retry_at=clock_timestamp()+interval '1 hour',finalize_error=$3
          WHERE owner_id=$1 AND id=$2 AND state='open'`,
          [row.owner_id, row.id, errorCode(error)],
        );
      }
    }
  }
  return {
    enabled,
    purge: async (owner: string, requestId: string, ids: string[]) => {
      if (!enabled) disabled();
      if (!Array.isArray(ids)) throw new RecycleError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
      validateRecycleRequest(requestId, ids);
      const hash = sha256Utf8(JSON.stringify(ids));
      return recycleTransaction(pool, owner, async (client) => {
        const prior = (
          await client.query<{
            input_hash: string;
            response: {
              items: Awaited<ReturnType<typeof finalizeRecycleBatches>>;
              physicalDeletion: false;
            };
          }>(
            'SELECT input_hash,response FROM mio_recycle_purge_requests WHERE owner_id=$1 AND request_id=$2',
            [owner, requestId],
          )
        ).rows[0];
        if (prior) {
          if (prior.input_hash !== hash)
            throw new RecycleError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
          return prior.response;
        }
        const response = {
          items: await finalizeRecycleBatches(client, owner, ids, 'open', 'purged'),
          physicalDeletion: false as const,
        };
        await client.query(
          'INSERT INTO mio_recycle_purge_requests(owner_id,request_id,input_hash,response) VALUES($1,$2,$3,$4::jsonb)',
          [owner, requestId, hash, JSON.stringify(response)],
        );
        return response;
      });
    },
    empty: async (owner: string, requestId: string) => {
      if (!enabled) disabled();
      validateRecycleRequest(requestId);
      return recycleTransaction(pool, owner, async (client) => {
        const prior = (
          await client.query<{ id: string }>(
            'SELECT id FROM mio_recycle_operations WHERE owner_id=$1 AND request_id=$2',
            [owner, requestId],
          )
        ).rows[0];
        if (prior) return operationView(client, owner, prior.id);
        const id = createId();
        await client.query(
          'INSERT INTO mio_recycle_operations(id,owner_id,request_id) VALUES($1,$2,$3)',
          [id, owner, requestId],
        );
        // This transaction, serialized with deletion/restore/purge, defines the exact frozen scope.
        for (const table of batchTables) {
          await client.query(
            `WITH frozen AS (UPDATE ${table} SET state='emptying' WHERE owner_id=$1 AND state='open'
            RETURNING id,${table === batchTables[0] ? "'history'::text AS kind" : 'kind'})
            INSERT INTO mio_recycle_operation_batches(operation_id,owner_id,batch_id,kind) SELECT $2,$1,id,kind FROM frozen`,
            [owner, id],
          );
        }
        await client.query(
          `UPDATE mio_recycle_operations SET state='succeeded',completed_at=clock_timestamp()
          WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM mio_recycle_operation_batches WHERE operation_id=$1)`,
          [id],
        );
        return operationView(client, owner, id);
      });
    },
    operation: async (owner: string, id: string) => {
      if (!enabled) disabled();
      // A status read never advances a job. Both reads use one snapshot.
      const client = await pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const result = await operationView(client, owner, id);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    sweep,
    start: () => {
      if (!enabled || timer || closed) return;
      const tick = () => {
        if (running || closed) return;
        running = sweep()
          .catch(() => {
            log.error('RECYCLE_SWEEP_FAILED');
          })
          .finally(() => {
            running = undefined;
          });
      };
      timer = setInterval(tick, 10000);
      timer.unref();
      tick();
    },
    close: () =>
      (closing ??= (async () => {
        closed = true;
        clearInterval(timer);
        await running;
        await pool.end();
      })()),
  };
}
