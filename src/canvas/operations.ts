import type { Pool, PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { grantedSourceOwners, lockCanvasOwners } from './granted-assets.ts';
import { importSharedCanvas } from './share-import.ts';
import type { ShareImport } from './share-import.ts';
import { transaction } from '../generations/transaction.ts';
import { CanvasError } from './contracts.ts';
import { copyOwnCanvas } from './copy-store.ts';
import type { CopyContents, OwnCopy } from './copy-store.ts';

const log = createLogger('app', 'canvas-operations');
type OperationInput = OwnCopy | ShareImport;
type OperationStatus = 'queued' | 'succeeded' | 'failed';
interface StoredOperation {
  readonly id: string;
  readonly owner_id: string;
  readonly input: OperationInput;
}

export async function queueOperation(client: PoolClient, owner: string, input: OperationInput) {
  const operationId = createId();
  await client.query(
    'INSERT INTO mio_canvas_operations(id,owner_id,input) VALUES($1,$2,$3::jsonb)',
    [operationId, owner, JSON.stringify(input)],
  );
  return { operationId };
}

export async function readOperation(pool: Pool, owner: string, id: string) {
  const { rows } = await pool.query<{
    kind: OperationInput['kind'];
    status: OperationStatus;
    result: CopyContents | null;
    error_code: string | null;
  }>(
    `SELECT op.input->>'kind' AS kind,op.status,op.result,op.error_code
    FROM mio_canvas_operations op WHERE op.owner_id=$1 AND op.id=$2
      AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts a WHERE a.user_id=op.owner_id)`,
    [owner, id],
  );
  const row = rows[0];
  if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'OPERATION_NOT_FOUND');
  return {
    operationId: id,
    kind: row.kind,
    status: row.status,
    result: row.result,
    errorCode: row.error_code,
  };
}

async function applyOperation(pool: Pool, job: StoredOperation, materialsInstalled: boolean) {
  await transaction(pool, async (client) => {
    const { input } = job;
    const sourceOwners =
      input.kind === 'shareImport'
        ? [input.sourceOwnerId]
        : await grantedSourceOwners(
            client,
            job.owner_id,
            input.kind === 'canvasCopy' ? input.sourceId : undefined,
            input.kind === 'projectCopy' ? input.sourceId : undefined,
          );
    await lockCanvasOwners(client, job.owner_id, sourceOwners);
    const locked = await client.query(
      `SELECT 1 FROM mio_canvas_operations op WHERE op.id=$1 AND op.status='queued'
        AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts a WHERE a.user_id=op.owner_id)
        FOR UPDATE`,
      [job.id],
    );
    if (!locked.rowCount) return;
    // Results and operation settlement share the transaction. A known rejection rolls back only the copy.
    await client.query('SAVEPOINT canvas_operation');
    try {
      const result =
        input.kind === 'shareImport'
          ? await importSharedCanvas(client, job.owner_id, input)
          : await copyOwnCanvas(client, job.owner_id, input, materialsInstalled);
      await client.query(
        "UPDATE mio_canvas_operations SET status='succeeded',result=$2::jsonb WHERE id=$1",
        [job.id, JSON.stringify(result)],
      );
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT canvas_operation');
      const code = error instanceof CanvasError ? error.code : 'CANVAS_OPERATION_FAILED';
      if (!(error instanceof CanvasError)) log.error(code, { jobId: job.id });
      await client.query(
        "UPDATE mio_canvas_operations SET status='failed',error_code=$2 WHERE id=$1",
        [job.id, code],
      );
    }
  });
}

export function startCanvasOperations(pool: Pool, materialsInstalled: boolean) {
  let retired = false;
  let active: Promise<void> | undefined;
  function wake() {
    if (active || retired) return;
    active = (async () => {
      for (let index = 0; index < 10 && !retired; index++) {
        const { rows } = await pool.query<StoredOperation>(
          `SELECT op.id,op.owner_id,op.input FROM mio_canvas_operations op
          WHERE op.status='queued' AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts a WHERE a.user_id=op.owner_id)
          ORDER BY op.created_at,op.id LIMIT 1`,
        );
        const job = rows[0];
        if (!job || retired) return;
        await applyOperation(pool, job, materialsInstalled);
      }
    })()
      .catch(() => log.error('CANVAS_OPERATION_POLL_FAILED'))
      .finally(() => {
        active = undefined;
      });
  }
  const timer = setInterval(wake, 1000);
  timer.unref();
  wake();
  return {
    wake,
    async close() {
      retired = true;
      clearInterval(timer);
      await active;
    },
  };
}
