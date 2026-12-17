import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import { effectiveOutputBudget } from '../prompts/budget.ts';
import { isProviderDispatchPolicyError, snapshotMaxTokens } from '../providers/contracts.ts';
import type {
  CanvasExecutionStatus,
  ExecutionOutput,
  ExecutionRow,
} from './execution-contracts.ts';
import { claimExecution, deferExecution, settleExecution } from './execution-store.ts';
import { isStorableText } from './document.ts';
import type { CanvasStore } from './store.ts';
import {
  CANVAS_TEXT_OUTPUT_BUDGET,
  textActor,
  textBindingFingerprint,
  textPrompt,
} from './text-prompt.ts';
import type { CanvasTextPorts } from './text-prompt.ts';
import {
  beginTextExecution,
  dispatchTextIfCurrent,
  markTextShutdown,
  readTextControls,
  recordTextObservation,
} from './text-state.ts';

const log = createLogger('app', 'canvas-text');
const MAX_ACTIVE_TEXT = 4;

interface ActiveText {
  readonly row: ExecutionRow;
  readonly control: AbortController;
  userCancelled: boolean;
  completion?: Promise<void>;
}

async function runText(
  store: CanvasStore,
  ports: CanvasTextPorts,
  task: ActiveText,
  stop: AbortSignal,
  closing: () => boolean,
) {
  const { row } = task;
  const signal = AbortSignal.any([task.control.signal, stop]);
  const finish = (
    status: CanvasExecutionStatus,
    errorCode: string | null,
    errorMessage: string | null,
    outputs: readonly ExecutionOutput[] = [],
  ) =>
    settleExecution(store, row, {
      status,
      errorCode,
      errorMessage,
      outputs,
      downstreamId: null,
      canRecover: false,
      recoveryUntil: null,
    });
  if (row.status === 'running') {
    const cancelled =
      row.text_abort_cause === 'user' && row.model_observation?.finish === 'aborted';
    return finish(
      cancelled ? 'cancelled' : 'unknown',
      cancelled ? null : 'CANVAS_TEXT_INTERRUPTED',
      null,
    );
  }
  const prepared = row.prepared;
  if (prepared.operation !== 'text.generate') throw new Error('CANVAS_TEXT_OPERATION_INVALID');
  let began = false;
  try {
    const snapshot = await ports.provider.resolveChat(textActor(row.owner_id), prepared.binding);
    if (closing()) return deferExecution(store, row, 0);
    task.control.signal.throwIfAborted();
    if (textBindingFingerprint(snapshot) !== prepared.bindingFingerprint)
      return finish('failed', 'CANVAS_TEXT_BINDING_CHANGED', null);
    const input = textPrompt(prepared);
    began = await beginTextExecution(store, row);
    if (!began) return;
    const dispatched = await dispatchTextIfCurrent(store, row, () => {
      if (signal.aborted || closing()) return undefined;
      return ports.runtime.executeTextPrompt({
        ownerId: row.owner_id,
        snapshot,
        signal,
        evidence: 'canvas:' + row.id,
        input,
        maxOutputTokens: effectiveOutputBudget(
          snapshotMaxTokens(snapshot),
          CANVAS_TEXT_OUTPUT_BUDGET,
        ),
        observe: (observation) => recordTextObservation(store, row, observation),
      });
    });
    if (!dispatched.result) {
      if (dispatched.cancelled || task.userCancelled) return finish('cancelled', null, null);
      return finish('unknown', 'CANVAS_TEXT_INTERRUPTED', null);
    }
    const result = await dispatched.result;
    if (result.status === 'succeeded') {
      return isStorableText(result.value)
        ? finish('succeeded', null, null, [{ index: 0, text: result.value }])
        : finish('failed', 'MODEL_OUTPUT_INVALID', null);
    }
    if (result.status === 'cancelled')
      return finish(
        task.userCancelled ? 'cancelled' : 'unknown',
        task.userCancelled ? null : 'CANVAS_TEXT_INTERRUPTED',
        null,
      );
    return finish(
      result.status,
      result.error,
      result.status === 'failed' ? (result.errorMessage ?? null) : null,
    );
  } catch (error) {
    if (task.userCancelled) return finish('cancelled', null, null);
    if (stop.aborted && !began) return deferExecution(store, row, 0);
    if (
      isProviderDispatchPolicyError(error) ||
      (!began && error instanceof HttpError && error.status < HTTP_STATUS.SERVICE_UNAVAILABLE)
    )
      return finish('failed', error.code, error.publicMessage ?? null);
    if (began) return finish('unknown', 'CANVAS_TEXT_INTERRUPTED', null);
    return finish('failed', 'CANVAS_TEXT_UNAVAILABLE', null);
  }
}

export function startCanvasTextExecutions(store: CanvasStore, ports: CanvasTextPorts) {
  const active = new Map<string, ActiveText>();
  const stop = new AbortController();
  let working: Promise<void> | undefined;
  let ending: Promise<void> | undefined;
  const wake = () => {
    if (ending || working) return;
    working = (async () => {
      const controls = await readTextControls(
        store,
        [...active.values()].map(({ row }) => row),
      );
      for (const [id, task] of active) {
        const control = controls.get(id);
        if (control?.cancel) {
          task.userCancelled = true;
          task.control.abort();
        } else if (!control?.active) {
          task.control.abort();
        }
      }
      while (!ending && active.size < MAX_ACTIVE_TEXT) {
        const row = await claimExecution(store, ['text.generate']);
        if (!row) return;
        if (ending) {
          await deferExecution(store, row, 0);
          return;
        }
        const task: ActiveText = { row, control: new AbortController(), userCancelled: false };
        active.set(row.id, task);
        task.completion = runText(store, ports, task, stop.signal, () => Boolean(ending))
          .catch(() => log.warn('CANVAS_TEXT_SETTLEMENT_PENDING'))
          .finally(() => {
            active.delete(row.id);
            wake();
          });
      }
    })()
      .catch(() => log.warn('CANVAS_TEXT_WORKER_UNAVAILABLE'))
      .finally(() => {
        working = undefined;
      });
  };
  const timer = setInterval(wake, 500);
  timer.unref();
  wake();
  return {
    wake,
    cancelLocal(id: string) {
      const task = active.get(id);
      if (task) {
        task.userCancelled = true;
        task.control.abort();
      }
    },
    close() {
      if (ending) return ending;
      clearInterval(timer);
      ending = (async () => {
        await working;
        const activeRows = [...active.values()];
        const cancelled = await markTextShutdown(
          store,
          activeRows.map(({ row }) => row),
        ).catch(() => {
          log.warn('CANVAS_TEXT_SHUTDOWN_PENDING');
          return new Set<string>();
        });
        for (const task of activeRows) if (cancelled.has(task.row.id)) task.userCancelled = true;
        stop.abort();
        await Promise.all(activeRows.map((task) => task.completion));
      })();
      return ending;
    },
  };
}
