import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { estimateTokens } from '../prompts/budget.ts';
import type { PromptInput, StructuredPromptSpec } from '../prompts/contracts.ts';
import type { PromptResult, PromptRuntime } from '../prompts/runner.ts';
import type { ChatRuntimeSnapshot, ModelObservation } from '../providers/contracts.ts';
import { executeDramaPrompt } from './prompt-execution.ts';
import { retainReferencedSubjects } from './script-blueprint-edit.ts';
import { SCRIPT_EPISODES_INCOMPLETE } from './script-contracts.ts';
import type { ScriptProgressWriter } from './script-progress.ts';
import { MAX_STRUCTURE_SUBJECTS } from './structure-limits.ts';
import type {
  EpisodeScriptTaskRow,
  ScriptBlueprint,
  ScriptEpisodeProgress,
  ScriptSplitPlan,
  ScriptStructure,
  StructureSubject,
  TaskRow,
} from './script-contracts.ts';
import type { EpisodeDraft } from './structure-spec-episode.ts';
import { episodeSubjectNames } from './structure-spec-episode.ts';
import {
  episodeRegenerateSpec,
  formalEpisodeScriptSpec,
  scriptLongOutlinesSpec,
  scriptPartFactsSpec,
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
  titledLongEpisodes,
} from './task-plan.ts';

const EPISODE_CONCURRENCY = 4;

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

