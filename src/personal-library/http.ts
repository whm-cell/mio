import type { IncomingMessage, ServerResponse } from 'node:http';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { AssetLibraryError } from '../asset-library/contracts.ts';
import { AssetError } from '../assets/contracts.ts';
import type { PersonalUploads } from './uploads.ts';
import { readJsonBody, RequestBodyError } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import {
  PERSONAL_SELECTION_LIMIT,
  PERSONAL_UPLOAD_LIMIT,
  PersonalLibraryError,
} from './contracts.ts';
import type {
  FolderCreate,
  PersonalCursor,
  PersonalQuery,
  PersonalUploadFile,
  PersonalUploadInput,
  RenameInput,
  SaveInput,
  SaveSource,
  Selection,
  TreeOperation,
} from './contracts.ts';
import type { PersonalLibraryStore } from './store.ts';

const BASE = '/api/v1/personal-library';
class QueryError extends Error {}
type Action =
  | { readonly kind: 'nodes' | 'search' | 'uploadPolicy'; readonly method: 'GET' }
  | { readonly kind: 'folder'; readonly method: 'GET'; readonly id: string }
  | { readonly kind: 'createFolder'; readonly method: 'POST' }
  | { readonly kind: 'renameFolder' | 'renameItem'; readonly method: 'PATCH'; readonly id: string }
  | {
      readonly kind: 'moves' | 'copies' | 'deletions' | 'saves' | 'uploads';
      readonly method: 'POST';
    }
  | { readonly kind: 'completeUpload'; readonly method: 'POST'; readonly id: string }
  | { readonly kind: 'cancelUpload'; readonly method: 'DELETE'; readonly id: string };

function routes(path: string): readonly Action[] | undefined {
  if (path === `${BASE}/nodes`) return [{ kind: 'nodes', method: 'GET' }];
  if (path === `${BASE}/search`) return [{ kind: 'search', method: 'GET' }];
  if (path === `${BASE}/folders`) return [{ kind: 'createFolder', method: 'POST' }];
  if (path === `${BASE}/upload-policy`) return [{ kind: 'uploadPolicy', method: 'GET' }];
  if (path === `${BASE}/uploads`) return [{ kind: 'uploads', method: 'POST' }];
  const upload = path.match(/^\/api\/v1\/personal-library\/uploads\/([^/]+)(\/complete)?$/);
  if (upload?.[1] && isUuidV4(upload[1]))
    return upload[2]
      ? [{ kind: 'completeUpload', method: 'POST', id: upload[1] }]
      : [{ kind: 'cancelUpload', method: 'DELETE', id: upload[1] }];
  for (const kind of ['moves', 'copies', 'deletions', 'saves'] as const)
    if (path === `${BASE}/${kind}`) return [{ kind, method: 'POST' }];
  const match = path.match(/^\/api\/v1\/personal-library\/(folders|items)\/([^/]+)$/);
  if (!match?.[2] || !isUuidV4(match[2])) return;
  return match[1] === 'folders'
    ? [
        { kind: 'folder', method: 'GET', id: match[2] },
        { kind: 'renameFolder', method: 'PATCH', id: match[2] },
      ]
    : [{ kind: 'renameItem', method: 'PATCH', id: match[2] }];
}

function parseCursor(raw: string, ownerId: string, folderId: string | null, q: string | null) {
  try {
    if (raw.length > 4096 || !/^[\w-]+$/.test(raw)) throw new QueryError();
    const bytes = Buffer.from(raw, 'base64url');
    if (bytes.toString('base64url') !== raw) throw new QueryError();
    const cursor: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (
      !cursor ||
      typeof cursor !== 'object' ||
      Array.isArray(cursor) ||
      Object.keys(cursor).length !== 6 ||
      !('ownerId' in cursor) ||
      cursor.ownerId !== ownerId ||
      !('folderId' in cursor) ||
      cursor.folderId !== folderId ||
      !('q' in cursor) ||
      cursor.q !== q ||
      !('rank' in cursor) ||
      (cursor.rank !== 0 && cursor.rank !== 1) ||
      !('name' in cursor) ||
      typeof cursor.name !== 'string' ||
      !cursor.name.isWellFormed() ||
      cursor.name.includes('\u0000') ||
      cursor.name.length > 255 ||
      !('id' in cursor) ||
      typeof cursor.id !== 'string' ||
      !isUuidV4(cursor.id)
    )
      throw new QueryError();
    return cursor as PersonalCursor;
  } catch {
    throw new QueryError();
  }
}

