import { HTTP_STATUS } from '@mio/foundation/http-status';
import { estimateTokens } from '../prompts/budget.ts';
import type { PromptInput } from '../prompts/contracts.ts';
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

function promptBudget(snapshot: PromptBudgetSnapshot): (input: PromptInput) => boolean {
  const window = snapshot.contextWindow;
  if (window === undefined) {
    throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_WINDOW_REQUIRED');
  }
  // Reserve the selected route's output plus the original output and diagnostics for its repair.
  const reserve = (snapshot.maxOutputTokens ?? 1024) * 2 + 1024;
  return (input) =>
    reserve +
      estimateTokens(input.system) +
      estimateTokens(input.sharedContext ?? '') +
      estimateTokens(input.prompt) <=
    window;
}

export function planStoryboardGeneration(
  input: StoryboardGeneratePromptInput,
  snapshot: PromptBudgetSnapshot,
): readonly string[] {
  const fits = promptBudget(snapshot);
  return splitPromptText(input.text, (text) =>
    fits(storyboardGenerateSpec.buildInput({ ...input, text })),
  );
}

export function planStoryboardRework(
  input: Omit<StoryboardReworkPromptInput, 'partial'>,
  snapshot: PromptBudgetSnapshot,
): readonly number[] {
  const fits = promptBudget(snapshot);
  if (fits(storyboardReworkSpec.buildInput({ ...input, partial: false })))
    return [input.shots.length];
  const ends: number[] = [];
  function split(start: number, end: number): void {
    const shots = input.shots.slice(start, end);
    if (fits(storyboardReworkSpec.buildInput({ ...input, shots, partial: true }))) {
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
    };
    start = end;
  }
}
