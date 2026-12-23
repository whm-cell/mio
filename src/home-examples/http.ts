import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { parseJsonBody, readBody } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import {
  allowJsonWrite,
  allowRouteMethod,
  applyAllowedOrigin,
  replyToPreflight,
  requestCookieHeaders,
} from '../http-route-guard.ts';
import type { HomeExamples } from './service.ts';

export function createHomeExamplesHandler(
  service: Pick<HomeExamples, 'cards' | 'preview' | 'claim' | 'claimJob'>,
  identity: (headers: Headers) => Promise<{ userId: string } | null>,
  allowedOrigins: readonly string[],
) {
  const allowed = new Set(allowedOrigins);
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const requestId = startHttpResponse(response);
    const fail = (status: number, code: string) =>
      writeApiError(response, status, { code, message: code, requestId }, 'application/json');
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    let preview: string | undefined;
    try {
      if (!applyAllowedOrigin(request, response, allowed, fail)) return;
      const url = URL.parse(request.url ?? '/', 'http://mio.invalid');
      if (!url || url.search) return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const cards = url.pathname === '/api/v1/home-examples';
      preview = /^\/api\/v1\/home-examples\/([^/]+)\/preview$/.exec(url.pathname)?.[1];
      if (preview !== undefined && preview !== 'canvas' && preview !== 'drama')
        return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const slot = /^\/api\/v1\/home-examples\/([^/]+)\/claim$/.exec(url.pathname)?.[1];
      const jobId = /^\/api\/v1\/home-examples\/claims\/([^/]+)$/.exec(url.pathname)?.[1];
      if (!cards && !preview && !slot && !jobId) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const methods = [slot ? 'POST' : 'GET'];
      if (request.method === 'OPTIONS') return replyToPreflight(request, response, methods, fail);
      if (!allowRouteMethod(request, response, methods, fail)) return;
      if (cards) return send(HTTP_STATUS.OK, await service.cards());
      if (preview) {
        const result = await service.preview(preview);
        if (!result) return fail(HTTP_STATUS.NOT_FOUND, 'HOME_EXAMPLE_NOT_CONFIGURED');
        return send(HTTP_STATUS.OK, result);
      }

      const actor = await identity(requestCookieHeaders(request));
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      if (jobId) {
        if (!isUuidV4(jobId)) return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
        return send(HTTP_STATUS.OK, await service.claimJob(actor.userId, jobId));
      }
      if (slot !== 'canvas' && slot !== 'drama')
        return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const body = await readBody(request);
      if (body.length > 0) {
        if (!allowJsonWrite(request, fail)) return;
        if (Object.keys(parseJsonBody(body, true)).length)
          return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      } else if (!request.headers.origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
      const claim = await service.claim(actor.userId, slot);
      return send(claim.status === 'pending' ? HTTP_STATUS.ACCEPTED : HTTP_STATUS.OK, claim);
    } catch (error) {
      if (!preview && error instanceof HttpError)
        return fail(error.status, error.code === 'BODY_INVALID' ? 'QUERY_INVALID' : error.code);
      return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'HOME_EXAMPLES_UNAVAILABLE');
    }
  };
}