async function writeEpisodeDrafts(
  run: RunStage,
  inputs: readonly StructureEpisodeContentInput[],
  prior: ScriptEpisodeProgress['drafts'],
  progress?: ScriptProgressWriter,
) {
  let cursor = 0;
  let stopped = false;
  const drafts = inputs.map((_input, index) => prior[index + 1] ?? undefined);
  const failures: Exclude<Results<EpisodeDraft>, { status: 'succeeded' }>[] = [];
  async function worker() {
    while (!stopped && cursor < inputs.length) {
      const index = cursor++;
      if (drafts[index] !== undefined) continue;
      const number = index + 1;
      await progress?.episode(number, 'running');
      const result = await run(
        structureEpisodeContentSpec,
        inputs[index]!,
        'episode:' + number,
      ).catch(async (error: unknown) => {
        if (admissionUnavailable(error)) await progress?.episode(number, 'failed');
        throw error;
      });
      if (result.status === 'succeeded') {
        await progress?.episode(number, 'succeeded', result.value);
        drafts[index] = result.value;
      } else {
        failures[index] = result;
        stopped = true;
        await progress?.episode(number, result.status === 'unknown' ? 'unknown' : 'failed');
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
    return { state: 'failed', error: SCRIPT_EPISODES_INCOMPLETE } as const;
  const unknown = failures.find((result) => result?.status === 'unknown');
  if (unknown !== undefined) return taskFailure(unknown);
  return drafts as EpisodeDraft[];
}

function compactPartFacts(
  facts: readonly string[],
  fits: (text: string) => boolean,
): string | null {
  const points = facts.map((fact) => Array.from(fact));
  for (
    let limit = Math.max(...points.map((part) => part.length));
    limit > 0;
    limit = Math.floor(limit / 2)
  ) {
    const text = points
      .map((part, index) => '片段 ' + (index + 1) + '：' + part.slice(0, limit).join(''))
      .join('\n');
    if (fits(text)) return text;
  }
  return null;
}

function episodeWithSource(
  { episodeNumber, ...outline }: StructureEpisodeContentInput['outline'],
  source: { readonly text: string; readonly title?: string },
): EpisodeDraft {
  void episodeNumber;
  return { ...outline, ...source };
}

async function compileLongScript(
  run: RunStage,
  plan: ScriptSplitPlan,
  ends: readonly number[],
  snapshot: ChatRuntimeSnapshot,
  existingBlueprint?: ScriptBlueprint,
): Promise<TaskFailure | { readonly state: 'succeeded'; readonly output: ScriptStructure }> {
  const budgetError = { state: 'failed', error: 'MODEL_CONTEXT_BUDGET_INSUFFICIENT' } as const;
  const facts: string[] = [];
  const subjects = new Map<string, StructureSubject>();
  const addSubject = (subject: StructureSubject) => {
    const key = subject.kind + ':' + subject.name.replace(/\s+/gu, '').toLowerCase();
    if (!subjects.has(key)) subjects.set(key, subject);
  };
  let offset = 0;
  for (const [index, end] of ends.entries()) {
    const result = await run(
      scriptPartFactsSpec,
      {
        project: plan.project,
        text: plan.text.slice(offset, end),
      },
      'source:' + (index + 1),
      index === 0,
    );
    if (result.status !== 'succeeded') return taskFailure(result);
    facts.push(result.value.facts);
    if (!existingBlueprint) for (const subject of result.value.subjects) addSubject(subject);
    if (subjects.size > MAX_STRUCTURE_SUBJECTS)
      return { state: 'failed', error: 'STRUCTURE_OUTPUT_TOO_LARGE' };
    offset = end;
  }

  const titled = existingBlueprint ? [] : titledLongEpisodes(plan);
  const headingGuide = titled.length
    ? '\n既有分集标题：' + JSON.stringify(titled.map(({ title }) => title))
    : '';
  const fits = <TInput, TOutput>(
    built: PromptInput,
    spec: Pick<StructuredPromptSpec<TInput, TOutput>, 'maxOutputTokens' | 'repair'>,
  ) => estimateTokens(built.prompt) <= remainingScriptPromptTokens(snapshot, built, spec);
  let blueprint = existingBlueprint;
  if (!blueprint) {
    const verifiedSubjects = [...subjects.values()];
    const knownNames =
      '\n已识别主体：' + JSON.stringify(verifiedSubjects.map(({ kind, name }) => ({ kind, name })));
    const finalizeBlueprint = (text: string) => ({
      sharedContext: structureSharedContext({
        project: plan.project,
        text: text + headingGuide + knownNames,
      }),
      verifiedSubjects,
    });
    const blueprintText = compactPartFacts(facts, (text) =>
      fits(structureBlueprintSpec.buildInput(finalizeBlueprint(text)), structureBlueprintSpec),
    );
    if (blueprintText === null) return budgetError;
    const finalized = await run(
      structureBlueprintSpec,
      finalizeBlueprint(blueprintText),
      'blueprint-summary',
    );
    if (finalized.status !== 'succeeded') return taskFailure(finalized);
    blueprint = finalized.value;
  }
  const frozenBlueprint = blueprint;
  const input = (text: string) => ({
    sharedContext: structureSharedContext(
      { project: plan.project, text: text + headingGuide },
      blueprint,
    ),
    subjectNames: episodeSubjectNames(frozenBlueprint.subjects),
    action: existingBlueprint ? ('script_resplit' as const) : ('script_confirm' as const),
    episodeCount: titled.length || plan.episodeCount,
    episodeDurationSeconds: plan.episodeDurationSeconds,
    instruction: plan.instruction,
    partCount: ends.length,
  });
  const text = compactPartFacts(facts, (summary) =>
    titled.length
      ? fits(structureOutlinesSpec.buildInput(input(summary)), structureOutlinesSpec)
      : fits(scriptLongOutlinesSpec.buildInput(input(summary)), scriptLongOutlinesSpec),
  );
  if (text === null) return budgetError;

  let drafts: EpisodeDraft[];
  if (titled.length) {
    const outline = await run(structureOutlinesSpec, input(text), 'outlines');
    if (outline.status !== 'succeeded') return taskFailure(outline);
    drafts = outline.value.map((episode, index) => episodeWithSource(episode, titled[index]!));
  } else {
    const outline = await run(scriptLongOutlinesSpec, input(text), 'outlines');
    if (outline.status !== 'succeeded') return taskFailure(outline);
    let start = 0;
    drafts = outline.value.map(({ outline, endPart }) => {
      const end = ends[endPart - 1]!;
      const text = plan.text.slice(start, end);
      start = end;
      return episodeWithSource(outline, { text });
    });
  }
  return {
    state: 'succeeded',
    output: {
      schema: 'mio.drama.structure.v1',
      ...blueprint,
      items: reuseEpisodeIds(drafts, plan.previousItems),
    },
  };
}

export async function executeFormalEpisodeScript(
  task: EpisodeScriptTaskRow,
  snapshot: ChatRuntimeSnapshot,
  runtime: PromptRuntime,
  observe: (observation: ModelObservation) => Promise<void>,
): Promise<TaskFailure | { readonly state: 'succeeded'; readonly text: string }> {
  const result = await executeDramaPrompt(
    runtime,
    {
      ownerId: task.ownerId,
      snapshot,
      signal: new AbortController().signal,
      evidence: task.id + ':' + task.requestId + ':formal-episode',
      spec: formalEpisodeScriptSpec,
      input: task.input,
      observe,
    },
    task.observations.length === 0,
  );
  return result.status === 'succeeded'
    ? { state: 'succeeded', text: result.value }
    : taskFailure(result);
}

export async function executeScriptTask(
  task: TaskRow,
  snapshot: ChatRuntimeSnapshot,
  runtime: PromptRuntime,
  observe: (observation: ModelObservation) => Promise<void>,
  progress?: ScriptProgressWriter,
): Promise<TaskFailure | { readonly state: 'succeeded'; readonly output: ScriptStructure }> {
  const signal = new AbortController().signal;
  let persisted = Promise.resolve();
  const persistInOrder = (operation: () => Promise<void>) => {
    // Observations and checkpoints share a PostgreSQL session.
    const write = persisted.then(operation);
    persisted = write.catch(() => undefined);
    return write;
  };
  const observeInOrder = (observation: ModelObservation) =>
    persistInOrder(() => observe(observation));
  const episodeProgress: ScriptProgressWriter | undefined = progress && {
    initialize: (state) => persistInOrder(() => progress.initialize(state)),
    episode: (number, state, draft) => persistInOrder(() => progress.episode(number, state, draft)),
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
  if (plan.sourcePartEnds)
    return compileLongScript(
      run,
      plan,
      plan.sourcePartEnds,
      snapshot,
      task.action === 'script_resplit' ? task.input.blueprint : undefined,
    );

  const checkpoint = task.scriptCheckpoint;
  let blueprint;
  if (checkpoint) blueprint = checkpoint.blueprint;
  else if (task.action === 'script_confirm') {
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
  let frozenOutlines = checkpoint?.outlines;
  if (frozenOutlines === undefined) {
    if (task.action === 'script_confirm') {
      const built = structureOutlinesSpec.buildInput(outlinesInput);
      if (
        estimateTokens(built.prompt) >
        remainingScriptPromptTokens(snapshot, built, structureOutlinesSpec)
      )
        return { state: 'failed', error: 'MODEL_CONTEXT_BUDGET_INSUFFICIENT' };
    }
    const outlines = await run(
      structureOutlinesSpec,
      outlinesInput,
      'outlines',
      task.action === 'script_resplit',
    );
    if (outlines.status !== 'succeeded') return taskFailure(outlines);
    frozenOutlines = outlines.value;
  }
  const inputs = frozenOutlines.map((outline, index, all) => ({
    sharedContext,
    subjectNames,
    outline,
    // The preceding outline is already frozen, so all episode writes can proceed independently.
    previousSummary: all[index - 1]?.summary ?? '',
    previousCliffhanger: all[index - 1]?.cliffhanger ?? '',
  }));
  const promptBudget = remainingScriptPromptTokens(
    snapshot,
    { system: scriptEpisodeContentSystem, sharedContext },
    structureEpisodeContentSpec,
  );
  if (
    inputs.some(
      (input) =>
        estimateTokens(structureEpisodeContentSpec.buildInput(input).prompt) > promptBudget,
    )
  )
    return { state: 'failed', error: SCRIPT_EPISODES_INCOMPLETE };

  if (!checkpoint)
    await episodeProgress?.initialize({
      blueprint,
      outlines: frozenOutlines,
      states: {},
      drafts: {},
      recoveryUsed: false,
    });
  const episodes = await writeEpisodeDrafts(run, inputs, checkpoint?.drafts ?? {}, episodeProgress);
  if ('state' in episodes) return episodes;
  return {
    state: 'succeeded',
    output: { schema, ...blueprint, items: reuseEpisodeIds(episodes, plan.previousItems) },
  };
}
