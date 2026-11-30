import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';

/** Both script and subject planning split before any outbound request, never after a failure. */
export function splitPromptText(text: string, fits: (text: string) => boolean): readonly string[] {
  if (!fits('')) throw new DramaError(HTTP_STATUS.CONFLICT, 'MODEL_CONTEXT_BUDGET_INSUFFICIENT');
  if (fits(text)) return [text];
  const parts = text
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
  return chunks;
}
