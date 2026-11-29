import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { readJsonBody, RequestBodyError } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import type {
  CopyInput,
  EpisodeCreate,
  EpisodePatch,
  ProjectCreate,
  ProjectFields,
  ProjectPatch,
  ProjectQuery,
  ScriptInput,
  StyleCreate,
  StylePatch,
} from './contracts.ts';
import type { DramaService } from './service.ts';

function invalid(): never {
  throw new RequestBodyError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
}
function keys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) invalid();
}
function uuid(value: unknown): string {
  if (typeof value !== 'string' || !isUuidV4(value)) invalid();
  return value;
}
function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) invalid();
  return value;
}
function text(value: unknown, max: number, required = false): string {
  if (
    typeof value !== 'string' ||
    !value.isWellFormed() ||
    value.includes('\u0000') ||
    Array.from(value).length > max ||
    (required && value.trim().length === 0)
  )
    invalid();
  return value;
}
function choice<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) invalid();
  return value as T;
}
const projectKeys = [
  'name',
  'description',
  'coverAssetId',
  'narratorVoiceRef',
  'aspectRatio',
  'creationMode',
  'visualStyle',
  'language',
  'notes',
];
function projectFields(body: Record<string, unknown>): Readonly<Partial<ProjectFields>> {
  const fields: Partial<{ -readonly [K in keyof ProjectFields]: ProjectFields[K] }> = {};
  if (body.name !== undefined) fields.name = text(body.name, 50, true);
  if (body.description !== undefined) fields.description = text(body.description, 300);
  if (body.coverAssetId !== undefined)
    fields.coverAssetId = body.coverAssetId === null ? null : uuid(body.coverAssetId);
  if (body.narratorVoiceRef !== undefined)
    fields.narratorVoiceRef = body.narratorVoiceRef === null ? null : uuid(body.narratorVoiceRef);
  if (body.aspectRatio !== undefined)
    fields.aspectRatio = choice(body.aspectRatio, ['16:9', '9:16', '1:1']);
  if (body.creationMode !== undefined)
    fields.creationMode = choice(body.creationMode, ['dialogue', 'narration']);
  if (body.visualStyle !== undefined) {
    fields.visualStyle = text(body.visualStyle, 1000, true);
    if (fields.visualStyle.startsWith('custom:') && !isUuidV4(fields.visualStyle.slice(7)))
      invalid();
  }
  if (body.language !== undefined) fields.language = text(body.language, 50, true);
  if (body.notes !== undefined) fields.notes = text(body.notes, 3000);
  return fields;
}
function createProject(body: Record<string, unknown>): ProjectCreate {
  keys(body, ['requestId', ...projectKeys]);
  const fields = projectFields(body);
  if (
    fields.name === undefined ||
    fields.aspectRatio === undefined ||
    fields.creationMode === undefined ||
    fields.visualStyle === undefined
  )
    invalid();
  return {
    requestId: uuid(body.requestId),
    name: fields.name,
    aspectRatio: fields.aspectRatio,
    creationMode: fields.creationMode,
    visualStyle: fields.visualStyle,
    description: fields.description ?? '',
    coverAssetId: fields.coverAssetId ?? null,
    narratorVoiceRef: fields.narratorVoiceRef ?? null,
    language: fields.language ?? 'zh-CN',
    notes: fields.notes ?? '',
  };
}
function patchProject(body: Record<string, unknown>): ProjectPatch {
  keys(body, ['baseRevision', ...projectKeys]);
  if (Object.keys(body).length < 2) invalid();
  return { baseRevision: revision(body.baseRevision), ...projectFields(body) };
}
function copyInput(body: Record<string, unknown>): CopyInput {
  keys(body, ['requestId', 'baseRevision', 'name']);
  return {
    requestId: uuid(body.requestId),
    baseRevision: revision(body.baseRevision),
    ...(body.name === undefined ? {} : { name: text(body.name, 50, true) }),
  };
}
function episodeNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 100000)
    invalid();
  return value;
}
function createEpisode(body: Record<string, unknown>): EpisodeCreate {
  keys(body, ['requestId', 'episodeNumber', 'title', 'summary']);
  return {
    requestId: uuid(body.requestId),
    episodeNumber: episodeNumber(body.episodeNumber),
    title: text(body.title, 100, true),
    summary: body.summary === undefined ? '' : text(body.summary, 3000),
  };
}
function patchEpisode(body: Record<string, unknown>): EpisodePatch {
  keys(body, ['baseRevision', 'episodeNumber', 'title', 'summary', 'status']);
  if (Object.keys(body).length < 2) invalid();
  return {
    baseRevision: revision(body.baseRevision),
    ...(body.episodeNumber === undefined
      ? {}
      : { episodeNumber: episodeNumber(body.episodeNumber) }),
    ...(body.title === undefined ? {} : { title: text(body.title, 100, true) }),
    ...(body.summary === undefined ? {} : { summary: text(body.summary, 3000) }),
    ...(body.status === undefined
      ? {}
      : {
          status: choice(body.status, [
            'draft',
            'scripted',
            'extracted',
            'storyboarded',
            'editing',
            'edited',
          ]),
        }),
  };
}
function scriptInput(body: Record<string, unknown>): ScriptInput {
  keys(body, ['requestId', 'baseRevision', 'text']);
  const value = text(body.text, 256 * 1024);
  if (Buffer.byteLength(value) > 256 * 1024) invalid();
  return {
    requestId: uuid(body.requestId),
    baseRevision: revision(body.baseRevision),
    text: value,
  };
}
function createStyle(body: Record<string, unknown>): StyleCreate {
  keys(body, ['requestId', 'name', 'profile']);
  const profile = text(body.profile, 16384, true);
  if (Buffer.byteLength(profile) > 16384) invalid();
  return { requestId: uuid(body.requestId), name: text(body.name, 50, true), profile };
}
function patchStyle(body: Record<string, unknown>): StylePatch {
  keys(body, ['baseRevision', 'name', 'profile']);
  if (Object.keys(body).length < 2) invalid();
  const profile = body.profile === undefined ? undefined : text(body.profile, 16384, true);
  if (profile !== undefined && Buffer.byteLength(profile) > 16384) invalid();
  return {
    baseRevision: revision(body.baseRevision),
    ...(body.name === undefined ? {} : { name: text(body.name, 50, true) }),
    ...(profile === undefined ? {} : { profile }),
  };
}
function deleteInput(body: Record<string, unknown>): number {
  keys(body, ['baseRevision']);
  return revision(body.baseRevision);
}
function queryInput(params: URLSearchParams, ownerId: string): ProjectQuery {
  const fail = (): never => {
    throw new HttpError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  };
  if (
    [...params.keys()].some(
      (key) => !['q', 'status', 'limit', 'cursor'].includes(key) || params.getAll(key).length !== 1,
    )
  )
    fail();
  const q = params.get('q') ?? '';
  const status = params.get('status') ?? 'active';
  const limit = params.get('limit');
  if (
    !q.isWellFormed() ||
    q.includes('\u0000') ||
    Array.from(q).length > 300 ||
    (status !== 'active' && status !== 'archived') ||
    (limit !== null && !/^[1-9]\d?$|^100$/.test(limit))
  )
    fail();
  let cursor: ProjectQuery['cursor'] = null;
  const raw = params.get('cursor');
  if (raw !== null) {
    try {
      if (raw.length > 4096) return fail();
      const value: unknown = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(raw, 'base64url')),
      );
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        Object.keys(value).length !== 4 ||
        !('ownerId' in value) ||
        value.ownerId !== ownerId ||
        !('q' in value) ||
        value.q !== q ||
        !('status' in value) ||
        value.status !== status ||
        !('id' in value) ||
        typeof value.id !== 'string' ||
        !isUuidV4(value.id) ||
        Buffer.from(JSON.stringify(value)).toString('base64url') !== raw
      )
        return fail();
      cursor = value as ProjectQuery['cursor'];
    } catch {
      return fail();
    }
  }
  return {
    q,
    status: status as ProjectQuery['status'],
    limit: limit === null ? 20 : Number(limit),
    cursor,
  };
}

