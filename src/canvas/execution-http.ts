import type { IncomingMessage, ServerResponse } from 'node:http';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AssetPrincipal } from '../assets/contracts.ts';
import type { createHistoryStore } from '../asset-library/history.ts';
import { HistoryCursorError, HistoryContextError } from '../asset-library/history.ts';
import { GenerationError } from '../generations/errors.ts';
import { ProviderError } from '../providers/contracts.ts';
import { readJsonBody, RequestBodyError } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import { CanvasError, CanvasRevisionConflict } from './contracts.ts';
import { CanvasOutputConflict, nodeId } from './result-input.ts';
import { CANVAS_EXECUTION_BODY_LIMIT } from './execution-input.ts';
import type { createCanvasImageExecutionService } from './execution-service.ts';

export type CanvasExecutionEndpoints = {
  executions?: ReturnType<typeof createCanvasImageExecutionService>;
  history?: Pick<Awaited<ReturnType<typeof createHistoryStore>>, 'listCanvas'>;
};
export const isCanvasExecutionPath = (path: string) =>
  /^\/api\/v1\/canvases\/[^/?]+\/(?:executions|generation-history)(?:[/?]|$)/.test(path);

/** Execution and context-history routes share Cookie/Origin/body policy with the canvas adapter. */
export function createCanvasExecutionHandler(
  endpoints: CanvasExecutionEndpoints,
  identity: (headers: Headers) => Promise<AssetPrincipal | null>,
  origins: readonly string[],
) {
  const allowed = new Set(origins);
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const requestId = startHttpResponse(response);
    const fail = (status: number, code: string, version?: object) =>
      writeApiError(
        response,
        status,
        { code, message: code, requestId, ...version },
        'application/json',
      );
    try {
      const origin = request.headers.origin;
      if (origin !== undefined && !allowed.has(origin))
        return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_DENIED');
      if (origin) {
        response.setHeader('access-control-allow-origin', origin);
        response.setHeader('access-control-allow-credentials', 'true');
        response.setHeader('vary', 'Origin');
      }
      const url = new URL(request.url ?? '', 'http://mio.invalid');
      const route =
        /^\/api\/v1\/canvases\/([^/]+)\/(executions|generation-history)(?:\/([^/]+)(\/recover)?)?$/.exec(
          url.pathname,
        );
      if (!route) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const [, canvas, kind, id, recover] = route,
        history = kind === 'generation-history';
      if (history && (id || recover)) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const methods = history
        ? 'GET, OPTIONS'
        : recover
          ? 'POST, OPTIONS'
          : id
            ? 'GET, OPTIONS'
            : 'GET, POST, OPTIONS';
      if (request.method === 'OPTIONS') {
        if (!origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        response.writeHead(HTTP_STATUS.NO_CONTENT, {
          'access-control-allow-methods': methods,
          'access-control-allow-headers': 'Content-Type',
        });
        response.end();
        return;
      }
      if (!methods.split(', ').includes(request.method ?? '')) {
        response.setHeader('allow', methods);
        return fail(HTTP_STATUS.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED');
      }
      const mutation = request.method === 'POST';
      if (url.search && (mutation || id)) return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      if (mutation) {
        if (!origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
          return fail(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
      }
      const headers = new Headers();
      if (request.headers.cookie) headers.set('cookie', request.headers.cookie);
      let actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      let result: unknown;
      if (history) {
        if (!endpoints.history)
          throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_UNAVAILABLE');
        for (const key of url.searchParams.keys())
          if (
            !['mediaType', 'nodeId', 'limit', 'cursor'].includes(key) ||
            url.searchParams.getAll(key).length !== 1
          )
            throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
        const media = url.searchParams.get('mediaType'),
          limit = url.searchParams.get('limit') ?? '30',
          cursor = url.searchParams.get('cursor');
        if (
          (media !== null && !['image', 'video', 'audio'].includes(media)) ||
          !/^(?:[1-9]|[1-9][0-9]|100)$/.test(limit)
        )
          throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
        if (cursor === '') throw new HistoryCursorError();
        result = await endpoints.history.listCanvas(actor.userId, canvas!, {
          mediaType: media as 'image' | 'video' | 'audio' | null,
          limit: Number(limit),
          ...(cursor === null ? {} : { cursor }),
          ...(url.searchParams.has('nodeId')
            ? { nodeId: nodeId(url.searchParams.get('nodeId')) }
            : {}),
        });
      } else {
        const service = endpoints.executions;
        if (!service) throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'IMAGE_UNAVAILABLE');
        if (mutation) {
          const body = await readJsonBody(
            request,
            recover ? 8192 : CANVAS_EXECUTION_BODY_LIMIT,
            true,
          );
          actor = await identity(headers);
          if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
          if (recover) {
            if (Object.keys(body).length)
              throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
            result = await service.recover(actor, canvas!, id!);
          } else result = await service.create(actor, canvas!, body);
        } else
          result = id
            ? await service.get(actor, canvas!, id)
            : await service.list(actor, canvas!, url.searchParams);
      }
      response.writeHead(mutation ? HTTP_STATUS.ACCEPTED : HTTP_STATUS.OK, {
        'content-type': 'application/json',
      });
      response.end(JSON.stringify(result));
    } catch (error) {
      if (error instanceof HistoryCursorError)
        return fail(HTTP_STATUS.BAD_REQUEST, 'CURSOR_INVALID');
      if (
        error instanceof CanvasError ||
        error instanceof HistoryContextError ||
        error instanceof GenerationError ||
        error instanceof ProviderError ||
        error instanceof RequestBodyError
      )
        return fail(
          error.status,
          error.code,
          error instanceof CanvasRevisionConflict
            ? { currentRevision: error.currentRevision }
            : error instanceof CanvasOutputConflict
              ? { currentOutputVersion: error.currentOutputVersion }
              : undefined,
        );
      return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_UNAVAILABLE');
    }
  };
}
