import type { DramaTaskClient } from './media-task-lock.ts';
import type { StructuredPromptSpec } from '../prompts/contracts.ts';
import type { PromptRuntime } from '../prompts/runner.ts';
import type { AccountCredentialSnapshot } from '../providers/contracts.ts';
import { executeDramaPrompt } from './prompt-execution.ts';
import { reworkPromptChunks } from './storyboard-plan.ts';
import { fallbackWorkbookPrompts, workbookSpec } from './storyboard-workbook-spec.ts';
import {
  generationTotalsIssue,
  reworkTotalsIssue,
  storyboardGenerateSpec,
  storyboardReworkSpec,
} from './storyboard-spec.ts';
import {
  readStoryboardRequirements,
  shotRequirementIssue,
  STORYBOARD_REQUIREMENTS_UNMET,
} from './storyboard-spec-requirements.ts';
import {
  STORYBOARD_REWORK_FIELD_SCOPE_VIOLATION,
  STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST,
} from './storyboard-task-contracts.ts';
import type {
  StoryboardGeneratePlan,
  StoryboardGeneratePromptInput,
  StoryboardReworkResult,
  StoryboardTaskOutput,
  StoryboardTaskRow,
  StoryboardWorkbookPlan,
  StoryboardWorkbookResult,
} from './storyboard-task-contracts.ts';
import type { StoryboardTaskStore } from './storyboard-tasks.ts';
import type { DramaProviders, DramaTaskStore } from './tasks.ts';

export type ClaimedStoryboardTask = StoryboardTaskRow & {
  readonly credential: AccountCredentialSnapshot;
};
type TaskFailure =
  { readonly state: 'failed' | 'unknown'; readonly error: string } | { readonly state: 'pending' };
type ChunkResult<T> = TaskFailure | { readonly state: 'succeeded'; readonly output: readonly T[] };

async function runChunks<TInput, TOutput>(
  client: DramaTaskClient,
  task: ClaimedStoryboardTask,
  runtime: PromptRuntime,
  store: DramaTaskStore,
  apiKey: string,
  spec: StructuredPromptSpec<TInput, TOutput>,
  inputs: Iterable<TInput>,
  fallback?: (input: TInput, reason: string) => TOutput,
): Promise<ChunkResult<TOutput>> {
  const output: TOutput[] = [];
  const snapshot = { ...task.snapshot, apiKey };
  const signal = new AbortController().signal;
  for (const input of inputs) {
    const result = await executeDramaPrompt(
      runtime,
      {
        ownerId: task.ownerId,
        snapshot,
        signal,
        evidence: `${task.id}:${task.requestId}:${output.length}`,
        spec,
        input,
        observe: (observation) => store.observe(client, task, observation),
      },
      output.length === 0 && task.observations.length === 0,
    );
    if (result.status === 'pending') return { state: 'pending' };
    if (result.status === 'unknown') return { state: 'unknown', error: result.error };
    if (result.status === 'cancelled') return { state: 'failed', error: 'CANCELLED' };
    if (result.status === 'failed') {
      if (
        fallback !== undefined &&
        (result.error === 'MODEL_OUTPUT_INVALID' || result.error === 'MODEL_OUTPUT_TRUNCATED')
      ) {
        output.push(fallback(input, result.error));
        continue;
      }
      const specific = result.issues?.find(
        ({ code }) =>
          code === STORYBOARD_REWORK_SUBJECT_REFERENCE_LOST ||
          code === STORYBOARD_REWORK_FIELD_SCOPE_VIOLATION ||
          code === STORYBOARD_REQUIREMENTS_UNMET,
      );
      return {
        state: 'failed',
        error: specific?.code ?? result.error,
      };
    }
    output.push(result.value);
  }
  return { state: 'succeeded', output };
}

function* generationPromptChunks(
  plan: StoryboardGeneratePlan,
): Generator<StoryboardGeneratePromptInput> {
  const { context, instruction, subjects, existingShots, episodeTargetDurationSeconds } = plan;
  for (const text of plan.chunks) {
    yield {
      context,
      instruction,
      subjects,
      ...(existingShots === undefined ? {} : { existingShots }),
      ...(episodeTargetDurationSeconds === undefined ? {} : { episodeTargetDurationSeconds }),
      text,
      partial: plan.chunks.length > 1,
    };
  }
}

function* workbookPromptChunks(
  plan: StoryboardWorkbookPlan,
): Generator<Parameters<typeof workbookSpec.buildInput>[0]> {
  for (const rows of plan.workbookChunks)
    yield { context: plan.context, instruction: plan.instruction, subjects: plan.subjects, rows };
}