function parseQuery(params: URLSearchParams, ownerId: string, search: boolean): PersonalQuery {
  const allowed = search ? ['q', 'cursor', 'limit'] : ['folderId', 'cursor', 'limit'];
  for (const key of params.keys())
    if (!allowed.includes(key) || params.getAll(key).length !== 1) throw new QueryError();
  const folderId = params.get('folderId');
  if (folderId !== null && !isUuidV4(folderId)) throw new QueryError();
  const q = params.get('q');
  if (search && (q === null || q.length === 0 || q.length > 255 || q.includes('\u0000')))
    throw new QueryError();
  const rawLimit = params.get('limit');
  if (rawLimit !== null && !/^(?:[1-9]|[1-9][0-9]|100)$/.test(rawLimit)) throw new QueryError();
  const rawCursor = params.get('cursor');
  return {
    folderId,
    q,
    limit: rawLimit === null ? 20 : Number(rawLimit),
    cursor: rawCursor === null ? null : parseCursor(rawCursor, ownerId, folderId, q),
  };
}

function bodyInvalid(): never {
  throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
}
function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) bodyInvalid();
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) bodyInvalid();
  return value as Record<string, unknown>;
}
function uuid(value: unknown): string {
  if (typeof value !== 'string' || !isUuidV4(value)) bodyInvalid();
  return value;
}
function target(value: unknown): string | null {
  return value === undefined || value === null ? null : uuid(value);
}
function name(value: unknown): string {
  if (typeof value !== 'string' || !value.isWellFormed() || /[\p{Cc}/\\]/u.test(value))
    bodyInvalid();
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 255) bodyInvalid();
  return trimmed;
}
function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) bodyInvalid();
  return value;
}
function parseFolder(value: Record<string, unknown>): FolderCreate {
  keys(value, ['parentId', 'name']);
  return { parentId: target(value.parentId), name: name(value.name) };
}
function parseRename(value: Record<string, unknown>): RenameInput {
  keys(value, ['name', 'baseRevision']);
  return { name: name(value.name), baseRevision: revision(value.baseRevision) };
}
function batch(value: unknown): readonly unknown[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > PERSONAL_SELECTION_LIMIT)
    bodyInvalid();
  return value;
}
function parseSelection(input: unknown): Selection {
  const value = object(input);
  if (value.kind === 'folder') {
    keys(value, ['kind', 'folderId', 'baseRevision']);
    return {
      kind: 'folder',
      folderId: uuid(value.folderId),
      baseRevision: revision(value.baseRevision),
    };
  }
  if (value.kind === 'item') {
    keys(value, ['kind', 'libraryItemId', 'baseRevision']);
    return {
      kind: 'item',
      libraryItemId: uuid(value.libraryItemId),
      baseRevision: revision(value.baseRevision),
    };
  }
  return bodyInvalid();
}
function parseOperation(value: Record<string, unknown>, deletion: boolean): TreeOperation {
  keys(value, deletion ? ['requestId', 'items'] : ['requestId', 'targetFolderId', 'items']);
  const requestId = uuid(value.requestId);
  const items = batch(value.items).map(parseSelection);
  const ids = items.map((item) =>
    item.kind === 'folder' ? `folder:${item.folderId}` : `item:${item.libraryItemId}`,
  );
  if (new Set(ids).size !== ids.length) bodyInvalid();
  return { requestId, targetFolderId: target(value.targetFolderId), items };
}
function parseSource(input: unknown): SaveSource {
  const value = object(input);
  if (value.kind === 'generation_history') {
    keys(value, ['kind', 'historyId']);
    return { kind: 'generation_history', historyId: uuid(value.historyId) };
  }
  if (value.kind !== 'business_reference' && value.kind !== 'project_upload') bodyInvalid();
  keys(value, ['kind', 'assetId', 'context', 'positionId']);
  const context = object(value.context);
  keys(context, ['type', 'id']);
  if (context.type !== 'canvas' && context.type !== 'drama_project') bodyInvalid();
  if (
    typeof value.positionId !== 'string' ||
    !value.positionId.isWellFormed() ||
    value.positionId.includes('\u0000') ||
    value.positionId.length === 0 ||
    value.positionId.length > 255
  )
    bodyInvalid();
  return {
    kind: value.kind,
    assetId: uuid(value.assetId),
    context: { type: context.type, id: uuid(context.id) },
    positionId: value.positionId,
  };
}
function parseSave(value: Record<string, unknown>): SaveInput {
  keys(value, ['requestId', 'targetFolderId', 'sources']);
  const requestId = uuid(value.requestId);
  const sources = batch(value.sources).map(parseSource);
  const ids = sources.map((source) =>
    source.kind === 'generation_history'
      ? `history:${source.historyId}`
      : `${source.context.type}:${source.context.id}:${source.positionId}`,
  );
  if (new Set(ids).size !== ids.length) bodyInvalid();
  return { requestId, targetFolderId: target(value.targetFolderId), sources };
}

