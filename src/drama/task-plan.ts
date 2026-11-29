import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { estimateTokens } from '../prompts/budget.ts';
import { DramaError } from './contracts.ts';
import type {
  FrozenChat,
  StructurePromptInput,
  TaskAction,
  TaskInput,
} from './script-contracts.ts';
import { structureSpec } from './structure-spec.ts';

/** No speculative model/window fallback. The selected route must declare its window. */
export function planStructure(input: {
  readonly action: TaskAction;
  readonly request: TaskInput;
  readonly snapshot: FrozenChat;
  readonly text: string;
  readonly context: string;
  readonly itemId: string | null;
  readonly previousIds: readonly string[];
}): readonly StructurePromptInput[] {
  const { snapshot, request, action } = input;
  if (snapshot.contextWindow === undefined)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_WINDOW_REQUIRED');
  const count =
    action === 'episode_regenerate'
      ? 1
      : (request.episodeCount ?? (input.previousIds.length === 0 ? 3 : input.previousIds.length));
  const slots = Array.from({ length: count }, (_, index) => ({
    id: input.itemId ?? input.previousIds[index] ?? createId(),
    label: `Episode ${index + 1}`,
  }));
  const base: StructurePromptInput = {
    text: '',
    context: input.context,
    instruction: request.instruction ?? '',
    episodeCount: count,
    episodeDurationSeconds: request.episodeDurationSeconds ?? null,
    slots,
  };
  const spec = structureSpec(action);
  // Reserve the full output cap and room for the only permitted repair request.
  const output = snapshot.maxOutputTokens ?? 1024;
  const builtBase = spec.buildInput(base);
  const fixedTokens =
    estimateTokens(builtBase.system) +
    estimateTokens(builtBase.sharedContext ?? '') +
    output * 2 +
    1024;
  const fits = (text: string) =>
    fixedTokens + estimateTokens(spec.buildInput({ ...base, text }).prompt) <=
    snapshot.contextWindow!;
  if (!fits('')) throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_BUDGET_INSUFFICIENT');
  if (fits(input.text)) return [{ ...base, text: input.text }];
  // Prefer episode/scene/paragraph boundaries; an oversized paragraph is deterministically bisected.
  const parts = input.text
    .split(/(?=^第[^\n]{1,24}[集场幕]|^场景[^\n]{0,40})/mu)
    .flatMap((part) => part.split(/(?<=\n\n)/u));
  const chunks: string[] = [];
  let current = '';
  const append = (part: string): void => {
    if (fits(current + part)) {
      current += part;
      return;
    }
    if (current.length > 0) {
      chunks.push(current);
      current = '';
    }
    if (fits(part)) {
      current = part;
      return;
    }
    const points = Array.from(part);
    if (points.length < 2)
      throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_BUDGET_INSUFFICIENT');
    const middle = Math.floor(points.length / 2);
    append(points.slice(0, middle).join(''));
    append(points.slice(middle).join(''));
  };
  for (const part of parts) append(part);
  if (current.length > 0) chunks.push(current);
  return chunks.map((text) => ({ ...base, text }));
}
