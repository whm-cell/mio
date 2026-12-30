import { isProviderOperation } from '../providers/contracts.ts';
import type { InputMediaFormats } from '../assets/media-formats.ts';
import type { AutofillDraft } from '../integrations/model-autofill.ts';
import { isSafeRouteIdentifier } from '../generations/image/contracts.ts';
import { isPatchSource } from './input-format-patch.ts';
import type { FormatPatchItem } from './input-format-patch.ts';
import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { RequestBodyError, readJsonBody } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import { AdminError, isValidRawModelId } from './contracts.ts';
import type { AdminPrincipal } from './contracts.ts';
import type { AdminService } from './service.ts';
import { announcementMethods, handleAnnouncementRequest } from './announcements.ts';
import { handleHomeExampleRequest, homeExampleRoute } from './home-examples.ts';
import type { ExampleManagement } from '../home-examples/management.ts';
import { handleUserRequest, userRoute } from './users.ts';
import { previewBodyLimit, voiceFields } from './voice-library.ts';
import type { Authentication } from '../auth/service.ts';
import { NotificationError } from '../notifications/contracts.ts';
import type { NotificationService } from '../notifications/service.ts';

const ADMIN_BASE = '/api/v1/admin';
const FORMAT_PATCH_BYTES = 1024 * 1024;
const COOKIE_NAME = 'mio.admin_session';
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_BODY_LIMIT = 16_384;
const ROUTE_IMPORT_BODY_LIMIT = 65_536;
const MODEL_IMPORT_BODY_LIMIT = 262_144;

const ERROR_MESSAGES: Record<string, string> = {
  ADMIN_UNAUTHORIZED: 'Administrator session is required',
  UNAUTHORIZED: 'Administrator session is required',
  ADMIN_INVALID_CREDENTIALS: 'Invalid administrator username or password',
  ADMIN_PASSWORD_MISMATCH: 'Current password is incorrect',
  ADMIN_USERNAME_TAKEN: 'Username is already taken',
  ADMIN_INPUT_INVALID: 'Administrator request input is invalid',
  ADMIN_UNAVAILABLE: 'Administrator service is unavailable',
  USER_NOT_FOUND: 'User was not found',
  PROJECT_NOT_FOUND: 'Project or publication job was not found',
  PROJECT_ARCHIVED: 'The project has been archived',
  HOME_EXAMPLE_NOT_CONFIGURED: 'No example is configured for this slot',
  HOME_EXAMPLE_REVISION_CONFLICT: 'The example changed. Reload before editing',
  HOME_EXAMPLE_PUBLISH_IN_PROGRESS: 'An example is already being published for this slot',
  ACCOUNT_DELETED: 'The account has been permanently deleted',
  ACCOUNT_DISABLED: 'The account is disabled',
  TRIAL_ALREADY_CLAIMED: 'The trial has already been claimed',
  TRIAL_NOT_ELIGIBLE: 'The account is not eligible for the trial',
  TRIAL_PHONE_MISMATCH: 'The number does not match the current verified phone',
  COMPUTE_OPS_UNAVAILABLE: 'Compute worker observability service is unavailable',
  MODEL_ALREADY_EXISTS: 'Model ID already exists in platform catalog',
  MODEL_NOT_FOUND: 'Target model was not found in platform catalog',
  MODEL_HIDDEN: 'Target model is hidden from users',
  MODEL_USAGE_UNSUPPORTED: 'Target model is not classified for this usage',
  ADAPTER_PENDING: 'Target model adapter is unavailable for this usage',
  MODEL_ROUTE_DISABLED: 'Target model route is disabled',
  MODEL_ROUTE_REQUIRED: 'Model requires at least one enabled route before becoming visible',
  VOICE_ALREADY_EXISTS: '此上游 ID 已存在',
  VOICE_NOT_FOUND: '未找到官方音色',
  VOICE_PREVIEW_NOT_FOUND: '该音色尚未上传试听',
  VOICE_PREVIEW_AUDIO_INVALID: '试听需为不超过 5 分钟的有效 MP3 音频',
  VOICE_SYNC_IN_PROGRESS: 'A voice library sync is already running',
  VOICE_SYNC_NOT_FOUND: 'Voice library sync job was not found',
  VOICE_SYNC_MODEL_UNAVAILABLE: 'The selected voice sync model is unavailable',
  VOICE_SYNC_LEASE_LOST: 'The voice sync lease was lost',
  AUDIO_STORAGE_UNAVAILABLE: '试听存储暂不可用',
  AUDIO_PROCESSING_UNAVAILABLE: '音频处理暂不可用',
  AUDIO_INPUT_CHANGED: '音频处理结果未通过一致性校验，请重新上传',
  MODEL_CONTEXT_WINDOW_REQUIRED: 'A chat platform default requires a valid context window',
  MODEL_MAX_OUTPUT_TOKENS_REQUIRED:
    'A chat platform default requires an explicit maxOutputTokens value',
  PLATFORM_DEFAULT_IN_USE: 'Clear or change the platform model default before this mutation',
  SCENE_NOT_FOUND: 'Target vertical business scene was not found',
  SCENE_MODEL_CAPABILITY_MISMATCH: 'Target model does not meet the scene capability requirements',
  SCENE_BINDING_IN_USE:
    'Remove or replace this model in Dynamic Model Configuration before this mutation',
  TEMPLATE_KEY_TAKEN: 'Template key already exists',
  TEMPLATE_NOT_FOUND: 'Target route template was not found',
  MATERIAL_AUTH_UNAVAILABLE: 'Material authentication requires the materials service',
  SETTINGS_CONFLICT: 'Global settings were modified concurrently; reload and retry',
  ONELINK_SSO_NOT_CONFIGURED: 'OneLink SSO environment configuration is incomplete',
  ONELINK_REGISTER_IN_PROGRESS: 'A OneLink SSO client registration is already in progress',
  ONELINK_SSO_UNAVAILABLE: 'OneLink SSO is not configured on this server',
  PROBE_KEY_REQUIRED: 'Provide an API key or save a probe key first',
  PROBE_CREDENTIAL_UNAVAILABLE: 'Saved probe credential cannot be decrypted',
  PROVIDER_KEY_INVALID: 'OneLink API key format is invalid',
  ROUTE_INVALID: 'Model route specification is invalid',
  ROUTE_NOT_FOUND: 'Target model route was not found',
  ROUTE_REVISION_CONFLICT: 'A model route changed or was deleted; reload routes and preview again',
  REVISION_NOT_FOUND: 'Target route revision was not found',
  REVISION_NOT_RESTORABLE: 'Delete revision has no restorable route snapshot',
  QUERY_INVALID: 'Query parameters are invalid',
  BODY_INVALID: 'Request body must be a JSON object',
  BODY_TOO_LARGE: 'Request body exceeds the allowed size',
  BODY_TIMEOUT: 'Request body read timed out',
  JSON_REQUIRED: 'Content-Type must be application/json',
  ORIGIN_DENIED: 'Request origin is not permitted',
  ORIGIN_REQUIRED: 'Origin header is required',
  METHOD_NOT_ALLOWED: 'HTTP method is not allowed for this endpoint',
  NOT_FOUND: 'Endpoint not found',
};

