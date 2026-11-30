import type { IncomingMessage, ServerResponse } from 'node:http';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { HistoryCursorError } from './history.ts';
import type { createHistoryStore, HistoryMediaType } from './history.ts';

export function createHistoryHandler(
  store: Awaited<ReturnType<typeof createHistoryStore>>,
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
      if (url.pathname !== '/api/v1/asset-history') return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      if (request.method === 'OPTIONS') {
        if (!origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        response.writeHead(HTTP_STATUS.NO_CONTENT, {
          'access-control-allow-methods': 'GET, OPTIONS',
          'access-control-allow-headers': 'Content-Type',
        });
        response.end();
        return;
      }
      if (request.method !== 'GET') {
        response.setHeader('allow', 'GET, OPTIONS');
        return fail(HTTP_STATUS.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED');
      }
      const headers = new Headers();
      if (request.headers.cookie) headers.set('cookie', request.headers.cookie);
      const actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      for (const key of url.searchParams.keys())
        if (
          !['mediaType', 'limit', 'cursor'].includes(key) ||
          url.searchParams.getAll(key).length !== 1
        )
          return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const mediaType = url.searchParams.get('mediaType');
      const limitValue = url.searchParams.get('limit');
      const cursor = url.searchParams.get('cursor');
      if (
        (mediaType !== null && !['image', 'video', 'audio'].includes(mediaType)) ||
        (limitValue !== null && (!/^[1-9]\d*$/.test(limitValue) || Number(limitValue) > 100)) ||
        cursor === ''
      )
        return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const result = await store.list(actor.userId, {
        mediaType: mediaType as HistoryMediaType | null,
        limit: limitValue === null ? 30 : Number(limitValue),
        ...(cursor === null ? {} : { cursor }),
      });
      response.writeHead(HTTP_STATUS.OK, { 'content-type': 'application/json' });
      response.end(JSON.stringify(result));
    } catch (error) {
      if (error instanceof HistoryCursorError)
        return fail(HTTP_STATUS.BAD_REQUEST, 'CURSOR_INVALID');
      return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
    }
  };
}
