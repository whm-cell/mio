import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { estimateTokens } from '../prompts/budget.ts';
import type { StructuredPromptSpec } from '../prompts/contracts.ts';
import type { PromptResult, PromptRuntime } from '../prompts/runner.ts';
import type { ChatRuntimeSnapshot, ModelObservation } from '../providers/contracts.ts';
import { executeDramaPrompt } from './prompt-execution.ts';
import { retainReferencedSubjects } from './script-blueprint-edit.ts';
import { MAX_STRUCTURE_SUBJECTS } from './structure-limits.ts';
import type { ScriptSplitPlan, ScriptStructure, TaskRow } from './script-contracts.ts';
import type { EpisodeDraft } from './structure-spec-episode.ts';
import { episodeSubjectNames } from './structure-spec-episode.ts';
import {
  episodeRegenerateSpec,
  structureBlueprintCharacterAuditSpec,
  structureBlueprintRefreshSpec,
  structureBlueprintSpec,
  structureEpisodeContentSpec,
  structureOutlinesSpec,
  structureSharedContext,
} from './structure-spec.ts';
import type { StructureEpisodeContentInput } from './structure-spec.ts';
import { scriptEpisodeContentSystem } from './prompts/script-templates.ts';
import {
  regeneratePromptInput,
  remainingScriptPromptTokens,
  scriptBlueprint,
} from './task-plan.ts';

const EPISODE_CONCURRENCY = 4;
const EPISODES_INCOMPLETE = 'SCRIPT_DAG_EPISODES_INCOMPLETE';

type TaskFailure =
  { readonly state: 'pending' } | { readonly state: 'failed' | 'unknown'; readonly error: string };
type Results<T> = PromptResult<T> | { readonly status: 'pending' };
type RunStage = <Input, Output>(
  spec: StructuredPromptSpec<Input, Output>,
  input: Input,
  stage: string,
  unstarted?: boolean,
) => Promise<Results<Output>>;

function taskFailure(result: Exclude<Results<unknown>, { status: 'succeeded' }>): TaskFailure {
  if (result.status === 'pending') return { state: 'pending' };
  if (result.status === 'unknown') return { state: 'unknown', error: result.error };
  return { state: 'failed', error: result.status === 'cancelled' ? 'CANCELLED' : result.error };
}

function reuseEpisodeIds(
  drafts: readonly EpisodeDraft[],
  previous: ScriptSplitPlan['previousItems'],
): ScriptStructure['items'] {
  const byTitle = new Map<string, string[]>();
  for (let index = previous.length - 1; index >= 0; index--) {
    const { title, itemId } = previous[index]!;
    const key = title.trim();
    const ids = byTitle.get(key);
    if (ids === undefined) byTitle.set(key, [itemId]);
    else ids.push(itemId);
  }
  const matches = drafts.map(({ title }) => byTitle.get(title)?.pop());
  const reused = new Set(matches);
  const remaining = previous.filter(({ itemId }) => !reused.has(itemId));
  let next = 0;
  return drafts.map((draft, index) => ({
    ...draft,
    itemId: matches[index] ?? remaining[next++]?.itemId ?? createId(),
  }));
}

function admissionUnavailable(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    error.status === HTTP_STATUS.SERVICE_UNAVAILABLE &&
    error.code === 'PROMPT_RUNTIME_UNAVAILABLE'
  );
}

async function writeEpisodeDrafts(run: RunStage, inputs: readonly StructureEpisodeContentInput[]) {
  let cursor = 0;
  let stopped = false;
  const drafts: EpisodeDraft[] = [];
  const failures: Exclude<Results<EpisodeDraft>, { status: 'succeeded' }>[] = [];
  async function worker() {
    while (!stopped && cursor < inputs.length) {
      const index = cursor++;
      const result = await run(structureEpisodeContentSpec, inputs[index]!, `episode:${index + 1}`);
      if (result.status === 'succeeded') drafts[index] = result.value;
      else {
        failures[index] = result;
        stopped = true;
      }
    }
  }

  // Do not release the task lock before all in-flight observations have finished.
  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(EPISODE_CONCURRENCY, inputs.length) }, () =>
      worker().catch((error: unknown) => {
        stopped = true;
        throw error;
      }),
    ),
  );
  const rejections = workers.filter((worker) => worker.status === 'rejected');
  const unexpected = rejections.find(({ reason }) => !admissionUnavailable(reason));
  if (unexpected !== undefined) throw unexpected.reason;
  if (failures.some(({ status }) => status !== 'unknown') || rejections.length > 0)
    return { state: 'failed', error: EPISODES_INCOMPLETE } as const;
  const unknown = failures.find((result) => result?.status === 'unknown');
  if (unknown !== undefined) return taskFailure(unknown);
  return drafts;
}

