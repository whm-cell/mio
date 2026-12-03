import { HTTP_STATUS } from '@mio/foundation/http-status';
import { estimateTokens } from '../prompts/budget.ts';
import type { PromptInput } from '../prompts/contracts.ts';
import { DramaError } from './contracts.ts';
import type { ProjectRow } from './contracts.ts';
import type {
  EpisodeRegeneratePlan,
  FrozenChat,
  ScriptBlueprint,
  ScriptSplitPlan,
  ScriptStructure,
  ScriptTaskPlan,
  TaskAction,
  TaskInput,
} from './script-contracts.ts';
import { episodeSubjectNames } from './structure-spec-episode.ts';
import {
  episodeRegenerateSpec,
  structureBlueprintSpec,
  structureOutlinesSpec,
  structureSharedContext,
} from './structure-spec.ts';

type PromptBudget = Pick<FrozenChat, 'contextWindow' | 'maxOutputTokens'>;

export function remainingScriptPromptTokens(
  snapshot: PromptBudget,
  shared: Omit<PromptInput, 'prompt'>,
): number {
  if (snapshot.contextWindow === undefined)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_WINDOW_REQUIRED');
  // Reserve both the completion and its copy in the one permitted repair prompt.
  return (
    snapshot.contextWindow -
    (snapshot.maxOutputTokens ?? 1024) * 2 -
    1024 -
    estimateTokens(shared.system) -
    estimateTokens(shared.sharedContext ?? '')
  );
}

function requirePromptFit(snapshot: PromptBudget, built: PromptInput) {
  if (estimateTokens(built.prompt) > remainingScriptPromptTokens(snapshot, built))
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
      return 'drama.script_resplit@v2';
    case 'episode_regenerate':
      return episodeRegenerateSpec.templateVersion;
  }
}

/** Freeze source and episode identities at admission. */
export function planStructure({
  action,
  request,
  text,
  project,
  itemId,
  current,
}: {
  readonly action: TaskAction;
  readonly request: TaskInput;
  readonly text: string;
  readonly project: ProjectRow;
  readonly itemId: string | null;
  readonly current: ScriptStructure | null;
}): ScriptTaskPlan {
  const episodeDurationSeconds = request.episodeDurationSeconds ?? null;
  const context = JSON.stringify({
    name: project.name,
    visualStyle: project.visualStyle,
    creationMode: project.creationMode,
    aspectRatio: project.aspectRatio,
    language: project.language,
    episodeDurationSeconds,
  });
  const instruction = request.instruction ?? '';
  if (action !== 'script_confirm' && current === null)
    throw new DramaError(
      HTTP_STATUS.CONFLICT,
      text.trim().length > 0 ? 'STRUCTURE_REQUIRED' : 'SCRIPT_REQUIRED',
    );

  if (action === 'episode_regenerate') {
    const itemIndex = current!.items.findIndex((item) => item.itemId === itemId);
    if (itemIndex < 0) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'STRUCTURE_ITEM_NOT_FOUND');
    if (current!.items[itemIndex]!.text.trim().length === 0)
      throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_REQUIRED');
    return { action, input: { project: context, structure: current!, itemIndex, instruction } };
  }

  const source =
    action === 'script_resplit' && text.trim().length === 0
      ? current!.items.map((item) => item.text).join('\n\n')
      : text;
  if (source.trim().length === 0) throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_REQUIRED');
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

/** Preflight the selected route before admitting the first complete-source stage. */
export function requireScriptTaskBudget(plan: ScriptTaskPlan, snapshot: PromptBudget) {
  if (plan.action === 'episode_regenerate') {
    requirePromptFit(snapshot, episodeRegenerateSpec.buildInput(regeneratePromptInput(plan.input)));
    return;
  }
  if (plan.action === 'script_confirm') {
    requirePromptFit(
      snapshot,
      structureBlueprintSpec.buildInput({ sharedContext: structureSharedContext(plan.input) }),
    );
    return;
  }
  const { blueprint, episodeCount, episodeDurationSeconds, instruction } = plan.input;
  requirePromptFit(
    snapshot,
    structureOutlinesSpec.buildInput({
      sharedContext: structureSharedContext(plan.input, blueprint),
      subjectNames: episodeSubjectNames(blueprint.subjects),
      action: plan.action,
      episodeCount,
      episodeDurationSeconds,
      instruction,
    }),
  );
}
