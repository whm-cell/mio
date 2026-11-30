import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { HistoryCursor, HistoryQuery } from '../asset-library/contracts.ts';
import { CanvasError } from './contracts.ts';

function invalidQuery(): never {
  throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
}

/** Canvas history consumes the same account and media filter cursor as U1. */
export function canvasHistoryQuery(params: URLSearchParams, owner: string): HistoryQuery {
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
    cursor: raw === null ? null : historyCursor(raw, owner, mediaType),
  };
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
