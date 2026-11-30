import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { readJsonBody, RequestBodyError } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import { DeletionError } from './deletions.ts';
import type { HistoryDeletionSelection } from './deletions.ts';
import type { createHistoryStore } from './history.ts';
import { PersonalFolderError } from './personal-contracts.ts';
import type { PersonalFolders, PersonalSelection } from './personal-folders.ts';

/** Activation follows the PRD's full-consumer reference review; this switch is not that evidence. */
export function createLibraryDeletionHandler(
  history: Pick<Awaited<ReturnType<typeof createHistoryStore>>, 'remove'>,
  personal: Pick<PersonalFolders, 'remove'> | undefined,
  identity: (headers: Headers) => Promise<AssetPrincipal | null>,
  origins: readonly string[],
  enabled = false,
  recycleEnabled = false,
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
      const capabilities = url.pathname === '/api/v1/asset-library/capabilities';
      const isPersonal = url.pathname === '/api/v1/personal-library/deletions';
      if (!capabilities && !isPersonal && url.pathname !== '/api/v1/asset-history/deletions')
        return fail(404, 'NOT_FOUND');
      const methods = capabilities ? 'GET, OPTIONS' : 'POST, OPTIONS';
      if (request.method === 'OPTIONS') {
        if (!origin) return fail(403, 'ORIGIN_REQUIRED');
        response.writeHead(204, {
          'access-control-allow-methods': methods,
          'access-control-allow-headers': 'Content-Type',
        });
        response.end();
        return;
      }
      if (request.method !== (capabilities ? 'GET' : 'POST')) {
        response.setHeader('allow', methods);
        return fail(405, 'METHOD_NOT_ALLOWED');
      }
      if (url.search) return fail(400, 'QUERY_INVALID');
      if (!capabilities && !origin) return fail(403, 'ORIGIN_REQUIRED');
      const headers = new Headers();
      if (request.headers.cookie) headers.set('cookie', request.headers.cookie);
      const actor = await identity(headers);
      if (!actor) return fail(401, 'UNAUTHORIZED');
      let result;
      if (capabilities)
        result = {
          recycle: {
            purge: recycleEnabled,
            empty: recycleEnabled,
            disabledReason: recycleEnabled ? null : 'REFERENCE_COVERAGE_PENDING',
          },
          deletions: {
            history: enabled,
            personal: enabled && Boolean(personal),
            disabledReason: enabled ? null : 'REFERENCE_COVERAGE_PENDING',
          },
        };
      else {
        if (!enabled) return fail(409, 'DELETION_DISABLED');
        if (isPersonal && !personal) return fail(404, 'NOT_FOUND');
        if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
          return fail(415, 'JSON_REQUIRED');
        const value = await readJsonBody(request, 32768, true);
        if (
          !value ||
          typeof value !== 'object' ||
          Array.isArray(value) ||
          Object.keys(value).length !== 2 ||
          Object.keys(value).some((key) => !['requestId', 'items'].includes(key))
        )
          return fail(400, 'BODY_INVALID');
        const current = await identity(headers);
        if (!current || current.userId !== actor.userId || current.sessionId !== actor.sessionId)
          return fail(401, 'UNAUTHORIZED');
        const body = value as { requestId: string; items: unknown[] };
        result = isPersonal
          ? await personal!.remove(actor.userId, body.requestId, body.items as PersonalSelection[])
          : await history.remove(
              actor.userId,
              body.requestId,
              body.items as HistoryDeletionSelection[],
            );
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(result));
    } catch (error) {
      if (error instanceof DeletionError || error instanceof RequestBodyError)
        return fail(error.status, error.code);
      if (error instanceof PersonalFolderError) {
        const status = error.code.endsWith('_NOT_FOUND')
          ? 409
          : error.code === 'REVISION_CONFLICT' || error.code === 'SUBTREE_LIMIT_EXCEEDED'
            ? 409
            : 400;
        return fail(status, error.code);
      }
      return fail(503, 'DELETION_UNAVAILABLE');
    }
  };
}