type UploadPolicy = Awaited<ReturnType<PersonalUploads['policy']>>;
function parseUploadFile(input: unknown, policy: UploadPolicy): PersonalUploadFile {
  const value = object(input);
  keys(value, ['filename', 'contentType', 'size']);
  const filename = name(value.filename);
  if (Buffer.byteLength(filename) > 255) bodyInvalid();
  const dot = filename.lastIndexOf('.');
  const extension = filename.slice(dot).toLowerCase();
  const rule = policy.items.find((item) => item.contentType === value.contentType);
  if (
    dot < 1 ||
    !rule ||
    !rule.extensions.some((ext) => ext === extension) ||
    typeof value.size !== 'number' ||
    !Number.isSafeInteger(value.size) ||
    value.size < 1 ||
    value.size > policy.maxBytes
  )
    bodyInvalid();
  return { filename, contentType: rule.contentType, size: value.size };
}
function parseUploads(value: Record<string, unknown>, policy: UploadPolicy): PersonalUploadInput {
  keys(value, ['targetFolderId', 'files']);
  if (
    !Array.isArray(value.files) ||
    value.files.length === 0 ||
    value.files.length > PERSONAL_UPLOAD_LIMIT
  )
    bodyInvalid();
  return {
    targetFolderId: target(value.targetFolderId),
    files: value.files.map((file) => parseUploadFile(file, policy)),
  };
}

export function createPersonalLibraryHandler(
  personal: PersonalLibraryStore,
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
      const actions = routes(url.pathname);
      if (!actions) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const action = actions.find(({ method }) => method === request.method);
      if (!action) {
        const methods = [...actions.map(({ method }) => method), 'OPTIONS'].join(', ');
        if (request.method !== 'OPTIONS') {
          response.setHeader('allow', methods);
          return fail(HTTP_STATUS.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED');
        }
        if (origin === undefined) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        response
          .writeHead(HTTP_STATUS.NO_CONTENT, {
            'access-control-allow-methods': methods,
            'access-control-allow-headers': 'Content-Type',
          })
          .end();
        return;
      }
      const listing = action.kind === 'nodes' || action.kind === 'search';
      if (!listing && url.search) throw new QueryError();
      const writing = action.method !== 'GET';
      if (writing && origin === undefined) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
      if (
        writing &&
        action.method !== 'DELETE' &&
        request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json'
      )
        return fail(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
      const headers = new Headers();
      if (request.headers.cookie) headers.set('cookie', request.headers.cookie);
      const actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      let result: unknown;
      if (action.kind === 'nodes' || action.kind === 'search')
        result = await personal.list(
          actor.userId,
          parseQuery(url.searchParams, actor.userId, action.kind === 'search'),
        );
      else if (action.kind === 'folder') result = await personal.folder(actor.userId, action.id);
      else if (action.kind === 'uploadPolicy') {
        if (!uploads) return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
        result = await uploads.policy();
      } else if (action.kind === 'cancelUpload') {
        if (!uploads) return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
        if (
          (request.headers['content-length'] !== undefined &&
            request.headers['content-length'] !== '0') ||
          request.headers['transfer-encoding'] !== undefined
        )
          bodyInvalid();
        result = await uploads.cancel(actor.userId, action.id);
      } else {
        // 200 sources with 255-character position IDs fit without reducing the contract batch cap.
        const body = await readJsonBody(request, 512 * 1024, true);
        switch (action.kind) {
          case 'uploads':
            if (!uploads) return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
            result = await uploads.create(actor.userId, parseUploads(body, await uploads.policy()));
            break;
          case 'completeUpload':
            keys(body, []);
            if (!uploads) return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
            result = await uploads.complete(actor.userId, action.id);
            break;
          case 'createFolder':
            result = await personal.createFolder(actor.userId, parseFolder(body));
            break;
          case 'renameFolder':
            result = await personal.renameFolder(actor.userId, action.id, parseRename(body));
            break;
          case 'renameItem':
            result = await personal.renameItem(actor.userId, action.id, parseRename(body));
            break;
          case 'saves':
            result = await personal.save(actor.userId, parseSave(body));
            break;
          case 'moves':
          case 'copies':
          case 'deletions':
            result = await personal.operate(
              actor.userId,
              action.kind,
              parseOperation(body, action.kind === 'deletions'),
            );
        }
      }
      response.writeHead(action.kind === 'uploads' ? HTTP_STATUS.CREATED : HTTP_STATUS.OK, {
        'content-type': 'application/json',
      });
      response.end(JSON.stringify(result));
    } catch (error) {
      if (error instanceof QueryError) return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      if (
        error instanceof RequestBodyError ||
        error instanceof PersonalLibraryError ||
        error instanceof AssetError ||
        error instanceof AssetLibraryError
      )
        return fail(error.status, error.code);
      return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
    }
  };
}
