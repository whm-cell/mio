import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { AdminOneLinkModelSpecsResult } from '../../src/admin/contracts.ts';
import { createAdminHandler } from '../../src/admin/http.ts';
import { adminSchemaSQL } from '../../src/admin/schema.ts';
import { createAdminService } from '../../src/admin/service.ts';
import { createAdminStore } from '../../src/admin/store.ts';
import { hashAdminPassword } from '../../src/auth/admin-password.ts';
import type { ModelTransport } from '../../src/integrations/onelink/models.ts';
import { ONELINK_ORIGIN } from '../../src/integrations/onelink/models.ts';
import type { ProviderConfig } from '../../src/providers/config.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { makeChatRouteFixture } from '../providers/fixtures/onelink-routes-fixture.ts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';

const adminPath = '/api/v1/admin';
const specsPath = '/onelink/model-specs';
const detailBase = ONELINK_ORIGIN + '/api/v1/models/';
const listURL = ONELINK_ORIGIN + '/api/v1/models?listRequest.getAll=true';

let database: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
let providerConfig: ProviderConfig;
let providers: ReturnType<typeof createProviderService>;
let service: ReturnType<typeof createAdminService>;
let handler: ReturnType<typeof createAdminHandler>;
let server: Server;
let origin: string;
let adminCookie: string;
let respond: ModelTransport;
const transport = vi.fn<ModelTransport>((url, options) => respond(url, options));

