import { HTTP_STATUS } from '@mio/foundation/http-status';
import { estimateTokens, remainingPromptTokens } from '../prompts/budget.ts';
import type { PromptInput, StructuredPromptSpec } from '../prompts/contracts.ts';
import { DramaError } from './contracts.ts';
import type { ProjectRow } from './contracts.ts';
import type { StyleSnapshot } from './database.ts';
import type {
  EpisodeRegeneratePlan,
  EpisodeScriptGenerationPlan,
  FrozenChat,
  ScriptBlueprint,
  ScriptPromptSource,
  ScriptSplitPlan,
  ScriptStructure,
  ScriptTaskPlan,
  TaskAction,
  TaskInput,
} from './script-contracts.ts';
import { splitPromptText } from './prompt-plan.ts';
import { MAX_DRAMA_EPISODES } from './script-contracts.ts';
import { MAX_EPISODE_TEXT_BYTES } from './structure-limits.ts';
import {
  dialogueEpisodeBody,
  orderedScriptEpisodes,
  renderDialogueEpisode,
} from './script-dialogue-turn.ts';
import { episodeSubjectNames } from './structure-spec-episode.ts';
import {
  episodeRegenerateSpec,
  formalEpisodeScriptSpec,
  scriptPartFactsSpec,
  structureBlueprintRefreshSpec,
  structureBlueprintSpec,
  structureOutlinesSpec,
  structureSharedContext,
} from './structure-spec.ts';

type PromptBudget = Pick<FrozenChat, 'contextWindow' | 'maxOutputTokens'>;

export function remainingScriptPromptTokens<TInput, TOutput>(
  snapshot: PromptBudget,
  shared: Omit<PromptInput, 'prompt'>,
  spec: Pick<StructuredPromptSpec<TInput, TOutput>, 'maxOutputTokens' | 'repair'>,
): number {
  const { contextWindow, maxOutputTokens } = snapshot;
  if (contextWindow === undefined)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_WINDOW_REQUIRED');
  return remainingPromptTokens(
    { contextWindow, maxOutputTokens },
    shared,
    spec.maxOutputTokens,
    Boolean(spec.repair),
  );
}

export function scriptPromptFits<TInput, TOutput>(
  snapshot: PromptBudget,
  spec: StructuredPromptSpec<TInput, TOutput>,
  input: TInput,
) {
  const built = spec.buildInput(input);
  return estimateTokens(built.prompt) <= remainingScriptPromptTokens(snapshot, built, spec);
}

function requirePromptFit<TInput, TOutput>(
  snapshot: PromptBudget,
  spec: StructuredPromptSpec<TInput, TOutput>,
  input: TInput,
) {
  if (!scriptPromptFits(snapshot, spec, input))
    throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_BUDGET_INSUFFICIENT');
}

export function scriptBlueprint(structure: ScriptStructure): ScriptBlueprint {
  return { scriptDesign: structure.scriptDesign, subjects: structure.subjects };
}

export function regeneratePromptInput(plan: EpisodeRegeneratePlan) {
  const { itemId, text, ...outline } = plan.structure.items[plan.itemIndex]!;
  void itemId;
  const blueprint = scriptBlueprint(plan.structure);
  return {
    sharedContext: structureSharedContext({ project: plan.project, text }, blueprint),
    subjectNames: episodeSubjectNames(blueprint.subjects),
    outline,
    instruction: plan.instruction,
  };
}

export function scriptTaskTemplate(action: TaskAction): string {
  switch (action) {
    case 'script_confirm':
      return structureBlueprintSpec.templateVersion;
    case 'script_resplit':
      return 'drama.script_resplit@v1';
    case 'script_blueprint_refresh':
      return structureBlueprintRefreshSpec.templateVersion;
    case 'episode_regenerate':
      return episodeRegenerateSpec.templateVersion;
  }
}

function currentScriptText(structure: ScriptStructure) {
  if (structure.items.every((item) => !item.text.trim())) return '';
  return structure.items
    .map((item, index) =>
      renderDialogueEpisode(
        index + 1,
        item.title,
        [
          item.summary && '本集摘要：' + item.summary,
          item.keyPlotPoints.length && '剧情要点：' + item.keyPlotPoints.join('、'),
          dialogueEpisodeBody(item.text),
        ]
          .filter(Boolean)
          .join('\n'),
      ),
    )
    .join('\n\n');
}

export function scriptProjectContext(
  project: ProjectRow,
  style: StyleSnapshot,
  episodeDurationSeconds: number | null,
) {
  return JSON.stringify({
    name: project.name,
    visualStyle: project.visualStyle,
    styleName: style.name,
    styleProfile: style.profile,
    creationMode: project.creationMode,
    aspectRatio: project.aspectRatio,
    language: project.language,
    episodeDurationSeconds,
  });
}

export function requireFormalEpisodeScriptBudget(
  input: EpisodeScriptGenerationPlan,
  snapshot: PromptBudget,
) {
  requirePromptFit(snapshot, formalEpisodeScriptSpec, input);
}

