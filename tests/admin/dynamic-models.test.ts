import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { readAdminConfig } from '../../src/admin/config.ts';
import type { AdminDynamicSceneView } from '../../src/admin/contracts.ts';
import { createAdminHandler } from '../../src/admin/http.ts';
import { adminSchemaSQL, checkAdminSchema } from '../../src/admin/schema.ts';
import { createAdminService } from '../../src/admin/service.ts';
import { createAdminStore } from '../../src/admin/store.ts';
import { hashAdminPassword } from '../../src/auth/admin-password.ts';
import { AUTH_BASE_PATH, readAuthConfig } from '../../src/auth/config.ts';
import { createAuthHandler } from '../../src/auth/http.ts';
import { createAuthentication } from '../../src/auth/service.ts';
import { createProviderBridge } from '../../src/custom-providers/bridge/index.ts';
import { createCustomProviderStore } from '../../src/custom-providers/storage/index.ts';
import { writeCustomProviderPolicy } from '../../src/custom-providers/storage/policy.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import { catalogView } from '../../src/providers/catalog.ts';
import { readProviderConfig } from '../../src/providers/config.ts';
import { createProviderHandler } from '../../src/providers/http.ts';
import { validateModelRouteEntry } from '../../src/providers/onelink/router.ts';
import {
  DYNAMIC_SCENE_REGISTRY,
  isRetryableSceneFailure,
} from '../../src/providers/scene-routing.ts';
import { checkProviderSchema, providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import {
  findFixtureRoute,
  makeKlingExpandRoute,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { authDatabase } from '../support/auth-database.ts';

let database: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
let auth: Awaited<ReturnType<typeof createAuthentication>>;
let providerStore: Awaited<ReturnType<typeof createProviderStore>>;
let providerService: ReturnType<typeof createProviderService>;
let adminStore: Awaited<ReturnType<typeof createAdminStore>>;
let adminService: ReturnType<typeof createAdminService>;
let server: Server;
let origin = '';
let adminCookie = '';
let userCookie = '';
let userId = '';

const discoveredUpstream = [
  { id: 'happyhorse-1.1-r2v', owned_by: 'system' },
  { id: 'vega-1.5-pro', owned_by: 'system' },
  { id: 'wan3.0-video-prime', owned_by: 'system' },
  { id: 'gemini-3.1-flash-image-preview', owned_by: 'system' },
  { id: 'glm-5.3-flash', owned_by: 'system' },
  { id: 'kimi-k3.1-pro', owned_by: 'system' },
  { id: 'mimo-v2.5-pro', owned_by: 'system' },
  { id: 'hunyuan-3.0', owned_by: 'system' },
  { id: 'doubao-seedream-5-0-pro-260628', owned_by: 'volcengine' },
  { id: 'gpt-image-2.6-sunburst', owned_by: 'openai' },
];

function extractCookie(header: string | string[] | undefined): string {
  const list = Array.isArray(header) ? header : header ? [header] : [];
  return list.map((item) => item.split(';')[0]!).join('; ');
}

function api(path: string, method = 'GET', body?: unknown, cookie = adminCookie) {
  return fetch(`${origin}${path}`, {
    method,
    headers: {
      origin,
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

beforeAll(async () => {
  database = await authDatabase();
  pool = new Pool({ connectionString: database.observerURL });
  await pool.query(providerSchemaSQL);
  await pool.query(adminSchemaSQL);
  await checkProviderSchema(pool);
  await checkAdminSchema(pool);

  server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  origin = `http://127.0.0.1:${address.port}`;

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    MIO_AUTH_BASE_URL: origin,
    MIO_AUTH_SECRET: randomBytes(32).toString('hex'),
    MIO_AUTH_DATABASE_URL: database.url,
    MIO_PROVIDERS_DATABASE_URL: database.url,
    MIO_PROVIDERS_MASTER_KEY: randomBytes(32).toString('base64'),
    MIO_PROVIDERS_MASTER_KEY_ID: 'dynamic-models-test-v1',
    MIO_ADMIN_ENABLED: 'true',
    MIO_ADMIN_ALLOWED_ORIGINS: JSON.stringify([origin]),
  };

  const migrated = spawnSync(process.execPath, ['scripts/service/migrate-auth.ts', '--apply'], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(migrated.status, migrated.stderr).toBe(0);

  const authConfig = readAuthConfig(env)!;
  auth = await createAuthentication(authConfig);
  const providerConfig = readProviderConfig(env)!;
  providerStore = await createProviderStore(providerConfig);
  const transport = async () =>
    new Response(JSON.stringify({ data: discoveredUpstream }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  providerService = createProviderService(providerStore, providerConfig, transport, true);

  const adminConfig = readAdminConfig(env, authConfig.origins)!;
  adminStore = await createAdminStore(adminConfig);
  await adminStore.bootstrapSuperAdmin('scene_admin', await hashAdminPassword('SceneAdmin#2026'));
  adminService = createAdminService(adminStore, providerService, providerConfig, transport);

  const authHandler = createAuthHandler(authConfig, auth);
  const providerHandler = createProviderHandler(providerService, auth.identity, authConfig.origins);
  const adminHandler = createAdminHandler(adminService, adminConfig.allowedOrigins);

  server.on('request', (req, res) => {
    const pathname = new URL(req.url ?? '/', origin).pathname;
    if (pathname === AUTH_BASE_PATH || pathname.startsWith(`${AUTH_BASE_PATH}/`)) {
      void authHandler(req, res);
    } else if (pathname.startsWith('/api/v1/providers/onelink')) {
      void providerHandler(req, res);
    } else if (pathname.startsWith('/api/v1/admin')) {
      void adminHandler(req, res);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });

  const loginRes = await api(
    '/api/v1/admin/auth/login',
    'POST',
    { username: 'scene_admin', password: 'SceneAdmin#2026' },
    '',
  );
  expect(loginRes.status).toBe(200);
  adminCookie = extractCookie(loginRes.headers.getSetCookie());

  const signupRes = await api(
    '/api/auth/sign-up/email',
    'POST',
    {
      email: 'scene-user@example.com',
      password: 'SceneUser#2026',
      name: 'Scene User',
    },
    '',
  );
  expect(signupRes.status).toBe(200);
  userCookie = extractCookie(signupRes.headers.getSetCookie());
  const sessionBody = (await signupRes.json()) as { user: { id: string } };
  userId = sessionBody.user.id;
  await providerService.save({ userId, sessionId: 'sess-1' }, 0, 'sk-user-scene-key-1234');
});

afterAll(async () => {
  await adminService?.close();
  await adminStore?.close();
  await providerService?.close();
  await auth?.close();
  server?.close();
  await pool?.end();
  await database?.close();
});

it('previews the six exact media models without a write, rejects incompatible templates and protects the preview endpoint', async () => {
  const templates = (await (await api('/api/v1/admin/templates')).json()) as {
    items: Array<{ templateKey: string; routeTemplate: Record<string, unknown> }>;
    mediaProtocols: Array<{
      templateKey: string;
      modelIds: string[];
      supportedModes: string[];
      driver: string;
      submitPath: string;
      queryPathTemplate: string | null;
    }>;
  };
  const snapshot = async () =>
    (
      await pool.query(
        'SELECT raw_model_id,operation,declaration_version FROM mio_provider_model_routes ORDER BY 1,2',
      )
    ).rows;
  const before = await snapshot();
  const routeFor = (rawModelId: string) => {
    const protocol = templates.mediaProtocols.find((p) => p.modelIds.includes(rawModelId))!;
    const item = templates.items.find((t) => t.templateKey === protocol.templateKey)!;
    return { ...item.routeTemplate, rawModelId };
  };
  const url = '/api/v1/admin/routes/preview';
  for (const rawModelId of [
    'wan3.0-video',
    'wan3.0-video-prime',
    'video-kling-v3-avatar',
    'gemini-2.5-flash-image',
    'gemini-3-pro-image-preview',
    'gemini-3.1-flash-image-preview',
    'happyhorse-1.0-i2v',
  ]) {
    const protocol = templates.mediaProtocols.find((p) => p.modelIds.includes(rawModelId))!;
    const result = await api(url, 'POST', { route: routeFor(rawModelId) });
    expect(result.status, rawModelId).toBe(200);
    expect(await result.json()).toMatchObject({
      driver: protocol.driver,
      submitPath: protocol.submitPath,
      queryPathTemplate: protocol.queryPathTemplate,
      supportedModes: protocol.supportedModes,
      runtimeAvailable: true,
    });
  }
  for (const [templateKey, rawModelId] of [
    ['video-happyhorse', 'wan3.0-video'],
    ['openai-images', 'wan3.0-video-prime'],
    ['video-kling-standard', 'gemini-3-pro-image-preview'],
    ['video-kling-standard', 'video-kling-v3-avatar'],
    ['openai-images', 'gemini-2.5-flash-image'],
    ['video-happyhorse', 'happyhorse-1.0-i2v'],
  ]) {
    const route = {
      ...templates.items.find((t) => t.templateKey === templateKey)!.routeTemplate,
      rawModelId,
    };
    const result = await api(url, 'POST', { route });
    expect(result.status).toBe(400);
    expect(await result.json()).toMatchObject({ error: { code: 'ROUTE_INVALID' } });
  }
  const badBatch = await api('/api/v1/admin/routes', 'POST', {
    routes: [
      routeFor('wan3.0-video'),
      { ...routeFor('video-kling-v3-avatar'), rawModelId: 'gemini-3-pro-image-preview' },
    ],
  });
  expect(badBatch.status).toBe(400);
  expect(await badBatch.json()).toMatchObject({
    error: { code: 'ROUTE_INVALID', message: expect.stringContaining('第 2 条') },
  });
  expect(await snapshot()).toEqual(before);
});

it('seeds valid video and voice protocol templates once and never resurrects deleted ones', async () => {
  const res = await api('/api/v1/admin/templates');
  expect(res.status).toBe(200);
  const data = (await res.json()) as {
    items: { id: string; templateKey: string; routeTemplate: Record<string, unknown> }[];
  };
  expect(data.items).toHaveLength(27);
  const newModalityTemplates = data.items.filter(
    (item) =>
      item.routeTemplate.operation === 'video.generate' ||
      String(item.routeTemplate.operation).startsWith('audio.'),
  );
  expect(newModalityTemplates).toHaveLength(15);
  for (const item of newModalityTemplates) {
    expect(
      () =>
        validateModelRouteEntry(
          { ...item.routeTemplate, rawModelId: '__template_validation__' },
          'template',
        ),
      `template ${item.templateKey} failed validateModelRouteEntry`,
    ).not.toThrow();
  }
  const seedance = data.items.find((item) => item.templateKey === 'video-seedance-ark');
  expect(seedance).toBeDefined();
  const delRes = await api('/api/v1/admin/templates', 'DELETE', { id: seedance!.id });
  expect(delRes.status).toBe(200);
  await pool.query(adminSchemaSQL);
  const after = (await (await api('/api/v1/admin/templates')).json()) as {
    items: { templateKey: string }[];
  };
  expect(after.items.some((item) => item.templateKey === 'video-seedance-ark')).toBe(false);
});

it('improves OneLink heuristic inference and supports direct ignore / unignore on candidates', async () => {
  const discoverRes = await api('/api/v1/admin/onelink/discover', 'POST', {
    apiKey: 'sk-probe-key-dynamic-test',
  });
  expect(discoverRes.status).toBe(200);
  const discovered = (await discoverRes.json()) as {
    candidates: {
      rawModelId: string;
      suggestedCategory: string | null;
      suggestedVendor: string | null;
      importState: string;
    }[];
  };
  const byId = new Map(discovered.candidates.map((item) => [item.rawModelId, item]));
  expect(byId.get('happyhorse-1.1-r2v')).toMatchObject({
    suggestedCategory: 'video',
    suggestedVendor: 'happyhorse',
  });
  expect(byId.get('vega-1.5-pro')).toMatchObject({
    suggestedCategory: 'video',
    suggestedVendor: 'volcengine',
  });
  expect(byId.get('wan3.0-video-prime')).toMatchObject({
    suggestedCategory: 'video',
    suggestedVendor: 'alibaba',
  });
  expect(byId.get('gemini-3.1-flash-image-preview')).toMatchObject({
    suggestedCategory: 'image',
    suggestedVendor: 'google',
  });
  expect(byId.get('glm-5.3-flash')).toMatchObject({
    suggestedCategory: 'chat',
    suggestedVendor: 'zhipu',
  });
  expect(byId.get('kimi-k3.1-pro')).toMatchObject({
    suggestedCategory: 'chat',
    suggestedVendor: 'moonshot',
  });
  expect(byId.get('mimo-v2.5-pro')).toMatchObject({
    suggestedCategory: 'chat',
    suggestedVendor: 'xiaomi',
  });
  expect(byId.get('hunyuan-3.0')).toMatchObject({
    suggestedCategory: 'chat',
    suggestedVendor: 'tencent',
  });

  // Import one OneLink model first so ignore reports skippedExisting honestly
  const importRes = await api('/api/v1/admin/models/import', 'POST', {
    items: [
      {
        rawModelId: 'doubao-seedream-5-0-pro-260628',
        displayLabel: 'Seedream 5.0 Pro',
        vendorLabel: 'volcengine',
        category: 'image',
      },
    ],
  });
  expect(importRes.status).toBe(200);

  const ignoreRes = await api('/api/v1/admin/onelink/ignored', 'POST', {
    rawModelIds: ['doubao-seedream-5-0-pro-260628', 'glm-5.3-flash', 'hunyuan-3.0'],
    reason: 'noise candidate',
  });
  expect(ignoreRes.status).toBe(200);
  expect(await ignoreRes.json()).toEqual({
    ignored: 2,
    skippedExisting: 1,
    skippedExistingIds: ['doubao-seedream-5-0-pro-260628'],
  });

  const candidates1 = (await (await api('/api/v1/admin/onelink/candidates')).json()) as {
    ignoredCount: number;
    candidates: { rawModelId: string; importState: string }[];
  };
  expect(candidates1.ignoredCount).toBe(2);
  expect(candidates1.candidates.find((c) => c.rawModelId === 'glm-5.3-flash')?.importState).toBe(
    'ignored',
  );

  const unignoreRes = await api('/api/v1/admin/onelink/ignored', 'DELETE', {
    rawModelIds: ['glm-5.3-flash'],
  });
  expect(unignoreRes.status).toBe(200);
  expect(await unignoreRes.json()).toEqual({ removed: 1 });

  const candidates2 = (await (await api('/api/v1/admin/onelink/candidates')).json()) as {
    ignoredCount: number;
    candidates: { rawModelId: string; importState: string }[];
  };
  expect(candidates2.ignoredCount).toBe(1);
  expect(candidates2.candidates.find((c) => c.rawModelId === 'glm-5.3-flash')?.importState).toBe(
    'new',
  );
});

it('manages vertical scene bindings, allows hidden models while keeping C-end blocked, enforces SCENE_BINDING_IN_USE, and resolves runtime candidates', async () => {
  // 1. Create a manual hidden upscale model + route (userVisible remains false!)
  const createManual = await api('/api/v1/admin/models', 'POST', {
    rawModelId: 'internal-upscale-pro',
    displayLabel: '内部超清专用',
    vendorLabel: 'volcengine',
    category: 'image',
  });
  expect(createManual.status).toBe(201);

  const imageFixture = findFixtureRoute('doubao-seedream-4.5', 'image.generate');
  expect(imageFixture).toBeDefined();
  const noReferences = {
    ...imageFixture,
    rawModelId: 'upscale-without-references',
    paramSpec: {
      ...imageFixture.paramSpec,
      maxReferenceImages: 0,
      allowedInputImageTypes: [],
      allowGenerateReferences: false,
    },
  };
  const noTier = {
    ...imageFixture,
    rawModelId: 'upscale-without-tier',
    paramSpec: { ...imageFixture.paramSpec, allowedSizes: ['1024x1024'] },
    requestDefaults: { ...imageFixture.requestDefaults, defaultSize: '1024x1024' },
  };

  // Publish routes for both hidden manual model and OneLink fallback model
  const pubRoutes = await api('/api/v1/admin/routes', 'POST', {
    routes: [
      { ...imageFixture, rawModelId: 'internal-upscale-pro', enabled: true },
      { ...imageFixture, rawModelId: 'doubao-seedream-5-0-pro-260628', enabled: true },
      noReferences,
      noTier,
    ],
  });
  expect(pubRoutes.status).toBe(200);

  // Make the OneLink fallback visible to C-end while keeping internal-upscale-pro hidden
  const showFallback = await api('/api/v1/admin/models', 'PATCH', {
    rawModelId: 'doubao-seedream-5-0-pro-260628',
    userVisible: true,
  });
  expect(showFallback.status).toBe(200);

  // Initial listDynamicModels returns closed registry with revision=0
  const list0 = await api('/api/v1/admin/dynamic-models');
  expect(list0.status).toBe(200);
  const body0 = (await list0.json()) as { items: AdminDynamicSceneView[] };
  expect(body0.items).toHaveLength(DYNAMIC_SCENE_REGISTRY.length);
  expect(body0.items[0]).toMatchObject({
    sceneKey: 'image.smart_upscale',
    consumerStatus: 'active',
    enabled: false,
    revision: 0,
    primaryModelId: null,
  });
  for (const item of body0.items) expect(item).not.toHaveProperty('eligibleModelIds');

  const path = '/api/v1/admin/dynamic-models/image.smart_upscale';
  for (const invalid of [
    { primaryModelId: null, fallbackModelIds: [] },
    { primaryModelId: noTier.rawModelId, fallbackModelIds: ['a', 'a'] },
    { primaryModelId: noTier.rawModelId, fallbackModelIds: ['a', 'b', 'c', 'd', 'e', 'f'] },
  ]) {
    const rejected = await api(path, 'PUT', { expectedRevision: 0, enabled: true, ...invalid });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: 'ADMIN_INPUT_INVALID' } });
  }
  const unknownModel = await api(path, 'PUT', {
    expectedRevision: 0,
    enabled: true,
    primaryModelId: noTier.rawModelId,
    fallbackModelIds: ['missing-model'],
  });
  expect(unknownModel.status).toBe(404);
  expect(await unknownModel.json()).toMatchObject({ error: { code: 'MODEL_NOT_FOUND' } });

  // Unknown sceneKey -> 404 SCENE_NOT_FOUND
  const unknownRes = await api('/api/v1/admin/dynamic-models/nonexistent.scene', 'PUT', {
    expectedRevision: 0,
    enabled: false,
    primaryModelId: null,
    fallbackModelIds: [],
  });
  expect(unknownRes.status).toBe(404);
  expect(await unknownRes.json()).toMatchObject({ error: { code: 'SCENE_NOT_FOUND' } });

  // Duplicate primary in fallbacks -> 400 ADMIN_INPUT_INVALID
  const dupRes = await api('/api/v1/admin/dynamic-models/image.smart_upscale', 'PUT', {
    expectedRevision: 0,
    enabled: true,
    primaryModelId: 'internal-upscale-pro',
    fallbackModelIds: ['internal-upscale-pro'],
  });
  expect(dupRes.status).toBe(400);

  // Bind hidden manual model as primary + OneLink model as fallback and enable!
  const saveRes = await api('/api/v1/admin/dynamic-models/image.smart_upscale', 'PUT', {
    expectedRevision: 0,
    enabled: true,
    primaryModelId: 'internal-upscale-pro',
    fallbackModelIds: [
      'doubao-seedream-5-0-pro-260628',
      noReferences.rawModelId,
      noTier.rawModelId,
    ],
  });
  expect(saveRes.status).toBe(200);
  const saved = (await saveRes.json()) as {
    item: {
      revision: number;
      enabled: boolean;
      primaryModelId: string;
      fallbackModelIds: string[];
      modelStates: { rawModelId: string; status: string; userVisible: boolean }[];
    };
  };
  expect(saved.item.revision).toBe(1);
  expect(saved.item.enabled).toBe(true);
  expect(saved.item.modelStates).toEqual([
    expect.objectContaining({
      rawModelId: 'internal-upscale-pro',
      status: 'ready',
      userVisible: false,
    }),
    expect.objectContaining({
      rawModelId: 'doubao-seedream-5-0-pro-260628',
      status: 'ready',
      userVisible: true,
    }),
    expect.objectContaining({ rawModelId: noReferences.rawModelId, status: 'ready' }),
    expect.objectContaining({ rawModelId: noTier.rawModelId, status: 'ready' }),
  ]);
  expect(saved.item).not.toHaveProperty('eligibleModelIds');

  // Stale revision -> 409 SETTINGS_CONFLICT
  const conflictRes = await api('/api/v1/admin/dynamic-models/image.smart_upscale', 'PUT', {
    expectedRevision: 0,
    enabled: false,
    primaryModelId: null,
    fallbackModelIds: [],
  });
  expect(conflictRes.status).toBe(409);
  expect(await conflictRes.json()).toMatchObject({ error: { code: 'SETTINGS_CONFLICT' } });

  // C-end catalog still hides internal-upscale-pro!
  const userCatalogRes = await api(
    '/api/v1/providers/onelink/models',
    'GET',
    undefined,
    userCookie,
  );
  expect(userCatalogRes.status).toBe(200);
  const userCatalog = (await userCatalogRes.json()) as { items: { modelId: string }[] };
  expect(userCatalog.items.some((m) => m.modelId === 'internal-upscale-pro')).toBe(false);
  expect(userCatalog.items.some((m) => m.modelId === 'doubao-seedream-5-0-pro-260628')).toBe(true);

  // Runtime resolver returns ordered candidates including the hidden manual model
  const resolved = await providerService.resolveSceneRouteCandidates(
    { userId },
    'image.smart_upscale',
  );
  expect(resolved.ok).toBe(true);
  if (resolved.ok) {
    expect(resolved.candidates.map((c) => [c.rawModelId, c.priority, c.isFallback])).toEqual([
      ['internal-upscale-pro', 0, false],
      ['doubao-seedream-5-0-pro-260628', 1, true],
      [noReferences.rawModelId, 2, true],
      [noTier.rawModelId, 3, true],
    ]);
  }

  // GET /models?originSource=admin-manual filters correctly and includes sceneBindings
  const manualListRes = await api('/api/v1/admin/models?originSource=admin-manual');
  expect(manualListRes.status).toBe(200);
  const manualList = (await manualListRes.json()) as {
    items: {
      rawModelId: string;
      originSource: string;
      sceneBindings: { sceneKey: string; role: string; priority: number; enabled: boolean }[];
    }[];
  };
  expect(manualList.items).toHaveLength(1);
  expect(manualList.items[0]).toMatchObject({
    rawModelId: 'internal-upscale-pro',
    originSource: 'admin-manual',
    sceneBindings: [
      { sceneKey: 'image.smart_upscale', role: 'primary', priority: 0, enabled: true },
    ],
  });

  // Hiding the fallback model from C-end is ALLOWED (C-end visibility is independent of vertical scenes)
  const hideFallback = await api('/api/v1/admin/models', 'PATCH', {
    rawModelId: 'doubao-seedream-5-0-pro-260628',
    userVisible: false,
  });
  expect(hideFallback.status).toBe(200);

  // Deleting bound model -> 409 SCENE_BINDING_IN_USE
  const delBoundModel = await api('/api/v1/admin/models', 'DELETE', {
    rawModelId: 'internal-upscale-pro',
  });
  expect(delBoundModel.status).toBe(409);
  expect(await delBoundModel.json()).toMatchObject({ error: { code: 'SCENE_BINDING_IN_USE' } });

  // Disabling bound model route while scene enabled -> 409 SCENE_BINDING_IN_USE
  const disableRoute = await api('/api/v1/admin/routes', 'POST', {
    route: { ...imageFixture, rawModelId: 'internal-upscale-pro', enabled: false },
  });
  expect(disableRoute.status).toBe(409);
  expect(await disableRoute.json()).toMatchObject({ error: { code: 'SCENE_BINDING_IN_USE' } });
  for (const replacement of [noReferences, noTier]) {
    const modify = await api('/api/v1/admin/routes', 'POST', {
      route: { ...replacement, rawModelId: 'internal-upscale-pro' },
    });
    expect(modify.status).toBe(200);
    const snapshot = await providerService.snapshotSceneImage({ userId }, 'image.smart_upscale');
    expect(snapshot.candidates[0]?.route.paramSpec).toMatchObject(replacement.paramSpec);
  }

  // Deleting bound model route while scene enabled -> 409 SCENE_BINDING_IN_USE
  const delRoute = await api('/api/v1/admin/routes', 'DELETE', {
    rawModelId: 'internal-upscale-pro',
    operation: 'image.generate',
  });
  expect(delRoute.status).toBe(409);
  expect(await delRoute.json()).toMatchObject({ error: { code: 'SCENE_BINDING_IN_USE' } });

  // Disabling scene returns SCENE_NOT_ENABLED on runtime resolution (fail-fast, never silently falls back)
  const disableScene = await api('/api/v1/admin/dynamic-models/image.smart_upscale', 'PUT', {
    expectedRevision: 1,
    enabled: false,
    primaryModelId: 'internal-upscale-pro',
    fallbackModelIds: [],
  });
  expect(disableScene.status).toBe(200);
  expect(
    await providerService.resolveSceneRouteCandidates({ userId }, 'image.smart_upscale'),
  ).toEqual({
    ok: false,
    code: 'SCENE_NOT_ENABLED',
  });

  // Model still listed on disabled scene cannot be deleted (FK integrity), until cleared
  const delStillBound = await api('/api/v1/admin/models', 'DELETE', {
    rawModelId: 'internal-upscale-pro',
  });
  expect(delStillBound.status).toBe(409);

  // Clear binding -> model can now be deleted cleanly
  const clearScene = await api('/api/v1/admin/dynamic-models/image.smart_upscale', 'PUT', {
    expectedRevision: 2,
    enabled: false,
    primaryModelId: null,
    fallbackModelIds: [],
  });
  expect(clearScene.status).toBe(200);
  const delNow = await api('/api/v1/admin/models', 'DELETE', {
    rawModelId: 'internal-upscale-pro',
  });
  expect(delNow.status).toBe(200);
});

it('classifies retryable vs non-retryable scene execution failures strictly', () => {
  expect(isRetryableSceneFailure({ status: 429 })).toBe(true);
  expect(isRetryableSceneFailure({ status: 503 })).toBe(true);
  expect(isRetryableSceneFailure({ status: 404 })).toBe(true);
  expect(isRetryableSceneFailure({ code: 'MODEL_RATE_LIMITED' })).toBe(true);
  expect(isRetryableSceneFailure({ code: 'MODEL_UPSTREAM_ERROR' })).toBe(true);

  expect(isRetryableSceneFailure({ status: 503, outcomeUnknown: true })).toBe(false);
  expect(isRetryableSceneFailure({ code: 'MODEL_TIMEOUT' })).toBe(false);
  expect(isRetryableSceneFailure({ status: 401 })).toBe(false);
  expect(isRetryableSceneFailure({ status: 403 })).toBe(false);
  expect(isRetryableSceneFailure({ status: 400 })).toBe(false);
  expect(isRetryableSceneFailure({ status: 422 })).toBe(false);
  expect(isRetryableSceneFailure({ code: 'MODEL_AUTH_FAILED' })).toBe(false);
});

it('binds inpaint by enabled image route alone and reports missing and disabled routes', async () => {
  const path = '/api/v1/admin/dynamic-models/image.inpaint';
  const primaryModelId = 'inpaint-\u{10000}';
  const fallbackModelId = 'inpaint-\uE000';
  const masklessId = 'inpaint-maskless';
  const volcId = 'inpaint-volc';
  const asyncOnlyId = 'inpaint-async-only';
  const disabledId = 'inpaint-disabled';
  const noRouteId = 'inpaint-no-route';
  const openai = findFixtureRoute('gpt-image-2', 'image.generate');
  const volc = findFixtureRoute('doubao-seedream-4.5', 'image.generate');
  const maskless = {
    ...openai,
    rawModelId: masklessId,
    paramSpec: { ...openai.paramSpec, allowMaskPng: false },
  };
  const volcWithMaskDeclaration = {
    ...volc,
    rawModelId: volcId,
    editPath: '/volc/api/v3/images/edits',
    paramSpec: { ...volc.paramSpec, supportedOperations: ['generate', 'edit'], allowMaskPng: true },
  };
  const asyncOnly = {
    ...openai,
    rawModelId: asyncOnlyId,
    queryPathTemplate: '/v1/images/tasks/{task_id}',
    paramSpec: {
      ...openai.paramSpec,
      requiresAsync: true,
      async: { operations: ['generate', 'edit'], maxQueries: 10, maxAgeSeconds: 3600 },
    },
  };
  const publish = await api('/api/v1/admin/routes', 'POST', {
    routes: [
      { ...openai, rawModelId: primaryModelId, vendor: 'custom-vendor' },
      {
        ...asyncOnly,
        rawModelId: fallbackModelId,
        paramSpec: { ...asyncOnly.paramSpec, requiresAsync: false },
      },
      maskless,
      volcWithMaskDeclaration,
      asyncOnly,
      { ...openai, rawModelId: disabledId, enabled: false },
    ],
  });
  expect(publish.status).toBe(200);
  const noRoute = await api('/api/v1/admin/models', 'POST', {
    rawModelId: noRouteId,
    displayLabel: '未配置路由',
    vendorLabel: 'openai',
    category: 'image',
  });
  expect(noRoute.status).toBe(201);
  const hide = await api('/api/v1/admin/models', 'PATCH', {
    rawModelId: primaryModelId,
    userVisible: false,
  });
  expect(hide.status).toBe(200);

  const list = await api('/api/v1/admin/dynamic-models');
  expect(list.status).toBe(200);
  const { items } = (await list.json()) as { items: AdminDynamicSceneView[] };
  expect(items.find((item) => item.sceneKey === 'image.inpaint')).toMatchObject({
    label: '局部涂抹重绘',
    consumerStatus: 'active',
    description: '局部重绘与消除笔的单图语义编辑模型及降级链',
    revision: 0,
  });
  for (const [rawModelId, code] of [
    [noRouteId, 'ADAPTER_PENDING'],
    [disabledId, 'MODEL_ROUTE_DISABLED'],
  ]) {
    const attempt = await api(path, 'PUT', {
      expectedRevision: 0,
      enabled: true,
      primaryModelId: masklessId,
      fallbackModelIds: [rawModelId],
    });
    expect(attempt.status).toBe(409);
    expect(await attempt.json()).toMatchObject({ error: { code } });
  }

  const draft = await api(path, 'PUT', {
    expectedRevision: 0,
    enabled: false,
    primaryModelId: noRouteId,
    fallbackModelIds: [disabledId, masklessId],
  });
  expect(draft.status).toBe(200);
  expect(await draft.json()).toMatchObject({
    item: {
      revision: 1,
      modelStates: [
        { rawModelId: noRouteId, status: 'unavailable', reason: 'ADAPTER_PENDING' },
        { rawModelId: disabledId, status: 'unavailable', reason: 'MODEL_ROUTE_DISABLED' },
        { rawModelId: masklessId, status: 'ready' },
      ],
    },
  });
  // A previously saved binding may no longer have a usable image route.
  await pool.query(
    "UPDATE mio_provider_scene_bindings SET enabled=true WHERE scene_key='image.inpaint'",
  );
  expect(
    await providerService.resolveSceneRouteCandidates({ userId }, 'image.inpaint'),
  ).toMatchObject({
    ok: true,
    candidates: [{ rawModelId: masklessId, priority: 2, isFallback: true }],
  });
  await pool.query(
    "DELETE FROM mio_provider_scene_binding_models WHERE scene_key='image.inpaint' AND priority=2",
  );
  await expect(
    providerService.snapshotSceneImage({ userId }, 'image.inpaint'),
  ).rejects.toMatchObject({
    status: 409,
    code: 'SCENE_MODEL_UNAVAILABLE',
  });

  const fallbackModelIds = [fallbackModelId, masklessId, volcId, asyncOnlyId];
  const save = await api(path, 'PUT', {
    expectedRevision: 1,
    enabled: true,
    primaryModelId,
    fallbackModelIds,
  });
  expect(save.status).toBe(200);
  const saved = (await save.json()).item;
  expect(saved).toMatchObject({
    revision: 2,
    primaryModelId,
    fallbackModelIds,
    modelStates: [
      { rawModelId: primaryModelId, status: 'ready', userVisible: false },
      ...fallbackModelIds.map((rawModelId) => ({ rawModelId, status: 'ready', userVisible: true })),
    ],
  });
  const after = await api('/api/v1/admin/dynamic-models');
  expect((await after.json()).items).toContainEqual(saved);

  const update = await api('/api/v1/admin/routes', 'POST', {
    route: { ...maskless, rawModelId: primaryModelId, vendor: 'custom-vendor' },
  });
  expect(update.status).toBe(200);
  const resolved = await providerService.resolveSceneRouteCandidates({ userId }, 'image.inpaint');
  expect(resolved).toMatchObject({
    ok: true,
    revision: 2,
    candidates: [
      { rawModelId: primaryModelId, priority: 0, route: { param_spec: { allowMaskPng: false } } },
      ...fallbackModelIds.map((rawModelId, index) => ({ rawModelId, priority: index + 1 })),
    ],
  });
});

it('binds any image driver for outpaint without changing ordinary image model eligibility', async () => {
  const sceneKey = 'image.outpaint';
  const path = '/api/v1/admin/dynamic-models/image.outpaint';
  const primary = makeKlingExpandRoute('expand-scene-1');
  const fallback = makeKlingExpandRoute('expand-scene-2');
  const standard = {
    ...findFixtureRoute('image-kling-v3', 'image.generate'),
    rawModelId: 'expand-scene-standard',
  };
  const gpt = findFixtureRoute('gpt-image-2', 'image.generate');
  const genericOutpaint = {
    ...gpt,
    rawModelId: 'expand-scene-generic',
    paramSpec: {
      ...gpt.paramSpec,
      supportedOperations: ['generate', 'edit', 'outpaint'],
      allowOutpaintGeometry: true,
    },
  };
  const missing = { ...gpt, rawModelId: 'expand-scene-missing-declaration' };
  const otherRoutes = [
    missing,
    ...['doubao-seedream-4.5', 'image-vidu-q2'].map((id) => {
      const route = findFixtureRoute(id, 'image.generate');
      return {
        ...route,
        rawModelId: 'expand-scene-' + id,
        paramSpec: {
          ...route.paramSpec,
          supportedOperations: ['generate', 'outpaint'],
          allowOutpaintGeometry: true,
          ...(route.paramSpec!.async
            ? {
                async: {
                  ...route.paramSpec!.async,
                  operations: ['generate', 'outpaint'],
                },
              }
            : {}),
        },
      };
    }),
  ];
  const publish = await api('/api/v1/admin/routes', 'POST', {
    routes: [primary, fallback, standard, genericOutpaint, ...otherRoutes],
  });
  expect(publish.status).toBe(200);
  const hide = await api('/api/v1/admin/models', 'PATCH', {
    rawModelId: fallback.rawModelId,
    userVisible: false,
  });
  expect(hide.status).toBe(200);

  const list = await api('/api/v1/admin/dynamic-models');
  expect(list.status).toBe(200);
  const { items } = (await list.json()) as { items: AdminDynamicSceneView[] };
  expect(items.find((item) => item.sceneKey === sceneKey)).toMatchObject({
    label: '智能扩图',
    consumerStatus: 'active',
    description: '图片智能扩图专用模型与降级链',
    revision: 0,
  });
  const firstChain = [standard, ...otherRoutes];
  const ordinary = await api(path, 'PUT', {
    expectedRevision: 0,
    enabled: true,
    primaryModelId: standard.rawModelId,
    fallbackModelIds: otherRoutes.map(({ rawModelId }) => rawModelId),
  });
  expect(ordinary.status).toBe(200);
  expect((await ordinary.json()).item.modelStates).toMatchObject(
    firstChain.map(({ rawModelId }) => ({ rawModelId, status: 'ready' })),
  );

  const actor = { userId, sessionId: 'sess-1' };
  const catalog = await providerService.catalog(actor, 'image');
  const model = catalog.items.find(({ modelId }) => modelId === primary.rawModelId)!;
  expect(model.image).toMatchObject({
    runnable: false,
    unavailableReason: 'MODEL_USAGE_UNSUPPORTED',
    adaptation: { metadata: { image: { modes: ['outpaint'] } } },
  });
  expect(catalog.items.find(({ modelId }) => modelId === standard.rawModelId)?.image.runnable).toBe(
    true,
  );
  expect((await providerService.listImageModels(actor)).map((item) => item.modelId)).not.toContain(
    primary.rawModelId,
  );
  const account = (await providerService.get(actor))!;
  await expect(
    providerService.preference(actor, account.revision, model.modelRef, {
      usage: 'image',
      isDefault: true,
    }),
  ).rejects.toMatchObject({ status: 409, code: 'MODEL_USAGE_UNSUPPORTED' });
  const platform = await api('/api/v1/admin/models/defaults', 'PUT', {
    usage: 'image',
    rawModelId: primary.rawModelId,
  });
  expect(platform.status).toBe(409);
  expect(await platform.json()).toMatchObject({
    error: { code: 'MODEL_USAGE_UNSUPPORTED' },
  });

  const openAiBound = await api(path, 'PUT', {
    expectedRevision: 1,
    enabled: true,
    primaryModelId: genericOutpaint.rawModelId,
    fallbackModelIds: [],
  });
  expect(openAiBound.status).toBe(200);
  expect(await providerService.snapshotSceneImage(actor, sceneKey)).toMatchObject({
    candidates: [
      {
        modelId: genericOutpaint.rawModelId,
        profile: 'openai-images',
        route: {
          paramSpec: {
            supportedOperations: ['generate', 'edit', 'outpaint'],
            allowOutpaintGeometry: true,
          },
        },
      },
    ],
  });
  const bound = await api(path, 'PUT', {
    expectedRevision: 2,
    enabled: true,
    primaryModelId: primary.rawModelId,
    fallbackModelIds: [fallback.rawModelId],
  });
  expect(bound.status).toBe(200);
  expect((await providerService.catalog(actor, 'image')).scenes[sceneKey]).toEqual({
    available: true,
  });
  expect(await providerService.snapshotSceneImage(actor, sceneKey)).toMatchObject({
    sceneKey,
    bindingRevision: 3,
    candidates: [
      { modelId: primary.rawModelId, priority: 0, route: { submitPath: primary.submitPath } },
      { modelId: fallback.rawModelId, priority: 1, route: { submitPath: fallback.submitPath } },
    ],
  });
  const replace = await api('/api/v1/admin/routes', 'POST', {
    route: { ...standard, rawModelId: primary.rawModelId },
  });
  expect(replace.status).toBe(200);
  expect((await providerService.snapshotSceneImage(actor, sceneKey)).candidates[0]).toMatchObject({
    modelId: primary.rawModelId,
    route: { submitPath: standard.submitPath },
  });
});

it('saves ready video routes and checks the first ready selection on projection and admission', async () => {
  const hd = 'video.smart_upscale_1080p';
  const uhd = 'video.smart_upscale_4k';
  const subtitles = 'video.subtitle_remove';
  const edit = 'happyhorse-1.0-video-edit';
  const reference = 'doubao-seedance-2.0';
  const text = 'happyhorse-1.0-t2v';
  const routes = legacyVideoRouteEntries([edit, reference, text]);
  const fallback = {
    ...routes.find((row) => row.rawModelId === edit)!,
    rawModelId: 'edit-secondary',
  };
  const publish = await api('/api/v1/admin/routes', 'POST', { routes: [...routes, fallback] });
  expect(publish.status).toBe(200);
  const hide = await api('/api/v1/admin/models', 'PATCH', { rawModelId: edit, userVisible: false });
  expect(hide.status).toBe(200);
  const bind = (key: string, primaryModelId: string, fallbackModelIds: string[] = []) =>
    api('/api/v1/admin/dynamic-models/' + key, 'PUT', {
      expectedRevision: 0,
      enabled: true,
      primaryModelId,
      fallbackModelIds,
    });
  const saveHD = await bind(hd, edit, [text, fallback.rawModelId]);
  const saveUHD = await bind(uhd, reference, [edit]);
  const saveSubtitles = await bind(subtitles, edit, [reference, fallback.rawModelId]);
  expect(saveSubtitles.status).toBe(200);
  expect((await saveSubtitles.json()).item).toMatchObject({
    sceneKey: subtitles,
    label: '视频去字幕',
    domain: 'video',
    requiredOperation: 'video.generate',
    consumerStatus: 'active',
    revision: 1,
  });
  expect(saveHD.status).toBe(200);
  expect(saveUHD.status).toBe(200);
  expect((await saveHD.json()).item).toMatchObject({
    label: '视频智能超清 1080P',
    description: '视频 1080P 超清模型与降级链',
    domain: 'video',
    requiredOperation: 'video.generate',
    consumerStatus: 'active',
    revision: 1,
    modelStates: [
      { rawModelId: edit, status: 'ready', userVisible: false },
      { rawModelId: text, status: 'ready' },
      { rawModelId: fallback.rawModelId, status: 'ready' },
    ],
  });
  expect((await saveUHD.json()).item).toMatchObject({
    label: '视频智能超清 4K',
    description: '视频 4K 超清模型与降级链',
    domain: 'video',
    requiredOperation: 'video.generate',
    consumerStatus: 'active',
    revision: 1,
    modelStates: [
      { rawModelId: reference, status: 'ready' },
      { rawModelId: edit, status: 'ready' },
    ],
  });

  const actor = { userId, sessionId: 'sess-1' };
  const account = await providerService.settings(
    actor,
    (await providerService.get(actor))!.revision,
    {
      defaultVideoWatermark: true,
    },
  );
  const response = await api(
    '/api/v1/providers/onelink/models?category=video',
    'GET',
    undefined,
    userCookie,
  );
  expect(response.status).toBe(200);
  const catalog = (await response.json()) as Awaited<ReturnType<typeof providerService.catalog>>;
  expect(catalog.items.map(({ modelId }) => modelId)).not.toContain(edit);
  const offline = catalogView(await providerStore.catalogState(userId), 'video', false, false);
  for (const key of [hd, uhd, subtitles]) {
    expect(catalog.scenes[key]).toEqual({ available: true });
    expect(offline.scenes[key]).toEqual({ available: false, reason: 'SCENE_MODEL_UNAVAILABLE' });
  }

  const subtitleCandidates = await providerService.snapshotSceneVideo(actor, subtitles);
  expect(subtitleCandidates.map(({ modelId }) => modelId)).toEqual([edit, fallback.rawModelId]);
  const snapshots = await providerService.snapshotSceneVideo(actor, hd);
  expect(snapshots.map(({ modelId }) => modelId)).toEqual([edit, fallback.rawModelId]);
  for (const snapshot of snapshots) {
    expect(snapshot).toMatchObject({
      providerKind: 'onelink',
      providerConfigId: account.id,
      providerRevision: account.revision,
      defaultVideoWatermark: true,
      profile: 'happyhorse-videos',
    });
    expect(snapshot.credential).toEqual(snapshots[0]!.credential);
    expect(snapshot.capabilitiesVersion).toBeTruthy();
  }
  expect(await providerService.snapshotSceneVideo(actor, uhd)).toMatchObject([
    { modelId: reference, profile: 'volcengine-ark-videos', defaultVideoWatermark: true },
  ]);
  await expect(
    providerService.snapshotSceneVideo(actor, 'image.smart_upscale'),
  ).rejects.toMatchObject({
    status: 404,
    code: 'SCENE_NOT_FOUND',
  });
  await expect(providerService.snapshotSceneImage(actor, hd)).rejects.toMatchObject({
    status: 404,
    code: 'SCENE_NOT_FOUND',
  });

  for (const [key, primaryModelId, secondary, label] of [
    [hd, text, fallback.rawModelId, '1080P'],
    [uhd, edit, reference, '4K'],
    [subtitles, reference, edit, '视频去字幕'],
  ] as const) {
    const saved = await api('/api/v1/admin/dynamic-models/' + key, 'PUT', {
      expectedRevision: 1,
      enabled: true,
      primaryModelId,
      fallbackModelIds: [secondary],
    });
    expect(saved.status).toBe(200);
    expect((await saved.json()).item.modelStates).toMatchObject([
      { rawModelId: primaryModelId, status: 'ready' },
      { rawModelId: secondary, status: 'ready' },
    ]);
    const reason = 'SCENE_MODEL_CAPABILITY_MISMATCH';
    const catalogResponse = await api(
      '/api/v1/providers/onelink/models?category=video',
      'GET',
      undefined,
      userCookie,
    );
    expect(catalogResponse.status).toBe(200);
    expect((await catalogResponse.json()).scenes[key]).toEqual({ available: false, reason });
    expect(await providerService.resolveSceneRouteCandidates(actor, key)).toEqual({
      ok: false,
      code: reason,
    });
    await expect(providerService.snapshotSceneVideo(actor, key)).rejects.toMatchObject({
      status: 409,
      code: reason,
      publicMessage: expect.stringContaining(label),
    });
  }

  // A disabled route is skipped before checking the first ready model.
  await pool.query(
    "UPDATE mio_provider_model_routes SET enabled=false WHERE raw_model_id=$1 AND operation='video.generate'",
    [text],
  );
  expect((await providerService.catalog(actor)).scenes[hd]).toEqual({ available: true });
  expect(await providerService.resolveSceneRouteCandidates(actor, hd)).toMatchObject({
    ok: true,
    candidates: [{ rawModelId: fallback.rawModelId, priority: 1, isFallback: true }],
  });
  const promoted = await providerService.snapshotSceneVideo(actor, hd);
  // Saving a new scene revision changes the version even for the same backup route.
  expect(promoted[0]!.capabilitiesVersion).not.toBe(snapshots[1]!.capabilitiesVersion);
  expect(promoted).toEqual([{ ...snapshots[1], capabilitiesVersion: expect.any(String) }]);
  await pool.query(
    "UPDATE mio_provider_model_routes SET enabled=false WHERE raw_model_id=$1 AND operation='video.generate'",
    [fallback.rawModelId],
  );
  expect((await providerService.catalog(actor)).scenes[hd]).toEqual({
    available: false,
    reason: 'SCENE_MODEL_UNAVAILABLE',
  });
  await expect(providerService.snapshotSceneVideo(actor, hd)).rejects.toMatchObject({
    status: 409,
    code: 'SCENE_MODEL_UNAVAILABLE',
  });

  // Disabled or missing routes must not prevent switching the scene off.
  await pool.query(
    "DELETE FROM mio_provider_model_routes WHERE raw_model_id=$1 AND operation='video.generate'",
    [edit],
  );
  const disabled = await api('/api/v1/admin/dynamic-models/' + hd, 'PUT', {
    expectedRevision: 2,
    enabled: false,
    primaryModelId: edit,
    fallbackModelIds: [fallback.rawModelId],
  });
  expect(disabled.status).toBe(200);
  expect((await disabled.json()).item).toMatchObject({
    enabled: false,
    modelStates: [
      { rawModelId: edit, status: 'unavailable', reason: 'ADAPTER_PENDING' },
      { rawModelId: fallback.rawModelId, status: 'unavailable', reason: 'MODEL_ROUTE_DISABLED' },
    ],
  });
});

it('binds hidden visual chat candidates without a context window and protects their capabilities', async () => {
  const key = 'chat.vision_understand';
  const actor = { userId };
  await expect(providerService.snapshotSceneChat(actor, key)).rejects.toMatchObject({
    status: 409,
    code: 'SCENE_NOT_ENABLED',
  });
  const vision = {
    inputModalities: ['text', 'image'],
    allowedInputImageTypes: ['image/jpeg'],
    maxRequestImages: 2,
  };
  const route = {
    rawModelId: 'vision-primary',
    operation: 'chat',
    vendor: 'openai',
    driver: 'openai-chat',
    classification: 'chat',
    submitPath: '/v1/chat/completions',
    sourceKind: 'protocol-reference',
    source: 'fixture',
    sourceVersion: 'v1',
    capabilityMetadata: { ...vision, maxOutputTokens: 512 },
  };
  const fallback = { ...route, rawModelId: 'vision-backup', capabilityMetadata: vision };
  const disabled = { ...route, rawModelId: 'vision-disabled', enabled: false };
  const invalid = [
    { ...route, rawModelId: 'vision-text', capabilityMetadata: { inputModalities: ['text'] } },
    {
      ...route,
      rawModelId: 'vision-short',
      capabilityMetadata: { ...vision, maxOutputTokens: 511 },
    },
    {
      ...route,
      rawModelId: 'vision-png',
      capabilityMetadata: { ...vision, allowedInputImageTypes: ['image/png'] },
    },
  ];
  const publish = await api('/api/v1/admin/routes', 'POST', {
    routes: [route, fallback, disabled, ...invalid],
  });
  expect(publish.status).toBe(200);
  const hidden = await api('/api/v1/admin/models', 'PATCH', {
    rawModelId: route.rawModelId,
    userVisible: false,
  });
  expect(hidden.status).toBe(200);
  const bind = (primaryModelId: string, fallbackModelIds: string[]) =>
    api('/api/v1/admin/dynamic-models/' + key, 'PUT', {
      expectedRevision: 0,
      enabled: true,
      primaryModelId,
      fallbackModelIds,
    });
  const mismatch = 'SCENE_MODEL_CAPABILITY_MISMATCH';
  const inactive = await bind(disabled.rawModelId, []);
  expect(inactive.status).toBe(409);
  expect(await inactive.json()).toMatchObject({ error: { code: 'MODEL_ROUTE_DISABLED' } });
  for (const model of invalid) {
    const rejected = await bind(route.rawModelId, [model.rawModelId]);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({
      error: {
        code: mismatch,
        message: 'Target model does not meet the scene capability requirements',
      },
    });
  }
  const saved = await bind(route.rawModelId, [fallback.rawModelId]);
  expect(saved.status).toBe(200);
  expect((await saved.json()).item).toMatchObject({
    sceneKey: key,
    label: '视觉理解',
    domain: 'chat',
    requiredOperation: 'chat',
    consumerStatus: 'active',
    description: '消除笔等图片编辑功能的视觉定位与理解模型及降级链',
    modelStates: [
      { rawModelId: route.rawModelId, userVisible: false, status: 'ready' },
      { rawModelId: fallback.rawModelId, status: 'ready' },
    ],
  });
  const revoked = await api('/api/v1/admin/routes', 'POST', {
    routes: [{ ...route, capabilityMetadata: { inputModalities: ['text'] } }],
  });
  expect(revoked.status).toBe(409);
  expect(await revoked.json()).toMatchObject({ error: { code: 'SCENE_BINDING_IN_USE' } });
  const catalog = await providerService.catalog(actor, 'chat');
  expect(catalog.scenes[key]).toEqual({ available: true });
  expect(catalog.items.map(({ modelId }) => modelId)).not.toContain(route.rawModelId);
  const resolution = await providerService.resolveSceneRouteCandidates(actor, key);
  expect(resolution).toMatchObject({
    ok: true,
    candidates: [
      { rawModelId: route.rawModelId, priority: 0, isFallback: false },
      { rawModelId: fallback.rawModelId, priority: 1, isFallback: true },
    ],
  });
  expect(JSON.stringify(resolution)).not.toContain('sk-user-scene-key-1234');
  const snapshots = await providerService.snapshotSceneChat(actor, key);
  expect(Object.isFrozen(snapshots)).toBe(true);
  expect(snapshots).toMatchObject([
    { modelId: route.rawModelId, maxOutputTokens: 512 },
    { modelId: fallback.rawModelId, maxOutputTokens: 1024 },
  ]);
  for (const snapshot of snapshots) {
    expect(snapshot).toMatchObject({
      apiKey: 'sk-user-scene-key-1234',
      operation: 'chat',
      protocol: 'openai-chat',
      profile: 'openai-chat',
      inputModalities: vision.inputModalities,
      allowedInputImageTypes: vision.allowedInputImageTypes,
      imageBudget: { maxRequestImages: 2 },
      credentialVersion: 1,
      adaptationVersion: 1,
    });
    expect(snapshot.contextWindow).toBeUndefined();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.imageBudget)).toBe(true);
    expect(Object.isFrozen(snapshot.inputModalities)).toBe(true);
    expect(Object.isFrozen(snapshot.allowedInputImageTypes)).toBe(true);
  }
  await expect(providerService.snapshotSceneChat(actor, 'image.inpaint')).rejects.toMatchObject({
    status: 404,
    code: 'SCENE_NOT_FOUND',
  });
  await expect(providerService.snapshotSceneImage(actor, key)).rejects.toMatchObject({
    status: 404,
    code: 'SCENE_NOT_FOUND',
  });

  // Simulate out-of-band drift which cannot pass the admin mutation guard.
  await pool.query(
    "UPDATE mio_provider_model_routes SET capability_metadata='{}' WHERE operation='chat' AND raw_model_id=$1",
    [route.rawModelId],
  );
  expect((await providerService.catalog(actor, 'image')).scenes[key]).toEqual({
    available: false,
    reason: mismatch,
  });
  await expect(providerService.snapshotSceneChat(actor, key)).rejects.toMatchObject({
    status: 409,
    code: mismatch,
  });
  await pool.query(
    "UPDATE mio_provider_model_routes SET enabled=false WHERE operation='chat' AND raw_model_id=$1",
    [route.rawModelId],
  );
  expect(await providerService.snapshotSceneChat(actor, key)).toMatchObject([
    { modelId: fallback.rawModelId },
  ]);
  await pool.query(
    "UPDATE mio_provider_model_routes SET enabled=false WHERE operation='chat' AND raw_model_id=$1",
    [fallback.rawModelId],
  );
  await expect(providerService.snapshotSceneChat(actor, key)).rejects.toMatchObject({
    status: 409,
    code: 'SCENE_MODEL_UNAVAILABLE',
  });
});

it('reports custom-only owners as unsupported for visual chat without using a custom route', async () => {
  const actor = { userId: 'custom-only-owner' };
  const key = 'chat.vision_understand';
  await pool.query(customProviderSchemaSQL);
  const custom = await createCustomProviderStore({
    databaseURL: database.url,
    masterKey: randomBytes(32),
    masterKeyId: 'vision-test',
  });
  try {
    const bridge = createProviderBridge(providerService, providerStore, custom, true, true);
    const reason = async (expected: string) => {
      expect(await bridge.resolveSceneRouteCandidates(actor, key)).toEqual({
        ok: false,
        code: expected,
      });
      expect((await bridge.models(actor, 'image')).scenes[key]).toEqual({
        available: false,
        reason: expected,
      });
    };
    await reason('PROVIDER_NOT_CONFIGURED');
    await writeCustomProviderPolicy(pool, {
      expectedRevision: 0,
      enabled: true,
      updatedBy: 'vision-test',
    });
    await reason('PROVIDER_NOT_CONFIGURED');
    await custom.createProvider(actor.userId, {
      displayName: 'custom vision',
      baseUrl: 'https://vision.invalid/v1',
      apiKey: 'synthetic-custom-key',
      authMode: 'bearer',
      defaultProtocol: 'openai-chat',
    });
    await reason('SCENE_CUSTOM_PROVIDER_UNSUPPORTED');
    expect(bridge.snapshotSceneChat).toBe(providerService.snapshotSceneChat);
    await writeCustomProviderPolicy(pool, {
      expectedRevision: 1,
      enabled: false,
      updatedBy: 'vision-test',
    });
    await reason('PROVIDER_NOT_CONFIGURED');
  } finally {
    await custom.close();
  }
});
