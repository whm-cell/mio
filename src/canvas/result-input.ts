import { HTTP_STATUS } from '@mio/foundation/http-status';
import { CanvasError, canvasId } from './contracts.ts';
import { CANVAS_SAVE_BODY_LIMIT } from './document.ts';

export class CanvasOutputConflict extends CanvasError {
  readonly currentOutputVersion: string;
  constructor(version: string) {
    super(HTTP_STATUS.CONFLICT, 'OUTPUT_VERSION_CONFLICT');
    this.currentOutputVersion = version;
  }
}
function invalid(code = 'BODY_INVALID'): never {
  throw new CanvasError(HTTP_STATUS.BAD_REQUEST, code);
}
export function nodeId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value ||
    !value.isWellFormed() ||
    Buffer.byteLength(value) > 255 ||
    /[\u0000-\u001f\u007f-\u009f]/u.test(value)
  )
    invalid('NODE_ID_INVALID');
  return value;
}
function resultObject(value: unknown, keys: readonly string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const body = value as Record<string, unknown>;
  if (Object.keys(body).length !== keys.length || keys.some((k) => !Object.hasOwn(body, k)))
    invalid();
  return body;
}
function version(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^(?:0|[1-9][0-9]{0,18})$/.test(value) ||
    BigInt(value) > 9223372036854775807n
  )
    invalid('OUTPUT_VERSION_INVALID');
  return value;
}
export type ResultSource =
  | { kind: 'generation_history'; historyId: string }
  | { kind: 'personal_library'; libraryItemId: string }
  | { kind: 'direct_upload'; assetId: string };
function source(value: unknown): ResultSource {
  if (!value || typeof value !== 'object') invalid();
  const kind = (value as Record<string, unknown>).kind;
  if (kind === 'generation_history')
    return { kind, historyId: canvasId(resultObject(value, ['kind', 'historyId']).historyId) };
  if (kind === 'personal_library')
    return {
      kind,
      libraryItemId: canvasId(resultObject(value, ['kind', 'libraryItemId']).libraryItemId),
    };
  if (kind === 'direct_upload')
    return { kind, assetId: canvasId(resultObject(value, ['kind', 'assetId']).assetId) };
  return invalid();
}
export function resultCreation(value: unknown) {
  const text = Boolean(value && typeof value === 'object' && Object.hasOwn(value, 'text'));
  const body = resultObject(
    value,
    text
      ? ['requestId', 'expectedOutputVersion', 'text', 'select']
      : ['requestId', 'expectedOutputVersion', 'assetId', 'source', 'select'],
  );
  const input = {
    requestId: canvasId(body.requestId),
    expectedOutputVersion: version(body.expectedOutputVersion),
    select: body.select,
  };
  if (typeof input.select !== 'boolean') invalid();
  let result;
  if (text) {
    if (typeof body.text !== 'string' || !body.text.isWellFormed() || body.text.includes('\u0000'))
      invalid('TEXT_INVALID');
    result = { ...input, select: input.select, text: body.text };
  } else
    result = {
      ...input,
      select: input.select,
      assetId: canvasId(body.assetId),
      source: source(body.source),
    };
  if (Buffer.byteLength(JSON.stringify(result)) > CANVAS_SAVE_BODY_LIMIT)
    throw new CanvasError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'BODY_TOO_LARGE');
  return result;
}
export function resultSelection(value: unknown) {
  const body = resultObject(value, ['requestId', 'expectedOutputVersion', 'resultId']);
  return {
    requestId: canvasId(body.requestId),
    expectedOutputVersion: version(body.expectedOutputVersion),
    resultId: canvasId(body.resultId),
  };
}
export function resultAssets(value: unknown) {
  const body = resultObject(value, ['assetIds']);
  if (!Array.isArray(body.assetIds) || body.assetIds.length < 1 || body.assetIds.length > 100)
    invalid();
  return [...new Set(body.assetIds.map(canvasId))];
}