/** Freeze source and episode identities at admission. */
export function planStructure({
  action,
  request,
  text,
  project,
  style,
  itemId,
  current,
}: {
  readonly action: TaskAction;
  readonly request: TaskInput;
  readonly text: string;
  readonly project: ProjectRow;
  readonly style: StyleSnapshot;
  readonly itemId: string | null;
  readonly current: ScriptStructure | null;
}): ScriptTaskPlan {
  const episodeDurationSeconds = request.episodeDurationSeconds ?? null;
  const context = scriptProjectContext(project, style, episodeDurationSeconds);
  const instruction = request.instruction ?? '';
  if (action !== 'script_confirm' && current === null)
    throw new DramaError(
      HTTP_STATUS.CONFLICT,
      action === 'script_blueprint_refresh' || text.trim().length > 0
        ? 'STRUCTURE_REQUIRED'
        : 'SCRIPT_REQUIRED',
    );

  if (action === 'episode_regenerate') {
    const itemIndex = current!.items.findIndex((item) => item.itemId === itemId);
    if (itemIndex < 0) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STRUCTURE_ITEM_NOT_FOUND');
    if (current!.items[itemIndex]!.text.trim().length === 0)
      throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_REQUIRED');
    return { action, input: { project: context, structure: current!, itemIndex, instruction } };
  }

  const source = action === 'script_confirm' ? text : currentScriptText(current!);
  if (source.trim().length === 0) throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_REQUIRED');
  if (action === 'script_blueprint_refresh')
    return { action, input: { text: source, project: context, structure: current!, instruction } };
  const plan: ScriptSplitPlan = {
    text: source,
    project: context,
    instruction,
    episodeCount: request.episodeCount ?? null,
    episodeDurationSeconds,
    previousItems: current?.items.map(({ itemId, title }) => ({ itemId, title })) ?? [],
  };
  return action === 'script_confirm'
    ? { action, input: plan }
    : { action, input: { ...plan, blueprint: scriptBlueprint(current!) } };
}

export function titledLongEpisodes(plan: ScriptSplitPlan) {
  const episodes = orderedScriptEpisodes(plan.text);
  return plan.instruction.trim() === '' &&
    (plan.episodeCount === null || plan.episodeCount === episodes.length) &&
    episodes.length <= MAX_DRAMA_EPISODES &&
    episodes.every(
      ({ title, text }) =>
        Array.from(title).length <= 100 &&
        Buffer.byteLength(text) <= MAX_EPISODE_TEXT_BYTES &&
        text.trim(),
    )
    ? episodes
    : [];
}

function planLongSource<T extends ScriptPromptSource>(
  plan: T,
  snapshot: PromptBudget,
  requestedParts = 1,
) {
  const maxLength = Math.ceil(plan.text.length / requestedParts);
  let ends: number[] = [];
  let offset = 0;
  let episodeBytes = 0;
  let minimumEpisodes = 1;
  for (const part of splitPromptText(plan.text, (text) => {
    if (text.length > maxLength || Buffer.byteLength(text) > MAX_EPISODE_TEXT_BYTES) return false;
    return scriptPromptFits(snapshot, scriptPartFactsSpec, { project: plan.project, text });
  })) {
    offset += part.length;
    ends.push(offset);
    const size = Buffer.byteLength(part);
    if (episodeBytes + size > MAX_EPISODE_TEXT_BYTES) {
      minimumEpisodes++;
      episodeBytes = 0;
    }
    episodeBytes += size;
  }
  // A binary split can leave four 180 KiB fragments for a feasible three-episode request.
  // Keep every prompt boundary, adding only the missing cuts at whole code points.
  if (requestedParts > 1 && minimumEpisodes > requestedParts) {
    const cuts = new Set(ends);
    offset = 0;
    episodeBytes = 0;
    for (const point of plan.text) {
      const width = Buffer.byteLength(point);
      if (episodeBytes + width > MAX_EPISODE_TEXT_BYTES) {
        cuts.add(offset);
        episodeBytes = 0;
      }
      offset += point.length;
      episodeBytes += width;
    }
    ends = [...cuts].sort((a, b) => a - b);
  }
  if (ends.length < requestedParts || ends.length > MAX_DRAMA_EPISODES)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_BUDGET_INSUFFICIENT');
  return { ...plan, sourcePartEnds: ends };
}

/** Freeze a bounded source plan before any model dispatch. */
export function prepareScriptTaskBudget(
  plan: ScriptTaskPlan,
  snapshot: PromptBudget,
  current?: ScriptStructure | null,
): ScriptTaskPlan {
  if (plan.action === 'episode_regenerate') {
    requirePromptFit(snapshot, episodeRegenerateSpec, regeneratePromptInput(plan.input));
    return plan;
  }
  if (plan.action === 'script_blueprint_refresh') {
    const fits = scriptPromptFits(snapshot, structureBlueprintRefreshSpec, {
      sharedContext: structureSharedContext(plan.input, scriptBlueprint(plan.input.structure)),
      instruction: plan.input.instruction,
    });
    if (fits) return plan;
    return { action: plan.action, input: planLongSource(plan.input, snapshot) };
  }
  if (plan.action === 'script_confirm') {
    const fits = scriptPromptFits(snapshot, structureBlueprintSpec, {
      sharedContext: structureSharedContext(plan.input),
    });
    if (fits) return plan;
    const parts = titledLongEpisodes(plan.input).length ? 1 : (plan.input.episodeCount ?? 1);
    return { action: plan.action, input: planLongSource(plan.input, snapshot, parts) };
  }
  const { blueprint, episodeCount, episodeDurationSeconds, instruction } = plan.input;
  const fits = scriptPromptFits(snapshot, structureOutlinesSpec, {
    sharedContext: structureSharedContext(plan.input, blueprint),
    subjectNames: episodeSubjectNames(blueprint.subjects),
    action: plan.action,
    episodeCount,
    episodeDurationSeconds,
    instruction,
  });
  if (fits) return plan;
  if (!current) throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_BUDGET_INSUFFICIENT');
  const text = current.items.map((item) => dialogueEpisodeBody(item.text)).join('\n\n');
  return {
    action: plan.action,
    input: planLongSource({ ...plan.input, text }, snapshot, episodeCount ?? 1),
  };
}
