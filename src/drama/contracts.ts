import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';

export class DramaError extends HttpError<string> {}

export class DramaRevisionConflict extends DramaError {
  readonly currentRevision: string;
  constructor(currentRevision: string) {
    super(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
    this.currentRevision = currentRevision;
  }
}

export class DramaNotFound extends DramaError {
  constructor(code = 'DRAMA_NOT_FOUND') {
    super(HTTP_STATUS.NOT_FOUND, code);
  }
}

export type SubjectType = 'character' | 'scene' | 'prop';
export type MediaSource =
  | { kind: 'generation_history'; historyId: string }
  | { kind: 'personal_library'; libraryItemId: string }
  | { kind: 'direct_upload'; assetId: string };
export type EpisodeStatus =
  'draft' | 'scripted' | 'extracted' | 'storyboarded' | 'editing' | 'edited';

export const SUBJECT_TYPES: readonly SubjectType[] = ['character', 'scene', 'prop'];
export const EPISODE_STATUSES: readonly EpisodeStatus[] = [
  'draft',
  'scripted',
  'extracted',
  'storyboarded',
  'editing',
  'edited',
];

export function dramaId(value: unknown, code = 'ID_INVALID'): string {
  if (typeof value !== 'string' || !isUuidV4(value.toLowerCase()))
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, code);
  return value.toLowerCase();
}

export function dramaRequestId(value: unknown): string {
  return dramaId(value, 'REQUEST_ID_INVALID');
}

export function dramaRevision(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^(?:0|[1-9][0-9]{0,18})$/.test(value) ||
    BigInt(value) > 9223372036854775807n
  )
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'REVISION_INVALID');
  return value;
}

export function dramaText(
  value: unknown,
  code: string,
  maxBytes: number,
  options: { allowEmpty?: boolean } = {},
): string {
  if (typeof value !== 'string') throw new DramaError(HTTP_STATUS.BAD_REQUEST, code);
  const text = value.normalize('NFC');
  if (
    !text.isWellFormed() ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text) ||
    Buffer.byteLength(text) > maxBytes ||
    (!options.allowEmpty && !text.trim())
  )
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, code);
  return text.trim();
}

export function dramaName(value: unknown, code = 'NAME_INVALID', maxBytes = 180): string {
  return dramaText(value, code, maxBytes);
}

export function dramaBody(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  return value as Record<string, unknown>;
}

export function dramaKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
) {
  for (const key of Object.keys(value))
    if (!required.includes(key) && !optional.includes(key))
      throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  for (const key of required)
    if (!Object.hasOwn(value, key)) throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
}

export function dramaOptionalText(value: unknown, code: string, maxBytes: number): string {
  return dramaText(value, code, maxBytes, { allowEmpty: true });
}

export function dramaFlatObject(value: unknown, code = 'BODY_INVALID'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, code);
  const record = value as Record<string, unknown>;
  if (JSON.stringify(record).length > 16384) throw new DramaError(HTTP_STATUS.BAD_REQUEST, code);
  return record;
}

export function dramaAssetIds(value: unknown, max = 32): string[] {
  if (!Array.isArray(value) || value.length > max)
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'ASSET_IDS_INVALID');
  const ids = value.map((item) => dramaId(item, 'ASSET_IDS_INVALID'));
  if (new Set(ids).size !== ids.length)
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'ASSET_IDS_INVALID');
  return ids;
}

export function dramaSubjectType(value: unknown): SubjectType {
  if (typeof value !== 'string' || !SUBJECT_TYPES.includes(value as SubjectType))
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'SUBJECT_TYPE_INVALID');
  return value as SubjectType;
}

/** Server-resolved provenance; an asset id alone never authorizes a new selection. */
export function mediaSourceKind(source: MediaSource): 'upload' | 'history' | 'library' {
  return source.kind === 'direct_upload'
    ? 'upload'
    : source.kind === 'generation_history'
      ? 'history'
      : 'library';
}

export function dramaMediaSource(value: unknown): MediaSource {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_SOURCE_INVALID');
  const source = value as Record<string, unknown>;
  if (source.kind === 'generation_history') {
    if (Object.keys(source).length !== 2 || !Object.hasOwn(source, 'historyId'))
      throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_SOURCE_INVALID');
    return {
      kind: 'generation_history',
      historyId: dramaId(source.historyId, 'HISTORY_ID_INVALID'),
    };
  }
  if (source.kind === 'personal_library') {
    if (Object.keys(source).length !== 2 || !Object.hasOwn(source, 'libraryItemId'))
      throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_SOURCE_INVALID');
    return {
      kind: 'personal_library',
      libraryItemId: dramaId(source.libraryItemId, 'LIBRARY_ITEM_ID_INVALID'),
    };
  }
  if (source.kind === 'direct_upload') {
    if (Object.keys(source).length !== 2 || !Object.hasOwn(source, 'assetId'))
      throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_SOURCE_INVALID');
    return { kind: 'direct_upload', assetId: dramaId(source.assetId, 'ASSET_ID_INVALID') };
  }
  throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_SOURCE_INVALID');
}

export function dramaEpisodeStatus(value: unknown): EpisodeStatus {
  if (typeof value !== 'string' || !EPISODE_STATUSES.includes(value as EpisodeStatus))
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'EPISODE_STATUS_INVALID');
  return value as EpisodeStatus;
}

export function dramaPageQuery(
  query: URLSearchParams,
  allowed: readonly string[] = ['q', 'cursor', 'limit'],
) {
  for (const key of query.keys())
    if (!allowed.includes(key) || query.getAll(key).length !== 1)
      throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  const rawLimit = query.get('limit') ?? '50';
  if (!/^(?:[1-9]|[1-9][0-9]|100)$/.test(rawLimit))
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  const q = query.has('q') ? dramaName(query.get('q'), 'QUERY_INVALID', 512).toLowerCase() : '';
  const cursor = query.get('cursor');
  if (cursor !== null && (!cursor || cursor.length > 2048))
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'CURSOR_INVALID');
  return { q, cursor, limit: Number(rawLimit) };
}

export function statusAdvance(from: EpisodeStatus, to: EpisodeStatus): void {
  const fromIndex = EPISODE_STATUSES.indexOf(from);
  const toIndex = EPISODE_STATUSES.indexOf(to);
  if (to === 'editing') throw new DramaError(HTTP_STATUS.CONFLICT, 'EDITING_TRANSITION_DENIED');
  if (toIndex < fromIndex) throw new DramaError(HTTP_STATUS.CONFLICT, 'EPISODE_STATUS_REGRESSION');
}

export function dramaHistorySourceIds(value: unknown): string[] {
  return dramaAssetIds(value, 64);
}
