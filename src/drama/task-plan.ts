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
import { splitPromptText } from './prompt-plan.ts';

/** No speculative model/window fallback. The selected route must declare its window. */
export function planStructure(input: {
  readonly action: TaskAction;
  readonly request: TaskInput;
  readonly snapshot: Pick<FrozenChat, 'contextWindow' | 'maxOutputTokens'>;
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
  const fits = (text: string, partial: boolean) =>
    fixedTokens + estimateTokens(spec.buildInput({ ...base, text, partial }).prompt) <=
    snapshot.contextWindow!;
  if (fits(input.text, false)) return [{ ...base, text: input.text }];
  return splitPromptText(input.text, (text) => fits(text, true)).map((text) => ({
    ...base,
    text,
    partial: true,
  }));
}