function request(
  path: string,
  body: unknown,
  options: { origin?: string | null; cookie?: string | null; method?: 'DELETE' } = {},
) {
  const headers = new Headers({ 'content-type': 'application/json' });
  const requestOrigin = options.origin === undefined ? origin : options.origin;
  const cookie = options.cookie === undefined ? adminCookie : options.cookie;
  if (requestOrigin) headers.set('origin', requestOrigin);
  if (cookie) headers.set('cookie', cookie);
  return fetch(origin + adminPath + path, {
    method: options.method ?? 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function channel(fields: Record<string, unknown> = {}) {
  return {
    status: 1,
    contextWindow: 128,
    contextWindowUnit: 'k',
    maxOutputTokens: 16,
    maxOutputTokensUnit: 'k',
    supportsImageRecognition: true,
    ...fields,
  };
}

function detail(
  modelId: string,
  resources: unknown[] = [channel()],
  fields: Record<string, unknown> = {},
) {
  return Response.json({ code: 0, data: { modelId, resources, ...fields } });
}

function listing(models: unknown[]) {
  return Response.json({ code: 0, data: { models } });
}

async function specs(rawModelIds: string[]): Promise<AdminOneLinkModelSpecsResult> {
  const response = await request(specsPath, { rawModelIds });
  expect(response.status).toBe(200);
  return (await response.json()) as AdminOneLinkModelSpecsResult;
}

function failure(rawModelId: string, errorCode = 'UPSTREAM_RESPONSE_INVALID') {
  return { rawModelId, status: 'failed', errorCode };
}

beforeAll(async () => {
  database = await authDatabase();
  pool = new Pool({ connectionString: database.observerURL });
  await pool.query(providerSchemaSQL);
  await pool.query(adminSchemaSQL);
  providerConfig = {
    databaseURL: database.url,
    masterKey: randomBytes(32),
    masterKeyId: 'model-specs-test',
    catalogWhitelist: true,
  };
  providers = createProviderService(
    await createProviderStore(providerConfig),
    providerConfig,
    transport,
  );
  const store = await createAdminStore({ databaseURL: database.url, allowedOrigins: [] });
  try {
    await store.bootstrapSuperAdmin('specs-admin', await hashAdminPassword('fixture-password'));
  } finally {
    await store.close();
  }
  server = createServer((req, res) => {
    void handler(req, res);
  });
  const { port } = await listenLoopback(server);
  origin = 'http://127.0.0.1:' + port;
});

beforeEach(async () => {
  transport.mockClear();
  respond = async (url) => detail(decodeURIComponent(url.slice(detailBase.length)));
  const store = await createAdminStore({ databaseURL: database.url, allowedOrigins: [origin] });
  service = createAdminService(store, providers, providerConfig, transport);
  handler = createAdminHandler(service, [origin]);
  const login = await request(
    '/auth/login',
    { username: 'specs-admin', password: 'fixture-password' },
    { cookie: null },
  );
  expect(login.status).toBe(200);
  adminCookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
  await login.body?.cancel();
});

afterEach(async () => {
  await service?.close();
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await providers?.close();
  await pool?.end();
  await database?.close();
});

it('authenticates the admin Cookie and enforces the exact Origin before sending upstream', async () => {
  const body = { rawModelIds: ['model'] };
  const rejected = [
    [{ cookie: null }, 401, 'ADMIN_UNAUTHORIZED'],
    [{ cookie: 'better-auth.session_token=public-user-session' }, 401, 'ADMIN_UNAUTHORIZED'],
    [{ origin: null }, 403, 'ORIGIN_REQUIRED'],
    [{ origin: origin + '/' }, 403, 'ORIGIN_DENIED'],
  ] as const;
  for (const [options, status, code] of rejected) {
    const response = await request(specsPath, body, options);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
  }
  expect(transport).not.toHaveBeenCalled();

  const preflight = await fetch(origin + adminPath + specsPath, {
    method: 'OPTIONS',
    headers: { origin },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
  const accepted = await request(specsPath, body);
  expect(accepted.status).toBe(200);
  expect(accepted.headers.get('access-control-allow-origin')).toBe(origin);
  expect(accepted.headers.get('cache-control')).toBe('no-store');
  await accepted.body?.cancel();
  expect(transport).toHaveBeenCalledTimes(1);
});

it('validates each exact ID and enforces 1–20 distinct IDs before any upstream request', async () => {
  const ids = Array.from({ length: 20 }, (_, i) => 'model-' + i);
  for (const body of [
    {},
    { rawModelIds: 'model' },
    { rawModelIds: [] },
    { rawModelIds: [...ids, 'another'] },
    { rawModelIds: ['model', 123] },
    { rawModelIds: [''] },
    { rawModelIds: ['中'.repeat(86)] },
    { rawModelIds: ['x\u0000y'] },
    { rawModelIds: ['\ud800'] },
    { rawModelIds: ['.'] },
    { rawModelIds: ['..'] },
    { rawModelIds: ['model'], apiKey: 'unexpected' },
  ]) {
    const response = await request(specsPath, body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'ADMIN_INPUT_INVALID' } });
  }
  expect(transport).not.toHaveBeenCalled();

  const result = await specs([ids[0]!, ...ids, ids[3]!]);
  expect(result.items.map(({ rawModelId }) => rawModelId)).toEqual(ids);
  expect(transport).toHaveBeenCalledTimes(20);
  expect(new Date(result.fetchedAt).toISOString()).toBe(result.fetchedAt);
});

it('fetches exact encoded IDs and keeps Key discovery, routes and audit separate', async () => {
  const rawModelId = 'Acme/模型?x#%2e';
  const created = await request('/models', { rawModelId, category: 'chat' });
  expect(created.status).toBe(201);
  await created.body?.cancel();
  const route = makeChatRouteFixture(rawModelId, 'openai', {
    contextWindow: 200_000,
    maxOutputTokens: 20_000,
  });
  const published = await request('/routes', { route, summary: 'Create read-only fixture' });
  expect(published.status).toBe(200);
  await published.body?.cancel();

  async function state() {
    return (
      await pool.query(
        [
          'SELECT (SELECT count(*) FROM mio_admin_probe_configs) AS probe_configs,',
          '(SELECT count(*) FROM mio_admin_catalog_models) AS probe_models,',
          '(SELECT count(*) FROM mio_admin_audit_logs) AS audit_logs,',
          '(SELECT count(*) FROM mio_provider_model_route_revisions) AS route_revisions,',
          '(SELECT capability_metadata FROM mio_provider_model_routes',
          " WHERE raw_model_id = $1 AND operation = 'chat') AS capabilities",
        ].join(' '),
        [rawModelId],
      )
    ).rows[0];
  }

  const exactURL = detailBase + 'Acme%2F%E6%A8%A1%E5%9E%8B%3Fx%23%252e';
  respond = async (url) => {
    if (url === exactURL) return detail(rawModelId);
    return Response.json({ code: 50301, message: '模型不存在', data: null });
  };
  const before = await state();
  expect(before.capabilities).toEqual({ contextWindow: 200_000, maxOutputTokens: 20_000 });
  const missing = rawModelId.toLowerCase();
  const result = await specs([rawModelId, missing, rawModelId]);
  expect(result.items).toEqual([
    {
      rawModelId,
      status: 'ok',
      contextWindow: 128_000,
      maxOutputTokens: 16_000,
      supportsVision: true,
      contextRange: null,
      maxOutputRange: null,
      activeChannelCount: 1,
      warnings: [],
    },
    { rawModelId: missing, status: 'not_found' },
  ]);
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    exactURL,
    detailBase + encodeURIComponent(missing),
  ]);
  for (const [, init] of transport.mock.calls) {
    expect(init).toMatchObject({
      method: 'GET',
      redirect: 'error',
      signal: expect.any(AbortSignal),
    });
    expect([...new Headers(init.headers)]).toEqual([['accept', 'application/json']]);
  }
  expect(await state()).toEqual(before);
});

it('accepts only one valid expected declaration version per route in a guarded batch', async () => {
  const route = makeChatRouteFixture('specs-publish-input', 'openai');
  for (const body of [
    { route, expectedDeclarationVersions: [1] },
    { routes: [route], expectedDeclarationVersions: null },
    { routes: [route], expectedDeclarationVersions: [] },
    { routes: [route], expectedDeclarationVersions: [1, 2] },
    { routes: [route], expectedDeclarationVersions: ['1'] },
    { routes: [route], expectedDeclarationVersions: [0] },
    { routes: [route], expectedDeclarationVersions: [1.5] },
    { routes: [route], expectedDeclarationVersions: [2_147_483_648] },
  ]) {
    const response = await request('/routes', body);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'ROUTE_INVALID' } });
  }
});

