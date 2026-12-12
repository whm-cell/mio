import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJsonBody, RequestBodyError } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import { ProviderError } from '../providers/contracts.ts';
import { VoiceError } from '../audio/voices/contracts.ts';
import type { Category, ProviderPrincipal } from '../providers/contracts.ts';
import { testCustomProvider } from './storage/discovery.ts';
import { customImageTemplates } from './templates/image.ts';
import { customVideoTemplates } from './templates/video.ts';
import { customVoiceTemplates } from './templates/voice.ts';
import { customVoiceView, readCustomAudioSelection } from './bridge/audio.ts';
import type { CustomProviderStore } from './storage/index.ts';
import {
  parseModelCategory,
  parseModelCreate,
  parseModelPatch,
  parseCustomVoiceCreate,
  parseProviderCreate,
  parseProviderCredential,
  parseProviderPatch,
} from './storage/input.ts';

const base = '/api/v1/providers';
const custom = `${base}/custom`;
const methods = {
  providers: ['GET'],
  catalog: ['GET'],
  imageTemplates: ['GET'],
  videoTemplates: ['GET'],
  voiceTemplates: ['GET'],
  voices: ['POST'],
  cards: ['GET', 'POST'],
  card: ['PATCH', 'DELETE'],
  credential: ['PUT'],
  test: ['POST'],
  models: ['GET', 'POST'],
  model: ['PATCH', 'DELETE'],
} as const;

type Route =
  | {
      kind:
        | 'providers'
        | 'catalog'
        | 'cards'
        | 'imageTemplates'
        | 'videoTemplates'
        | 'voiceTemplates'
        | 'voices';
    }
  | { kind: 'card' | 'credential' | 'test' | 'models'; id: string }
  | { kind: 'model'; id: string; modelKey: string };

interface CustomProviderHttpOptions {
  audioGenerationEnabled: boolean;
  providers(actor: ProviderPrincipal): Promise<unknown>;
  models(actor: ProviderPrincipal, category?: Category): Promise<unknown>;
  suggestionTargets(actor: ProviderPrincipal): Promise<readonly string[]>;
  fetchPublic?: typeof fetch;
}

function matchedRoute(path: string): Route | undefined {
  if (path === base) return { kind: 'providers' };
  if (path === `${base}/models`) return { kind: 'catalog' };
  if (path === custom) return { kind: 'cards' };
  if (path === `${custom}/image-templates`) return { kind: 'imageTemplates' };
  if (path === `${custom}/video-templates`) return { kind: 'videoTemplates' };
  if (path === `${custom}/voice-templates`) return { kind: 'voiceTemplates' };
  if (path === `${custom}/voices`) return { kind: 'voices' };
  const match = path.match(
    /^\/api\/v1\/providers\/custom\/([^/]+)(?:\/(credential|models|test)(?:\/([^/]+))?)?$/,
  );
  if (!match?.[1] || !isUuidV4(match[1])) return;
  const id = match[1];
  const [, , kind, modelKey] = match;
  if (modelKey !== undefined)
    return kind === 'models' && isUuidV4(modelKey) ? { kind: 'model', id, modelKey } : undefined;
  if (kind === 'credential' || kind === 'models' || kind === 'test') return { kind, id };
  return { kind: 'card', id };
}

function categoryFor(route: Route, method: string, query: URLSearchParams): Category | undefined {
  if (route.kind === 'catalog' || (route.kind === 'models' && method === 'GET'))
    return parseModelCategory(query);
  if (query.size) throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
}

function requiresJson(route: Route, method: string, request: IncomingMessage): boolean {
  if (method === 'GET' || method === 'DELETE') return false;
  return (
    route.kind !== 'test' ||
    (request.headers['content-length'] !== undefined &&
      request.headers['content-length'] !== '0') ||
    request.headers['transfer-encoding'] !== undefined
  );
}

