import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { HistoryCursor, HistoryQuery } from '../asset-library/contracts.ts';
import { CanvasError } from './contracts.ts';

function invalidQuery(): never {
  throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
}

/** Canvas history scopes the U1 cursor to the authorized canvas that issued it. */
export function canvasHistoryQuery(
  params: URLSearchParams,
  owner: string,
  canvasId: string,
): HistoryQuery {
  for (const key of params.keys()) {
    if (!['mediaType', 'cursor', 'limit'].includes(key) || params.getAll(key).length !== 1)
      invalidQuery();
  }
  const mediaType = params.get('mediaType');
  if (mediaType !== null && mediaType !== 'image' && mediaType !== 'video' && mediaType !== 'audio')
    invalidQuery();
  const limit = params.get('limit');
  if (limit !== null && !/^(?:[1-9]|[1-9][0-9]|100)$/.test(limit)) invalidQuery();
  const raw = params.get('cursor');
  return {
    mediaType,
    limit: limit === null ? 20 : Number(limit),
    cursor: raw === null ? null : historyCursor(sourceCursor(raw, canvasId), owner, mediaType),
  };
}

export function scopedHistoryCursor(canvasId: string, cursor: string | null): string | null {
  return cursor === null
    ? null
    : Buffer.from(JSON.stringify({ canvasId, source: cursor })).toString('base64url');
}

function sourceCursor(raw: string, canvasId: string): string {
  try {
    if (!/^[\w-]{1,1536}$/.test(raw)) return invalidQuery();
    const bytes = Buffer.from(raw, 'base64url');
    if (bytes.toString('base64url') !== raw) return invalidQuery();
    const value = JSON.parse(bytes.toString('utf8')) as {
      canvasId?: unknown;
      source?: unknown;
    } | null;
    if (
      !value ||
      Object.keys(value).length !== 2 ||
      value.canvasId !== canvasId ||
      typeof value.source !== 'string'
    )
      return invalidQuery();
    return value.source;
  } catch {
    return invalidQuery();
  }
}

function historyCursor(
  raw: string,
  owner: string,
  mediaType: HistoryQuery['mediaType'],
): HistoryCursor {
  try {
    if (!/^[\w-]{1,1024}$/.test(raw)) return invalidQuery();
    const bytes = Buffer.from(raw, 'base64url');
    if (bytes.toString('base64url') !== raw) return invalidQuery();
    const cursor = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes),
    ) as Partial<HistoryCursor> | null;
    if (
      !cursor ||
      Object.keys(cursor).length !== 4 ||
      cursor.ownerId !== owner ||
      cursor.mediaType !== mediaType ||
      typeof cursor.historySeq !== 'string' ||
      !/^[1-9][0-9]{0,18}$/.test(cursor.historySeq) ||
      BigInt(cursor.historySeq) > 9223372036854775807n ||
      (cursor.completedAt !== null &&
        (typeof cursor.completedAt !== 'string' ||
          !/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.completedAt) ||
          new Date(cursor.completedAt).toISOString() !==
            cursor.completedAt.replace(/(\.\d{3})\d{3}Z$/, '$1Z')))
    )
      return invalidQuery();
    return {
      ownerId: owner,
      mediaType,
      completedAt: cursor.completedAt,
      historySeq: cursor.historySeq,
    };
  } catch {
    return invalidQuery();
  }
}
