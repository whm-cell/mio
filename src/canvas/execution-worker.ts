import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import { monotonicMs } from '@mio/foundation/time';
import type { GenerationService } from '../generations/image/service.ts';
import { remoteImageOperations } from './execution-contracts.ts';
import type { CanvasOperation, ExecutionRow } from './execution-contracts.ts';
import {
  claimExecution,
  deferExecution,
  readImageRecovery,
  settleExecution,
  wakeCanvasExecutionsByDownstream,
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
    errorMessage: status === 'failed' ? job.errorMessage : null,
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
    const route =
      'routeTarget' in request
        ? request.routeTarget.kind === 'model'
          ? request.routeTarget.modelRef
          : request.routeTarget
        : request.modelRef;
    // The matching native admission checks the original hash even when its reply was lost.
    if (request.history === undefined) {
      if (typeof route !== 'string') throw new Error('CANVAS_IMAGE_OPERATION_INVALID');
      job = await image.createImage(actor, row.id, route, parameters, { signal });
    } else
      job = await image.createBusinessImage(actor, row.id, route, parameters, request.history, {
        signal,
      });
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
  const active = new Set<Promise<void>>();
  const leased = new Set<ExecutionRow>();
  const wokenDownstreamIds = new Set<string>();
  let claiming: Promise<void> | undefined;
  let wakeRequested = false;
  let claimRetryAt = 0;
  let downstreamWakeSequence = 0;

  const wakeJob = async (id: string) => {
    if (stop.signal.aborted || operations.length === 0) return;
    if ([...leased].some((row) => row.downstream_id === id)) wokenDownstreamIds.add(id);
    if (await wakeCanvasExecutionsByDownstream(store, operations, id)) wake();
  };

  const reconcile = async (row: ExecutionRow) => {
    const id = row.downstream_id;
    const wakeAtClaim = downstreamWakeSequence;
    leased.add(row);
    try {
      stop.signal.throwIfAborted();
      const outcome = await run(row, stop.signal);
      if (
        row.recovery_checkpoint === null &&
        row.status === 'running' &&
        id !== null &&
        outcome.status === 'running' &&
        outcome.downstreamId === id &&
        outcome.outputs.length === 0 &&
        outcome.canRecover === row.can_recover &&
        outcome.errorCode === row.error_code &&
        (outcome.errorMessage ?? null) === row.error_message &&
        (outcome.recoveryUntil?.getTime() ?? null) === (row.recovery_until?.getTime() ?? null)
      ) {
        await deferExecution(store, row, wokenDownstreamIds.delete(id) ? 0 : 1);
      } else {
        await settleExecution(store, row, outcome);
        // A completion can commit before the initial downstream ID is visible to its wake SQL.
        if (
          id === null &&
          outcome.status === 'running' &&
          outcome.downstreamId !== null &&
          downstreamWakeSequence !== wakeAtClaim
        )
          await wakeJob(outcome.downstreamId).catch(() => {});
      }
    } catch (error) {
      if (stop.signal.aborted) {
        await deferExecution(store, row, 0);
      } else if (
        error instanceof HttpError &&
        error.status >= HTTP_STATUS.BAD_REQUEST &&
        error.status < HTTP_STATUS.TOO_MANY_REQUESTS
      ) {
        await settleExecution(store, row, {
          status: 'failed',
          downstreamId: id,
          outputs: [],
          errorCode: error.code,
          errorMessage: error.publicMessage ?? null,
          canRecover: false,
          recoveryUntil: null,
        });
      } else {
        log.warn('CANVAS_EXECUTION_RECONCILIATION_PENDING');
        await deferExecution(store, row, 5);
      }
    } finally {
      leased.delete(row);
      // A wake received during the final write can be overwritten by that write's run_after.
      if (id !== null && wokenDownstreamIds.delete(id)) await wakeJob(id).catch(() => {});
    }
  };

  const claim = () => {
    if (
      !wakeRequested ||
      operations.length === 0 ||
      stop.signal.aborted ||
      claiming ||
      active.size >= 2 ||
      monotonicMs() < claimRetryAt
    )
      return;
    wakeRequested = false;
    claiming = claimExecution(store, operations)
      .then((row) => {
        if (!row) return;
        wakeRequested = true;
        const work = reconcile(row)
          .catch(() => log.error('CANVAS_EXECUTION_WORKER_UNAVAILABLE'))
          .finally(() => {
            active.delete(work);
            wake();
          });
        active.add(work);
      })
      .catch(() => {
        claimRetryAt = monotonicMs() + 1000;
        log.error('CANVAS_EXECUTION_WORKER_UNAVAILABLE');
      })
      .finally(() => {
        claiming = undefined;
        claim();
      });
  };
  function wake() {
    wakeRequested = true;
    claim();
  }

  const timer = setInterval(wake, 1000);
  timer.unref();
  wake();
  return {
    wake,
    wakeDownstream(id: string) {
      downstreamWakeSequence++;
      return wakeJob(id);
    },
    async close() {
      stop.abort();
      clearInterval(timer);
      await claiming;
      await Promise.allSettled([...active]);
    },
  };
}
