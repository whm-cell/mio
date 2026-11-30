import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { readJsonBody, RequestBodyError } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import { RecycleError } from './recycle-contracts.ts';
import type { createRecycleLifecycle } from './recycle-lifecycle.ts';

export function createRecycleLifecycleHandler(
  service: Awaited<ReturnType<typeof createRecycleLifecycle>> | undefined,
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
      if (origin !== undefined && !allowed.has(origin)) return fail(403, 'ORIGIN_DENIED');
      if (origin !== undefined) {
        response.setHeader('access-control-allow-origin', origin);
        response.setHeader('access-control-allow-credentials', 'true');
        response.setHeader('vary', 'Origin');
      }
      const url = new URL(request.url ?? '', 'http://mio.invalid');
      const operation = /^\/api\/v1\/operations\/([^/]+)$/.exec(url.pathname);
      const purge = url.pathname === '/api/v1/recycle-bin/purges';
      const empty = url.pathname === '/api/v1/recycle-bin/empty';
      if (!operation && !purge && !empty) return fail(404, 'NOT_FOUND');
      const methods = operation ? 'GET, OPTIONS' : 'POST, OPTIONS';
      if (request.method === 'OPTIONS') {
        if (!origin) return fail(403, 'ORIGIN_REQUIRED');
        response.writeHead(204, {
          'access-control-allow-methods': methods,
          'access-control-allow-headers': 'Content-Type',
        });
        response.end();
        return;
      }
      if (request.method !== (operation ? 'GET' : 'POST')) {
        response.setHeader('allow', methods);
        return fail(405, 'METHOD_NOT_ALLOWED');
      }
      if (url.search) return fail(400, 'QUERY_INVALID');
      if (!operation && !origin) return fail(403, 'ORIGIN_REQUIRED');
      const headers = new Headers();
      if (request.headers.cookie) headers.set('cookie', request.headers.cookie);
      const actor = await identity(headers);
      if (!actor) return fail(401, 'UNAUTHORIZED');
      if (!service?.enabled) return fail(409, 'RECYCLE_DISABLED');
      let result;
      if (operation) result = await service.operation(actor.userId, operation[1]!);
      else {
        if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
          return fail(415, 'JSON_REQUIRED');
        const value = await readJsonBody(request, 32768, true);
        const keys = purge ? ['requestId', 'batchIds'] : ['requestId'];
        if (
          !value ||
          typeof value !== 'object' ||
          Array.isArray(value) ||
          Object.keys(value).length !== keys.length ||
          Object.keys(value).some((key) => !keys.includes(key))
        )
          return fail(400, 'BODY_INVALID');
        const current = await identity(headers);
        if (!current || current.userId !== actor.userId || current.sessionId !== actor.sessionId)
          return fail(401, 'UNAUTHORIZED');
        const body = value as Record<string, unknown>;
        result = purge
          ? await service.purge(actor.userId, body.requestId as string, body.batchIds as string[])
          : await service.empty(actor.userId, body.requestId as string);
      }
      response.writeHead(empty ? 202 : 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(result));
    } catch (error) {
      if (error instanceof RecycleError || error instanceof RequestBodyError)
        return fail(error.status, error.code);
      return fail(503, 'RECYCLE_UNAVAILABLE');
    }
  };
}