type Kind =
  | 'projects'
  | 'project'
  | 'copies'
  | 'overview'
  | 'episodes'
  | 'episode'
  | 'script'
  | 'styles'
  | 'style'
  | 'operation';
interface Route {
  readonly kind: Kind;
  readonly id: string;
  readonly methods: readonly string[];
}
function route(path: string): Route | undefined {
  if (path === '/api/v1/drama-projects')
    return { kind: 'projects', id: '', methods: ['GET', 'POST'] };
  if (path === '/api/v1/visual-styles') return { kind: 'styles', id: '', methods: ['GET', 'POST'] };
  const match = path.match(
    /^\/api\/v1\/(drama-projects|drama-episodes|drama-operations|visual-styles)\/([^/]+)(?:\/(copies|overview|episodes|script))?$/,
  );
  if (!match?.[2] || !isUuidV4(match[2])) return;
  const id = match[2];
  if (match[1] === 'drama-projects') {
    if (match[3] === 'copies') return { kind: 'copies', id, methods: ['POST'] };
    if (match[3] === 'overview') return { kind: 'overview', id, methods: ['GET'] };
    if (match[3] === 'episodes') return { kind: 'episodes', id, methods: ['GET', 'POST'] };
    if (match[3] === undefined) return { kind: 'project', id, methods: ['GET', 'PATCH', 'DELETE'] };
  }
  if (match[1] === 'drama-episodes') {
    if (match[3] === 'script') return { kind: 'script', id, methods: ['PUT'] };
    if (match[3] === undefined) return { kind: 'episode', id, methods: ['PATCH', 'DELETE'] };
  }
  if (match[3] !== undefined) return;
  if (match[1] === 'visual-styles') return { kind: 'style', id, methods: ['PATCH', 'DELETE'] };
  if (match[1] === 'drama-operations') return { kind: 'operation', id, methods: ['GET'] };
}

