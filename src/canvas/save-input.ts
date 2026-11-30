import { HTTP_STATUS } from '@mio/foundation/http-status';
import { CanvasError, canvasId, canvasName } from './contracts.ts';
import { CANVAS_SAVE_BODY_LIMIT, canvasDocument } from './document.ts';

/** Freeze accepted values before borrowing a connection; caller mutation cannot change a save. */
export function canvasSave(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  const body = value as Record<string, unknown>;
  const keys = Object.keys(body);
  if (
    !Object.hasOwn(body, 'requestId') ||
    !Object.hasOwn(body, 'baseRevision') ||
    (!Object.hasOwn(body, 'title') && !Object.hasOwn(body, 'document')) ||
    keys.some((key) => !['requestId', 'baseRevision', 'title', 'document'].includes(key))
  )
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  const base = body.baseRevision;
  if (
    typeof base !== 'string' ||
    !/^(?:0|[1-9][0-9]{0,18})$/.test(base) ||
    BigInt(base) > 9223372036854775807n
  )
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'REVISION_INVALID');
  const input: { requestId: string; baseRevision: string; title?: string; documentJSON?: string } =
    {
      requestId: canvasId(body.requestId),
      baseRevision: base,
    };
  if (Object.hasOwn(body, 'title')) input.title = canvasName(body.title);
  if (Object.hasOwn(body, 'document')) input.documentJSON = canvasDocument(body.document);
  const frame = JSON.stringify({
    requestId: input.requestId,
    baseRevision: base,
    ...(input.title === undefined ? {} : { title: input.title }),
  });
  const wire =
    input.documentJSON === undefined
      ? frame
      : frame.slice(0, -1) + ',"document":' + input.documentJSON + '}';
  if (Buffer.byteLength(wire) > CANVAS_SAVE_BODY_LIMIT)
    throw new CanvasError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'BODY_TOO_LARGE');
  return input;
}
