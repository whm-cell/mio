import { HTTP_STATUS } from '@mio/foundation/http-status';
import { estimateTokens, remainingPromptTokens } from '../prompts/budget.ts';
import { formatDataBlock } from '../prompts/envelope.ts';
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
import {
  MAX_DRAMA_EPISODES,
  MAX_SCRIPT_BATCH_EPISODES,
  MAX_SCRIPT_PART_CODE_POINTS,
} from './script-contracts.ts';
import { countCodePoints } from './imports/limits.ts';
import { MAX_EPISODE_TEXT_BYTES } from './structure-limits.ts';
import {
  dialogueEpisodeBody,
  orderedEpisodeSections,
  orderedScriptEpisodes,
  renderDialogueEpisode,
} from './script-dialogue-turn.ts';
import { episodeSubjectNames } from './structure-spec-episode.ts';
import {
  episodeRegenerateSpec,
  formalEpisodeScriptSpec,
  scriptDesignSpec,
  scriptEpisodeBatchSpec,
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
  const { scriptDesign, subjects } = plan.structure;
  const referenced = {
    character: new Set(outline.characters),
    scene: new Set(outline.scenes),
    prop: new Set(outline.props),
  };
  return {
    sharedContext: structureSharedContext(
      { project: plan.project, text },
      {
        scriptDesign,
        subjects: subjects.filter(({ kind, name }) => referenced[kind].has(name)),
      },
    ),
    subjectNames: episodeSubjectNames(subjects),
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
  if (plan.instruction.trim() !== '') return [];
  const episodes = orderedScriptEpisodes(plan.text);
  return (plan.episodeCount === null || plan.episodeCount === episodes.length) &&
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

function planEpisodeBatches(
  episodes: ReturnType<typeof orderedScriptEpisodes>,
  project: string,
  snapshot: PromptBudget,
) {
  const ends: number[] = [];
  let start = 0;
  while (start < episodes.length) {
    let points = 0;
    let end = start;
    while (end < episodes.length && end - start < MAX_SCRIPT_BATCH_EPISODES) {
      const { title, text } = episodes[end]!;
      points += countCodePoints(title) + countCodePoints(text);
      if (
        points > MAX_SCRIPT_PART_CODE_POINTS ||
        !scriptPromptFits(snapshot, scriptEpisodeBatchSpec, {
          project,
          firstEpisodeNumber: start + 1,
          episodes: episodes.slice(start, end + 1),
        })
      )
        break;
      end++;
    }
    if (end === start)
      throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_BUDGET_INSUFFICIENT');
    ends.push(end);
    start = end;
  }
  // Budget at least one ASCII character for each missing title and each compacted summary.
  // These minimum sizes are never sent to the model.
  requirePromptFit(snapshot, scriptDesignSpec, {
    sharedContext: formatDataBlock(
      'episode_summaries',
      episodes.map(({ title }, i) => `第${i + 1}集 ${title.padEnd(1, 'x')}：x`).join('\n'),
    ),
    verifiedSubjects: [],
  });
  return ends;
}

/** Prefer whole lines at the output boundary. A single longer line splits only at code points. */
function* sourceBlocks(text: string, size: number) {
  const points = Array.from(text);
  const lastContent = countCodePoints(text.trimEnd()) - 1;
  let start = 0;
  while (start < points.length) {
    let end = Math.min(start + size, points.length);
    if (end < points.length) {
      // Keep separators with real content, including when a paragraph fills the previous block.
      end = Math.min(end, lastContent);
      const line = points.slice(start, end).lastIndexOf('\n');
      if (line > 0 && points.slice(start, start + line).some((point) => point.trim()))
        end = start + line + 1;
      if (end <= start)
        throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_BUDGET_INSUFFICIENT');
    }
    yield points.slice(start, end).join('');
    start = end;
  }
}

function planLongSource<T extends ScriptPromptSource>(
  plan: T,
  snapshot: PromptBudget,
  split?: { readonly episodeCount: number | null; readonly sections: readonly string[] },
) {
  let ends: number[] = [];
  let offset = 0;
  let episodeBytes = 0;
  let minimumEpisodes = 1;
  const fits = (text: string) =>
    Buffer.byteLength(text) <= MAX_EPISODE_TEXT_BYTES &&
    scriptPromptFits(snapshot, scriptPartFactsSpec, { project: plan.project, text });
  // Refresh keeps its original window-based segmentation.
  const requestedParts = split?.episodeCount;
  let blockSize = MAX_SCRIPT_PART_CODE_POINTS;
  if (split) {
    const base = scriptPartFactsSpec.buildInput({ project: plan.project, text: '' });
    const available =
      remainingScriptPromptTokens(snapshot, base, scriptPartFactsSpec) -
      estimateTokens(base.prompt);
    const points = countCodePoints(plan.text);
    const target = split.episodeCount ?? 1;
    // Intact source sections already provide one boundary each. Size additional cuts by
    // source token density, then check the actual escaped blocks with splitPromptText.
    blockSize = Math.min(
      blockSize,
      split.sections.length >= target ? points : Math.floor(points / target),
      Math.floor((available * points) / estimateTokens(plan.text)),
    );
    if (!(blockSize > 0))
      throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_BUDGET_INSUFFICIENT');
  }
  for (const section of split?.sections ?? [plan.text]) {
    const blocks = split ? sourceBlocks(section, blockSize) : [section];
    for (const block of blocks) {
      for (const part of splitPromptText(block, fits)) {
        offset += part.length;
        ends.push(offset);
        const size = Buffer.byteLength(part);
        if (episodeBytes + size > MAX_EPISODE_TEXT_BYTES) {
          minimumEpisodes++;
          episodeBytes = 0;
        }
        episodeBytes += size;
      }
    }
  }
  // A binary split can leave four 180 KiB fragments for a feasible three-episode request.
  // Keep every prompt boundary, adding only the missing cuts at whole code points.
  if (typeof requestedParts === 'number' && minimumEpisodes > requestedParts) {
    const cuts = new Set(ends);
    let episodes = 1;
    offset = 0;
    episodeBytes = 0;
    for (const point of plan.text) {
      const width = Buffer.byteLength(point);
      if (episodeBytes + width > MAX_EPISODE_TEXT_BYTES) {
        if (++episodes > requestedParts)
          throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_BUDGET_INSUFFICIENT');
        cuts.add(offset);
        episodeBytes = 0;
      }
      offset += point.length;
      episodeBytes += width;
    }
    ends = [...cuts].sort((a, b) => a - b);
  }
  if (
    split &&
    (ends.length < (requestedParts ?? 1) ||
      ends.some((end, index) => !plan.text.slice(index === 0 ? 0 : ends[index - 1]!, end).trim()))
  )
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
  const withinOutputBudget = countCodePoints(plan.input.text) <= MAX_SCRIPT_PART_CODE_POINTS;
  if (plan.action === 'script_confirm') {
    const episodes = titledLongEpisodes(plan.input);
    if (episodes.length > 0) {
      const episodeBatchEnds = planEpisodeBatches(episodes, plan.input.project, snapshot);
      return { action: plan.action, input: { ...plan.input, episodeBatchEnds } };
    }
    if (
      withinOutputBudget &&
      scriptPromptFits(snapshot, structureBlueprintSpec, {
        sharedContext: structureSharedContext(plan.input),
      })
    )
      return plan;
    const { text, episodeCount } = plan.input;
    const headings = orderedEpisodeSections(text);
    // A manuscript with more headings than any possible final series is raw material.
    // Pack its short sections by the same input/output budgets as an untitled manuscript.
    const source =
      headings.length > 1 && headings.length <= MAX_DRAMA_EPISODES
        ? text.slice(headings[0]!.start)
        : text;
    const sections =
      headings.length > 1 && headings.length <= MAX_DRAMA_EPISODES
        ? headings.map(({ start, end }) => text.slice(start, end))
        : [text];
    const input = planLongSource({ ...plan.input, text: source }, snapshot, {
      episodeCount,
      sections,
    });
    // Even the shortest ordered facts require one character per part plus separators.
    requirePromptFit(snapshot, scriptDesignSpec, {
      sharedContext: structureSharedContext({
        project: input.project,
        text: 'x\n'.repeat(input.sourcePartEnds.length).trimEnd(),
      }),
      verifiedSubjects: [],
    });
    return { action: plan.action, input };
  }
  const { blueprint, episodeCount, episodeDurationSeconds, instruction } = plan.input;
  const fits =
    withinOutputBudget &&
    scriptPromptFits(snapshot, structureOutlinesSpec, {
      sharedContext: structureSharedContext(plan.input, blueprint),
      subjectNames: episodeSubjectNames(blueprint.subjects),
      action: plan.action,
      episodeCount,
      episodeDurationSeconds,
      instruction,
    });
  if (fits) return plan;
  if (!current) throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_BUDGET_INSUFFICIENT');
  // A hand-edited episode may have no body. Preserve its separators alongside content,
  // without counting it as a usable boundary for the requested split.
  const sections: string[] = [];
  for (const [i, item] of current.items.entries()) {
    const section = (i === 0 ? '' : '\n\n') + dialogueEpisodeBody(item.text);
    const last = sections.length - 1;
    if (last >= 0 && (!section.trim() || !sections[last]!.trim())) sections[last] += section;
    else sections.push(section);
  }
  const text = sections.join('');
  return {
    action: plan.action,
    input: planLongSource({ ...plan.input, text }, snapshot, { episodeCount, sections }),
  };
}
