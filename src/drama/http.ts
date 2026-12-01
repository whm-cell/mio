import type { IncomingMessage, ServerResponse } from 'node:http';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { readJsonBody, RequestBodyError } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import {
  DramaError,
  DramaRevisionConflict,
  dramaAssetIds,
  dramaBody,
  dramaEpisodeStatus,
  dramaFlatObject,
  dramaId,
  dramaKeys,
  dramaMediaSource,
  dramaName,
  dramaOptionalText,
  dramaPageQuery,
  dramaRequestId,
  dramaRevision,
  dramaSubjectType,
  dramaText,
} from './contracts.ts';
import type { DramaStore } from './store.ts';

type Result = { status?: number; value: unknown };
type Run = (
  actor: AssetPrincipal,
  params: Record<string, string>,
  query: URLSearchParams,
  body: Record<string, unknown> | undefined,
) => Promise<Result>;
type Route = {
  pattern: RegExp;
  methods: string[];
  query: string[];
  run: Run;
};

const created = (value: unknown): Result => ({ status: HTTP_STATUS.CREATED, value });
const ok = (value: unknown): Result => ({ value });
const one = (pattern: string) => new RegExp(`^${pattern}$`);

function bodyOf(body: Record<string, unknown> | undefined) {
  if (!body) throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  return body;
}

function optionalStringArray(value: unknown, code: string, max = 500) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > max || value.some((item) => typeof item !== 'string'))
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, code);
  return value as string[];
}

function optionalFields(value: unknown): Record<string, unknown> {
  return dramaFlatObject(value, 'FIELDS_INVALID');
}