function parseCookie(header: string | undefined, targetName: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key !== targetName) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

export function readAdminSessionCookie(header: string | null | undefined): string | null {
  return parseCookie(header ?? undefined, COOKIE_NAME);
}

function shouldSetSecureCookie(origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function formatSessionCookie(token: string, maxAge: number, secure: boolean): string {
  const attributes = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/api/v1/admin',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (secure) attributes.push('Secure');
  return attributes.join('; ');
}

function isJsonContentType(value: string | undefined): boolean {
  if (!value) return false;
  const mediaType = value.split(';')[0]?.trim().toLowerCase();
  return mediaType === 'application/json';
}

function setCorsHeaders(response: ServerResponse, origin: string | undefined): void {
  if (!origin) return;
  response.setHeader('Access-Control-Allow-Origin', origin);
  response.setHeader('Access-Control-Allow-Credentials', 'true');
  response.setHeader('Vary', 'Origin');
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(payload));
}

function assertExactKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    }
  }
}

function assertAllowedQuery(url: URL, allowed: readonly string[]): void {
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key)) {
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
    }
  }
}

function invalidFormatsBody(): never {
  throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
}
function formatEntries(value: unknown, limit: number) {
  if (!Array.isArray(value) || value.length < 1 || value.length > limit) invalidFormatsBody();
  const seen = new Set<string>();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) invalidFormatsBody();
    const row = entry as Record<string, unknown>;
    const { rawModelId, operation } = row;
    if (!isValidRawModelId(rawModelId) || !isProviderOperation(operation)) invalidFormatsBody();
    const key = rawModelId + '\0' + operation;
    if (seen.has(key)) invalidFormatsBody();
    seen.add(key);
    return { row, rawModelId, operation };
  });
}

function parseAutofillDraft(value: unknown): AutofillDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidFormatsBody();
  const draft = value as Record<string, unknown>;
  assertExactKeys(draft, [
    'vendor',
    'driver',
    'submitPath',
    'acceptsReferences',
    'videoMediaKinds',
  ]);
  const { vendor, driver, submitPath, acceptsReferences, videoMediaKinds } = draft;
  if (
    !isSafeRouteIdentifier(vendor) ||
    !isSafeRouteIdentifier(driver) ||
    typeof submitPath !== 'string' ||
    !/^\/[A-Za-z0-9._:/{}-]{1,255}$/.test(submitPath) ||
    submitPath.includes('//') ||
    submitPath.split('/').some((part) => part === '.' || part === '..') ||
    (acceptsReferences !== undefined && typeof acceptsReferences !== 'boolean') ||
    (videoMediaKinds !== undefined &&
      (!Array.isArray(videoMediaKinds) ||
        !videoMediaKinds.every(
          (kind) => kind === 'image' || kind === 'video' || kind === 'audio',
        ) ||
        new Set(videoMediaKinds).size !== videoMediaKinds.length))
  )
    invalidFormatsBody();
  return {
    vendor,
    driver,
    submitPath,
    ...(acceptsReferences !== undefined ? { acceptsReferences } : {}),
    ...(videoMediaKinds !== undefined ? { videoMediaKinds } : {}),
  };
}