async function dispatch(
  service: DramaService,
  selected: Route,
  method: string,
  ownerId: string,
  url: URL,
  body: Record<string, unknown>,
): Promise<unknown> {
  const id = selected.id;
  switch (selected.kind) {
    case 'projects':
      if (method === 'GET')
        return service.run((store) =>
          store.projects.list(ownerId, queryInput(url.searchParams, ownerId)),
        );
      return service.run((store) => store.projects.create(ownerId, createProject(body)));
    case 'project':
      if (method === 'GET') return service.run((store) => store.projects.get(ownerId, id));
      if (method === 'PATCH')
        return service.run((store) => store.projects.patch(ownerId, id, patchProject(body)));
      return service.run((store) => store.projects.archive(ownerId, id, deleteInput(body)));
    case 'copies':
      return service.run((store) => store.copies.create(ownerId, id, copyInput(body)));
    case 'overview':
      return service.run((store) => store.projects.overview(ownerId, id));
    case 'episodes':
      if (method === 'GET') return service.run((store) => store.episodes.list(ownerId, id));
      return service.run((store) => store.episodes.create(ownerId, id, createEpisode(body)));
    case 'episode':
      if (method === 'PATCH')
        return service.run((store) => store.episodes.patch(ownerId, id, patchEpisode(body)));
      return service.run((store) => store.episodes.remove(ownerId, id, deleteInput(body)));
    case 'script':
      return service.run((store) => store.episodes.script(ownerId, id, scriptInput(body)));
    case 'operation':
      return service.run((store) => store.copies.get(ownerId, id));
    case 'styles':
      if (method === 'GET') return service.run((store) => store.styles.list(ownerId));
      return service.run((store) => store.styles.create(ownerId, createStyle(body)));
    case 'style':
      if (method === 'PATCH')
        return service.run((store) => store.styles.patch(ownerId, id, patchStyle(body)));
      return service.run((store) => store.styles.remove(ownerId, id, deleteInput(body)));
  }
}

export function createDramaHandler(
  service: DramaService,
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
      const selected = route(url.pathname);
      if (!selected) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const method = request.method ?? '';
      const methods = [...selected.methods, 'OPTIONS'].join(', ');
      if (method === 'OPTIONS') {
        if (origin === undefined) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        response
          .writeHead(HTTP_STATUS.NO_CONTENT, {
            'access-control-allow-methods': methods,
            'access-control-allow-headers': 'Content-Type',
          })
          .end();
        return;
      }
      if (!selected.methods.includes(method)) {
        response.setHeader('allow', methods);
        return fail(HTTP_STATUS.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED');
      }
      if (!(selected.kind === 'projects' && method === 'GET') && url.search)
        return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const writing = method !== 'GET';
      if (writing && origin === undefined) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
      if (writing && request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
        return fail(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
      const headers = new Headers();
      if (request.headers.cookie) headers.set('cookie', request.headers.cookie);
      let actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      const body = writing ? await readJsonBody(request, 2 * 1024 * 1024, true) : {};
      if (writing) actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      const result = await dispatch(service, selected, method, actor.userId, url, body);
      const status =
        selected.kind === 'copies'
          ? HTTP_STATUS.ACCEPTED
          : method === 'POST'
            ? HTTP_STATUS.CREATED
            : HTTP_STATUS.OK;
      response
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify(result));
      if (selected.kind === 'copies') service.wake();
    } catch (error) {
      if (error instanceof HttpError) return fail(error.status, error.code);
      const pg = error as { code?: string; constraint?: string; message?: string };
      if (
        pg.code === '23505' &&
        pg.constraint === 'mio_drama_episodes_project_id_episode_number_key'
      )
        return fail(HTTP_STATUS.CONFLICT, 'EPISODE_NUMBER_CONFLICT');
      if (pg.code === 'P0001' && pg.message === 'ACCOUNT_DELETED')
        return fail(HTTP_STATUS.FORBIDDEN, 'ACCOUNT_DELETED');
      return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'DRAMA_UNAVAILABLE');
    }
  };
}