export function createDramaHandler(
  store: DramaStore,
  identity: (headers: Headers) => Promise<AssetPrincipal | null>,
  origins: readonly string[],
) {
  const allowed = new Set(origins);

  const projectCreate = (body: Record<string, unknown>) => {
    dramaKeys(
      body,
      ['requestId', 'name'],
      [
        'description',
        'aspectRatio',
        'visualStyle',
        'creationMode',
        'language',
        'notes',
        'coverSource',
      ],
    );
    const mode = body.creationMode;
    if (mode !== undefined && mode !== 'dialogue' && mode !== 'narration')
      throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'CREATION_MODE_INVALID');
    return {
      requestId: dramaRequestId(body.requestId),
      name: dramaName(body.name, 'NAME_INVALID', 300),
      ...(body.description === undefined
        ? {}
        : { description: dramaOptionalText(body.description, 'DESCRIPTION_INVALID', 12_000) }),
      ...(body.aspectRatio === undefined
        ? {}
        : { aspectRatio: dramaText(body.aspectRatio, 'ASPECT_RATIO_INVALID', 32) }),
      ...(body.visualStyle === undefined
        ? {}
        : { visualStyle: dramaFlatObject(body.visualStyle, 'VISUAL_STYLE_INVALID') }),
      ...(mode === undefined ? {} : { creationMode: mode as 'dialogue' | 'narration' }),
      ...(body.language === undefined
        ? {}
        : { language: dramaText(body.language, 'LANGUAGE_INVALID', 32) }),
      ...(body.notes === undefined
        ? {}
        : { notes: dramaOptionalText(body.notes, 'NOTES_INVALID', 4000) }),
      ...(body.coverSource === undefined
        ? {}
        : { coverSource: dramaMediaSource(body.coverSource) }),
    };
  };

  const projectPatch = (body: Record<string, unknown>) => {
    dramaKeys(
      body,
      ['baseRevision'],
      [
        'name',
        'description',
        'aspectRatio',
        'visualStyle',
        'creationMode',
        'language',
        'notes',
        'coverAssetId',
        'coverSource',
      ],
    );
    const mode = body.creationMode;
    if (mode !== undefined && mode !== 'dialogue' && mode !== 'narration')
      throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'CREATION_MODE_INVALID');
    return {
      baseRevision: dramaRevision(body.baseRevision),
      ...(body.name === undefined ? {} : { name: dramaName(body.name, 'NAME_INVALID', 300) }),
      ...(body.description === undefined
        ? {}
        : { description: dramaOptionalText(body.description, 'DESCRIPTION_INVALID', 12_000) }),
      ...(body.aspectRatio === undefined
        ? {}
        : { aspectRatio: dramaText(body.aspectRatio, 'ASPECT_RATIO_INVALID', 32) }),
      ...(body.visualStyle === undefined
        ? {}
        : { visualStyle: dramaFlatObject(body.visualStyle, 'VISUAL_STYLE_INVALID') }),
      ...(mode === undefined ? {} : { creationMode: mode as 'dialogue' | 'narration' }),
      ...(body.language === undefined
        ? {}
        : { language: dramaText(body.language, 'LANGUAGE_INVALID', 32) }),
      ...(body.notes === undefined
        ? {}
        : { notes: dramaOptionalText(body.notes, 'NOTES_INVALID', 4000) }),
      ...(body.coverAssetId === undefined
        ? {}
        : {
            coverAssetId:
              body.coverAssetId === null ? null : dramaId(body.coverAssetId, 'COVER_ASSET_INVALID'),
          }),
      ...(body.coverSource === undefined
        ? {}
        : { coverSource: dramaMediaSource(body.coverSource) }),
    };
  };

  const episodeCreate = (body: Record<string, unknown>) => {
    dramaKeys(body, ['requestId'], ['number', 'title', 'summary', 'body']);
    const number = body.number;
    if (
      number !== undefined &&
      (!Number.isSafeInteger(number) || (number as number) < 1 || (number as number) > 100_000)
    )
      throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'EPISODE_NUMBER_INVALID');
    return {
      requestId: dramaRequestId(body.requestId),
      ...(number === undefined ? {} : { number: number as number }),
      ...(body.title === undefined
        ? {}
        : { title: dramaOptionalText(body.title, 'TITLE_INVALID', 300) }),
      ...(body.summary === undefined
        ? {}
        : { summary: dramaOptionalText(body.summary, 'SUMMARY_INVALID', 8000) }),
      ...(body.body === undefined
        ? {}
        : { body: dramaOptionalText(body.body, 'BODY_INVALID', 200_000) }),
    };
  };

  const subjectCreate = (body: Record<string, unknown>) => {
    dramaKeys(body, ['requestId', 'type', 'name'], ['description', 'fields', 'episodeIds']);
    return {
      requestId: dramaRequestId(body.requestId),
      type: dramaSubjectType(body.type),
      name: dramaName(body.name, 'NAME_INVALID', 300),
      ...(body.description === undefined
        ? {}
        : { description: dramaOptionalText(body.description, 'DESCRIPTION_INVALID', 4000) }),
      ...(body.fields === undefined ? {} : { fields: optionalFields(body.fields) }),
      ...(body.episodeIds === undefined
        ? {}
        : {
            episodeIds: optionalStringArray(body.episodeIds, 'EPISODE_IDS_INVALID', 200)!.map(
              (id) => dramaId(id, 'EPISODE_IDS_INVALID'),
            ),
          }),
    };
  };

  const candidate = (body: Record<string, unknown>) => {
    dramaKeys(body, ['requestId', 'source']);
    return {
      requestId: dramaRequestId(body.requestId),
      source: dramaMediaSource(body.source),
    };
  };

  const routes: Route[] = [
    {
      pattern: one('/api/v1/drama-projects'),
      methods: ['GET', 'POST'],
      query: ['q', 'cursor', 'limit', 'status'],
      run: async (actor, _params, query, body) => {
        if (body) return created(await store.createProject(actor.userId, projectCreate(body)));
        const page = dramaPageQuery(query, ['q', 'cursor', 'limit', 'status']);
        const status = query.get('status') ?? 'active';
        if (status !== 'active' && status !== 'archived')
          throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
        return ok(await store.listProjects(actor.userId, { ...page, status }));
      },
    },
    {
      pattern: one('/api/v1/drama-projects/([0-9a-f-]{36})'),
      methods: ['GET', 'PATCH', 'DELETE'],
      query: [],
      run: async (actor, params, _query, body) => {
        const id = dramaId(params.id);
        if (!body) return ok(await store.getProject(actor.userId, id));
        return ok(
          body.requestId !== undefined
            ? await store.archiveProject(actor.userId, id, {
                requestId: dramaRequestId(body.requestId),
                ...(body.baseRevision === undefined ? {} : {}),
              })
            : await store.patchProject(actor.userId, id, projectPatch(body)),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-projects/([0-9a-f-]{36})/overview'),
      methods: ['GET'],
      query: [],
      run: async (actor, params) => ok(await store.overview(actor.userId, dramaId(params.id))),
    },
    {
      pattern: one('/api/v1/drama-projects/([0-9a-f-]{36})/assets/resolve'),
      methods: ['POST'],
      query: [],
      run: async (actor, params, _query, body) => {
        const input = dramaBody(body);
        dramaKeys(input, ['assetIds']);
        return ok(
          await store.resolveProjectAssets(
            actor.userId,
            dramaId(params.id),
            dramaAssetIds(input.assetIds, 64),
          ),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-projects/([0-9a-f-]{36})/episodes'),
      methods: ['GET', 'POST'],
      query: ['cursor', 'limit'],
      run: async (actor, params, query, body) => {
        const projectId = dramaId(params.id);
        if (body)
          return created(await store.createEpisode(actor.userId, projectId, episodeCreate(body)));
        const page = dramaPageQuery(query, ['cursor', 'limit']);
        return ok(
          await store.listEpisodes(actor.userId, projectId, {
            cursor: page.cursor,
            limit: page.limit,
          }),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-episodes/([0-9a-f-]{36})'),
      methods: ['PATCH', 'DELETE'],
      query: [],
      run: async (actor, params, _query, body) => {
        const input = bodyOf(body);
        const id = dramaId(params.id);
        if (input.requestId !== undefined) {
          dramaKeys(input, ['requestId'], ['baseRevision']);
          return ok(
            await store.deleteEpisode(actor.userId, id, {
              requestId: dramaRequestId(input.requestId),
              ...(input.baseRevision === undefined
                ? {}
                : { baseRevision: dramaRevision(input.baseRevision) }),
            }),
          );
        }
        dramaKeys(input, ['baseRevision'], ['title', 'summary', 'body', 'status']);
        return ok(
          await store.patchEpisode(actor.userId, id, {
            baseRevision: dramaRevision(input.baseRevision),
            ...(input.title === undefined
              ? {}
              : { title: dramaOptionalText(input.title, 'TITLE_INVALID', 300) }),
            ...(input.summary === undefined
              ? {}
              : { summary: dramaOptionalText(input.summary, 'SUMMARY_INVALID', 8000) }),
            ...(input.body === undefined
              ? {}
              : { body: dramaOptionalText(input.body, 'BODY_INVALID', 200_000) }),
            ...(input.status === undefined ? {} : { status: dramaEpisodeStatus(input.status) }),
          }),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-episodes/([0-9a-f-]{36})/subjects'),
      methods: ['PUT'],
      query: [],
      run: async (actor, params, _query, body) => {
        const input = bodyOf(body);
        dramaKeys(input, ['requestId', 'subjectIds']);
        return ok(
          await store.setEpisodeSubjects(actor.userId, dramaId(params.id), {
            requestId: dramaRequestId(input.requestId),
            subjectIds: optionalStringArray(input.subjectIds, 'SUBJECT_IDS_INVALID')!.map((id) =>
              dramaId(id, 'SUBJECT_IDS_INVALID'),
            ),
          }),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-projects/([0-9a-f-]{36})/subjects'),
      methods: ['GET', 'POST'],
      query: ['q', 'type', 'episodeId', 'cursor', 'limit'],
      run: async (actor, params, query, body) => {
        const projectId = dramaId(params.id);
        if (body)
          return created(await store.createSubject(actor.userId, projectId, subjectCreate(body)));
        const page = dramaPageQuery(query, ['q', 'type', 'episodeId', 'cursor', 'limit']);
        return ok(
          await store.listSubjects(actor.userId, projectId, {
            q: page.q,
            cursor: page.cursor,
            limit: page.limit,
            ...(query.get('type') === null ? {} : { type: dramaSubjectType(query.get('type')) }),
            ...(query.get('episodeId') === null
              ? {}
              : { episodeId: dramaId(query.get('episodeId'), 'EPISODE_ID_INVALID') }),
          }),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-subjects/([0-9a-f-]{36})'),
      methods: ['GET', 'PATCH', 'DELETE'],
      query: [],
      run: async (actor, params, _query, body) => {
        const id = dramaId(params.id);
        if (!body) return ok(await store.getSubject(actor.userId, id));
        const input = body;
        if (input.requestId !== undefined) {
          dramaKeys(input, ['requestId']);
          return ok(
            await store.deleteSubject(actor.userId, id, {
              requestId: dramaRequestId(input.requestId),
            }),
          );
        }
        dramaKeys(input, ['baseRevision'], ['name', 'description', 'fields']);
        return ok(
          await store.patchSubject(actor.userId, id, {
            baseRevision: dramaRevision(input.baseRevision),
            ...(input.name === undefined
              ? {}
              : { name: dramaName(input.name, 'NAME_INVALID', 300) }),
            ...(input.description === undefined
              ? {}
              : { description: dramaOptionalText(input.description, 'DESCRIPTION_INVALID', 4000) }),
            ...(input.fields === undefined ? {} : { fields: optionalFields(input.fields) }),
          }),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-subjects/([0-9a-f-]{36})/candidates'),
      methods: ['GET', 'POST'],
      query: [],
      run: async (actor, params, _query, body) => {
        const id = dramaId(params.id);
        return body
          ? created(await store.addSubjectCandidate(actor.userId, id, candidate(body)))
          : ok(await store.listSubjectCandidates(actor.userId, id));
      },
    },
    {
      pattern: one('/api/v1/drama-subjects/([0-9a-f-]{36})/candidates/([0-9a-f-]{36})'),
      methods: ['DELETE'],
      query: [],
      run: async (actor, params, _query, body) => {
        const input = bodyOf(body);
        dramaKeys(input, ['requestId']);
        return ok(
          await store.deleteSubjectCandidate(
            actor.userId,
            dramaId(params.id),
            dramaId(params.candidate),
            {
              requestId: dramaRequestId(input.requestId),
            },
          ),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-subjects/([0-9a-f-]{36})/primary'),
      methods: ['PUT', 'DELETE'],
      query: [],
      run: async (actor, params, _query, body) => {
        const input = bodyOf(body);
        const id = dramaId(params.id);
        if (input.candidateId !== undefined) {
          dramaKeys(input, ['candidateId', 'baseRevision']);
          return ok(
            await store.setSubjectPrimary(actor.userId, id, {
              candidateId: dramaId(input.candidateId),
              baseRevision: dramaRevision(input.baseRevision),
            }),
          );
        }
        dramaKeys(input, ['baseRevision']);
        return ok(
          await store.cancelSubjectPrimary(actor.userId, id, {
            baseRevision: dramaRevision(input.baseRevision),
          }),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-subjects/([0-9a-f-]{36})/references'),
      methods: ['PUT'],
      query: [],
      run: async (actor, params, _query, body) => {
        const input = bodyOf(body);
        if (input.items !== undefined && input.assetIds !== undefined)
          throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'REFERENCES_REQUIRED');
        if (input.items === undefined && input.assetIds === undefined)
          throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'REFERENCES_REQUIRED');
        dramaKeys(
          input,
          ['baseRevision', input.items !== undefined ? 'items' : 'assetIds'],
          ['primaryAssetId'],
        );
        const items =
          input.items === undefined
            ? undefined
            : (() => {
                if (!Array.isArray(input.items) || input.items.length > 16)
                  throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'REFERENCES_INVALID');
                return input.items.map((item) => dramaMediaSource(item));
              })();
        return ok(
          await store.setSubjectReferences(actor.userId, dramaId(params.id), {
            baseRevision: dramaRevision(input.baseRevision),
            ...(items === undefined ? {} : { items }),
            ...(input.assetIds === undefined
              ? {}
              : { assetIds: dramaAssetIds(input.assetIds, 16) }),
            ...(input.primaryAssetId === undefined
              ? {}
              : {
                  primaryAssetId:
                    input.primaryAssetId === null
                      ? null
                      : dramaId(input.primaryAssetId, 'ASSET_ID_INVALID'),
                }),
          }),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-episodes/([0-9a-f-]{36})/storyboard'),
      methods: ['GET'],
      query: ['cursor', 'limit'],
      run: async (actor, params, query) => {
        const page = dramaPageQuery(query, ['cursor', 'limit']);
        return ok(
          await store.getStoryboard(actor.userId, dramaId(params.id), {
            cursor: page.cursor,
            limit: page.limit,
          }),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-episodes/([0-9a-f-]{36})/shots'),
      methods: ['POST'],
      query: [],
      run: async (actor, params, _query, body) => {
        const input = bodyOf(body);
        dramaKeys(input, ['requestId', 'content'], ['ordinal', 'subjectIds', 'afterShotId']);
        const ordinal = input.ordinal;
        if (ordinal !== undefined && (!Number.isSafeInteger(ordinal) || (ordinal as number) < 0))
          throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'ORDINAL_INVALID');
        return created(
          await store.createShot(actor.userId, dramaId(params.id), {
            requestId: dramaRequestId(input.requestId),
            content: dramaFlatObject(input.content, 'SHOT_CONTENT_INVALID'),
            ...(ordinal === undefined ? {} : { ordinal: ordinal as number }),
            ...(input.subjectIds === undefined
              ? {}
              : {
                  subjectIds: optionalStringArray(input.subjectIds, 'SUBJECT_IDS_INVALID')!.map(
                    (id) => dramaId(id, 'SUBJECT_IDS_INVALID'),
                  ),
                }),
            ...(input.afterShotId === undefined
              ? {}
              : { afterShotId: dramaId(input.afterShotId, 'SHOT_ID_INVALID') }),
          }),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-episodes/([0-9a-f-]{36})/storyboard/order'),
      methods: ['PUT'],
      query: [],
      run: async (actor, params, _query, body) => {
        const input = bodyOf(body);
        dramaKeys(input, ['requestId', 'baseRevision', 'shotIds']);
        return ok(
          await store.reorderStoryboard(actor.userId, dramaId(params.id), {
            requestId: dramaRequestId(input.requestId),
            baseRevision: dramaRevision(input.baseRevision),
            shotIds: optionalStringArray(input.shotIds, 'SHOT_IDS_INVALID')!.map((id) =>
              dramaId(id, 'SHOT_IDS_INVALID'),
            ),
          }),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-shots/([0-9a-f-]{36})'),
      methods: ['PATCH', 'DELETE'],
      query: [],
      run: async (actor, params, _query, body) => {
        const input = bodyOf(body);
        const id = dramaId(params.id);
        if (input.requestId !== undefined) {
          dramaKeys(input, ['requestId'], ['baseRevision']);
          return ok(
            await store.deleteShot(actor.userId, id, {
              requestId: dramaRequestId(input.requestId),
            }),
          );
        }
        dramaKeys(input, ['baseRevision'], ['content']);
        return ok(
          await store.patchShot(actor.userId, id, {
            baseRevision: dramaRevision(input.baseRevision),
            ...(input.content === undefined
              ? {}
              : { content: dramaFlatObject(input.content, 'SHOT_CONTENT_INVALID') }),
          }),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-shots/([0-9a-f-]{36})/copies'),
      methods: ['POST'],
      query: [],
      run: async (actor, params, _query, body) => {
        const input = bodyOf(body);
        dramaKeys(input, ['requestId']);
        return created(
          await store.copyShot(actor.userId, dramaId(params.id), {
            requestId: dramaRequestId(input.requestId),
          }),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-shots/([0-9a-f-]{36})/candidates'),
      methods: ['GET', 'POST'],
      query: [],
      run: async (actor, params, _query, body) => {
        const id = dramaId(params.id);
        if (!body) return ok(await store.listShotCandidates(actor.userId, id));
        dramaKeys(body, ['requestId', 'source'], ['mediaType']);
        const mediaType = body.mediaType;
        if (mediaType !== undefined && mediaType !== 'image' && mediaType !== 'video')
          throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_TYPE_INVALID');
        return created(
          await store.addShotCandidate(actor.userId, id, {
            requestId: dramaRequestId(body.requestId),
            source: dramaMediaSource(body.source),
            ...(mediaType === undefined ? {} : { mediaType }),
          }),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-shots/([0-9a-f-]{36})/candidates/([0-9a-f-]{36})'),
      methods: ['DELETE'],
      query: [],
      run: async (actor, params, _query, body) => {
        const input = bodyOf(body);
        dramaKeys(input, ['requestId']);
        return ok(
          await store.deleteShotCandidate(
            actor.userId,
            dramaId(params.id),
            dramaId(params.candidate),
            {
              requestId: dramaRequestId(input.requestId),
            },
          ),
        );
      },
    },
    {
      pattern: one('/api/v1/drama-shots/([0-9a-f-]{36})/final'),
      methods: ['PUT', 'DELETE'],
      query: [],
      run: async (actor, params, _query, body) => {
        const input = bodyOf(body);
        const id = dramaId(params.id);
        if (input.mediaType !== undefined) {
          if (input.mediaType !== 'image' && input.mediaType !== 'video')
            throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_TYPE_INVALID');
          dramaKeys(input, ['baseRevision', 'mediaType']);
          return ok(
            await store.cancelShotFinal(actor.userId, id, input.mediaType, {
              baseRevision: dramaRevision(input.baseRevision),
            }),
          );
        }
        dramaKeys(input, ['candidateId', 'baseRevision']);
        return ok(
          await store.setShotFinal(actor.userId, id, {
            candidateId: dramaId(input.candidateId),
            baseRevision: dramaRevision(input.baseRevision),
          }),
        );
      },
    },
  ];

  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const requestId = startHttpResponse(response);
    const fail = (status: number, code: string, detail: Record<string, unknown> = {}) =>
      writeApiError(
        response,
        status,
        { code, message: code, requestId, ...detail },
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
      if (request.method === 'OPTIONS') {
        if (!origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        response.writeHead(HTTP_STATUS.NO_CONTENT, {
          'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'access-control-allow-headers': 'Content-Type',
        });
        response.end();
        return;
      }
      const url = new URL(request.url ?? '', 'http://mio.invalid');
      const pathname = url.pathname.replace(/\/+$/, '');
      const method = request.method ?? '';
      const headers = new Headers();
      if (request.headers.cookie) headers.set('cookie', request.headers.cookie);
      const actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      const matched = routes
        .map((route) => ({ route, match: route.pattern.exec(pathname) }))
        .find((entry) => entry.match);
      if (!matched) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const { route } = matched;
      const match = matched.match!;
      if (!route.methods.includes(method)) {
        response.setHeader('allow', route.methods.join(', '));
        return fail(HTTP_STATUS.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED');
      }
      const mutation = method !== 'GET';
      if (mutation) {
        if (!origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
          return fail(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
      }
      for (const key of url.searchParams.keys())
        if (!route.query.includes(key) || url.searchParams.getAll(key).length !== 1)
          return fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const body = mutation ? dramaBody(await readJsonBody(request, 1_048_576)) : undefined;
      const params: Record<string, string> = {};
      const names = ['id', 'candidate', 'episode'];
      for (const [index, name] of names.entries())
        if (match[index + 1]) params[name] = match[index + 1]!;
      const result = await route.run(actor, params, url.searchParams, body);
      response.writeHead(result.status ?? HTTP_STATUS.OK, {
        'content-type': 'application/json; charset=utf-8',
      });
      response.end(JSON.stringify(result.value));
    } catch (error) {
      if (error instanceof DramaRevisionConflict)
        return fail(error.status, error.code, { currentRevision: error.currentRevision });
      if (error instanceof DramaError || error instanceof RequestBodyError)
        return fail(error.status, error.code);
      return fail(500, 'INTERNAL_ERROR');
    }
  };
}