function readFormatLists(value: unknown): InputMediaFormats | null {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== 3
  )
    return null;
  const { image, video, audio } = value as Record<string, unknown>;
  if (
    !Array.isArray(image) ||
    !Array.isArray(video) ||
    !Array.isArray(audio) ||
    ![image, video, audio].every((group) => group.every((item) => typeof item === 'string'))
  )
    return null;
  return { image, video, audio };
}
function parseFormatPatch(
  body: Record<string, unknown>,
  mode: 'publish',
): (FormatPatchItem & { expectedDeclarationVersion: number })[];
function parseFormatPatch(body: Record<string, unknown>, mode: 'preview'): FormatPatchItem[];
function parseFormatPatch(body: Record<string, unknown>, mode: 'preview' | 'publish') {
  if (body.schemaVersion !== 1) invalidFormatsBody();
  const fields = [
    'rawModelId',
    'operation',
    'vendor',
    'driver',
    'inputFormats',
    'source',
    'sourceVersion',
  ];
  if (mode === 'publish') fields.push('expectedDeclarationVersion');
  return formatEntries(body.items, 500).map(({ row, rawModelId, operation }) => {
    assertExactKeys(row, fields);
    const { vendor, driver, source, sourceVersion, expectedDeclarationVersion } = row;
    if (
      !isSafeRouteIdentifier(vendor) ||
      !isSafeRouteIdentifier(driver) ||
      (source !== undefined && !isPatchSource(source, 'source')) ||
      (sourceVersion !== undefined && !isPatchSource(sourceVersion, 'sourceVersion'))
    )
      invalidFormatsBody();
    const item: FormatPatchItem = {
      rawModelId,
      operation,
      vendor,
      driver,
      inputFormats: readFormatLists(row.inputFormats),
      ...(source === undefined ? {} : { source: source.trim() }),
      ...(sourceVersion === undefined ? {} : { sourceVersion: sourceVersion.trim() }),
    };
    if (mode === 'preview') return item;
    if (
      typeof expectedDeclarationVersion !== 'number' ||
      !Number.isInteger(expectedDeclarationVersion) ||
      expectedDeclarationVersion < 1 ||
      expectedDeclarationVersion > 2147483647
    )
      invalidFormatsBody();
    return { ...item, expectedDeclarationVersion };
  });
}
const KNOWN_ROUTES: Record<string, readonly string[]> = {
  '/models/fetch-input-formats': ['POST'],
  '/models/autofill': ['POST'],
  '/models/input-formats/export': ['GET'],
  '/models/input-formats/preview': ['POST'],
  '/models/input-formats/publish': ['POST'],
  '/auth/login': ['POST'],
  '/auth/logout': ['POST'],
  '/auth/me': ['GET'],
  '/account': ['PATCH'],
  '/onelink/probe': ['GET', 'DELETE'],
  '/onelink/discover': ['POST'],
  '/onelink/model-specs': ['POST'],
  '/onelink/candidates': ['GET'],
  '/onelink/ignored': ['POST', 'DELETE'],
  '/onelink/sso': ['GET', 'PATCH'],
  '/onelink/sso/register': ['POST'],
  '/dynamic-models': ['GET'],
  '/models': ['GET', 'POST', 'PATCH', 'DELETE'],
  '/models/defaults': ['PUT'],
  '/models/import': ['POST'],
  '/routes': ['POST', 'DELETE'],
  '/routes/preview': ['POST'],
  '/routes/rollback': ['POST'],
  '/templates': ['GET', 'POST', 'PUT', 'DELETE'],
  '/revisions': ['GET'],
  '/monitoring': ['GET'],
  '/settings/global': ['GET', 'PATCH'],
  '/settings/creation-logs': ['GET', 'PATCH'],
  '/settings/storage': ['GET', 'PATCH'],
  '/settings/site-display': ['GET', 'PATCH'],
  '/settings/drama': ['GET', 'PATCH'],
  '/settings/material-auth': ['GET', 'PATCH'],
  '/settings/custom-providers': ['GET', 'PATCH'],
};

interface RouteContext {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly url: URL;
  readonly rawOrigin: string | undefined;
  readonly service: AdminService;
  readonly requireAdmin: () => Promise<AdminPrincipal>;
  readonly readAuthJson: (
    allowedKeys: readonly string[],
    maxBytes?: number,
  ) => Promise<{ principal: AdminPrincipal; body: Record<string, unknown> }>;
}

const DYNAMIC_SCENE_ITEM_PATH = /^\/dynamic-models\/([a-z0-9][a-z0-9._-]{1,63})$/;