it('publishes in preview order and rejects the entire batch when another admin edits a route', async () => {
  const first = makeChatRouteFixture('specs-publish-z', 'openai');
  const second = makeChatRouteFixture('specs-publish-a', 'openai');
  const initial = await request('/routes', { routes: [first, second] });
  expect(initial.status).toBe(200);
  await initial.body?.cancel();

  const newer = makeChatRouteFixture(second.rawModelId, 'anthropic', {
    driver: 'anthropic-messages',
    enabled: false,
  });
  const edit = await request('/routes', { route: newer });
  expect(edit.status).toBe(200);
  await edit.body?.cancel();

  const routeState = async () =>
    (
      await pool.query(
        `SELECT r.raw_model_id,r.declaration_version,r.enabled,r.driver,r.capability_metadata,
           (SELECT count(*)::int FROM mio_provider_model_route_revisions h
            WHERE h.raw_model_id=r.raw_model_id AND h.operation=r.operation) AS revisions
         FROM mio_provider_model_routes r WHERE r.raw_model_id=ANY($1::text[]) ORDER BY r.raw_model_id`,
        [[first.rawModelId, second.rawModelId]],
      )
    ).rows;
  const before = await routeState();
  const suggestion = { contextWindow: 128_000, maxOutputTokens: 16_000 };
  const previewFirst = { ...first, capabilityMetadata: suggestion };
  const stale = await request('/routes', {
    routes: [previewFirst, { ...second, capabilityMetadata: suggestion }],
    expectedDeclarationVersions: [1, 1],
  });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: { code: 'ROUTE_REVISION_CONFLICT' } });
  expect(await routeState()).toEqual(before);

  const refreshed = await request('/routes', {
    routes: [previewFirst, { ...newer, capabilityMetadata: suggestion }],
    expectedDeclarationVersions: [1, 2],
  });
  expect(refreshed.status).toBe(200);
  expect(await refreshed.json()).toMatchObject({
    inserted: 0,
    updated: 2,
    revisions: [
      { rawModelId: first.rawModelId, declarationVersion: 2 },
      { rawModelId: second.rawModelId, declarationVersion: 3 },
    ],
  });
  expect(await routeState()).toMatchObject([
    { raw_model_id: second.rawModelId, enabled: false, driver: 'anthropic-messages' },
    { raw_model_id: first.rawModelId, enabled: true, driver: 'openai-chat' },
  ]);
});

