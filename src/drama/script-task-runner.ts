import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { estimateTokens } from '../prompts/budget.ts';
import type { StructuredPromptSpec } from '../prompts/contracts.ts';
import { DramaError } from './contracts.ts';
import { formatDataBlock } from '../prompts/envelope.ts';
import type { ChatRuntimeSnapshot } from '../providers/contracts.ts';
import {
  dramaPromptFailure,
  isChatRouteAvailabilityFailure,
  taskFailure,
} from './prompt-execution.ts';
import type { DramaPromptRunner, TaskFailure } from './prompt-execution.ts';
import { retainReferencedSubjects } from './script-blueprint-edit.ts';
import {
  MAX_DRAMA_EPISODES,
  MAX_EPISODE_TEXT_BYTES,
  MAX_SCRIPT_BATCH_EPISODES,
  SCRIPT_EPISODES_INCOMPLETE,
} from './script-contracts.ts';
import { orderedEpisodeSections, orderedScriptEpisodes } from './script-dialogue-turn.ts';
import type { ScriptProgressWriter } from './script-progress.ts';
import type {
  EpisodeScriptTaskRow,
  ScriptBlueprint,
  ScriptEpisodeProgress,
  ScriptPromptSource,
  ScriptSplitPlan,
  ScriptStructure,
  StructureSubject,
  TaskRow,
} from './script-contracts.ts';
import { subjectKey } from './structure-spec-blueprint.ts';
import type { EpisodeBatch, EpisodeDraft } from './structure-spec-episode.ts';
import { episodeSubjectNames } from './structure-spec-episode.ts';
import {
  episodeRegenerateSpec,
  formalEpisodeScriptSpec,
  scriptDesignSpec,
  scriptEpisodeBatchSpec,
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
  scriptPromptFits,
} from './task-plan.ts';

const EPISODE_CONCURRENCY = 4;

type RunStage = DramaPromptRunner['run'];

async function runStage<I, O>(
  run: RunStage,
  spec: StructuredPromptSpec<I, O>,
  input: I,
  stage: string,
  unstarted = false,
): Promise<TaskFailure | { state: 'succeeded'; value: O }> {
  try {
    const result = await run(spec, input, stage, unstarted);
    return result.status === 'succeeded'
      ? { state: 'succeeded', value: result.value }
      : taskFailure(result);
  } catch (error) {
    if (error instanceof DramaError && error.code === 'MODEL_OUTPUT_INVALID')
      return { state: 'failed', error: error.code, errorMessage: error.message };
    throw error;
  }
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

async function runEpisodeWork(
  count: number,
  execute: (index: number, stop: () => void) => Promise<void>,
) {
  let cursor = 0;
  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  async function worker() {
    while (!stopped && cursor < count) await execute(cursor++, stop);
  }

  // Do not release the task lock before all in-flight observations have finished.
  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(EPISODE_CONCURRENCY, count) }, () =>
      worker().catch((error: unknown) => {
        stop();
        throw error;
      }),
    ),
  );
  const rejections = workers.filter((worker) => worker.status === 'rejected');
  const unexpected = rejections.find(({ reason }) => !admissionUnavailable(reason));
  if (unexpected !== undefined) throw unexpected.reason;
  return rejections.length;
}