function voiceRoute(path: string | null) {
  if (path === '/voice-library') return { methods: ['GET', 'POST'], id: null };
  if (path === '/voice-library/sync') return { methods: ['POST'], id: null, action: 'sync-start' };
  if (path === '/voice-library/sync/latest')
    return { methods: ['GET'], id: null, action: 'sync-latest' };
  const syncMatch = path && /^\/voice-library\/sync\/([^/]+)$/.exec(path);
  if (syncMatch && syncMatch[1])
    return { methods: ['GET'], id: syncMatch[1], action: 'sync-status' };
  if (path === '/voice-library/batch') return { methods: ['POST'], id: null, action: 'batch' };
  if (path === '/voice-library/import') return { methods: ['POST'], id: null, action: 'import' };
  const match = path && /^\/voice-library\/([^/]+)(?:\/(audit|preview))?$/.exec(path);
  if (!match || !match[1] || !isUuidV4(match[1])) return;
  const action = match[2];
  const methods = action === 'preview' ? ['GET', 'POST'] : action === 'audit' ? ['GET'] : ['PATCH'];
  return { methods, id: match[1], action };
}

async function handleVoiceRequest(
  route: NonNullable<ReturnType<typeof voiceRoute>>,
  { request, response, url, service, requireAdmin, readAuthJson }: RouteContext,
) {
  const { id, action } = route;
  assertAllowedQuery(url, []);
  if (action === 'sync-start') {
    const { principal, body } = await readAuthJson(
      ['scope', 'apiKey', 'modelId', 'voiceIds', 'maxVoices', 'previewText', 'confirmPaidTts'],
      65_536,
    );
    sendJson(response, HTTP_STATUS.ACCEPTED, await service.startVoiceSync(principal, body));
    return;
  }
  if (action === 'sync-latest') {
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, { job: await service.readLatestVoiceSync() });
    return;
  }
  if (action === 'sync-status') {
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, { job: await service.readVoiceSync(id!) });
    return;
  }
  if (request.method === 'GET') {
    await requireAdmin();
    if (id && action === 'preview') {
      const mp3 = await service.readVoicePreview(id);
      response.setHeader('Content-Type', 'audio/mpeg');
      response.setHeader('Content-Length', mp3.length);
      response.setHeader('Cache-Control', 'private, no-store');
      response.end(mp3);
      return;
    }
    sendJson(
      response,
      HTTP_STATUS.OK,
      id ? await service.readVoiceAudit(id) : await service.readVoiceLibrary(),
    );
    return;
  }
  if (action === 'batch') {
    const { principal, body } = await readAuthJson(['ids', 'published'], 1024 * 1024);
    sendJson(response, HTTP_STATUS.OK, await service.publishVoices(principal, body));
    return;
  }
  if (action === 'import') {
    const { principal, body } = await readAuthJson(['items', 'published'], 1024 * 1024);
    sendJson(response, HTTP_STATUS.OK, await service.importVoices(principal, body));
    return;
  }
  if (id && action === 'preview') {
    const { principal, body } = await readAuthJson(['mp3Base64'], previewBodyLimit);
    sendJson(response, HTTP_STATUS.OK, await service.replaceVoicePreview(principal, id, body));
    return;
  }
  const { principal, body } = await readAuthJson(
    id ? [...voiceFields, 'published'] : [...voiceFields, 'upstreamId'],
  );
  if (id) sendJson(response, HTTP_STATUS.OK, await service.updateVoice(principal, id, body));
  else sendJson(response, HTTP_STATUS.CREATED, await service.createVoice(principal, body));
}

function matchDynamicSceneKey(subPath: string | null): string | null {
  if (!subPath) return null;
  return DYNAMIC_SCENE_ITEM_PATH.exec(subPath)?.[1] ?? null;
}

const MODEL_MUTATION_KEYS = [
  'rawModelId',
  'displayLabel',
  'vendorLabel',
  'category',
  'description',
  'userVisible',
  'callNotes',
] as const;

const TEMPLATE_CREATE_KEYS = [
  'templateKey',
  'label',
  'description',
  'sortOrder',
  'routeTemplate',
  'uiHints',
] as const;

const TEMPLATE_UPDATE_KEYS = ['id', ...TEMPLATE_CREATE_KEYS] as const;