export async function executeScriptTask(
  task: TaskRow,
  snapshot: ChatRuntimeSnapshot,
  runtime: PromptRuntime,
  observe: (observation: ModelObservation) => Promise<void>,
): Promise<TaskFailure | { readonly state: 'succeeded'; readonly output: ScriptStructure }> {
  const signal = new AbortController().signal;
  let observed = Promise.resolve();
  const observeInOrder = (observation: ModelObservation) => {
    // pg sessions execute one query at a time. Each caller receives its own persistence result.
    const write = observed.then(() => observe(observation));
    observed = write.catch(() => undefined);
    return write;
  };
  const run: RunStage = (spec, input, stage, unstarted = false) =>
    executeDramaPrompt(
      runtime,
      {
        ownerId: task.ownerId,
        snapshot,
        signal,
        evidence: `${task.id}:${task.requestId}:${stage}`,
        spec,
        input,
        observe: observeInOrder,
      },
      unstarted && task.observations.length === 0,
    );
  const schema = 'mio.drama.structure.v1' as const;

  if (task.action === 'episode_regenerate') {
    const plan = task.input;
    const result = await run(episodeRegenerateSpec, regeneratePromptInput(plan), 'rewrite', true);
    if (result.status !== 'succeeded') return taskFailure(result);
    const itemId = plan.structure.items[plan.itemIndex]!.itemId;
    return {
      state: 'succeeded',
      output: { schema, ...scriptBlueprint(plan.structure), items: [{ ...result.value, itemId }] },
    };
  }

  if (task.action === 'script_blueprint_refresh') {
    const plan = task.input;
    const result = await run(
      structureBlueprintRefreshSpec,
      {
        sharedContext: structureSharedContext(plan, scriptBlueprint(plan.structure)),
        instruction: plan.instruction,
      },
      'blueprint-refresh',
      true,
    );
    if (result.status !== 'succeeded') return taskFailure(result);
    return {
      state: 'succeeded',
      output: {
        ...plan.structure,
        scriptDesign: result.value.scriptDesign,
        subjects: retainReferencedSubjects(plan.structure, result.value.subjects),
      },
    };
  }

  const plan = task.input;
  let blueprint;
  if (task.action === 'script_confirm') {
    const result = await run(
      structureBlueprintSpec,
      { sharedContext: structureSharedContext(plan) },
      'blueprint',
      true,
    );
    if (result.status !== 'succeeded') return taskFailure(result);
    const characterNames = result.value.subjects
      .filter(({ kind }) => kind === 'character')
      .map(({ name }) => name);
    const audit = await run(
      structureBlueprintCharacterAuditSpec,
      { source: plan, characterNames },
      'character-audit',
    );
    if (audit.status !== 'succeeded') return taskFailure(audit);
    const characterKey = (name: string) => name.replace(/\s+/gu, '').toLowerCase();
    const known = new Set(characterNames.map(characterKey));
    const subjects = [...result.value.subjects];
    for (const character of audit.value) {
      const key = characterKey(character.name);
      if (known.has(key)) continue;
      if (subjects.length >= MAX_STRUCTURE_SUBJECTS)
        return { state: 'failed', error: 'STRUCTURE_OUTPUT_TOO_LARGE' };
      known.add(key);
      subjects.push(character);
    }
    blueprint = { ...result.value, subjects };
  } else blueprint = task.input.blueprint;

  const sharedContext = structureSharedContext(plan, blueprint);
  const subjectNames = episodeSubjectNames(blueprint.subjects);
  const outlinesInput = {
    sharedContext,
    subjectNames,
    action: task.action,
    episodeCount: plan.episodeCount,
    episodeDurationSeconds: plan.episodeDurationSeconds,
    instruction: plan.instruction,
  };
  if (task.action === 'script_confirm') {
    const built = structureOutlinesSpec.buildInput(outlinesInput);
    if (estimateTokens(built.prompt) > remainingScriptPromptTokens(snapshot, built))
      return { state: 'failed', error: 'MODEL_CONTEXT_BUDGET_INSUFFICIENT' };
  }
  const outlines = await run(
    structureOutlinesSpec,
    outlinesInput,
    'outlines',
    task.action === 'script_resplit',
  );
  if (outlines.status !== 'succeeded') return taskFailure(outlines);
  const inputs = outlines.value.map((outline, index) => ({
    sharedContext,
    subjectNames,
    outline,
    // The preceding outline is already frozen, so all episode writes can proceed independently.
    previousSummary: outlines.value[index - 1]?.summary ?? '',
    previousCliffhanger: outlines.value[index - 1]?.cliffhanger ?? '',
  }));
  const promptBudget = remainingScriptPromptTokens(snapshot, {
    system: scriptEpisodeContentSystem,
    sharedContext,
  });
  if (
    inputs.some(
      (input) =>
        estimateTokens(structureEpisodeContentSpec.buildInput(input).prompt) > promptBudget,
    )
  )
    return { state: 'failed', error: EPISODES_INCOMPLETE };

  const episodes = await writeEpisodeDrafts(run, inputs);
  if ('state' in episodes) return episodes;
  return {
    state: 'succeeded',
    output: { schema, ...blueprint, items: reuseEpisodeIds(episodes, plan.previousItems) },
  };
}