async function writeEpisodeDrafts(
  run: RunStage,
  inputs: readonly StructureEpisodeContentInput[],
  prior: ScriptEpisodeProgress['drafts'],
  progress?: ScriptProgressWriter,
) {
  const drafts = inputs.map((_input, index) => prior[index + 1] ?? undefined);
  const failures: TaskFailure[] = [];
  const rejected = await runEpisodeWork(inputs.length, async (index, stop) => {
    if (drafts[index] !== undefined) return;
    const number = index + 1;
    await progress?.episode(number, 'running');
    const result = await runStage(
      run,
      structureEpisodeContentSpec,
      inputs[index]!,
      'episode:' + number,
    ).catch(async (error: unknown) => {
      if (admissionUnavailable(error) || isChatRouteAvailabilityFailure(error))
        await progress?.episode(number, 'failed');
      throw error;
    });
    if (result.state === 'succeeded') {
      await progress?.episode(number, 'succeeded', result.value);
      drafts[index] = result.value;
    } else {
      failures[index] = result;
      stop();
      await progress?.episode(number, result.state === 'unknown' ? 'unknown' : 'failed');
    }
  });
  const failed = failures.find(
    (result): result is TaskFailure & { state: 'failed' } => result?.state === 'failed',
  );
  if (failed || rejected > 0)
    return {
      state: 'failed',
      error: SCRIPT_EPISODES_INCOMPLETE,
      errorMessage: failed?.errorMessage ?? null,
    } as const;
  const unknown = failures.find((result) => result?.state === 'unknown');
  if (unknown !== undefined) return unknown;
  return drafts as EpisodeDraft[];
}

function compactPartFacts(
  facts: readonly string[],
  fits: (text: string) => boolean,
  label: (index: number) => string,
): string | null {
  const points = facts.map((fact) => Array.from(fact));
  for (
    let limit = points.reduce((longest, part) => Math.max(longest, part.length), 0);
    limit > 0;
    limit = Math.floor(limit / 2)
  ) {
    const text = points
      .map((part, index) => label(index) + part.slice(0, limit).join(''))
      .join('\n');
    if (fits(text)) return text;
  }
  return null;
}

function mergeSubjects(
  roster: Map<string, StructureSubject>,
  subjects: readonly StructureSubject[],
) {
  for (const subject of subjects) {
    const key = subjectKey(subject.kind, subject.name);
    if (!roster.has(key)) roster.set(key, subject);
  }
}

