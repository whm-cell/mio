import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import type { GenerationService } from '../generations/image/service.ts';
import { remoteImageOperations } from './execution-contracts.ts';
import type { ExecutionRow } from './execution-contracts.ts';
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

export type CanvasImages = Pick<GenerationService, 'createImage' | 'getImage' | 'recoverImage'>;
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
  if (!('modelRef' in request)) throw new Error('CANVAS_IMAGE_OPERATION_INVALID');
  const actor = { userId: row.owner_id, sessionId: 'canvas-execution' };
  // The canvas execution ID is the downstream admission key, including after a lost reply.
  const job =
    row.downstream_id === null
      ? await image.createImage(
          actor,
          row.id,
          request.modelRef,
          {
            ...request.parameters,
            prompt: visibleImagePrompt(request),
          },
          { signal },
        )
      : await image.getImage(actor, row.downstream_id);
  const check = (view: ImageJob) =>
    ['materialization_failed', 'failed', 'unknown'].includes(view.status)
      ? readImageRecovery(store.pool, row.owner_id, view.jobId)
      : Promise.resolve({ canRecover: false, recoveryUntil: null, checkpoint: null });
  const recovery = await check(job);
  const intended = row.recovery_checkpoint;
  const actual = recovery.checkpoint;
  if (
    !intended ||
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

/** The worker owns only durable admission and projection. The image executor owns outbound delivery. */
export function startCanvasExecutions(store: CanvasStore, image: CanvasImages) {
  const stop = new AbortController();
  let working: Promise<void> | undefined;
  const wake = () => {
    if (stop.signal.aborted || working) return;
    working = (async () => {
      for (let count = 0; count < 10 && !stop.signal.aborted; count++) {
        const row = await claimExecution(store, remoteImageOperations);
        if (!row) return;
        try {
          stop.signal.throwIfAborted();
          await settleExecution(store, row, await imageExecution(store, image, row, stop.signal));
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
