import type { ChatRuntimeSnapshot } from '../providers/contracts.ts';
import type { PromptInput } from './contracts.ts';

export const STRUCTURED_OUTPUT_BUDGET = 16_384;
export const LONG_STRUCTURED_OUTPUT_BUDGET = 32_768;

export function effectiveOutputBudget(
  modelMaxOutputTokens: number,
  taskOutputBudget: number,
): number {
  return Math.min(modelMaxOutputTokens, taskOutputBudget);
}

export function remainingPromptTokens(
  snapshot: Pick<ChatRuntimeSnapshot, 'contextWindow' | 'maxOutputTokens'> & {
    readonly contextWindow: number;
  },
  shared: Omit<PromptInput, 'prompt'>,
  taskOutputBudget: number,
  hasRepair: boolean,
): number {
  const { contextWindow, maxOutputTokens } = snapshot;
  return (
    contextWindow -
    effectiveOutputBudget(maxOutputTokens, taskOutputBudget) * (hasRepair ? 2 : 1) -
    1024 -
    estimateTokens(shared.system) -
    estimateTokens(shared.sharedContext ?? '')
  );
}

/** Deterministic heuristic only; callers own window limits and semantic chunking. */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const point of text) {
    if (point.codePointAt(0)! <= 0x7f) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 4) + nonAscii;
}