it.each([false, true])(
  'rejects a stale route after model deletion, recreated=%s',
  async (recreate) => {
    const rawModelId = `specs-publish-deleted-${recreate}`;
    const route = makeChatRouteFixture(rawModelId, 'openai');
    const original = await request('/routes', { route });
    expect(original.status).toBe(200);
    await original.body?.cancel();
    const removed = await request('/models', { rawModelId }, { method: 'DELETE' });
    expect(removed.status).toBe(200);
    await removed.body?.cancel();
    if (recreate) {
      const restored = await request('/routes', { route });
      expect(restored.status).toBe(200);
      expect(await restored.json()).toMatchObject({
        revisions: [{ rawModelId, declarationVersion: 3 }],
      });
    }

    const response = await request('/routes', {
      routes: [route],
      expectedDeclarationVersions: [1],
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'ROUTE_REVISION_CONFLICT' } });
    const { rows } = await pool.query(
      `SELECT (SELECT count(*)::int FROM mio_provider_catalog_models WHERE raw_model_id=$1) AS models,
            (SELECT count(*)::int FROM mio_provider_model_routes WHERE raw_model_id=$1) AS routes,
            (SELECT count(*)::int FROM mio_provider_model_route_revisions WHERE raw_model_id=$1) AS revisions`,
      [rawModelId],
    );
    expect(rows).toEqual([
      { models: recreate ? 1 : 0, routes: recreate ? 1 : 0, revisions: recreate ? 3 : 2 },
    ]);
  },
);

it('uses the active-channel minima, retains the ranges and withholds dirty fields', async () => {
  respond = async (url) => {
    const modelId = url.slice(detailBase.length);
    if (modelId === 'mixed') {
      return detail(
        modelId,
        [
          channel(),
          channel({
            contextWindow: 1,
            contextWindowUnit: 'm',
            maxOutputTokens: 384,
            supportsImageRecognition: false,
          }),
          channel({ status: '1', contextWindow: 2, maxOutputTokens: 'broken' }),
          channel({ status: 0, contextWindow: 1, supportsImageRecognition: 'broken' }),
          { contextWindow: 1, contextWindowUnit: 'k' },
        ],
        { contextWindow: 2, contextWindowUnit: 'm' },
      );
    }
    if (modelId === 'suspect') {
      return detail(modelId, [
        channel({ contextWindow: 8, maxOutputTokens: 0, supportsImageRecognition: null }),
      ]);
    }
    return detail(modelId, [channel({ maxOutputTokens: 192 }), channel({ maxOutputTokens: 64 })]);
  };
  const result = await specs(['mixed', 'suspect', 'excessive']);
  expect(result.items).toEqual([
    {
      rawModelId: 'mixed',
      status: 'ok',
      contextWindow: 128_000,
      maxOutputTokens: 16_000,
      supportsVision: false,
      contextRange: [128_000, 1_000_000],
      maxOutputRange: [16_000, 384_000],
      activeChannelCount: 2,
      warnings: ['CHANNEL_LIMITS_DIVERGED'],
    },
    {
      rawModelId: 'suspect',
      status: 'ok',
      contextWindow: null,
      maxOutputTokens: null,
      supportsVision: null,
      contextRange: null,
      maxOutputRange: null,
      activeChannelCount: 1,
      warnings: ['MAX_OUTPUT_MISSING', 'CONTEXT_UNIT_SUSPECT'],
    },
    {
      rawModelId: 'excessive',
      status: 'ok',
      contextWindow: 128_000,
      maxOutputTokens: null,
      supportsVision: true,
      contextRange: null,
      maxOutputRange: null,
      activeChannelCount: 2,
      warnings: ['MAX_OUTPUT_EXCEEDS_CONTEXT', 'CHANNEL_LIMITS_DIVERGED'],
    },
  ]);
  expect(transport.mock.calls.map(([url]) => url)).toEqual(
    ['mixed', 'suspect', 'excessive'].map((id) => detailBase + id),
  );
});

it('accepts uppercase K and M and flags a suspect uppercase K window', async () => {
  const limits: Record<string, Record<string, unknown>> = {
    uppercase: { contextWindow: 1, contextWindowUnit: 'M', maxOutputTokensUnit: 'K' },
    'suspect-uppercase': { contextWindow: 8, contextWindowUnit: 'K', maxOutputTokens: 1 },
    'unknown-unit': { contextWindowUnit: 'K' },
    'non-string-unit': { maxOutputTokensUnit: 1000 },
  };
  respond = async (url) => {
    const modelId = url.slice(detailBase.length);
    return detail(modelId, [channel(limits[modelId]!)]);
  };
  const ids = Object.keys(limits);
  expect((await specs(ids)).items).toMatchObject([
    { rawModelId: 'uppercase', status: 'ok', contextWindow: 1_000_000, maxOutputTokens: 16_000 },
    {
      rawModelId: 'suspect-uppercase',
      status: 'ok',
      contextWindow: null,
      contextRange: null,
      maxOutputTokens: 1_000,
      warnings: ['CONTEXT_UNIT_SUSPECT'],
    },
    failure('unknown-unit'),
    failure('non-string-unit'),
  ]);
  expect(transport.mock.calls.map(([url]) => url)).toEqual(ids.map((id) => detailBase + id));
});

