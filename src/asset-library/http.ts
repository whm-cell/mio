import type { IncomingMessage, ServerResponse } from 'node:http';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { readJsonBody, RequestBodyError } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import { PersonalLibraryError } from '../personal-library/contracts.ts';
import { parseDownloadManifest, parseDownloadResolve } from './download-http.ts';
import { AssetLibraryError } from './contracts.ts';
import type {
  HistoryClear,
  HistoryCursor,
  HistoryDeletion,
  HistoryQuery,
  MediaType,
  ResolveInput,
} from './contracts.ts';
import type { RecycleCursor, RecycleQuery, RecycleSelection } from './recycle-contracts.ts';
import type { AssetLibraryService } from './service.ts';

class QueryError extends Error {}
function mediaType(value: unknown): value is MediaType {
  return value === 'image' || value === 'video' || value === 'audio';
}
function listParameters(params: URLSearchParams, keys: readonly string[]) {
  for (const key of params.keys()) {
    if (!keys.includes(key) || params.getAll(key).length !== 1) throw new QueryError();
  }
  const rawLimit = params.get('limit');
  if (rawLimit !== null && !/^(?:[1-9]|[1-9][0-9]|100)$/.test(rawLimit)) throw new QueryError();
  return { limit: rawLimit === null ? 20 : Number(rawLimit), cursor: params.get('cursor') };
}
function decodeCursor(value: string, ownerId: string): Record<string, unknown> {
  try {
    if (value.length > 1024 || !/^[\w-]+$/.test(value)) throw new QueryError();
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) throw new QueryError();
    const cursor: unknown = JSON.parse(bytes.toString('utf8'));
    if (
      !cursor ||
      typeof cursor !== 'object' ||
      Array.isArray(cursor) ||
      !('ownerId' in cursor) ||
      cursor.ownerId !== ownerId
    )
      throw new QueryError();
    return cursor as Record<string, unknown>;
  } catch {
    throw new QueryError();
  }
}
function microsecondTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value.replace(/(\.\d{3})\d{3}Z$/, '$1Z')
  );
}
function parseHistoryQuery(params: URLSearchParams, ownerId: string): HistoryQuery {
  const { limit, cursor: rawCursor } = listParameters(params, [
    'mediaType',
    'source',
    'cursor',
    'limit',
  ]);
  const type = params.get('mediaType');
  if (type !== null && !mediaType(type)) throw new QueryError();
  const source = params.get('source');
  if (source !== null && source !== 'workbench') throw new QueryError();
  if (rawCursor === null) return { mediaType: type, source, limit, cursor: null };
  const cursor = decodeCursor(rawCursor, ownerId);
  if (
    Object.keys(cursor).length !== 5 ||
    cursor.source !== source ||
    cursor.mediaType !== type ||
    typeof cursor.historySeq !== 'string' ||
    !/^[1-9][0-9]{0,18}$/.test(cursor.historySeq) ||
    BigInt(cursor.historySeq) > 9223372036854775807n ||
    (cursor.completedAt !== null && !microsecondTimestamp(cursor.completedAt))
  )
    throw new QueryError();
  return { mediaType: type, source, limit, cursor: cursor as unknown as HistoryCursor };
}
function parseRecycleQuery(params: URLSearchParams, ownerId: string): RecycleQuery {
  const { limit, cursor: rawCursor } = listParameters(params, ['cursor', 'limit']);
  if (rawCursor === null) return { limit, cursor: null };
  const cursor = decodeCursor(rawCursor, ownerId);
  if (
    Object.keys(cursor).length !== 3 ||
    typeof cursor.batchId !== 'string' ||
    !isUuidV4(cursor.batchId) ||
    !microsecondTimestamp(cursor.deletedAt)
  )
    throw new QueryError();
  return { limit, cursor: cursor as unknown as RecycleCursor };
}
function ids(value: unknown, allowEmpty: boolean): readonly string[] {
  if (
    !Array.isArray(value) ||
    (!allowEmpty && value.length === 0) ||
    value.length > 200 ||
    value.some((id: unknown) => typeof id !== 'string' || !isUuidV4(id)) ||
    new Set(value).size !== value.length
  )
    throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  return value as string[];
}
function parseRequestId(value: Record<string, unknown>, allowed: readonly string[]): string {
  if (
    Object.keys(value).some((key) => !allowed.includes(key)) ||
    typeof value.requestId !== 'string' ||
    !isUuidV4(value.requestId)
  )
    throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  return value.requestId;
}
function parseDeletion(value: Record<string, unknown>): HistoryDeletion {
  return {
    requestId: parseRequestId(value, ['requestId', 'historyIds']),
    historyIds: ids(value.historyIds, false),
  };
}
function parseHistoryClear(value: Record<string, unknown>): HistoryClear {
  const requestId = parseRequestId(value, ['requestId', 'source', 'mediaType']);
  if (value.source !== 'workbench' || !mediaType(value.mediaType))
    throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  return { requestId, source: value.source, mediaType: value.mediaType };
}
function parseRecycleSelection(value: Record<string, unknown>): RecycleSelection {
  return {
    requestId: parseRequestId(value, ['requestId', 'batchIds']),
    batchIds: ids(value.batchIds, false),
  };
}
function parseResolve(value: Record<string, unknown>): ResolveInput {
  if (
    Object.keys(value).some(
      (key) =>
        !['assetIds', 'materialIds', 'canvasId', 'dramaProjectId', 'historyId', 'turnId'].includes(
          key,
        ),
    )
  )
    throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  const assetIds = ids(value.assetIds, true);
  const materialIds = value.materialIds === undefined ? [] : ids(value.materialIds, true);
  if (assetIds.length + materialIds.length === 0 || assetIds.length + materialIds.length > 200)
    throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  const contexts = [value.canvasId, value.dramaProjectId, value.historyId, value.turnId].filter(
    (id) => id !== undefined,
  );
  if (contexts.length > 1 || contexts.some((id) => typeof id !== 'string' || !isUuidV4(id)))
    throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  const contextId = value.canvasId === undefined ? value.dramaProjectId : value.canvasId;
  return {
    assetIds,
    materialIds,
    ...(value.historyId === undefined ? {} : { historyId: value.historyId as string }),
    ...(value.turnId === undefined ? {} : { turnId: value.turnId as string }),
    context:
      contextId === undefined
        ? null
        : {
            type: value.canvasId === undefined ? 'drama_project' : 'canvas',
            id: contextId as string,
          },
  };
}

