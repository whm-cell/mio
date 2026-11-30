import type { IncomingMessage, ServerResponse } from 'node:http';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { readJsonBody, RequestBodyError } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import { PersonalFolderError } from './personal-folders.ts';
import type { PersonalFolders, PersonalSelection } from './personal-folders.ts';
import type { PersonalUploads } from './personal-uploads.ts';
import { PersonalUploadError } from './personal-upload-files.ts';
import { PERSONAL_SAVE_BODY_LIMIT } from './personal-save-input.ts';

function selection(value: unknown): value is PersonalSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (typeof row.revision !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(row.revision))
    return false;
  const id = row.kind === 'folder' ? 'folderId' : row.kind === 'file' ? 'libraryItemId' : null;
  return (
    id !== null &&
    Object.keys(row).every((key) => ['kind', id, 'revision'].includes(key)) &&
    typeof row[id] === 'string' &&
    isUuidV4(row[id])
  );
}

export function createPersonalFolderHandler(
  store: PersonalFolders,
  identity: (headers: Headers) => Promise<AssetPrincipal | null>,
  origins: readonly string[],
  uploads?: PersonalUploads,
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
      const parts = url.pathname.split('/');
      const nodes = url.pathname === '/api/v1/personal-library/nodes';
      const search = url.pathname === '/api/v1/personal-library/search';
      const uploading = Boolean(uploads) && url.pathname === '/api/v1/personal-library/uploads';
      const uploadId =
        uploads &&
        (parts.length === 6 || (parts.length === 7 && parts[6] === 'complete')) &&
        parts.slice(0, 5).join('/') === '/api/v1/personal-library/uploads' &&
        isUuidV4(parts[5] ?? '')
          ? parts[5]
          : undefined;
      const uploadComplete = Boolean(uploadId) && parts.length === 7;
      const saves = url.pathname === '/api/v1/personal-library/saves';
      const transfer =
        url.pathname === '/api/v1/personal-library/moves'
          ? 'move'
          : url.pathname === '/api/v1/personal-library/copies'
            ? 'copy'
            : null;
      const collection = url.pathname === '/api/v1/personal-library/folders';
      const id =
        parts.length === 6 &&
        parts.slice(0, 5).join('/') === '/api/v1/personal-library/folders' &&
        isUuidV4(parts[5] ?? '')
          ? parts[5]
          : undefined;
      const location = parts.length === 7 && parts[6] === 'location';
      const itemId =
        (parts.length === 6 || location) &&
        parts.slice(0, 5).join('/') === '/api/v1/personal-library/items' &&
        isUuidV4(parts[5] ?? '')
          ? parts[5]
          : undefined;
      if (
        !collection &&
        !id &&
        !nodes &&
        !search &&
        !saves &&
        !transfer &&
        !itemId &&
        !uploading &&
        !uploadId
      )
        return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const methods = uploadId
        ? uploadComplete
          ? 'POST, OPTIONS'
          : 'DELETE, OPTIONS'
        : nodes || search || location
          ? 'GET, OPTIONS'
          : collection || saves || transfer || uploading
            ? 'POST, OPTIONS'
            : itemId
              ? 'PATCH, OPTIONS'
              : 'GET, PATCH, OPTIONS';
      if (request.method === 'OPTIONS') {
        if (!origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        response.writeHead(HTTP_STATUS.NO_CONTENT, {
          'access-control-allow-methods': methods,
          'access-control-allow-headers': 'Content-Type',
        });
        response.end();
        return;
      }
      const write =
        (request.method === 'POST' &&
          (collection || saves || Boolean(transfer) || uploading || uploadComplete)) ||
        (request.method === 'DELETE' && Boolean(uploadId) && !uploadComplete) ||
        (request.method === 'PATCH' && Boolean(id || (itemId && !location)));
      const read = request.method === 'GET' && (nodes || search || location || Boolean(id));
      if (!write && !read) {
        response.setHeader('allow', methods);
        return fail(HTTP_STATUS.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED');
      }
      if (write && !origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
      if (write && request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
        return fail(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
      const headers = new Headers();
      if (request.headers.cookie) headers.set('cookie', request.headers.cookie);
      const actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      if (!nodes && !search && !location && url.search)
        return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const value = write
        ? await readJsonBody(
            request,
            saves ? PERSONAL_SAVE_BODY_LIMIT : transfer || uploading ? 32768 : 8192,
            true,
          )
        : {};
      if (write) {
        const current = await identity(headers);
        if (!current || current.userId !== actor.userId || current.sessionId !== actor.sessionId)
          return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      }
      let result: unknown;
      if (uploadId) {
        if (Object.keys(value).length) return fail(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
        result = uploadComplete
          ? await uploads!.complete(actor.userId, uploadId)
          : await uploads!.cancel(actor.userId, uploadId);
      } else if (uploading) {
        if (
          Object.keys(value).some((key) => !['requestId', 'folderId', 'files'].includes(key)) ||
          typeof value.requestId !== 'string' ||
          !isUuidV4(value.requestId) ||
          (value.folderId !== undefined &&
            value.folderId !== null &&
            (typeof value.folderId !== 'string' || !isUuidV4(value.folderId))) ||
          !Array.isArray(value.files) ||
          value.files.length < 1 ||
          value.files.length > 50 ||
          value.files.some(
            (file) =>
              file &&
              typeof file === 'object' &&
              !Array.isArray(file) &&
              Object.keys(file).some((key) => !['filename', 'contentType', 'size'].includes(key)),
          )
        )
          return fail(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
        result = await uploads!.create(
          actor.userId,
          value.requestId,
          (value.folderId as string | null | undefined) ?? null,
          value.files,
        );
      } else if (transfer) {
        if (
          Object.keys(value).some(
            (key) => !['requestId', 'targetFolderId', 'items'].includes(key),
          ) ||
          typeof value.requestId !== 'string' ||
          !isUuidV4(value.requestId) ||
          (value.targetFolderId !== undefined &&
            value.targetFolderId !== null &&
            (typeof value.targetFolderId !== 'string' || !isUuidV4(value.targetFolderId))) ||
          !Array.isArray(value.items) ||
          value.items.length === 0 ||
          value.items.length > 100 ||
          !value.items.every(selection)
        )
          return fail(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
        result = await store.transfer(
          actor.userId,
          value.requestId,
          (value.targetFolderId as string | null | undefined) ?? null,
          value.items,
          transfer,
        );
      } else if (saves) {
        result = await store.saveSources(actor.userId, value);
      } else if (location && itemId) {
        const limit = url.searchParams.get('limit');
        if (
          [...url.searchParams.keys()].some((key) => key !== 'limit') ||
          url.searchParams.getAll('limit').length > 1 ||
          (limit !== null && !/^(?:[1-9]|[1-9][0-9]|100)$/.test(limit))
        )
          return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
        result = await store.locate(actor.userId, itemId, limit === null ? 50 : Number(limit));
      } else if (nodes || search) {
        for (const key of url.searchParams.keys())
          if (
            ![search ? 'q' : 'folderId', 'limit', 'cursor'].includes(key) ||
            url.searchParams.getAll(key).length !== 1
          )
            return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
        const folderId = url.searchParams.get('folderId') || null;
        const limit = url.searchParams.get('limit');
        const cursor = url.searchParams.get('cursor');
        const q = url.searchParams.get('q');
        if (
          (folderId !== null && !isUuidV4(folderId)) ||
          (limit !== null && !/^(?:[1-9]|[1-9][0-9]|100)$/.test(limit)) ||
          cursor === '' ||
          (search && q === null)
        )
          return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
        result = search
          ? await store.search(
              actor.userId,
              q!,
              limit === null ? 50 : Number(limit),
              cursor ?? undefined,
            )
          : await store.listNodes(
              actor.userId,
              folderId,
              limit === null ? 50 : Number(limit),
              cursor ?? undefined,
            );
      } else if (collection) {
        if (
          Object.keys(value).some((key) => !['requestId', 'parentId', 'name'].includes(key)) ||
          typeof value.requestId !== 'string' ||
          !isUuidV4(value.requestId) ||
          typeof value.name !== 'string' ||
          (value.parentId !== undefined &&
            value.parentId !== null &&
            (typeof value.parentId !== 'string' || !isUuidV4(value.parentId)))
        )
          return fail(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
        result = await store.create(
          actor.userId,
          value.requestId,
          (value.parentId as string | null | undefined) ?? null,
          value.name,
        );
      } else if (write) {
        if (
          Object.keys(value).some((key) => !['baseRevision', 'name'].includes(key)) ||
          typeof value.baseRevision !== 'string' ||
          !/^(0|[1-9][0-9]{0,18})$/.test(value.baseRevision) ||
          typeof value.name !== 'string'
        )
          return fail(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
        result = itemId
          ? await store.renameItem(actor.userId, itemId, value.baseRevision, value.name)
          : await store.rename(actor.userId, id!, value.baseRevision, value.name);
      } else result = await store.details(actor.userId, id!);
      response.writeHead(HTTP_STATUS.OK, { 'content-type': 'application/json' });
      response.end(JSON.stringify(result));
    } catch (error) {
      if (error instanceof RequestBodyError) return fail(error.status, error.code);
      if (error instanceof PersonalUploadError) return fail(error.status, error.code);
      if (error instanceof PersonalFolderError) {
        const status =
          error.code === 'BODY_TOO_LARGE'
            ? HTTP_STATUS.PAYLOAD_TOO_LARGE
            : ['FOLDER_NOT_FOUND', 'SOURCE_NOT_FOUND', 'ITEM_NOT_FOUND'].includes(error.code)
              ? HTTP_STATUS.NOT_FOUND
              : [
                    'BODY_INVALID',
                    'QUERY_INVALID',
                    'FOLDER_NAME_INVALID',
                    'ITEM_NAME_INVALID',
                    'CURSOR_INVALID',
                  ].includes(error.code)
                ? HTTP_STATUS.BAD_REQUEST
                : HTTP_STATUS.CONFLICT;
        return fail(status, error.code);
      }
      return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'PERSONAL_LIBRARY_UNAVAILABLE');
    }
  };
}