it('validates the detail model window only when active lines cannot supply one', async () => {
  const limits: Record<string, Record<string, unknown>> = {
    'complete-line': {},
    'suspect-line': { contextWindow: 8, contextWindowUnit: 'K', maxOutputTokens: 1 },
    'missing-line': { contextWindow: 0 },
  };
  respond = async (url) => {
    const modelId = url.slice(detailBase.length);
    return detail(modelId, [channel(limits[modelId]!)], {
      contextWindow: 'broken',
      contextWindowUnit: 'K',
    });
  };
  const ids = Object.keys(limits);
  expect((await specs(ids)).items).toMatchObject([
    { rawModelId: 'complete-line', status: 'ok', contextWindow: 128_000, warnings: [] },
    {
      rawModelId: 'suspect-line',
      status: 'ok',
      contextWindow: null,
      warnings: ['CONTEXT_UNIT_SUSPECT'],
    },
    failure('missing-line'),
  ]);
  expect(transport.mock.calls.map(([url]) => url)).toEqual(ids.map((id) => detailBase + id));
});

it('converts decimal limits exactly and rejects fractional or unsafe token counts', async () => {
  const limits: Record<string, Record<string, unknown>> = {
    decimal: { contextWindow: 1.001, contextWindowUnit: 'm', maxOutputTokens: 32.001 },
    'one-token': { contextWindow: 0.000_001, contextWindowUnit: 'm', maxOutputTokens: 0.001 },
    'near-boundary': {
      contextWindow: 9_007_199_254.740_99,
      contextWindowUnit: 'm',
      maxOutputTokens: 9_007_199_254_740.99,
    },
    'fractional-output': { maxOutputTokens: 32.001_1 },
    'sub-token': { contextWindow: 0.000_000_1, contextWindowUnit: 'm' },
    'rounded-fraction': { contextWindow: 4_503_599_628.000_010_5, contextWindowUnit: 'm' },
    'unsafe-window': { contextWindow: 9_007_199_254.740_992, contextWindowUnit: 'm' },
    'unsafe-output': { maxOutputTokens: 9_007_199_254_740.992 },
  };
  respond = async (url) => {
    const modelId = url.slice(detailBase.length);
    return detail(modelId, [channel(limits[modelId]!)]);
  };
  expect((await specs(Object.keys(limits))).items).toMatchObject([
    { rawModelId: 'decimal', status: 'ok', contextWindow: 1_001_000, maxOutputTokens: 32_001 },
    { rawModelId: 'one-token', status: 'ok', contextWindow: 1, maxOutputTokens: 1 },
    {
      rawModelId: 'near-boundary',
      status: 'ok',
      contextWindow: Number.MAX_SAFE_INTEGER - 1,
      maxOutputTokens: Number.MAX_SAFE_INTEGER - 1,
    },
    ...Object.keys(limits)
      .slice(3)
      .map((id) => failure(id)),
  ]);
  expect(transport.mock.calls.map(([url]) => url)).toEqual(
    Object.keys(limits).map((id) => detailBase + id),
  );
});