const ROUTE_HANDLERS: Record<string, (ctx: RouteContext) => Promise<void>> = {
  'POST /auth/login': async ({ request, response, rawOrigin, service }) => {
    if (!isJsonContentType(request.headers['content-type'])) {
      throw new AdminError(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
    }
    const body = await readJsonBody(request, DEFAULT_BODY_LIMIT);
    assertExactKeys(body, ['username', 'password']);
    const { admin, sessionToken } = await service.login(body.username, body.password);
    response.setHeader(
      'Set-Cookie',
      formatSessionCookie(sessionToken, SESSION_MAX_AGE_SECONDS, shouldSetSecureCookie(rawOrigin)),
    );
    sendJson(response, HTTP_STATUS.OK, { admin });
  },

  'POST /auth/logout': async ({ request, response, rawOrigin, service }) => {
    if (!isJsonContentType(request.headers['content-type'])) {
      throw new AdminError(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
    }
    const body = await readJsonBody(request, DEFAULT_BODY_LIMIT);
    assertExactKeys(body, []);
    const token = readAdminSessionCookie(request.headers.cookie);
    await service.logout(token);
    response.setHeader('Set-Cookie', formatSessionCookie('', 0, shouldSetSecureCookie(rawOrigin)));
    sendJson(response, HTTP_STATUS.OK, { ok: true });
  },

  'GET /auth/me': async ({ response, url, requireAdmin }) => {
    assertAllowedQuery(url, []);
    const principal = await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, { admin: principal.admin });
  },

  'PATCH /account': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson(['username', 'currentPassword', 'newPassword']);
    const admin = await service.updateAccount(principal, body);
    sendJson(response, HTTP_STATUS.OK, { admin });
  },

  'GET /onelink/probe': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, []);
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, await service.getProbeStatus());
  },

  'DELETE /onelink/probe': async ({ response, service, requireAdmin }) => {
    const principal = await requireAdmin();
    await service.clearProbeKey(principal);
    sendJson(response, HTTP_STATUS.OK, { ok: true });
  },

  'POST /onelink/discover': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson(['apiKey', 'saveKey']);
    sendJson(response, HTTP_STATUS.OK, await service.discoverOneLink(principal, body));
  },

  'POST /models/fetch-input-formats': async ({ response, url, service, readAuthJson }) => {
    assertAllowedQuery(url, []);
    const { body } = await readAuthJson(['targets'], ROUTE_IMPORT_BODY_LIMIT);
    const targets = formatEntries(body.targets, 100).map(({ row, rawModelId, operation }) => {
      assertExactKeys(row, ['rawModelId', 'operation']);
      return { rawModelId, operation };
    });
    sendJson(response, HTTP_STATUS.OK, await service.fetchInputFormats(targets));
  },
  'POST /models/autofill': async ({ response, url, service, readAuthJson }) => {
    assertAllowedQuery(url, []);
    const { body } = await readAuthJson(['targets'], ROUTE_IMPORT_BODY_LIMIT);
    const targets = formatEntries(body.targets, 100).map(({ row, rawModelId, operation }) => {
      assertExactKeys(row, ['rawModelId', 'operation', 'draft']);
      if (!rawModelId.isWellFormed() || rawModelId === '.' || rawModelId === '..')
        invalidFormatsBody();
      return row.draft === undefined
        ? { rawModelId, operation }
        : { rawModelId, operation, draft: parseAutofillDraft(row.draft) };
    });
    sendJson(response, HTTP_STATUS.OK, await service.fetchModelAutofill(targets));
  },
  'GET /models/input-formats/export': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, []);
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, await service.exportInputFormats());
  },
  'POST /models/input-formats/preview': async ({ response, url, service, readAuthJson }) => {
    assertAllowedQuery(url, []);
    const { body } = await readAuthJson(['schemaVersion', 'items'], FORMAT_PATCH_BYTES);
    sendJson(
      response,
      HTTP_STATUS.OK,
      await service.previewInputFormats(parseFormatPatch(body, 'preview')),
    );
  },
  'POST /models/input-formats/publish': async ({ response, url, service, readAuthJson }) => {
    assertAllowedQuery(url, []);
    const { body, principal } = await readAuthJson(['schemaVersion', 'items'], FORMAT_PATCH_BYTES);
    sendJson(
      response,
      HTTP_STATUS.OK,
      await service.publishInputFormats(principal, parseFormatPatch(body, 'publish')),
    );
  },

  'POST /onelink/model-specs': async ({ response, url, service, readAuthJson }) => {
    assertAllowedQuery(url, []);
    const { body } = await readAuthJson(['rawModelIds']);
    sendJson(response, HTTP_STATUS.OK, await service.fetchOneLinkModelSpecs(body));
  },

  'GET /onelink/candidates': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, []);
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, await service.listDiscoveryCandidates());
  },

  'POST /onelink/ignored': async ({ response, url, service, readAuthJson }) => {
    assertAllowedQuery(url, []);
    const { principal, body } = await readAuthJson(['rawModelIds', 'reason']);
    sendJson(response, HTTP_STATUS.OK, await service.ignoreDiscoveryModels(principal, body));
  },

  'DELETE /onelink/ignored': async ({ response, url, service, readAuthJson }) => {
    assertAllowedQuery(url, []);
    const { principal, body } = await readAuthJson(['rawModelIds']);
    sendJson(response, HTTP_STATUS.OK, await service.unignoreDiscoveryModels(principal, body));
  },

  'GET /dynamic-models': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, []);
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, await service.listDynamicModels());
  },

  'GET /onelink/sso': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, []);
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, await service.getOneLinkSso());
  },

  'PATCH /onelink/sso': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson([
      'expectedRevision',
      'enabled',
      'expectedClientId',
    ]);
    sendJson(response, HTTP_STATUS.OK, await service.updateOneLinkSso(principal, body));
  },

  'POST /onelink/sso/register': async ({ response, service, readAuthJson }) => {
    const { principal } = await readAuthJson([]);
    sendJson(response, HTTP_STATUS.OK, await service.registerOneLinkSso(principal));
  },

  'GET /models': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, ['q', 'category', 'status', 'visibility', 'originSource']);
    await requireAdmin();
    const result = await service.listModels({
      ...(url.searchParams.has('q') ? { q: url.searchParams.get('q')! } : {}),
      ...(url.searchParams.has('category') ? { category: url.searchParams.get('category')! } : {}),
      ...(url.searchParams.has('status') ? { status: url.searchParams.get('status')! } : {}),
      ...(url.searchParams.has('visibility')
        ? { visibility: url.searchParams.get('visibility')! }
        : {}),
      ...(url.searchParams.has('originSource')
        ? { originSource: url.searchParams.get('originSource')! }
        : {}),
    });
    sendJson(response, HTTP_STATUS.OK, result);
  },

  'POST /models': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson(MODEL_MUTATION_KEYS);
    sendJson(response, HTTP_STATUS.CREATED, await service.createModel(principal, body));
  },

  'PATCH /models': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson(MODEL_MUTATION_KEYS);
    sendJson(response, HTTP_STATUS.OK, await service.updateModel(principal, body));
  },

  'DELETE /models': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson([
      'rawModelId',
      'ignoreFutureImports',
      'summary',
    ]);
    sendJson(response, HTTP_STATUS.OK, await service.deleteModel(principal, body));
  },

  'PUT /models/defaults': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson(['usage', 'rawModelId']).catch(
      (error: unknown) => {
        if (error instanceof RequestBodyError && error.code === 'BODY_INVALID')
          throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
        throw error;
      },
    );
    sendJson(response, HTTP_STATUS.OK, await service.updatePlatformDefault(principal, body));
  },

  'POST /models/import': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson(['items'], MODEL_IMPORT_BODY_LIMIT);
    sendJson(response, HTTP_STATUS.OK, await service.importModels(principal, body));
  },

  'POST /routes': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson(
      ['route', 'routes', 'summary', 'expectedDeclarationVersions'],
      ROUTE_IMPORT_BODY_LIMIT,
    );
    sendJson(response, HTTP_STATUS.OK, await service.publishRoutes(principal, body));
  },

  'DELETE /routes': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson(['rawModelId', 'operation', 'summary']);
    sendJson(response, HTTP_STATUS.OK, await service.deleteRoute(principal, body));
  },

  'POST /routes/preview': async ({ response, service, readAuthJson }) => {
    const { body } = await readAuthJson(['route'], ROUTE_IMPORT_BODY_LIMIT);
    sendJson(response, HTTP_STATUS.OK, service.previewMediaRoute(body));
  },

  'POST /routes/rollback': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson(['revisionId', 'summary']);
    sendJson(response, HTTP_STATUS.OK, await service.rollbackRoute(principal, body));
  },

  'GET /templates': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, []);
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, await service.listTemplates());
  },

  'POST /templates': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson(TEMPLATE_CREATE_KEYS, ROUTE_IMPORT_BODY_LIMIT);
    sendJson(response, HTTP_STATUS.CREATED, await service.createTemplate(principal, body));
  },

  'PUT /templates': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson(TEMPLATE_UPDATE_KEYS, ROUTE_IMPORT_BODY_LIMIT);
    sendJson(response, HTTP_STATUS.OK, await service.updateTemplate(principal, body));
  },

  'DELETE /templates': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson(['id']);
    sendJson(response, HTTP_STATUS.OK, await service.deleteTemplate(principal, body));
  },

  'GET /revisions': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, ['rawModelId', 'limit']);
    await requireAdmin();
    sendJson(
      response,
      HTTP_STATUS.OK,
      await service.listRevisions(
        url.searchParams.get('rawModelId') ?? undefined,
        url.searchParams.get('limit') ?? undefined,
      ),
    );
  },

  'GET /monitoring': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, ['window']);
    await requireAdmin();
    sendJson(
      response,
      HTTP_STATUS.OK,
      await service.readMonitoring(url.searchParams.get('window') ?? undefined),
    );
  },

  'GET /settings/creation-logs': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, []);
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, await service.getCreationLogSettings());
  },
  'PATCH /settings/creation-logs': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson(['expectedRevision', 'retentionDays']);
    sendJson(response, HTTP_STATUS.OK, await service.updateCreationLogSettings(principal, body));
  },

  'GET /settings/storage': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, []);
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, await service.getStorageSettings());
  },
  'PATCH /settings/storage': async ({ response, url, service, readAuthJson }) => {
    assertAllowedQuery(url, []);
    const { principal, body } = await readAuthJson([
      'expectedRevision',
      'quotaBytes',
      'warningAvailableBytes',
    ]);
    sendJson(response, HTTP_STATUS.OK, await service.updateStorageSettings(principal, body));
  },

  'GET /settings/material-auth': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, []);
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, await service.getMaterialAuthSettings());
  },

  'PATCH /settings/material-auth': async ({ response, url, service, readAuthJson }) => {
    assertAllowedQuery(url, []);
    const { principal, body } = await readAuthJson([
      'expectedRevision',
      'enabled',
      'publicBaseUrl',
    ]);
    sendJson(response, HTTP_STATUS.OK, await service.updateMaterialAuthSettings(principal, body));
  },

  'GET /settings/drama': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, []);
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, await service.getDramaSettings());
  },

  'PATCH /settings/drama': async ({ response, url, service, readAuthJson }) => {
    assertAllowedQuery(url, []);
    const { principal, body } = await readAuthJson(['expectedRevision', 'subjectImageConcurrency']);
    sendJson(response, HTTP_STATUS.OK, await service.updateDramaSettings(principal, body));
  },

  'GET /settings/site-display': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, []);
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, await service.getSiteDisplaySettings());
  },
  'PATCH /settings/site-display': async ({ response, url, service, readAuthJson }) => {
    assertAllowedQuery(url, []);
    const { principal, body } = await readAuthJson(['expectedRevision', 'banner', 'communityQr']);
    sendJson(response, HTTP_STATUS.OK, await service.updateSiteDisplaySettings(principal, body));
  },

  'GET /settings/custom-providers': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, []);
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, await service.getCustomProviderPolicy());
  },

  'PATCH /settings/custom-providers': async ({ response, url, service, readAuthJson }) => {
    assertAllowedQuery(url, []);
    const { principal, body } = await readAuthJson([
      'expectedRevision',
      'enabled',
      'allowLoopback',
    ]);
    sendJson(response, HTTP_STATUS.OK, await service.updateCustomProviderPolicy(principal, body));
  },

  'GET /settings/global': async ({ response, url, service, requireAdmin }) => {
    assertAllowedQuery(url, []);
    await requireAdmin();
    sendJson(response, HTTP_STATUS.OK, await service.getGlobalSettings());
  },

  'PATCH /settings/global': async ({ response, service, readAuthJson }) => {
    const { principal, body } = await readAuthJson(['auth', 'expectedRevision']);
    sendJson(response, HTTP_STATUS.OK, await service.updateGlobalSettings(principal, body));
  },
};

