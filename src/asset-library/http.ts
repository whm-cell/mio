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
  HistoryCursor,
  HistoryDeletion,
  HistoryQuery,
  MediaType,
  ResolveInput,
} from './contracts.ts';
import type { AssetLibraryService } from './service.ts';

class QueryError extends Error {}
function mediaType(value: unknown): value is MediaType {
  return value === 'image' || value === 'video' || value === 'audio';
}
function parseHistoryQuery(params: URLSearchParams, ownerId: string): HistoryQuery {
  for (const key of params.keys()) {
    if (!['mediaType', 'cursor', 'limit'].includes(key) || params.getAll(key).length !== 1)
      throw new QueryError();
  }
  const type = params.get('mediaType');
  if (type !== null && !mediaType(type)) throw new QueryError();
  const rawLimit = params.get('limit');
  if (rawLimit !== null && !/^(?:[1-9]|[1-9][0-9]|100)$/.test(rawLimit)) throw new QueryError();
  const limit = rawLimit === null ? 20 : Number(rawLimit);
  const rawCursor = params.get('cursor');
  if (rawCursor === null) return { mediaType: type, limit, cursor: null };
  try {
    if (rawCursor.length > 1024 || !/^[\w-]+$/.test(rawCursor)) throw new QueryError();
    const bytes = Buffer.from(rawCursor, 'base64url');
    if (bytes.toString('base64url') !== rawCursor) throw new QueryError();
    const cursor: unknown = JSON.parse(bytes.toString('utf8'));
    if (
      !cursor ||
      typeof cursor !== 'object' ||
      Array.isArray(cursor) ||
      Object.keys(cursor).length !== 4 ||
      !('ownerId' in cursor) ||
      cursor.ownerId !== ownerId ||
      !('mediaType' in cursor) ||
      cursor.mediaType !== type ||
      !('historySeq' in cursor) ||
      typeof cursor.historySeq !== 'string' ||
      !/^[1-9][0-9]{0,18}$/.test(cursor.historySeq) ||
      BigInt(cursor.historySeq) > 9223372036854775807n ||
      !('completedAt' in cursor) ||
      (cursor.completedAt !== null &&
        (typeof cursor.completedAt !== 'string' ||
          !/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.completedAt) ||
          new Date(cursor.completedAt).toISOString() !==
            cursor.completedAt.replace(/(\.\d{3})\d{3}Z$/, '$1Z')))
    )
      throw new QueryError();
    return { mediaType: type, limit, cursor: cursor as HistoryCursor };
  } catch {
    throw new QueryError();
  }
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
function parseDeletion(value: Record<string, unknown>): HistoryDeletion {
  if (
    Object.keys(value).some((key) => !['requestId', 'historyIds'].includes(key)) ||
    typeof value.requestId !== 'string' ||
    !isUuidV4(value.requestId)
  )
    throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  return { requestId: value.requestId, historyIds: ids(value.historyIds, false) };
}
function parseResolve(value: Record<string, unknown>): ResolveInput {
  if (
    Object.keys(value).some(
      (key) => !['assetIds', 'materialIds', 'canvasId', 'dramaProjectId'].includes(key),
    )
  )
    throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  const assetIds = ids(value.assetIds, true);
  const materialIds = value.materialIds === undefined ? [] : ids(value.materialIds, true);
  if (assetIds.length + materialIds.length === 0 || assetIds.length + materialIds.length > 200)
    throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  if (value.canvasId !== undefined && value.dramaProjectId !== undefined)
    throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  const contextId = value.canvasId === undefined ? value.dramaProjectId : value.canvasId;
  if (contextId !== undefined && (typeof contextId !== 'string' || !isUuidV4(contextId)))
    throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  return {
    assetIds,
    materialIds,
    context:
      contextId === undefined
        ? null
        : {
            type: value.canvasId === undefined ? 'drama_project' : 'canvas',
            id: contextId as string,
          },
  };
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
      const list = url.pathname === '/api/v1/asset-history';
      const deletion = url.pathname === '/api/v1/asset-history/deletions';
      const resolve = url.pathname === '/api/v1/assets/resolve';
      const downloadResolve = url.pathname === '/api/v1/downloads/resolve';
      const downloadManifest = url.pathname === '/api/v1/downloads/manifest';
      if (!list && !deletion && !resolve && !downloadResolve && !downloadManifest)
        return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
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
      let actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      let result: unknown;
      if (list)
        result = await service.history(actor, parseHistoryQuery(url.searchParams, actor.userId));
      else {
        const value = await readJsonBody(request, downloadManifest ? 256 * 1024 : 8192, true);
        actor = await identity(headers);
        if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
        if (downloadResolve)
          result = await service.downloads.resolve(actor, parseDownloadResolve(value));
        else if (downloadManifest)
          result = await service.downloads.manifest(actor, parseDownloadManifest(value));
        else if (deletion) result = await service.deleteHistory(actor, parseDeletion(value));
        else result = await service.resolve(actor, parseResolve(value));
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
