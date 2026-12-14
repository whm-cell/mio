import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { RequestBodyError, readJsonBody } from '../http-request.ts';
import { startHttpResponse, writeApiError } from '../http-response.ts';
import { AdminError } from './contracts.ts';
import type { AdminPrincipal } from './contracts.ts';
import type { AdminService } from './service.ts';
import { announcementMethods, handleAnnouncementRequest } from './announcements.ts';
import { handleUserRequest, userRoute } from './users.ts';
import type { Authentication } from '../auth/service.ts';
import { NotificationError } from '../notifications/contracts.ts';
import type { NotificationService } from '../notifications/service.ts';
import type { TrialBenefits, TrialResult } from '../auth/trial.ts';
import { nationalPhone } from '../auth/trial.ts';

const ADMIN_BASE = '/api/v1/admin';
const COOKIE_NAME = 'mio.admin_session';
const SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_BODY_LIMIT = 16_384;
const ROUTE_IMPORT_BODY_LIMIT = 65_536;
const MODEL_IMPORT_BODY_LIMIT = 262_144;

const ERROR_MESSAGES: Record<string, string> = {
  ADMIN_UNAUTHORIZED: 'Administrator session is required',
  ADMIN_INVALID_CREDENTIALS: 'Invalid administrator username or password',
  ADMIN_PASSWORD_MISMATCH: 'Current password is incorrect',
  ADMIN_USERNAME_TAKEN: 'Username is already taken',
  ADMIN_INPUT_INVALID: 'Administrator request input is invalid',
  ADMIN_UNAVAILABLE: 'Administrator service is unavailable',
  USER_NOT_FOUND: 'User was not found',
  ACCOUNT_DELETED: 'The account has been permanently deleted',
  COMPUTE_OPS_UNAVAILABLE: 'Compute worker observability service is unavailable',
  MODEL_ALREADY_EXISTS: 'Model ID already exists in platform catalog',
  MODEL_NOT_FOUND: 'Target model was not found in platform catalog',
  MODEL_HIDDEN: 'Target model is hidden from users',
  MODEL_USAGE_UNSUPPORTED: 'Target model is not classified for this usage',
  ADAPTER_PENDING: 'Target model adapter is unavailable for this usage',
  MODEL_ROUTE_DISABLED: 'Target model route is disabled',
  MODEL_ROUTE_REQUIRED: 'Model requires at least one enabled route before becoming visible',
  MODEL_CONTEXT_WINDOW_REQUIRED: 'A chat platform default requires a valid context window',
  MODEL_MAX_OUTPUT_TOKENS_REQUIRED:
    'A chat platform default requires an explicit maxOutputTokens value',
  PLATFORM_DEFAULT_IN_USE: 'Clear or change the platform model default before this mutation',
  SCENE_NOT_FOUND: 'Target vertical business scene was not found',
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
  TRIAL_PHONE_MISMATCH: 'The account phone number changed; look it up again',
  TRIAL_PHONE_UNBOUND: 'The phone number is not a unique verified binding',
  TRIAL_NOT_CLAIMABLE: 'The account is not a new user and has no claim record',
  IDEMPOTENCY_CONFLICT: 'This idempotency key was already used for a different request',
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

const KNOWN_ROUTES: Record<string, readonly string[]> = {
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

function matchDynamicSceneKey(subPath: string | null): string | null {
  if (!subPath) return null;
  return DYNAMIC_SCENE_ITEM_PATH.exec(subPath)?.[1] ?? null;
}

const TRIAL_CLAIM_PATH = /^\/new-user-benefits\/([^/]+)\/claim$/;
const TRIAL_FLAG_PATH = /^\/new-user-benefits\/([^/]+)$/;

function trialUserId(raw: string): string | null {
  let value: string;
  try {
    value = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (value.length < 1 || value.length > 128 || /[\s\u0000-\u001f\u007f]/.test(value)) return null;
  return value;
}

function matchTrialRoute(
  subPath: string | null,
): { kind: 'lookup' } | { kind: 'claim' | 'flag'; userId: string } | null {
  if (subPath === '/new-user-benefits/lookup') return { kind: 'lookup' };
  const claim = subPath ? TRIAL_CLAIM_PATH.exec(subPath) : null;
  if (claim?.[1]) {
    const userId = trialUserId(claim[1]);
    return userId ? { kind: 'claim', userId } : null;
  }
  const flag = subPath ? TRIAL_FLAG_PATH.exec(subPath) : null;
  if (!flag?.[1] || flag[1] === 'lookup') return null;
  const userId = trialUserId(flag[1]);
  return userId ? { kind: 'flag', userId } : null;
}

function trialMethods(kind: 'lookup' | 'claim' | 'flag'): readonly string[] {
  if (kind === 'lookup') return ['GET'];
  if (kind === 'claim') return ['POST'];
  return ['PATCH'];
}

function trialFailure(result: Exclude<TrialResult, { status: 'ok' }>): AdminError {
  if (result.status === 'not_found') return new AdminError(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
  if (result.status === 'phone_mismatch')
    return new AdminError(HTTP_STATUS.CONFLICT, 'TRIAL_PHONE_MISMATCH');
  if (result.status === 'not_claimable')
    return new AdminError(HTTP_STATUS.CONFLICT, 'TRIAL_NOT_CLAIMABLE');
  if (result.status === 'idempotency_conflict')
    return new AdminError(HTTP_STATUS.CONFLICT, 'IDEMPOTENCY_CONFLICT');
  return new AdminError(HTTP_STATUS.CONFLICT, 'TRIAL_PHONE_UNBOUND');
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
  trial?: TrialBenefits,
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
    const fail = (status: number, code: string) => {
      writeApiError(
        response,
        status,
        { code, message: ERROR_MESSAGES[code] ?? 'Request failed', requestId },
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

    const requireAdmin = async (): Promise<AdminPrincipal> => {
      const token = readAdminSessionCookie(request.headers.cookie);
      const principal = await service.authenticate(token);
      if (!principal) throw new AdminError(HTTP_STATUS.UNAUTHORIZED, 'ADMIN_UNAUTHORIZED');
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
    if (usersPath) setCorsHeaders(response, rawOrigin);
    try {
      const userPrincipal = usersPath && method !== 'OPTIONS' ? await requireAdmin() : undefined;
      const users = usersPath ? userRoute(usersPath) : undefined;
      const notificationMethods = subPath ? announcementMethods(subPath) : undefined;
      const dynamicSceneKey = matchDynamicSceneKey(subPath);
      const trialRoute = matchTrialRoute(subPath);
      const methods =
        users?.methods ??
        notificationMethods ??
        (dynamicSceneKey ? (['PUT'] as const) : undefined) ??
        (trialRoute ? trialMethods(trialRoute.kind) : undefined) ??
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
        if (!usersPath) setCorsHeaders(response, rawOrigin);
        response.setHeader('Access-Control-Allow-Methods', [...methods, 'OPTIONS'].join(', '));
        response.setHeader(
          'Access-Control-Allow-Headers',
          trialRoute ? 'Content-Type, Idempotency-Key' : 'Content-Type',
        );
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
      if (!usersPath) setCorsHeaders(response, rawOrigin);

      const readAuthJson = async (
        allowedKeys: readonly string[],
        maxBytes = DEFAULT_BODY_LIMIT,
      ): Promise<{ principal: AdminPrincipal; body: Record<string, unknown> }> => {
        if (!isJsonContentType(request.headers['content-type'])) {
          throw new AdminError(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
        }
        const principal = await requireAdmin();
        const body = await readJsonBody(request, maxBytes);
        assertExactKeys(body, allowedKeys);
        return { principal, body };
      };

      if (users && userPrincipal) {
        const result = await handleUserRequest(auth, users, {
          request,
          url,
          method,
          isJson: isJsonContentType(request.headers['content-type']),
          bodyLimit: DEFAULT_BODY_LIMIT,
          principal: userPrincipal,
          service,
        });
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
      if (trialRoute) {
        if (!trial) throw new AdminError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ADMIN_UNAVAILABLE');
        if (trialRoute.kind === 'lookup') {
          assertAllowedQuery(url, ['phone']);
          await requireAdmin();
          const phone = nationalPhone(url.searchParams.get('phone'));
          if (!phone) throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
          const result = await trial.lookupTrialAccount(phone);
          if (result.status !== 'ok') throw trialFailure(result);
          sendJson(response, HTTP_STATUS.OK, result.account);
          return;
        }
        assertAllowedQuery(url, []);
        const { principal, body } = await readAuthJson(
          trialRoute.kind === 'claim' ? ['expectedPhone'] : ['isNewUser'],
        );
        if (trialRoute.kind === 'flag') {
          if (typeof body.isNewUser !== 'boolean')
            throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
          const result = await trial.setTrialFlag({
            userId: trialRoute.userId,
            isNewUser: body.isNewUser,
            adminId: principal.admin.id,
          });
          if (result.status !== 'ok') throw trialFailure(result);
          sendJson(response, HTTP_STATUS.OK, result.account);
          return;
        }
        const idempotencyKey = request.headers['idempotency-key'];
        const expectedPhone = nationalPhone(body.expectedPhone);
        if (
          typeof idempotencyKey !== 'string' ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(idempotencyKey) ||
          !expectedPhone
        )
          throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
        const result = await trial.claimTrialBenefit({
          userId: trialRoute.userId,
          expectedPhone,
          idempotencyKey,
          adminId: principal.admin.id,
          adminName: principal.admin.username,
        });
        if (result.status !== 'ok') throw trialFailure(result);
        sendJson(response, HTTP_STATUS.OK, result.account);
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
      if (
        error instanceof RequestBodyError ||
        error instanceof AdminError ||
        error instanceof NotificationError
      ) {
        fail(error.status, error.code);
        return;
      }
      fail(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ADMIN_UNAVAILABLE');
    }
  };
}
