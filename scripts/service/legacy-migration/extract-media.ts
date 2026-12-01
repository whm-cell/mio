import { choice, entity, invalid, maybe, object, uuid } from './input-primitives.ts';
import type { Reader } from './input-primitives.ts';

const mediaLink = object({
  ...entity,
  assetId: maybe(uuid),
  origin: choice('upload', 'result', 'selection', 'unknown'),
  resultId: maybe(uuid),
});

export type LegacyMediaLink = ReturnType<typeof mediaLink>;

/** id identifies the source business position. References to one output must supply resultId. */
export const link: Reader<LegacyMediaLink> = (value, path) => {
  const parsed = mediaLink(value, path);
  if ((parsed.origin === 'result') !== (parsed.resultId !== null))
    return invalid(path, 'RESULT_LINK_INVALID');
  return parsed;
};

export const mediaType = choice('image', 'video', 'audio');