async function compileAuthoredEpisodes(
  run: RunStage,
  plan: ScriptSplitPlan,
  ends: readonly number[],
  snapshot: ChatRuntimeSnapshot,
): Promise<TaskFailure | { state: 'succeeded'; output: ScriptStructure }> {
  const episodes = orderedScriptEpisodes(plan.text);
  const batches: EpisodeBatch[] = [];
  const failures: TaskFailure[] = [];
  const rejected = await runEpisodeWork(ends.length, async (index, stop) => {
    const start = index === 0 ? 0 : ends[index - 1]!;
    let result;
    try {
      result = await runStage(
        run,
        scriptEpisodeBatchSpec,
        {
          project: plan.project,
          firstEpisodeNumber: start + 1,
          episodes: episodes.slice(start, ends[index]),
        },
        'source:' + (index + 1),
        batches.length === 0,
      );
    } catch (error) {
      if (!isChatRouteAvailabilityFailure(error)) throw error;
      stop();
      failures.push(dramaPromptFailure(error));
      return;
    }
    if (result.state === 'succeeded') batches[index] = result.value;
    else {
      stop();
      failures.push(result);
    }
  });
  const failure =
    failures.find(({ state }) => state === 'unknown') ??
    failures.find(({ state }) => state === 'failed');
  if (failure) return failure;
  // Only unstarted calls without any prior observation may be requeued by the prompt runner.
  if (rejected || failures.length)
    return !rejected && batches.length === 0
      ? { state: 'pending' }
      : { state: 'failed', error: 'PROMPT_RUNTIME_UNAVAILABLE' };

  const roster = new Map<string, StructureSubject>();
  const references = episodes.map(() => ({
    characters: new Set<string>(),
    scenes: new Set<string>(),
    props: new Set<string>(),
  }));
  const fieldByKind = { character: 'characters', scene: 'scenes', prop: 'props' } as const;
  for (const batch of batches) {
    for (const { subject, episodeNumbers } of batch.subjects) {
      const key = subjectKey(subject.kind, subject.name);
      if (!roster.has(key)) roster.set(key, subject);
      const canonical = roster.get(key)!.name;
      const field = fieldByKind[subject.kind];
      for (const number of episodeNumbers) references[number - 1]![field].add(canonical);
    }
  }
  const drafts: EpisodeDraft[] = batches
    .flatMap((batch) => batch.episodes)
    .map((episode, index) => {
      const { characters, scenes, props } = references[index]!;
      return { ...episode, characters: [...characters], scenes: [...scenes], props: [...props] };
    });
  const verifiedSubjects = [...roster.values()];
  const firstEpisode = orderedEpisodeSections(plan.text)[0];
  const sourcePreamble = firstEpisode ? plan.text.slice(0, firstEpisode.start).trim() : '';
  const designInput = (text: string, preamble: string) => ({
    sharedContext: [
      formatDataBlock('episode_summaries', text),
      ...(preamble ? [formatDataBlock('script_preamble', preamble)] : []),
    ].join('\n'),
    verifiedSubjects,
  });
  const minimumSummary = drafts
    .map(({ title }, index) => `第${index + 1}集 ${title.padEnd(1, 'x')}：x`)
    .join('\n');
  const boundedPreamble = sourcePreamble
    ? (compactPartFacts(
        [sourcePreamble],
        (preamble) =>
          scriptPromptFits(snapshot, scriptDesignSpec, designInput(minimumSummary, preamble)),
        () => '',
      ) ?? '')
    : '';
  const summary = compactPartFacts(
    drafts.map(({ summary }) => summary),
    (text) => scriptPromptFits(snapshot, scriptDesignSpec, designInput(text, boundedPreamble)),
    (index) => `第${index + 1}集 ${drafts[index]!.title}：`,
  );
  if (summary === null) return { state: 'failed', error: 'MODEL_CONTEXT_BUDGET_INSUFFICIENT' };
  const design = await runStage(
    run,
    scriptDesignSpec,
    designInput(summary, boundedPreamble),
    'blueprint-summary',
  );
  if (design.state !== 'succeeded') return design;
  return {
    state: 'succeeded',
    output: {
      schema: 'mio.drama.structure.v1',
      ...design.value,
      items: reuseEpisodeIds(drafts, plan.previousItems),
    },
  };
}

async function extractLongBlueprint(
  run: RunStage,
  plan: ScriptPromptSource & {
    readonly instruction?: string;
  },
  ends: readonly number[],
  snapshot: ChatRuntimeSnapshot,
  existingBlueprint?: ScriptBlueprint,
): Promise<TaskFailure | { state: 'succeeded'; facts: string[]; blueprint: ScriptBlueprint }> {
  const facts: string[] = [];
  const subjects = new Map<string, StructureSubject>();
  let offset = 0;
  for (const [index, end] of ends.entries()) {
    const result = await runStage(
      run,
      scriptPartFactsSpec,
      {
        project: plan.project,
        text: plan.text.slice(offset, end),
      },
      'source:' + (index + 1),
      index === 0,
    );
    if (result.state !== 'succeeded') return result;
    facts.push(result.value.facts);
    if (!existingBlueprint) mergeSubjects(subjects, result.value.subjects);
    offset = end;
  }

  if (existingBlueprint) return { state: 'succeeded', facts, blueprint: existingBlueprint };
  const verifiedSubjects = [...subjects.values()];
  const instruction = plan.instruction
    ? '\n' + formatDataBlock('instruction', plan.instruction)
    : '';
  const finalizeBlueprint = (text: string) => ({
    sharedContext:
      structureSharedContext({
        project: plan.project,
        text,
      }) + instruction,
    verifiedSubjects,
  });
  const blueprintText = compactPartFacts(
    facts,
    (text) => scriptPromptFits(snapshot, scriptDesignSpec, finalizeBlueprint(text)),
    () => '',
  );
  if (blueprintText === null)
    return { state: 'failed', error: 'MODEL_CONTEXT_BUDGET_INSUFFICIENT' };
  const finalized = await runStage(
    run,
    scriptDesignSpec,
    finalizeBlueprint(blueprintText),
    'blueprint-summary',
  );
  if (finalized.state !== 'succeeded') return finalized;
  return { state: 'succeeded', facts, blueprint: finalized.value };
}