function combineRework(parts: readonly StoryboardReworkResult[]): StoryboardReworkResult {
  const first = parts[0]!;
  if (first.mode === 'analyze') {
    const analyses = parts.filter((part) => part.mode === 'analyze');
    const targets = analyses.flatMap((part) => part.targets);
    const clarification =
      analyses.find((part) => part.needsClarification)?.clarification ??
      (targets.length ? null : '请说明要调整的镜头或字段。');
    return { mode: 'analyze', targets, needsClarification: clarification !== null, clarification };
  }
  return {
    mode: 'execute',
    changes: parts.flatMap((part) => (part.mode === 'execute' ? part.changes : [])),
  };
}

async function runPlan(
  client: DramaTaskClient,
  task: ClaimedStoryboardTask,
  runtime: PromptRuntime,
  store: DramaTaskStore,
  apiKey: string,
): Promise<TaskFailure | { readonly state: 'succeeded'; readonly output: StoryboardTaskOutput }> {
  const requirements = readStoryboardRequirements(task.input.instruction);
  if (task.action === 'storyboard_generate') {
    if ('workbookChunks' in task.input) {
      const fallbackRows: StoryboardWorkbookResult['fallbackRows'][number][] = [];
      const result = await runChunks(
        client,
        task,
        runtime,
        store,
        apiKey,
        workbookSpec,
        workbookPromptChunks(task.input),
        (input, reason) => {
          fallbackRows.push(...input.rows.map(({ sourceRow }) => ({ ...sourceRow, reason })));
          return fallbackWorkbookPrompts(input);
        },
      );
      if (result.state !== 'succeeded') return result;
      return {
        state: 'succeeded',
        output: { mode: 'workbook', fallbackRows, changes: result.output.flat() },
      };
    }
    const result = await runChunks(
      client,
      task,
      runtime,
      store,
      apiKey,
      storyboardGenerateSpec(requirements),
      generationPromptChunks(task.input),
    );
    if (result.state !== 'succeeded') return result;
    const shots = result.output.flat().map((shot, index) => ({ ...shot, shotNumber: index + 1 }));
    if (
      task.input.chunks.length > 1 &&
      (generationTotalsIssue(requirements, shots) !== undefined ||
        shots.some(
          (shot, index) =>
            shotRequirementIssue(shot, requirements, ['shots', index], shot.shotNumber) !==
            undefined,
        ))
    )
      return { state: 'failed', error: STORYBOARD_REQUIREMENTS_UNMET };
    const totalDurationSeconds = shots.reduce(
      (total, { durationSeconds }) => total + durationSeconds,
      0,
    );
    return { state: 'succeeded', output: { shots, totalDurationSeconds } };
  }
  const result = await runChunks(
    client,
    task,
    runtime,
    store,
    apiKey,
    storyboardReworkSpec(requirements),
    reworkPromptChunks(task.input),
  );
  if (result.state !== 'succeeded') return result;
  const output = combineRework(result.output);
  if (output.mode === 'execute') {
    if (
      task.input.chunkEnds.length > 1 &&
      reworkTotalsIssue(
        requirements,
        task.input.shots,
        output.changes,
        task.input.outsideSelection,
      ) !== undefined
    )
      return { state: 'failed', error: STORYBOARD_REQUIREMENTS_UNMET };
    if (!output.changes.length) return { state: 'failed', error: 'STORYBOARD_REWORK_NO_CHANGES' };
  }
  return { state: 'succeeded', output };
}

export async function executeStoryboardTask(
  client: DramaTaskClient,
  task: ClaimedStoryboardTask,
  runtime: PromptRuntime,
  providers: DramaProviders,
  store: DramaTaskStore,
  storyboards: StoryboardTaskStore,
): Promise<void> {
  let apiKey: string;
  try {
    apiKey = providers.openAccountSnapshot(task.ownerId, task.credential);
  } catch {
    await storyboards.settle(client, task, 'failed', null, 'PROVIDER_CREDENTIAL_UNAVAILABLE');
    return;
  }
  const result = await runPlan(client, task, runtime, store, apiKey).catch((): TaskFailure => ({
    state: 'unknown',
    error: 'EXECUTION_INTERRUPTED',
  }));
  if (result.state === 'pending') {
    await store.requeueUnstarted(client, task);
    return;
  }
  if (result.state !== 'succeeded') {
    await storyboards.settle(client, task, result.state, null, result.error);
    return;
  }
  await storyboards.settle(client, task, 'succeeded', result.output, null);
}
