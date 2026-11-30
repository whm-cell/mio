import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import type { GenerationService } from '../generations/image/service.ts';
import { remoteImageOperations } from './execution-contracts.ts';
import type { CanvasOperation, ExecutionRow } from './execution-contracts.ts';
import {
  claimExecution,
  deferExecution,
  readImageRecovery,
  settleExecution,
} from './execution-store.ts';
import type { ExecutionOutcome } from './execution-store.ts';
import { visibleImagePrompt } from './prepare-execution.ts';
import type { CanvasStore } from './store.ts';

const log = createLogger('app', 'canvas-executions');

export type CanvasImages = Pick<
  GenerationService,
  'createImage' | 'createBusinessImage' | 'getImage' | 'recoverImage'
>;
type ImageJob = Awaited<ReturnType<CanvasImages['getImage']>>;

function imageOutcome(
  job: ImageJob,
  recovery: Pick<ExecutionOutcome, 'canRecover' | 'recoveryUntil'>,
): ExecutionOutcome {
  const readable = job.outputs.length > 0;
  const status =
    job.status === 'completed'
      ? 'succeeded'
      : job.status === 'partial'
        ? readable
          ? 'partial'
          : 'failed'
        : job.status === 'unknown'
          ? 'unknown'
          : job.status === 'failed' ||
              job.status === 'rejected' ||
              job.status === 'materialization_failed'
            ? readable
              ? 'partial'
              : 'failed'
            : 'running';
  return {
    status,
    downstreamId: job.jobId,
    outputs: job.outputs,
    errorCode: job.status === 'partial' && !readable ? 'IMAGE_NO_OUTPUTS' : job.errorCode,
    ...recovery,
  };
}

async function imageExecution(
  store: CanvasStore,
  image: CanvasImages,
  row: ExecutionRow,
  signal: AbortSignal,
): Promise<ExecutionOutcome> {
  const request = row.prepared;
  if (!('selectedSlots' in request)) throw new Error('CANVAS_IMAGE_OPERATION_INVALID');
  const actor = { userId: row.owner_id, sessionId: 'canvas-execution' };
  // The canvas execution ID is the downstream admission key, including after a lost reply.
  let job: ImageJob;
  if (row.downstream_id === null) {
    const parameters = {
      ...request.parameters,
      prompt: request.providerPrompt ?? visibleImagePrompt(request),
    };
    // The matching native admission checks the original hash even when its reply was lost.
    job =
      request.history === undefined
        ? await image.createImage(actor, row.id, request.modelRef, parameters, { signal })
        : await image.createBusinessImage(
            actor,
            row.id,
            request.modelRef,
            parameters,
            request.history,
            { signal },
          );
  } else job = await image.getImage(actor, row.downstream_id);
  const check = (view: ImageJob) =>
    ['materialization_failed', 'failed', 'unknown'].includes(view.status)
      ? readImageRecovery(store.pool, row.owner_id, view.jobId)
      : Promise.resolve({ canRecover: false, recoveryUntil: null, checkpoint: null });
  const recovery = await check(job);
  const intended = row.recovery_checkpoint;
  const actual = recovery.checkpoint;
  if (
    !intended ||
    !('sequence' in intended) ||
    !actual ||
    !recovery.canRecover ||
    intended.sequence !== actual.sequence ||
    intended.queryAttempt !== actual.queryAttempt
  )
    return imageOutcome(job, recovery);
  try {
    const recovered = await image.recoverImage(actor, job.jobId);
    return imageOutcome(recovered, await check(recovered));
  } catch (error) {
    if (error instanceof HttpError && error.status === HTTP_STATUS.CONFLICT) {
      const current = await image.getImage(actor, job.jobId);
      return imageOutcome(current, { canRecover: false, recoveryUntil: null });
    }
    throw error;
  }
}

export function startCanvasExecutions(store: CanvasStore, image: CanvasImages) {
  return startExecutionReconciler(store, remoteImageOperations, (row, signal) =>
    imageExecution(store, image, row, signal),
  );
}

/** Connect independently durable jobs to canvas leases. The producer owns outbound delivery. */
export function startExecutionReconciler(
  store: CanvasStore,
  operations: readonly CanvasOperation[],
  run: (row: ExecutionRow, signal: AbortSignal) => Promise<ExecutionOutcome>,
) {
  const stop = new AbortController();
  let working: Promise<void> | undefined;
  const wake = () => {
    if (operations.length === 0 || stop.signal.aborted || working) return;
    working = (async () => {
      for (let count = 0; count < 10 && !stop.signal.aborted; count++) {
        const row = await claimExecution(store, operations);
        if (!row) return;
        try {
          stop.signal.throwIfAborted();
          await settleExecution(store, row, await run(row, stop.signal));
        } catch (error) {
          if (stop.signal.aborted) {
            await deferExecution(store, row, 0);
            return;
          }
          if (
            error instanceof HttpError &&
            error.status >= HTTP_STATUS.BAD_REQUEST &&
            error.status < HTTP_STATUS.TOO_MANY_REQUESTS
          ) {
            await settleExecution(store, row, {
              status: 'failed',
              downstreamId: row.downstream_id,
              outputs: [],
              errorCode: error.code,
              canRecover: false,
              recoveryUntil: null,
            });
          } else {
            log.warn('CANVAS_EXECUTION_RECONCILIATION_PENDING');
            await deferExecution(store, row, 5);
          }
        }
      }
    })()
      .catch(() => log.error('CANVAS_EXECUTION_WORKER_UNAVAILABLE'))
      .finally(() => {
        working = undefined;
      });
  };
  const timer = setInterval(wake, 1000);
  timer.unref();
  wake();
  return {
    wake,
    async close() {
      stop.abort();
      clearInterval(timer);
      await working;
    },
  };
}
