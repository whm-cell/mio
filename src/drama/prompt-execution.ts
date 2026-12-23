import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger, summarizeModelValidationIssues } from '@mio/foundation/logging';
import type { ModelValidationIssue } from '@mio/foundation/logging';
import type { PromptResult, PromptRuntime } from '../prompts/runner.ts';
import type { StructuredPromptSpec } from '../prompts/contracts.ts';
import { isProviderDispatchPolicyError, ProviderError } from '../providers/contracts.ts';
import type { ChatRuntimeSnapshot, ModelObservation } from '../providers/contracts.ts';
import type { ClaimedTask } from './tasks.ts';

const log = createLogger('app', 'drama');

export type DramaPromptResult<T> = PromptResult<T> | { readonly status: 'pending' };
type TaskIdentity = Pick<ClaimedTask, 'id' | 'ownerId' | 'requestId' | 'action' | 'observations'>;
interface DramaPromptPorts {
  readonly beforeAttempt: () => Promise<void>;
  readonly observe: (observation: ModelObservation) => Promise<number>;
  readonly recordValidationIssues: (
    issues: Readonly<Record<number, readonly ModelValidationIssue[]>>,
  ) => Promise<void>;
}

export function isChatRouteAvailabilityFailure(error: unknown): error is ProviderError {
  return (
    isProviderDispatchPolicyError(error) ||
    (error instanceof ProviderError &&
      error.status === HTTP_STATUS.CONFLICT &&
      [
        'MODEL_HIDDEN',
        'MODEL_NOT_FOUND',
        'MODEL_ROUTE_DISABLED',
        'ADAPTER_PENDING',
        'MODEL_DISABLED',
        'PROVIDER_DISABLED',
      ].includes(error.code))
  );
}

export type TaskFailure =
  | { readonly state: 'pending' }
  | {
      readonly state: 'failed' | 'unknown';
      readonly error: string;
      readonly errorMessage?: string | null;
    };

export function taskFailure(
  result: Exclude<DramaPromptResult<unknown>, { status: 'succeeded' }>,
): TaskFailure {
  if (result.status === 'pending') return { state: 'pending' };
  if (result.status === 'unknown') return { state: 'unknown', error: result.error };
  if (result.status === 'cancelled') return { state: 'failed', error: 'CANCELLED' };
  return { state: 'failed', error: result.error, errorMessage: result.errorMessage ?? null };
}

export function dramaPromptFailure(error: unknown): TaskFailure {
  return isChatRouteAvailabilityFailure(error)
    ? { state: 'failed', error: error.code, errorMessage: error.publicMessage ?? null }
    : { state: 'unknown', error: 'EXECUTION_INTERRUPTED' };
}

export function createDramaPromptRunner(
  runtime: PromptRuntime,
  task: TaskIdentity,
  snapshot: ChatRuntimeSnapshot,
  ports: DramaPromptPorts,
) {
  const signal = new AbortController().signal;
  let persisted = Promise.resolve();
  function persist<T>(operation: () => Promise<T>): Promise<T> {
    // Observations and checkpoints share a PostgreSQL session.
    const write = persisted.then(operation);
    persisted = write.then(
      () => undefined,
      () => undefined,
    );
    return write;
  }

  function run<TInput, TOutput>(
    spec: StructuredPromptSpec<TInput, TOutput>,
    input: TInput,
    stage: string,
  ): Promise<PromptResult<TOutput>>;
  function run<TInput, TOutput>(
    spec: StructuredPromptSpec<TInput, TOutput>,
    input: TInput,
    stage: string,
    unstarted: boolean,
  ): Promise<DramaPromptResult<TOutput>>;
  async function run<TInput, TOutput>(
    spec: StructuredPromptSpec<TInput, TOutput>,
    input: TInput,
    stage: string,
    unstarted = false,
  ): Promise<DramaPromptResult<TOutput>> {
    let observed = false;
    const positions: number[] = [];
    try {
      const result = await runtime.executeStructuredPrompt({
        spec,
        input,
        ownerId: task.ownerId,
        snapshot,
        signal,
        evidence: `${task.id}:${task.requestId}:${stage}`,
        beforeAttempt: ports.beforeAttempt,
        async observe(observation) {
          observed = true;
          positions.push(await persist(() => ports.observe(observation)));
        },
      });
      if (result.status === 'failed' && result.error === 'MODEL_OUTPUT_INVALID') {
        const updates: Record<number, readonly ModelValidationIssue[]> = {};
        const validationIssues: Partial<
          Record<'structured' | 'structured-repair', readonly ModelValidationIssue[]>
        > = {};
        for (const [index, observation] of result.observations.entries()) {
          const position = positions[index];
          const { purpose } = observation;
          if (
            position === undefined ||
            (purpose !== 'structured' && purpose !== 'structured-repair')
          )
            continue;
          const issues =
            purpose === 'structured' ? (result.initialIssues ?? result.issues) : result.issues;
          if (issues === undefined) continue;
          const summary = summarizeModelValidationIssues(issues);
          updates[position] = summary;
          validationIssues[purpose] = summary;
        }
        if (Object.keys(updates).length > 0) {
          log.warn('MODEL_OUTPUT_INVALID', {
            taskId: task.id,
            action: task.action,
            stage,
            validationIssues,
          });
          // The original observations are already durable and parsing has a known result.
          await persist(() => ports.recordValidationIssues(updates)).catch(() =>
            log.error('DRAMA_VALIDATION_ISSUES_UNAVAILABLE'),
          );
        }
      }
      return result;
    } catch (error) {
      // Only the runtime's pre-admission rejection can safely leave an unstarted task pending.
      if (
        unstarted &&
        task.observations.length === 0 &&
        !observed &&
        error instanceof HttpError &&
        error.status === HTTP_STATUS.SERVICE_UNAVAILABLE &&
        error.code === 'PROMPT_RUNTIME_UNAVAILABLE'
      )
        return { status: 'pending' };
      throw error;
    }
  }
  return { run, persist };
}

export type DramaPromptRunner = ReturnType<typeof createDramaPromptRunner>;