export function createAdminHandler(
  service: AdminService,
  allowedOrigins: readonly string[],
  computeHandler?: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
  notifications?: NotificationService,
  auth?: Authentication,
  management?: ExampleManagement,
) {
  const origins = new Set(allowedOrigins);

  return async function handleAdminRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    let url: URL | null = null;
    try {
      url = new URL(request.url ?? '/', 'http://mio.local');
    } catch {
      url = null;
    }

    const subPath = !url
      ? null
      : url.pathname === ADMIN_BASE
        ? '/'
        : url.pathname.startsWith(`${ADMIN_BASE}/`)
          ? url.pathname.slice(ADMIN_BASE.length)
          : null;
    if (computeHandler && (subPath === '/compute' || subPath?.startsWith('/compute/'))) {
      await computeHandler(request, response);
      return;
    }

    const requestId = startHttpResponse(response);
    const fail = (status: number, code: string, publicMessage?: string) => {
      writeApiError(
        response,
        status,
        { code, message: publicMessage ?? ERROR_MESSAGES[code] ?? 'Request failed', requestId },
        'application/json; charset=utf-8',
      );
    };

    const rawOrigin =
      typeof request.headers.origin === 'string' ? request.headers.origin : undefined;
    if (rawOrigin !== undefined && !origins.has(rawOrigin)) {
      fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_DENIED');
      return;
    }

    if (!url) {
      fail(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      return;
    }

    const example = homeExampleRoute(subPath);
    const requireAdmin = async (): Promise<AdminPrincipal> => {
      const token = readAdminSessionCookie(request.headers.cookie);
      const principal = await service.authenticate(token);
      if (!principal)
        throw new AdminError(
          HTTP_STATUS.UNAUTHORIZED,
          example ? 'UNAUTHORIZED' : 'ADMIN_UNAUTHORIZED',
        );
      return principal;
    };

    if (subPath === '/compute' || subPath?.startsWith('/compute/')) {
      const method = request.method ?? 'GET';
      if (method === 'OPTIONS') {
        if (!rawOrigin) {
          fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
          return;
        }
        setCorsHeaders(response, rawOrigin);
        response.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
        response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        response.statusCode = HTTP_STATUS.NO_CONTENT;
        response.end();
        return;
      }
      setCorsHeaders(response, rawOrigin);
      try {
        await requireAdmin();
      } catch (error) {
        if (response.writableEnded) return;
        if (error instanceof AdminError) {
          fail(error.status, error.code);
          return;
        }
        fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ADMIN_UNAVAILABLE');
        return;
      }
      if (method !== 'GET' && !rawOrigin) {
        fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        return;
      }
      fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_OPS_UNAVAILABLE');
      return;
    }
    const method = request.method ?? 'GET';
    const usersPath = subPath === '/users' || subPath?.startsWith('/users/') ? subPath : null;
    const authenticateFirst = usersPath !== null || example !== undefined;
    if (authenticateFirst) setCorsHeaders(response, rawOrigin);
    try {
      const principal =
        authenticateFirst && method !== 'OPTIONS' ? await requireAdmin() : undefined;
      const users = usersPath && !example ? userRoute(usersPath) : undefined;
      const voice = voiceRoute(subPath);
      const notificationMethods = subPath ? announcementMethods(subPath) : undefined;
      const dynamicSceneKey = matchDynamicSceneKey(subPath);
      const methods =
        example?.methods ??
        users?.methods ??
        voice?.methods ??
        notificationMethods ??
        (dynamicSceneKey ? (['PUT'] as const) : undefined) ??
        (subPath ? KNOWN_ROUTES[subPath] : undefined);
      if (!methods) {
        fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
        return;
      }

      if (method === 'OPTIONS') {
        if (!rawOrigin) {
          fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
          return;
        }
        if (!authenticateFirst) setCorsHeaders(response, rawOrigin);
        response.setHeader('Access-Control-Allow-Methods', [...methods, 'OPTIONS'].join(', '));
        response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        response.statusCode = HTTP_STATUS.NO_CONTENT;
        response.end();
        return;
      }

      if (!methods.includes(method)) {
        fail(HTTP_STATUS.METHOD_NOT_ALLOWED, 'METHOD_NOT_ALLOWED');
        return;
      }

      if (method !== 'GET' && !rawOrigin) {
        fail(HTTP_STATUS.FORBIDDEN, 'ORIGIN_REQUIRED');
        return;
      }
      if (!authenticateFirst) setCorsHeaders(response, rawOrigin);

      const readAuthJson = async (
        allowedKeys: readonly string[],
        maxBytes = DEFAULT_BODY_LIMIT,
      ): Promise<{ principal: AdminPrincipal; body: Record<string, unknown> }> => {
        if (!isJsonContentType(request.headers['content-type'])) {
          throw new AdminError(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
        }
        const actor = principal ?? (await requireAdmin());
        const body = await readJsonBody(request, maxBytes, !!voice || !!example);
        assertExactKeys(body, allowedKeys);
        return { principal: actor, body };
      };

      if (example && principal) {
        assertAllowedQuery(
          url,
          example.kind === 'candidates' ? ['kind', 'q', 'cursor', 'limit'] : [],
        );
        const result = await handleHomeExampleRequest(example, {
          principal,
          service,
          auth,
          management,
          params: url.searchParams,
          method,
          readAuthJson,
        });
        sendJson(response, method === 'PUT' ? HTTP_STATUS.ACCEPTED : HTTP_STATUS.OK, result);
        return;
      }
      if (voice) {
        await handleVoiceRequest(voice, {
          request,
          response,
          url,
          rawOrigin,
          service,
          requireAdmin,
          readAuthJson,
        });
        return;
      }
      if (users && principal) {
        const result = await handleUserRequest(auth, users, {
          request,
          url,
          method,
          isJson: isJsonContentType(request.headers['content-type']),
          bodyLimit: DEFAULT_BODY_LIMIT,
          principal,
          service,
        });
        if ('claim' in result) {
          const code = 'TRIAL_ALREADY_CLAIMED';
          sendJson(response, HTTP_STATUS.CONFLICT, {
            error: { code, message: ERROR_MESSAGES[code], requestId },
            claim: result.claim,
          });
          return;
        }
        sendJson(response, HTTP_STATUS.OK, result);
        return;
      }
      if (notificationMethods) {
        sendJson(
          response,
          method === 'POST' && subPath === '/announcements' ? HTTP_STATUS.CREATED : HTTP_STATUS.OK,
          await handleAnnouncementRequest(notifications, {
            url,
            method,
            requireAdmin,
            readAuthJson,
          }),
        );
        return;
      }
      if (dynamicSceneKey) {
        assertAllowedQuery(url, []);
        const { principal, body } = await readAuthJson([
          'expectedRevision',
          'enabled',
          'primaryModelId',
          'fallbackModelIds',
        ]);
        sendJson(
          response,
          HTTP_STATUS.OK,
          await service.updateDynamicModel(principal, dynamicSceneKey, body),
        );
        return;
      }
      const routeHandler = ROUTE_HANDLERS[`${method} ${subPath}`];
      if (!routeHandler) {
        fail(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
        return;
      }
      await routeHandler({
        request,
        response,
        url,
        rawOrigin,
        service,
        requireAdmin,
        readAuthJson,
      });
    } catch (error) {
      if (response.writableEnded) return;
      if (example && error instanceof HttpError) {
        fail(error.status, error.code === 'BODY_INVALID' ? 'ADMIN_INPUT_INVALID' : error.code);
        return;
      }
      if (
        error instanceof RequestBodyError ||
        error instanceof AdminError ||
        error instanceof NotificationError
      ) {
        fail(
          error.status,
          error.code,
          error instanceof AdminError ? error.publicMessage : undefined,
        );
        return;
      }
      fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ADMIN_UNAVAILABLE');
    }
  };
}
