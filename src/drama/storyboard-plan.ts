import { HTTP_STATUS } from '@mio/foundation/http-status';
import { estimateTokens, remainingPromptTokens } from '../prompts/budget.ts';
import type { PromptInput, StructuredPromptSpec } from '../prompts/contracts.ts';
import { DramaError } from './contracts.ts';
import { splitPromptText } from './prompt-plan.ts';
import type { FrozenChat } from './script-contracts.ts';
import { storyboardGenerateSpec, storyboardReworkSpec } from './storyboard-spec.ts';
import type {
  StoryboardGeneratePromptInput,
  StoryboardReworkPlan,
  StoryboardReworkPromptInput,
} from './storyboard-task-contracts.ts';

type PromptBudgetSnapshot = Pick<FrozenChat, 'contextWindow' | 'maxOutputTokens'>;

export function promptBudget<TInput, TOutput>(
  snapshot: PromptBudgetSnapshot,
  spec: Pick<StructuredPromptSpec<TInput, TOutput>, 'maxOutputTokens' | 'repair'>,
): (input: PromptInput) => boolean {
  const { contextWindow, maxOutputTokens } = snapshot;
  if (contextWindow === undefined)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_WINDOW_REQUIRED');
  return (input) =>
    estimateTokens(input.prompt) <=
    remainingPromptTokens(
      { contextWindow, maxOutputTokens },
      input,
      spec.maxOutputTokens,
      Boolean(spec.repair),
    );
}

export function planStoryboardGeneration(
  input: StoryboardGeneratePromptInput,
  snapshot: PromptBudgetSnapshot,
): readonly string[] {
  const spec = storyboardGenerateSpec();
  const fits = promptBudget(snapshot, spec);
  if (fits(spec.buildInput(input))) return [input.text];
  return splitPromptText(input.text, (text) =>
    fits(spec.buildInput({ ...input, text, partial: true })),
  );
}

export function planStoryboardRework(
  input: Omit<StoryboardReworkPromptInput, 'partial'>,
  snapshot: PromptBudgetSnapshot,
): readonly number[] {
  const spec = storyboardReworkSpec();
  const fits = promptBudget(snapshot, spec);
  if (fits(spec.buildInput({ ...input, partial: false }))) return [input.shots.length];
  const ends: number[] = [];
  function split(start: number, end: number): void {
    const shots = input.shots.slice(start, end);
    if (fits(spec.buildInput({ ...input, shots, partial: true }))) {
      ends.push(end);
      return;
    }
    if (end - start < 2) {
      throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_BUDGET_INSUFFICIENT');
    }
    const middle = start + Math.floor((end - start) / 2);
    split(start, middle);
    split(middle, end);
  }
  split(0, input.shots.length);
  return ends;
}

export function* reworkPromptChunks(
  plan: StoryboardReworkPlan,
): Generator<StoryboardReworkPromptInput> {
  let start = 0;
  for (const end of plan.chunkEnds) {
    yield {
      context: plan.context,
      instruction: plan.instruction,
      subjects: plan.subjects,
      shots: plan.shots.slice(start, end),
      mode: plan.mode,
      partial: plan.chunkEnds.length > 1,
      ...(plan.outsideSelection === undefined ? {} : { outsideSelection: plan.outsideSelection }),
      ...(plan.allowedFields === undefined ? {} : { allowedFields: plan.allowedFields }),
    };
    start = end;
  }
}