const routeEntries = [
  ['/api/v1/asset-history', 'history'],
  ['/api/v1/asset-history/deletions', 'deletions'],
  ['/api/v1/asset-history/clear', 'clear'],
  ['/api/v1/assets/resolve', 'resolve'],
  ['/api/v1/downloads/resolve', 'downloadResolve'],
  ['/api/v1/downloads/manifest', 'downloadManifest'],
  ['/api/v1/recycle-bin', 'recycle'],
  ['/api/v1/recycle-bin/restores', 'restores'],
  ['/api/v1/recycle-bin/purges', 'purges'],
  ['/api/v1/recycle-bin/empty', 'empty'],
] as const;
type LibraryRoute = (typeof routeEntries)[number][1];
const routes = new Map<string, LibraryRoute>(routeEntries);

function postLibrary(
  service: AssetLibraryService,
  actor: AssetPrincipal,
  route: Exclude<LibraryRoute, 'history' | 'recycle'>,
  value: Record<string, unknown>,
) {
  switch (route) {
    case 'downloadResolve':
      return service.downloads.resolve(actor, parseDownloadResolve(value));
    case 'downloadManifest':
      return service.downloads.manifest(actor, parseDownloadManifest(value));
    case 'deletions':
      return service.deleteHistory(actor, parseDeletion(value));
    case 'clear':
      return service.clearHistory(actor, parseHistoryClear(value));
    case 'resolve':
      return service.resolve(actor, parseResolve(value));
    case 'restores':
      return service.recycle.restore(actor.userId, parseRecycleSelection(value));
    case 'purges':
      return service.recycle.purge(actor.userId, parseRecycleSelection(value));
    case 'empty':
      return service.recycle.empty(actor.userId, parseRequestId(value, ['requestId']));
  }
}

export function createAssetLibraryHandler(
  service: AssetLibraryService,
  identity: (headers: Headers) => Promise<AssetPrincipal | null>,
  origins: readonly string[],
) {
  const allowed = new Set(origins);
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const requestId = startHttpResponse(response);
    const fail = (status: number, code: string) =>
      writeApiError(response, status, { code, message: code, requestId }, 'application/json');
    try {
      const origin = request.headers.origin;
      if (origin !== undefined && !allowed.has(origin))
        return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_DENIED');
      if (origin !== undefined) {
        response.setHeader('access-control-allow-origin', origin);
        response.setHeader('access-control-allow-credentials', 'true');
        response.setHeader('vary', 'Origin');
      }
      const url = new URL(request.url ?? '', 'http://mio.invalid');
      const route = routes.get(url.pathname);
      if (!route) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const list = route === 'history' || route === 'recycle';
      const method = list ? 'GET' : 'POST';
      if (!list && url.search) throw new QueryError();
      if (request.method === 'OPTIONS') {
        if (origin === undefined) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        response.writeHead(HTTP_STATUS.NO_CONTENT, {
          'access-control-allow-methods': `${method}, OPTIONS`,
          'access-control-allow-headers': 'Content-Type',
        });
        response.end();
        return;
      }
      if (request.method !== method) {
        response.setHeader('allow', `${method}, OPTIONS`);
        return fail(HTTP_STATUS.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED');
      }
      if (!list && origin === undefined) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
      if (!list && request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
        return fail(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
      const headers = new Headers();
      if (request.headers.cookie) headers.set('cookie', request.headers.cookie);
      const actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      let result: unknown;
      if (route === 'history')
        result = await service.history(actor, parseHistoryQuery(url.searchParams, actor.userId));
      else if (route === 'recycle')
        result = await service.recycle.list(
          actor.userId,
          parseRecycleQuery(url.searchParams, actor.userId),
        );
      else {
        const value = await readJsonBody(
          request,
          route === 'downloadManifest' ? 256 * 1024 : 8192,
          true,
        );
        result = await postLibrary(service, actor, route, value);
      }
      response.writeHead(HTTP_STATUS.OK, { 'content-type': 'application/json' });
      response.end(JSON.stringify(result));
    } catch (error) {
      if (error instanceof QueryError) return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      if (
        error instanceof RequestBodyError ||
        error instanceof AssetLibraryError ||
        error instanceof PersonalLibraryError
      )
        return fail(error.status, error.code);
      return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
    }
  };
}