it('shares one fallback and includes its in-flight call in the four-slot limit', async () => {
  const ids = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];
  const detailGates = new Map(ids.slice(0, 4).map((id) => [id, Promise.withResolvers<void>()]));
  const listGate = Promise.withResolvers<void>();
  let active = 0;
  let maximumActive = 0;
  respond = async (url) => {
    active += 1;
    maximumActive = Math.max(active, maximumActive);
    try {
      if (url === listURL) {
        await listGate.promise;
        return listing([
          { modelId: 'First', contextWindow: 5, contextWindowUnit: 'm' },
          { modelId: 'first', contextWindow: 512, contextWindowUnit: 'k' },
          { modelId: 'sixth', contextWindow: 20, contextWindowUnit: 'k' },
        ]);
      }
      const modelId = url.slice(detailBase.length);
      await detailGates.get(modelId)?.promise;
      if (modelId === 'first') return detail(modelId, [channel({ contextWindow: 0 })]);
      if (modelId === 'second') return detail(modelId, [channel({ contextWindow: null })]);
      if (modelId === 'fifth') {
        return detail(
          modelId,
          [
            channel({ contextWindow: 0 }),
            channel({ contextWindow: 0, maxOutputTokens: 3, maxOutputTokensUnit: 'm' }),
          ],
          { contextWindow: 2, contextWindowUnit: 'm' },
        );
      }
      if (modelId === 'sixth') {
        return detail(modelId, [
          channel({ contextWindow: 0 }),
          channel({ contextWindow: 0, maxOutputTokens: 32 }),
        ]);
      }
      return detail(modelId);
    } finally {
      active -= 1;
    }
  };
  const pending = specs(ids);
  try {
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(4));
    detailGates.get('first')!.resolve();
    await vi.waitFor(() => {
      expect(transport).toHaveBeenCalledTimes(5);
      expect(transport.mock.calls[4]![0]).toBe(listURL);
      expect(active).toBe(4);
    });
    detailGates.get('second')!.resolve();
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(7));
  } finally {
    for (const gate of detailGates.values()) gate.resolve();
    listGate.resolve();
  }
  const result = await pending;
  expect(maximumActive).toBe(4);
  expect(result.items).toMatchObject([
    { rawModelId: 'first', status: 'ok', contextWindow: 512_000 },
    { rawModelId: 'second', status: 'ok', contextWindow: null },
    { rawModelId: 'third', status: 'ok', contextWindow: 128_000 },
    { rawModelId: 'fourth', status: 'ok', contextWindow: 128_000 },
    {
      rawModelId: 'fifth',
      status: 'ok',
      contextWindow: 2_000_000,
      maxOutputTokens: null,
      maxOutputRange: null,
      warnings: ['CHANNEL_LIMITS_DIVERGED', 'MAX_OUTPUT_EXCEEDS_CONTEXT'],
    },
    {
      rawModelId: 'sixth',
      status: 'ok',
      contextWindow: 20_000,
      maxOutputTokens: null,
      maxOutputRange: null,
      warnings: ['CHANNEL_LIMITS_DIVERGED', 'MAX_OUTPUT_EXCEEDS_CONTEXT'],
    },
  ]);
  expect((await specs(['first'])).items[0]).toMatchObject({ contextWindow: 512_000 });
  expect(transport.mock.calls.filter(([url]) => url === listURL)).toHaveLength(2);
});

it('confines fallback failures to the models that need a listing window', async () => {
  let brokenList = false;
  respond = async (url) => {
    if (url === listURL) {
      if (brokenList) return new Response(null, { status: 429 });
      return listing([
        { modelId: 'missing-a', contextWindow: '128', contextWindowUnit: 'k' },
        { modelId: 'missing-b', contextWindow: 128, contextWindowUnit: 'k' },
      ]);
    }
    const modelId = url.slice(detailBase.length);
    return detail(modelId, modelId === 'complete' ? [channel()] : []);
  };
  const ids = ['missing-a', 'complete', 'missing-b'];
  expect((await specs(ids)).items).toMatchObject([
    failure('missing-a'),
    { rawModelId: 'complete', status: 'ok', contextWindow: 128_000 },
    { rawModelId: 'missing-b', status: 'ok', contextWindow: 128_000 },
  ]);
  brokenList = true;
  expect((await specs(ids)).items).toMatchObject([
    failure('missing-a', 'UPSTREAM_RATE_LIMITED'),
    { rawModelId: 'complete', status: 'ok', contextWindow: 128_000 },
    failure('missing-b', 'UPSTREAM_RATE_LIMITED'),
  ]);
  expect(transport.mock.calls.filter(([url]) => url === listURL)).toHaveLength(2);
});

it('rejects only the repeated ID when the list contains both unique and repeated IDs', async () => {
  respond = async (url) => {
    if (url === listURL) {
      return listing([
        { modelId: 'unique', contextWindow: 1.001, contextWindowUnit: 'm' },
        { modelId: 'repeated', contextWindow: 64, contextWindowUnit: 'k' },
        { modelId: 'repeated', contextWindow: 256, contextWindowUnit: 'k' },
      ]);
    }
    return detail(url.slice(detailBase.length), []);
  };
  const unique = { rawModelId: 'unique', status: 'ok', contextWindow: 1_001_000 };
  expect((await specs(['unique'])).items).toMatchObject([unique]);
  expect((await specs(['unique', 'repeated'])).items).toMatchObject([unique, failure('repeated')]);
  expect(transport.mock.calls.filter(([url]) => url === listURL)).toHaveLength(2);
});

