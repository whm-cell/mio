import type { IncomingMessage, ServerResponse } from 'node:http';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { readJsonBody, RequestBodyError } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import { CanvasError, CanvasRevisionConflict } from './contracts.ts';
import { CanvasOutputConflict } from './result-input.ts';
import { CANVAS_SAVE_BODY_LIMIT } from './document.ts';
import { CANVAS_IMPORT_BODY_LIMIT } from './import-input.ts';
import type { createCanvasProjects } from './store.ts';
import { createCanvasExecutionHandler, isCanvasExecutionPath } from './execution-http.ts';
import type { CanvasExecutionEndpoints } from './execution-http.ts';

export function createCanvasHandler(
  projects: Omit<Awaited<ReturnType<typeof createCanvasProjects>>, 'close'>,
  identity: (headers: Headers) => Promise<AssetPrincipal | null>,
  origins: readonly string[],
  executionEndpoints: CanvasExecutionEndpoints = {},
) {
  const allowed = new Set(origins);
  const executionHandler = createCanvasExecutionHandler(executionEndpoints, identity, origins);
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (isCanvasExecutionPath(request.url ?? '')) return executionHandler(request, response);
    const requestId = startHttpResponse(response);
    const fail = (
      status: number,
      code: string,
      version?: { currentRevision?: string; currentOutputVersion?: string },
    ) => {
      writeApiError(
        response,
        status,
        { code, message: code, requestId, ...version },
        'application/json',
      );
    };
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
        /^\/api\/v1\/(canvas-projects|canvases|canvas-project-imports)(?:\/([^/]+)(?:\/(?:nodes\/([^/]+)\/(results|current-result)|(assets\/resolve)))?)?$/.exec(
          url.pathname,
        );
      if (!route) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const importing = route[1] === 'canvas-project-imports';
      const project = route[1] === 'canvas-projects',
        id = route[2],
        node = route[3],
        action = route[4] ?? route[5];
      if ((importing && id) || (project && action)) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const methods = importing
        ? 'POST, OPTIONS'
        : action === 'results'
          ? 'GET, POST, OPTIONS'
          : action === 'current-result'
            ? 'PUT, OPTIONS'
            : action === 'assets/resolve'
              ? 'POST, OPTIONS'
              : id
                ? project
                  ? 'GET, OPTIONS'
                  : 'GET, PATCH, OPTIONS'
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
      const mutation = request.method !== 'GET',
        save = request.method === 'PATCH';
      if (url.search && (mutation || (id && action !== 'results')))
        return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      if (mutation) {
        if (!origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
          return fail(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
      }
      const headers = new Headers();
      if (request.headers.cookie) headers.set('cookie', request.headers.cookie);
      let actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      let decodedNode: string | undefined;
      if (node !== undefined) {
        try {
          if (!/^[A-Za-z0-9_-]{1,340}$/.test(node)) throw new Error();
          decodedNode = Buffer.from(node, 'base64url').toString('utf8');
          if (Buffer.from(decodedNode).toString('base64url') !== node) throw new Error();
        } catch {
          return fail(HTTP_STATUS.BAD_REQUEST, 'NODE_ID_INVALID');
        }
      }
      let result: unknown;
      if (mutation) {
        const body = await readJsonBody(
          request,
          importing
            ? CANVAS_IMPORT_BODY_LIMIT
            : save || action === 'results'
              ? CANVAS_SAVE_BODY_LIMIT
              : 8192,
          true,
        );
        actor = await identity(headers);
        if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
        if (importing) result = await projects.importProject(actor.userId, body);
        else if (action === 'results')
          result = await projects.createResult(actor.userId, id!, decodedNode!, body);
        else if (action === 'current-result')
          result = await projects.selectResult(actor.userId, id!, decodedNode!, body);
        else if (action === 'assets/resolve')
          result = await projects.resolveCanvasAssets(actor.userId, id!, body);
        else if (save) result = await projects.saveCanvas(actor.userId, id!, body);
        else
          result = project
            ? await projects.createProject(actor.userId, body)
            : await projects.createCanvas(actor.userId, body);
      } else if (action === 'results')
        result = await projects.listResults(actor.userId, id!, decodedNode!, url.searchParams);
      else if (id)
        result = project
          ? await projects.getProject(actor.userId, id)
          : await projects.getCanvas(actor.userId, id);
      else
        result = project
          ? await projects.listProjects(actor.userId, url.searchParams)
          : await projects.listCanvases(actor.userId, url.searchParams);
      response.writeHead(
        request.method === 'POST' && action !== 'assets/resolve'
          ? HTTP_STATUS.CREATED
          : HTTP_STATUS.OK,
        { 'content-type': 'application/json' },
      );
      response.end(JSON.stringify(result));
    } catch (error) {
      if (error instanceof CanvasError || error instanceof RequestBodyError)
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
