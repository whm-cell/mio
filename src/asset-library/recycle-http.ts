import type { IncomingMessage, ServerResponse } from 'node:http';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { readJsonBody, RequestBodyError } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import { RecycleError } from './history-recycle.ts';
import type { createHistoryStore } from './history.ts';

export function createRecycleHandler(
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
      const url = new URL(request.url ?? '', 'http://mio.invalid'),
        listing = url.pathname === '/api/v1/recycle-bin',
        restore = url.pathname === '/api/v1/recycle-bin/restores';
      if (!listing && !restore) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const methods = listing ? 'GET, OPTIONS' : 'POST, OPTIONS';
      if (request.method === 'OPTIONS') {
        if (origin === undefined) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        response.writeHead(HTTP_STATUS.NO_CONTENT, {
          'access-control-allow-methods': methods,
          'access-control-allow-headers': 'Content-Type',
        });
        response.end();
        return;
      }
      if (request.method !== (listing ? 'GET' : 'POST')) {
        response.setHeader('allow', methods);
        return fail(HTTP_STATUS.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED');
      }
      if (restore && origin === undefined) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
      if (restore && request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
        return fail(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
      const headers = new Headers();
      if (request.headers.cookie) headers.set('cookie', request.headers.cookie);
      const actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      let result;
      if (listing) {
        for (const key of url.searchParams.keys())
          if (!['limit', 'cursor'].includes(key) || url.searchParams.getAll(key).length !== 1)
            return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
        const limit = url.searchParams.get('limit'),
          cursor = url.searchParams.get('cursor');
        if ((limit !== null && !/^(?:[1-9]|[1-9][0-9]|100)$/.test(limit)) || cursor === '')
          return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
        result = await store.listRecycle(actor.userId, {
          limit: limit === null ? 20 : Number(limit),
          ...(cursor === null ? {} : { cursor }),
        });
      } else {
        if (url.search) return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
        const value = await readJsonBody(request, 32768, true);
        if (
          !value ||
          typeof value !== 'object' ||
          Array.isArray(value) ||
          Object.keys(value).some((key) => !['requestId', 'batchIds'].includes(key))
        )
          return fail(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
        const current = await identity(headers);
        if (!current || current.userId !== actor.userId || current.sessionId !== actor.sessionId)
          return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
        const body = value as Record<string, unknown>;
        result = await store.restoreHistory(
          actor.userId,
          body.requestId as string,
          body.batchIds as string[],
        );
      }
      response.writeHead(HTTP_STATUS.OK, { 'content-type': 'application/json' });
      response.end(JSON.stringify(result));
    } catch (error) {
      if (error instanceof RequestBodyError || error instanceof RecycleError)
        return fail(error.status, error.code);
      return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'RECYCLE_UNAVAILABLE');
    }
  };
}