it('isolates transport, status, body and field failures without retrying them', async () => {
  const cases: Record<string, () => Response> = {
    wrongId: () => detail('WrongId'),
    wrongCode: () => Response.json({ code: 50300, data: null }),
    emptyData: () => Response.json({ code: 0, data: null }),
    wrongAbsentStatus: () => Response.json({ code: 50301, data: null }, { status: 201 }),
    contradictoryAbsent: () =>
      Response.json({ code: 50301, data: { modelId: 'contradictoryAbsent' } }),
    stringCode: () => Response.json({ code: '50301', data: null }),
    malformedBody: () => new Response('{"code":'),
    noBody: () => new Response(null, { status: 204 }),
    malformedResources: () =>
      Response.json({ code: 0, data: { modelId: 'malformedResources', resources: {} } }),
    excessiveBody: () => new Response(new Uint8Array(512 * 1024 + 1)),
    stringLimit: () => detail('stringLimit', [channel({ contextWindow: '128' })]),
    unknownUnit: () => detail('unknownUnit', [channel({ maxOutputTokensUnit: 'tokens' })]),
    malformedVision: () =>
      detail('malformedVision', [channel({ supportsImageRecognition: 'true' })]),
    negativeLimit: () => detail('negativeLimit', [channel({ maxOutputTokens: -1 })]),
    redirect: () => Response.redirect('https://elsewhere.invalid/', 302),
    noHttpModel: () => Response.json({ code: 50301, data: null }, { status: 404 }),
    badGateway: () => new Response('private upstream diagnostic', { status: 502 }),
    rate: () => new Response('private upstream diagnostic', { status: 429 }),
    network: () => {
      throw new TypeError('private network diagnostic');
    },
    success: () => detail('success'),
  };
  respond = async (url) => cases[url.slice(detailBase.length)]!();
  const result = await specs(Object.keys(cases));
  const successes = result.items.slice(-1);
  expect(successes).toMatchObject([
    { rawModelId: 'success', status: 'ok', contextWindow: 128_000 },
  ]);
  expect(result.items.slice(0, -6)).toEqual(
    Object.keys(cases)
      .slice(0, -6)
      .map((id) => failure(id)),
  );
  expect(result.items.slice(-6, -1)).toEqual([
    failure('redirect', 'UPSTREAM_UNAVAILABLE'),
    failure('noHttpModel', 'UPSTREAM_UNAVAILABLE'),
    failure('badGateway', 'UPSTREAM_UNAVAILABLE'),
    failure('rate', 'UPSTREAM_RATE_LIMITED'),
    failure('network', 'UPSTREAM_UNAVAILABLE'),
  ]);
  expect(transport).toHaveBeenCalledTimes(Object.keys(cases).length);
});

it('applies the fixed deadline to a stalled body after the response headers arrive', async () => {
  let abortReason: unknown;
  respond = async (url, options) => {
    if (url === detailBase + 'complete') return detail('complete');
    const signal = options.signal!;
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"code":0,'));
          signal.addEventListener(
            'abort',
            () => {
              abortReason = signal.reason;
              controller.error(signal.reason);
            },
            { once: true },
          );
        },
      }),
    );
  };
  expect((await specs(['stalled', 'complete'])).items).toMatchObject([
    failure('stalled', 'UPSTREAM_TIMEOUT'),
    { rawModelId: 'complete', status: 'ok', contextWindow: 128_000 },
  ]);
  expect(abortReason).toMatchObject({ name: 'TimeoutError' });
  expect(transport).toHaveBeenCalledTimes(2);
});