async function dispatch(
  store: CustomProviderStore,
  options: CustomProviderHttpOptions,
  route: Route,
  method: string,
  actor: ProviderPrincipal,
  category: Category | undefined,
  body: Record<string, unknown>,
): Promise<unknown> {
  const owner = actor.userId;
  switch (route.kind) {
    case 'providers':
      return options.providers(actor);
    case 'catalog':
      return options.models(actor, category);
    case 'imageTemplates':
      return { templates: customImageTemplates };
    case 'videoTemplates':
      return { templates: customVideoTemplates };
    case 'voiceTemplates':
      return { templates: customVoiceTemplates };
    case 'voices': {
      const input = parseCustomVoiceCreate(body);
      const { account } = await readCustomAudioSelection(store, owner, input.modelRef);
      const id = await store.voices.upsertManual(owner, account.providerConfigId, input);
      return customVoiceView(
        await store.voices.owned(owner, id, account.providerConfigId),
        true,
        options.audioGenerationEnabled,
      );
    }
    case 'cards':
      return method === 'GET'
        ? { providers: await store.listProviders(owner) }
        : store.createProvider(owner, parseProviderCreate(body));
    case 'card': {
      if (method === 'DELETE') return store.deleteProvider(owner, route.id);
      const { revision, patch } = parseProviderPatch(body);
      return store.patchProvider(owner, route.id, revision, patch);
    }
    case 'credential': {
      const { revision, apiKey, patch } = parseProviderCredential(body);
      return store.putCredential(owner, route.id, revision, apiKey, patch);
    }
    case 'test':
      if (Object.keys(body).length)
        throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
      return testCustomProvider(
        store,
        actor,
        route.id,
        options.suggestionTargets,
        options.fetchPublic,
      );
    case 'models':
      return method === 'GET'
        ? { models: await store.listModels(owner, route.id, category) }
        : store.createModel(owner, route.id, parseModelCreate(body));
    case 'model':
      return method === 'DELETE'
        ? store.deleteModel(owner, route.id, route.modelKey)
        : store.patchModel(owner, route.id, route.modelKey, parseModelPatch(body));
  }
}

export function createCustomProviderHandler(
  store: CustomProviderStore,
  identity: (headers: Headers) => Promise<ProviderPrincipal | null>,
  origins: readonly string[],
  options: CustomProviderHttpOptions,
) {
  const allowed = new Set(origins);
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const requestId = startHttpResponse(response);
    const fail = (status: number, code: string) =>
      writeApiError(response, status, { code, message: code, requestId }, 'application/json');
    const origin = request.headers.origin;
    if (origin !== undefined && !allowed.has(origin))
      return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_DENIED');
    if (origin !== undefined) {
      response.setHeader('access-control-allow-origin', origin);
      response.setHeader('access-control-allow-credentials', 'true');
      response.setHeader('vary', 'Origin');
    }
    try {
      const url = new URL(request.url ?? '', 'http://mio.invalid');
      const route = matchedRoute(url.pathname);
      if (!route) return fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
      const method = request.method ?? '';
      const supported: readonly string[] = methods[route.kind];
      if (!supported.includes(method)) {
        const allow = [...supported, 'OPTIONS'].join(', ');
        if (method !== 'OPTIONS') {
          response.setHeader('allow', allow);
          return fail(HTTP_STATUS.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED');
        }
        if (!origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        response
          .writeHead(HTTP_STATUS.NO_CONTENT, {
            'access-control-allow-methods': allow,
            'access-control-allow-headers': 'Content-Type',
          })
          .end();
        return;
      }
      if (method !== 'GET' && !origin) return fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
      const json = requiresJson(route, method, request);
      if (json && request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json')
        return fail(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
      const headers = new Headers();
      if (request.headers.cookie) headers.set('cookie', request.headers.cookie);
      const actor = await identity(headers);
      if (!actor) return fail(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
      const category = categoryFor(route, method, url.searchParams);
      const body = json ? await readJsonBody(request, 8192, true) : {};
      const result = await dispatch(store, options, route, method, actor, category, body);
      if (method === 'DELETE') {
        response.writeHead(HTTP_STATUS.NO_CONTENT).end();
        return;
      }
      const status =
        method === 'POST' && route.kind !== 'test' ? HTTP_STATUS.CREATED : HTTP_STATUS.OK;
      response
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify(result));
    } catch (error) {
      if (
        error instanceof ProviderError ||
        error instanceof VoiceError ||
        error instanceof RequestBodyError
      )
        return fail(error.status, error.code);
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'P0001' &&
        error.message === 'ACCOUNT_DELETED'
      )
        return fail(HTTP_STATUS.UNAUTHORIZED, 'ACCOUNT_DELETED');
      return fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'PROVIDER_UNAVAILABLE');
    }
  };
}