/** Keep a feasible partition by bytes, then spread any extra episode cuts over the free boundaries. */
function outlineBatchEnds(partBytes: readonly number[], target: number) {
  const cuts = new Set<number>([partBytes.length]);
  const optional: number[] = [];
  let bytes = 0;
  for (const [index, size] of partBytes.entries()) {
    if (bytes + size > MAX_EPISODE_TEXT_BYTES) {
      cuts.add(index);
      bytes = 0;
    } else if (index > 0) optional.push(index);
    bytes += size;
  }
  const extra = target - cuts.size;
  for (let i = 1; i <= extra; i++)
    cuts.add(optional[Math.floor((i * optional.length) / (extra + 1))]!);
  return [...cuts]
    .sort((a, b) => a - b)
    .filter((_, i) => (i + 1) % MAX_SCRIPT_BATCH_EPISODES === 0 || i + 1 === target);
}

async function compileLongScript(
  run: RunStage,
  plan: ScriptSplitPlan,
  ends: readonly number[],
  snapshot: ChatRuntimeSnapshot,
  existingBlueprint?: ScriptBlueprint,
): Promise<TaskFailure | { readonly state: 'succeeded'; readonly output: ScriptStructure }> {
  const result = await extractLongBlueprint(
    run,
    { project: plan.project, text: plan.text },
    ends,
    snapshot,
    existingBlueprint,
  );
  if (result.state !== 'succeeded') return result;
  const { facts, blueprint } = result;
  const partBytes = ends.map((end, index) =>
    Buffer.byteLength(plan.text.slice(index === 0 ? 0 : ends[index - 1]!, end)),
  );
  const roster = {
    scriptDesign: blueprint.scriptDesign,
    subjects: blueprint.subjects.map(({ kind, name }) => ({ kind, name })),
  };
  const subjectNames = episodeSubjectNames(blueprint.subjects);
  const drafts: EpisodeDraft[] = [];
  const target = plan.episodeCount ?? Math.min(ends.length, MAX_DRAMA_EPISODES);
  let firstPart = 0;
  let start = 0;
  for (const [index, lastPart] of outlineBatchEnds(partBytes, target).entries()) {
    const first = index * MAX_SCRIPT_BATCH_EPISODES;
    const bytes = partBytes.slice(firstPart, lastPart);
    const input = (text: string) => ({
      sharedContext: structureSharedContext({ project: plan.project, text }, roster),
      subjectNames,
      action: existingBlueprint ? ('script_resplit' as const) : ('script_confirm' as const),
      episodeCount:
        plan.episodeCount === null ? null : Math.min(MAX_SCRIPT_BATCH_EPISODES, target - first),
      episodeDurationSeconds: plan.episodeDurationSeconds,
      instruction: plan.instruction,
      partBytes: bytes,
    });
    const text = compactPartFacts(
      facts.slice(firstPart, lastPart),
      (summary) => scriptPromptFits(snapshot, scriptLongOutlinesSpec, input(summary)),
      (i) => `片段 ${i + 1}：`,
    );
    if (text === null) return { state: 'failed', error: 'MODEL_CONTEXT_BUDGET_INSUFFICIENT' };
    const result = await runStage(
      run,
      scriptLongOutlinesSpec,
      input(text),
      target <= MAX_SCRIPT_BATCH_EPISODES ? 'outlines' : String(index + 1),
    );
    if (result.state !== 'succeeded') return result;
    for (const { outline, endPart } of result.value) {
      const end = ends[firstPart + endPart - 1]!;
      const { episodeNumber, ...details } = outline;
      void episodeNumber;
      drafts.push({ ...details, text: plan.text.slice(start, end) });
      start = end;
    }
    firstPart = lastPart;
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
  run: RunStage,
): Promise<TaskFailure | { readonly state: 'succeeded'; readonly text: string }> {
  const result = await runStage(run, formalEpisodeScriptSpec, task.input, 'formal-episode', true);
  return result.state === 'succeeded' ? { state: 'succeeded', text: result.value } : result;
}

export async function executeScriptTask(
  task: TaskRow,
  snapshot: ChatRuntimeSnapshot,
  { run, persist }: DramaPromptRunner,
  progress?: ScriptProgressWriter,
): Promise<TaskFailure | { readonly state: 'succeeded'; readonly output: ScriptStructure }> {
  const episodeProgress: ScriptProgressWriter | undefined = progress && {
    initialize: (state) => persist(() => progress.initialize(state)),
    episode: (number, state, draft) => persist(() => progress.episode(number, state, draft)),
  };
  const schema = 'mio.drama.structure.v1' as const;

  if (task.action === 'episode_regenerate') {
    const plan = task.input;
    const result = await runStage(
      run,
      episodeRegenerateSpec,
      regeneratePromptInput(plan),
      'rewrite',
      true,
    );
    if (result.state !== 'succeeded') return result;
    const itemId = plan.structure.items[plan.itemIndex]!.itemId;
    return {
      state: 'succeeded',
      output: { schema, ...scriptBlueprint(plan.structure), items: [{ ...result.value, itemId }] },
    };
  }

  if (task.action === 'script_blueprint_refresh') {
    const plan = task.input;
    let blueprint: ScriptBlueprint;
    if (plan.sourcePartEnds) {
      const result = await extractLongBlueprint(run, plan, plan.sourcePartEnds, snapshot);
      if (result.state !== 'succeeded') return result;
      blueprint = result.blueprint;
    } else {
      const result = await runStage(
        run,
        structureBlueprintRefreshSpec,
        {
          sharedContext: structureSharedContext(plan, scriptBlueprint(plan.structure)),
          instruction: plan.instruction,
        },
        'blueprint-refresh',
        true,
      );
      if (result.state !== 'succeeded') return result;
      blueprint = result.value;
    }
    return {
      state: 'succeeded',
      output: {
        ...plan.structure,
        scriptDesign: blueprint.scriptDesign,
        subjects: retainReferencedSubjects(plan.structure, blueprint.subjects),
      },
    };
  }

  if (task.action === 'script_confirm' && task.input.episodeBatchEnds)
    return compileAuthoredEpisodes(run, task.input, task.input.episodeBatchEnds, snapshot);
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
    const result = await runStage(
      run,
      structureBlueprintSpec,
      { sharedContext: structureSharedContext(plan) },
      'blueprint',
      true,
    );
    if (result.state !== 'succeeded') return result;
    const characterNames = result.value.subjects
      .filter(({ kind }) => kind === 'character')
      .map(({ name }) => name);
    const audit = await runStage(
      run,
      structureBlueprintCharacterAuditSpec,
      { source: plan, characterNames },
      'character-audit',
    );
    if (audit.state !== 'succeeded') return audit;
    const known = new Set(characterNames.map((name) => subjectKey('character', name)));
    const subjects = [...result.value.subjects];
    for (const character of audit.value) {
      const key = subjectKey(character.kind, character.name);
      if (known.has(key)) continue;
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
    if (
      task.action === 'script_confirm' &&
      !scriptPromptFits(snapshot, structureOutlinesSpec, outlinesInput)
    )
      return { state: 'failed', error: 'MODEL_CONTEXT_BUDGET_INSUFFICIENT' };
    const outlines = await runStage(
      run,
      structureOutlinesSpec,
      outlinesInput,
      'outlines',
      task.action === 'script_resplit',
    );
    if (outlines.state !== 'succeeded') return outlines;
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