it('cancels details and the shared list during service shutdown, without issuing queued requests', async () => {
  let aborted = 0;
  respond = async (url, { signal }) => {
    if (url === detailBase + 'needs-list') return detail('needs-list', []);
    return new Promise<Response>((_resolve, reject) => {
      signal!.addEventListener(
        'abort',
        () => {
          aborted += 1;
          reject(signal!.reason);
        },
        { once: true },
      );
    });
  };
  const ids = ['needs-list', 'active-b', 'active-c', 'active-d', 'queued'];
  const pending = specs(ids);
  try {
    await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(5));
    expect(transport.mock.calls[4]![0]).toBe(listURL);
  } finally {
    await service.close();
  }
  expect(aborted).toBe(4);
  expect((await pending).items).toEqual(ids.map((id) => failure(id, 'UPSTREAM_UNAVAILABLE')));
  expect(transport.mock.calls.map(([url]) => url)).not.toContain(detailBase + 'queued');
});

it('exports and merges an offline formats-only document over authenticated HTTP with strict version checks', async () => {
  const model = 'openai/gpt-4o';
  await providers.importRoutes([
    {
      ...makeChatRouteFixture(model, 'openai', {
        source: 'admin-console',
        sourceVersion: '2026-12-16',
      }),
      capabilityMetadata: {
        inputModalities: ['text', 'image'],
        allowedInputImageTypes: ['image/webp'],
      },
    },
  ]);
  const base = origin + '/api/v1/admin/models/input-formats/';
  const call = (path: string, body?: unknown, cookie = adminCookie) =>
    fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { cookie, origin, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  expect((await call('export', undefined, '')).status).toBe(401);
  const response = await call('export');
  expect(response.status).toBe(200);
  const patch = await response.json();
  const item = patch.items.find((entry: { rawModelId: string }) => entry.rawModelId === model);
  expect(item).toEqual({
    rawModelId: model,
    operation: 'chat',
    vendor: 'openai',
    driver: 'openai-chat',
    source: 'admin-console',
    sourceVersion: '2026-12-16',
    inputFormats: { image: ['image/webp'], video: [], audio: [] },
  });
  const changed = { ...item, inputFormats: { ...item.inputFormats, image: ['image/png'] } };
  const body = { schemaVersion: 1, items: [changed] };
  for (const invalid of [
    { ...body, schemaVersion: 2 },
    { ...body, defaults: [] },
    { ...body, items: [item, item] },
    { ...body, items: [] },
    ...[
      { apiKey: 'forbidden' },
      { submitPath: '/unauthorized' },
      { enabled: false },
      { source: 'https://example.invalid' },
      { source: 'onelink-v1-models' },
      { source: 'legacy-complete-discovery' },
      { source: '   ' },
      { source: 'x'.repeat(501) },
      { sourceVersion: 'x'.repeat(201) },
      { sourceVersion: 'sk-fake\ninvalid' },
      { vendor: 'openai/vendor' },
      { driver: 'openai-chat!' },
      { rawModelId: 'bad\u0000id' },
      { expectedDeclarationVersion: 1 },
    ].map((extra) => ({ ...body, items: [{ ...changed, ...extra }] })),
  ])
    expect((await call('preview', invalid)).status).toBe(400);
  const labels = await call('preview', {
    ...body,
    items: [{ ...changed, source: 'x'.repeat(500), sourceVersion: 'sk-'.padEnd(200, 'a') }],
  });
  expect(labels.status).toBe(200);
  expect((await labels.json()).items[0].status).toBe('ready_to_update');
  const malformed = await call('preview', {
    ...body,
    items: [{ ...item, inputFormats: { image: 'image/jpeg' } }],
  });
  expect((await malformed.json()).items[0]).toMatchObject({
    status: 'invalid_formats',
    declarationVersion: 1,
  });
  expect((await call('publish', body)).status).toBe(400);
  const preview = await call('preview', body);
  expect((await preview.json()).items[0]).toMatchObject({
    status: 'ready_to_update',
    declarationVersion: 1,
    currentFormats: item.inputFormats,
    nextFormats: changed.inputFormats,
  });
  const publish = { ...body, items: [{ ...changed, expectedDeclarationVersion: 1 }] };
  expect((await call('publish', publish, '')).status).toBe(401);
  const result = await call('publish', publish);
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ updated: 1, revisions: [{ declarationVersion: 2 }] });
  const conflict = await call('publish', publish);
  expect(conflict.status).toBe(409);
  expect((await conflict.json()).error.code).toBe('ROUTE_REVISION_CONFLICT');
  expect((await (await call('preview', body)).json()).items[0]).toMatchObject({
    status: 'unchanged',
    declarationVersion: 2,
  });
  expect(transport).not.toHaveBeenCalled();
});
