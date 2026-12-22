import { createLogger } from '@mio/foundation/logging';
import { HttpError } from '@mio/foundation/errors';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { readJsonBody } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import {
  allowJsonWrite,
  allowRouteMethod,
  applyAllowedOrigin,
  replyToPreflight,
  requestCookieHeaders,
} from '../http-route-guard.ts';
import { VIDEO_MAX_HTTP_BODY_BYTES } from '../generations/video/contracts.ts';
import {
  parseSubmission,
  parseTitle,
  queryKeys,
  sessionPage,
  turnPage,
  watchedTurns,
} from './input.ts';
import type { createCreationService } from './service.ts';

const log = createLogger('app', 'creation-sessions');
const base = '/api/v1/creation/';
function match(path: string) {
  if (!path.startsWith(base)) return;
  const [group, id, action, extra] = path.slice(base.length).split('/');
  if (extra !== undefined) return;
  if (group === 'sessions') {
    if (id === undefined) return { name: 'sessions', methods: ['GET'] } as const;
    if (!isUuidV4(id)) return;
    if (action === undefined) return { name: 'session', id, methods: ['PATCH', 'DELETE'] } as const;
    if (action === 'turns') return { name: 'page', id, methods: ['GET'] } as const;
  }
  if (group === 'turns') {
    if (id === undefined) return { name: 'submit', methods: ['POST'] } as const;
    if (action === undefined) {
      if (id === 'active') return { name: 'active', methods: ['GET'] } as const;
      if (isUuidV4(id)) return { name: 'turn', id, methods: ['GET', 'DELETE'] } as const;
    } else if (id === 'by-request' && isUuidV4(action))
      return { name: 'request', id: action, methods: ['GET'] } as const;
  }
}

export function createCreationHandler(
  service: Awaited<ReturnType<typeof createCreationService>>,
  identity: (headers: Headers) => Promise<AssetPrincipal | null>,
  origins: readonly string[],
) {
  const allowed = new Set(origins);
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const requestId = startHttpResponse(response);
    const fail = (status: number, code: string, message = code) =>
      writeApiError(response, status, { code, message, requestId }, 'application/json');
    const send = (body: unknown, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    try {
      if (!applyAllowedOrigin(request, response, allowed, fail)) return;
      const { pathname, searchParams } = new URL(request.url ?? '', 'http://mio.invalid');
      const route = match(pathname);
      if (!route) return fail(404, 'NOT_FOUND');
      if (request.method === 'OPTIONS')
        return replyToPreflight(request, response, route.methods, fail);
      if (!allowRouteMethod(request, response, route.methods, fail)) return;
      if (request.method !== 'GET' && !allowJsonWrite(request, fail)) return;
      const actor = await identity(requestCookieHeaders(request));
      if (!actor) return fail(401, 'UNAUTHORIZED');
      const owner = actor.userId;
      if (route.name === 'sessions')
        return send(await service.sessions(owner, sessionPage(searchParams, owner)));
      if (route.name === 'page')
        return send(await service.list(actor, route.id, turnPage(searchParams, owner, route.id)));
      if (route.name === 'active')
        return send(await service.active(actor, watchedTurns(searchParams)));
      queryKeys(searchParams, []);
      if (route.name === 'turn' && request.method === 'GET')
        return send(await service.get(actor, route.id));
      if (route.name === 'request') return send(await service.byRequest(actor, route.id));
      const body = await readJsonBody(request, VIDEO_MAX_HTTP_BODY_BYTES, true);
      if (route.name === 'submit')
        return send(await service.submit(actor, parseSubmission(body)), 202);
      if (request.method === 'PATCH')
        return send(await service.rename(owner, route.id, parseTitle(body)));
      if (Object.keys(body).length) return fail(400, 'BODY_INVALID');
      if (route.name === 'turn') return send(await service.removeTurn(owner, route.id));
      return send(await service.remove(owner, route.id));
    } catch (error) {
      if (error instanceof HttpError) {
        const code = error.code === 'REQUEST_CONFLICT' ? 'IDEMPOTENCY_CONFLICT' : error.code;
        return fail(error.status, code, error.publicMessage ?? code);
      }
      log.error('CREATION_REQUEST_FAILED', { requestId });
      fail(503, 'CREATION_UNAVAILABLE');
    }
  };
}
