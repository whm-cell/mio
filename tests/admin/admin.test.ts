import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { readAdminConfig } from '../../src/admin/config.ts';
import type { AdminPrincipal, AdminStoredAuthSettings } from '../../src/admin/contracts.ts';
import { createAdminHandler, readAdminSessionCookie } from '../../src/admin/http.ts';
import { adminSchemaSQL, checkAdminSchema } from '../../src/admin/schema.ts';
import { createAdminService } from '../../src/admin/service.ts';
import { AdminStore, createAdminStore } from '../../src/admin/store.ts';
import { hashAdminPassword } from '../../src/auth/admin-password.ts';
import { AUTH_BASE_PATH, readAuthConfig } from '../../src/auth/config.ts';
import { createAuthHandler } from '../../src/auth/http.ts';
import { createAuthentication } from '../../src/auth/service.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { createComputeOpsHandler } from '../../src/compute/observability/http.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { conversationSchemaSQL } from '../../src/conversations/schema.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import {
  probeRabbitmqMetrics,
  readRabbitmqMonitorConfig,
} from '../../src/integrations/rabbitmq-monitor.ts';
import { probeRedisMetrics, readRedisMonitorConfig } from '../../src/integrations/redis.ts';
import { readProviderConfig } from '../../src/providers/config.ts';
import type { ImageParameterView } from '../../src/providers/contracts.ts';
import { createProviderHandler } from '../../src/providers/http.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import {
  findFixtureRoute,
  makeChatRouteFixture,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { authDatabase } from '../support/auth-database.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';

let database: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
let auth: Awaited<ReturnType<typeof createAuthentication>>;
let providerStore: Awaited<ReturnType<typeof createProviderStore>>;
let providerService: ReturnType<typeof createProviderService>;
let adminStore: Awaited<ReturnType<typeof createAdminStore>>;
let adminService: ReturnType<typeof createAdminService>;
let server: Server;
let origin = '';
let userCookie = '';
let adminCookie = '';

const upstreamModels: { id: string; description?: string; owned_by?: string }[] = [
  { id: 'deepseek-v4.1-flash', description: 'Fast chat model', owned_by: 'deepseek' },
  {
    id: 'doubao-seedream-4.5',
    description: '支持文生图与多图参考',
    owned_by: 'volcengine',
  },
  { id: 'internal-embedding-v1', description: 'Internal vector model', owned_by: 'ali' },
];
const seenUpstreamAuthHeaders: string[] = [];

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  return list.map((item) => item.split(';')[0]!).join('; ');
}

function requestApi(
  path: string,
  method = 'GET',
  body?: unknown,
  cookie = '',
  extraHeaders: Record<string, string> = {},
) {
  return fetch(`${origin}${path}`, {
    method,
    headers: {
      origin,
      ...(cookie ? { cookie } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

beforeAll(async () => {
  database = await authDatabase();
  pool = new Pool({ connectionString: database.observerURL });
  await pool.query(providerSchemaSQL);
  await pool.query(adminSchemaSQL);
  await pool.query(conversationSchemaSQL);
  await pool.query(assetSchemaSQL);
  await pool.query(computeSchemaSQL);
  await pool.query(generationSchemaSQL);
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
    MIO_PROVIDERS_MASTER_KEY_ID: 'admin-test-v1',
    MIO_CONVERSATIONS_DATABASE_URL: database.url,
    MIO_ASSETS_DATABASE_URL: database.url,
    MIO_COMPUTE_ENABLED: 'true',
    MIO_GENERATIONS_ENABLED: 'true',
    MIO_ADMIN_ENABLED: 'true',
  };
  const migrated = spawnSync(process.execPath, ['scripts/service/migrate-auth.ts', '--apply'], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(migrated.status, migrated.stderr).toBe(0);

  const authConfig = readAuthConfig(env)!;
  const providerConfig = readProviderConfig(env)!;
  expect(providerConfig.catalogWhitelist).toBe(true);
  const adminConfig = readAdminConfig(env, authConfig.origins)!;

  auth = await createAuthentication(authConfig);
  const transport = async (_url: string, init: RequestInit) => {
    const authHeader = new Headers(init.headers).get('authorization') ?? '';
    seenUpstreamAuthHeaders.push(authHeader);
    return Response.json({
      object: 'list',
      data: upstreamModels.map((m) => ({
        id: m.id,
        object: 'model',
        created: 1_700_000_000,
        owned_by: m.owned_by ?? 'onelink',
        description: m.description ?? '',
      })),
    });
  };

  const mqMonitorConfig = readRabbitmqMonitorConfig({
    MIO_ADMIN_RABBITMQ_MONITOR_URL: 'http://mio-dev-monitor:secret-mon@127.0.0.1:15680/mio-dev',
  });
  const fakeMqTransport: typeof fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/api/overview') {
      return Response.json({
        rabbitmq_version: '4.4.0',
        erlang_version: '27.2',
        cluster_name: 'rabbit@mio-dev-rabbitmq',
        object_totals: { connections: 2, channels: 3, exchanges: 5, queues: 4, consumers: 2 },
        queue_totals: { messages: 3, messages_ready: 2, messages_unacknowledged: 1 },
        message_stats: {
          publish_details: { rate: 1.5 },
          deliver_get_details: { rate: 1.2 },
          ack_details: { rate: 1.2 },
        },
      });
    }
    if (u.pathname === '/api/nodes') {
      return Response.json([
        {
          name: 'rabbit@mio-dev-rabbitmq',
          running: true,
          mem_used: 120_000_000,
          mem_limit: 858_993_459,
          mem_alarm: false,
          disk_free: 50_000_000_000,
          disk_free_limit: 50_000_000,
          disk_free_alarm: false,
          fd_used: 48,
          fd_total: 1048576,
          sockets_used: 4,
          sockets_total: 943626,
          proc_used: 420,
          proc_total: 1048576,
          uptime: 3600_000,
        },
      ]);
    }
    if (u.pathname === '/api/queues/mio-dev') {
      return Response.json([
        {
          name: 'mio.compute.commands.v1',
          type: 'quorum',
          state: 'running',
          consumers: 1,
          messages: 2,
          messages_ready: 1,
          messages_unacknowledged: 1,
          memory: 65536,
          message_stats: {
            publish_details: { rate: 1.5 },
            deliver_get_details: { rate: 1.2 },
            ack_details: { rate: 1.2 },
          },
        },
        {
          name: 'mio.compute.commands.dlq',
          type: 'quorum',
          state: 'running',
          consumers: 0,
          messages: 1,
          messages_ready: 1,
          messages_unacknowledged: 0,
          memory: 32768,
        },
      ]);
    }
    return new Response('not found', { status: 404 });
  };

  providerStore = await createProviderStore(providerConfig);
  providerService = createProviderService(providerStore, providerConfig, transport);
  adminStore = await createAdminStore(adminConfig);
  adminService = createAdminService(adminStore, providerService, providerConfig, transport, {
    probeRabbitmq: () => probeRabbitmqMetrics(mqMonitorConfig, fakeMqTransport),
    probeRedis: async () => ({
      configured: true,
      status: 'up',
      checkedAt: new Date().toISOString(),
      latencyMs: 0.8,
      errorCode: null,
      redisVersion: '8.2.11',
      uptimeSeconds: 7200,
      clockDriftMs: 12,
      clockHealthy: true,
      dbsize: 18,
      memory: {
        usedBytes: 2_097_152,
        usedHuman: '2.00M',
        peakBytes: 3_145_728,
        peakHuman: '3.00M',
        maxBytes: 134_217_728,
        maxHuman: '128.00M',
        policy: 'noeviction',
        usageRatio: 0.0156,
        fragmentationRatio: 1.18,
        oomRisk: false,
      },
      clients: { connected: 2, blocked: 0, rejectedConnections: 0 },
      stats: {
        instantaneousOpsPerSec: 14,
        totalCommandsProcessed: 980,
        evictedKeys: 0,
        keyspaceHits: 410,
        keyspaceMisses: 22,
      },
      persistence: {
        aofEnabled: true,
        aofLastWriteStatus: 'ok',
        rdbLastBgsaveStatus: 'ok',
      },
    }),
  });

  // Bootstrap initial super admin miioo_admin / miioo_admin
  const passwordHash = await hashAdminPassword('miioo_admin');
  const boot = await adminStore.bootstrapSuperAdmin('miioo_admin', passwordHash);
  expect(boot.created).toBe(true);
  expect(boot.admin.username).toBe('miioo_admin');

  const authHttp = createAuthHandler(authConfig, auth);
  const providerHttp = createProviderHandler(providerService, auth.identity, authConfig.origins);
  const adminHttp = createAdminHandler(adminService, adminConfig.allowedOrigins);

  server.on('request', (req, res) => {
    const url = req.url ?? '/';
    if (url.startsWith(AUTH_BASE_PATH)) {
      void authHttp(req, res);
    } else if (url.startsWith('/api/v1/providers/onelink')) {
      void providerHttp(req, res);
    } else if (url.startsWith('/api/v1/admin')) {
      void adminHttp(req, res);
    } else {
      res.statusCode = 404;
      res.end();
    }
  });

  // Register an ordinary C-end user and save+refresh their OneLink key
  const signUp = await requestApi('/api/auth/sign-up/email', 'POST', {
    email: 'creator@example.com',
    password: 'creator-password-123',
    name: 'Creator',
  });
  expect(signUp.status).toBe(200);
  userCookie = extractCookie(signUp.headers.getSetCookie());

  const saveCred = await requestApi(
    '/api/v1/providers/onelink/credential',
    'PUT',
    { apiKey: 'sk-user-valid-key-123456', expectedRevision: 0 },
    userCookie,
  );
  expect(saveCred.status).toBe(200);
  const testRes = await requestApi('/api/v1/providers/onelink/test', 'POST', {}, userCookie);
  expect(testRes.status).toBe(200);
});

afterAll(async () => {
  server?.close();
  await adminService?.close();
  await providerService?.close();
  await auth?.close();
  await pool?.end();
  await database?.close();
});

it('isolates admin authentication from ordinary users and supports username & verified password updates', async () => {
  const userAttempt = await requestApi('/api/v1/admin/auth/me', 'GET', undefined, userCookie);
  expect(userAttempt.status).toBe(401);

  const badLogin = await requestApi('/api/v1/admin/auth/login', 'POST', {
    username: 'miioo_admin',
    password: 'wrong_password',
  });
  expect(badLogin.status).toBe(401);

  const loginOne = await requestApi('/api/v1/admin/auth/login', 'POST', {
    username: 'miioo_admin',
    password: 'miioo_admin',
  });
  expect(loginOne.status).toBe(200);
  const firstSessionCookie = extractCookie(loginOne.headers.getSetCookie());
  expect(firstSessionCookie).toContain('mio.admin_session=');

  const loginTwo = await requestApi('/api/v1/admin/auth/login', 'POST', {
    username: 'miioo_admin',
    password: 'miioo_admin',
  });
  expect(loginTwo.status).toBe(200);
  adminCookie = extractCookie(loginTwo.headers.getSetCookie());

  const meRes = await requestApi('/api/v1/admin/auth/me', 'GET', undefined, adminCookie);
  expect(meRes.status).toBe(200);
  const meJson = (await meRes.json()) as { admin: { username: string; isSuperAdmin: boolean } };
  expect(meJson.admin.username).toBe('miioo_admin');
  expect(meJson.admin.isSuperAdmin).toBe(true);

  const missingOld = await requestApi(
    '/api/v1/admin/account',
    'PATCH',
    { newPassword: 'new_admin_password' },
    adminCookie,
  );
  expect(missingOld.status).toBe(400);

  const wrongOld = await requestApi(
    '/api/v1/admin/account',
    'PATCH',
    { currentPassword: 'wrong_password', newPassword: 'new_admin_password' },
    adminCookie,
  );
  expect(wrongOld.status).toBe(401);
  expect(((await wrongOld.json()) as { error: { code: string } }).error.code).toBe(
    'ADMIN_PASSWORD_MISMATCH',
  );

  const updated = await requestApi(
    '/api/v1/admin/account',
    'PATCH',
    {
      username: 'miioo_super',
      currentPassword: 'miioo_admin',
      newPassword: 'miioo_new_pass',
    },
    adminCookie,
  );
  expect(updated.status).toBe(200);
  expect(((await updated.json()) as { admin: { username: string } }).admin.username).toBe(
    'miioo_super',
  );

  const revokedCheck = await requestApi(
    '/api/v1/admin/auth/me',
    'GET',
    undefined,
    firstSessionCookie,
  );
  expect(revokedCheck.status).toBe(401);

  const activeCheck = await requestApi('/api/v1/admin/auth/me', 'GET', undefined, adminCookie);
  expect(activeCheck.status).toBe(200);

  const restore = await requestApi(
    '/api/v1/admin/account',
    'PATCH',
    {
      username: 'miioo_admin',
      currentPassword: 'miioo_new_pass',
      newPassword: 'miioo_admin',
    },
    adminCookie,
  );
  expect(restore.status).toBe(200);
});

it('seeds dynamic DB protocol templates once, supports full template CRUD, and never resurrects deleted templates on re-migration', async () => {
  const list1 = (await (
    await requestApi('/api/v1/admin/templates', 'GET', undefined, adminCookie)
  ).json()) as {
    drivers: { chat: string[]; image: string[]; video: string[]; audio: string[] };
    items: {
      id: string;
      templateKey: string;
      label: string;
      sortOrder: number;
      routeTemplate: Record<string, unknown>;
      uiHints: { recommendedSizes?: string[] };
    }[];
  };
  expect((await requestApi('/api/v1/admin/routes/preview', 'POST', { route: {} })).status).toBe(
    401,
  );
  expect(list1.drivers.chat).toEqual(['openai-chat', 'anthropic-messages']);
  expect(list1.drivers.image).toContain('volcengine-ark-images');
  expect(list1.drivers.video).toEqual([
    'volcengine-ark-videos',
    'kling-videos',
    'vidu-videos',
    'veo-videos',
    'happyhorse-videos',
    'wanxiang-videos',
  ]);
  expect(list1.drivers.audio).toEqual(['minimax-voices', 'minimax-tts', 'minimax-clone']);
  expect(list1.items).toHaveLength(27);
  expect(
    list1.items.filter(({ routeTemplate }) => routeTemplate.operation === 'image.generate'),
  ).toHaveLength(10);
  expect(list1.items.find((item) => item.templateKey === 'kling-omni')).toMatchObject({
    description: expect.stringContaining('10 张'),
    routeTemplate: {
      submitPath: '/kling/v1/images/omni-image',
      paramSpec: { maxReferenceImages: 10, allowGenerateReferences: true, maxN: 1 },
      requestDefaults: { referenceFormat: 'image_list' },
    },
  });
  expect(list1.items.find((item) => item.templateKey === 'kling-expand')).toMatchObject({
    label: '可灵 Kling 原生扩图异步模板',
    routeTemplate: {
      driver: 'kling-images',
      submitPath: '/kling/v1/images/editing/expand',
      queryPathTemplate: '/kling/v1/images/editing/expand/{task_id}',
      paramSpec: {
        supportedOperations: ['outpaint'],
        requiresAsync: true,
        maxReferenceImages: 1,
        allowGenerateReferences: false,
        allowOutpaintGeometry: true,
        async: { operations: ['outpaint'], maxQueries: 120, maxAgeSeconds: 600 },
      },
      requestDefaults: { referenceFormat: 'image' },
    },
  });
  const openaiTpl = list1.items.find((i) => i.templateKey === 'openai-images')!;
  expect(openaiTpl.routeTemplate.paramSpec).toMatchObject({
    allowedSizes: ['1K', '2K', '3K', '4K'],
    allowedAspectRatios: ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'],
    allowedQualities: [],
    allowedBackgrounds: [],
    allowedModerations: [],
    allowedOutputFormats: [],
    allowCustomDimensions: false,
    allowMaskPng: false,
    allowOutputCompression: false,
    allowUserField: false,
    resolutionSizeMap: { '4K': { '16:9': '3840x2160' } },
  });
  expect(openaiTpl.uiHints.recommendedSizes).toEqual(['1K', '2K', '3K', '4K']);
  const seedreamProTpl = list1.items.find((i) => i.templateKey === 'seedream-5-pro')!;
  expect(
    (seedreamProTpl.routeTemplate.paramSpec as { allowedSizes?: string[] }).allowedSizes,
  ).toEqual(['1K', '1.5K', '2K']);
  // Every seeded image template must pass strict route validation on round-trip save
  for (const tpl of list1.items.filter((i) => i.routeTemplate.operation === 'image.generate')) {
    expect(tpl.routeTemplate.paramSpec).toMatchObject({ allowedOutputFormats: [] });
    const res = await requestApi(
      '/api/v1/admin/templates',
      'PUT',
      {
        id: tpl.id,
        templateKey: tpl.templateKey,
        label: tpl.label,
        description: 'verified round-trip',
        sortOrder: tpl.sortOrder,
        routeTemplate: tpl.routeTemplate,
        uiHints: tpl.uiHints,
      },
      adminCookie,
    );
    expect(res.status, `template ${tpl.templateKey} failed round-trip validation`).toBe(200);
    expect(await res.json()).toMatchObject({
      template: {
        id: tpl.id,
        routeTemplate: {
          paramSpec: tpl.routeTemplate.paramSpec,
          requestDefaults: tpl.routeTemplate.requestDefaults,
          outputSpec: tpl.routeTemplate.outputSpec,
        },
        uiHints: tpl.uiHints,
      },
    });
  }
  expect(
    list1.items.filter(({ routeTemplate }) => routeTemplate.operation === 'video.generate'),
  ).toHaveLength(12);
  expect(
    list1.items.filter(({ routeTemplate }) =>
      String(routeTemplate.operation ?? '').startsWith('audio.'),
    ),
  ).toHaveLength(3);
  const chatTemplates = list1.items.filter(
    ({ routeTemplate }) => routeTemplate.operation === 'chat',
  );
  expect(chatTemplates).toHaveLength(2);
  for (const { routeTemplate } of chatTemplates) {
    expect(routeTemplate.capabilityMetadata).not.toHaveProperty('maxOutputTokens');
  }

  // Invalid routeTemplate is rejected with 400 ROUTE_INVALID
  const badTpl = await requestApi(
    '/api/v1/admin/templates',
    'POST',
    {
      templateKey: 'invalid-tpl',
      label: 'Invalid Template',
      routeTemplate: {
        operation: 'chat',
        vendor: 'openai',
        driver: 'unknown-driver',
        classification: 'chat',
        submitPath: '/v1/chat/completions',
        sourceKind: 'protocol-reference',
        source: 'Test',
        sourceVersion: '1.0',
      },
    },
    adminCookie,
  );
  expect(badTpl.status).toBe(400);
  const badTemplate = await badTpl.json();
  expect(badTemplate).toMatchObject({
    error: { code: 'ROUTE_INVALID', message: expect.stringContaining('driver') },
  });
  expect(JSON.stringify(badTemplate)).not.toContain('unknown-driver');

  // Create a custom template
  const createdRes = await requestApi(
    '/api/v1/admin/templates',
    'POST',
    {
      templateKey: 'custom-vision-chat',
      label: '自定义多模态对话模板',
      description: '8192 输出上限 + 图文输入',
      sortOrder: 5,
      routeTemplate: {
        operation: 'chat',
        vendor: 'deepseek',
        driver: 'openai-chat',
        classification: 'chat',
        submitPath: '/v1/chat/completions',
        sourceKind: 'protocol-reference',
        source: 'Custom Admin Spec',
        sourceVersion: '2026-11',
        enabled: true,
        capabilityMetadata: {
          maxOutputTokens: 8192,
          inputModalities: ['text', 'image'],
          allowedInputImageTypes: ['image/jpeg', 'image/png', 'image/webp'],
        },
      },
      uiHints: { recommendedSizes: ['1024x1024'] },
    },
    adminCookie,
  );
  expect(createdRes.status).toBe(201);

  const videoTemplateRes = await requestApi(
    '/api/v1/admin/templates',
    'POST',
    {
      templateKey: 'kling-video-v1',
      label: 'Kling 视频基础路由',
      routeTemplate: {
        operation: 'video.generate',
        vendor: 'kling',
        driver: 'kling-videos',
        classification: 'video',
        submitPath: '/kling/v1/videos/text2video',
        queryPathTemplate: '/kling/v1/videos/text2video/{task_id}',
        paramSpec: { supportedModes: ['text_to_video'] },
        sourceKind: 'protocol-reference',
        source: 'Kling video route fixture',
        sourceVersion: 'v1',
        enabled: true,
      },
    },
    adminCookie,
  );
  expect(videoTemplateRes.status).toBe(201);

  // Edit a seeded template & delete another seeded template (kling-omni)
  const seedream = list1.items.find((i) => i.templateKey === 'seedream-5')!;
  const klingOmni = list1.items.find((i) => i.templateKey === 'kling-omni')!;
  const updateSeeded = await requestApi(
    '/api/v1/admin/templates',
    'PUT',
    {
      id: seedream.id,
      templateKey: seedream.templateKey,
      label: '火山 Seedream 定制版模板',
      description: '管理员修改后的描述',
      sortOrder: 1,
      routeTemplate: seedream.routeTemplate,
      uiHints: { recommendedSizes: ['2K', '4K'] },
    },
    adminCookie,
  );
  expect(updateSeeded.status).toBe(200);

  const deleteSeeded = await requestApi(
    '/api/v1/admin/templates',
    'DELETE',
    { id: klingOmni.id },
    adminCookie,
  );
  expect(deleteSeeded.status).toBe(200);

  // Re-run adminSchemaSQL migration and verify deleted template stays deleted & edited label stays intact!
  await pool.query(adminSchemaSQL);
  const listAfterRemigrate = (await (
    await requestApi('/api/v1/admin/templates', 'GET', undefined, adminCookie)
  ).json()) as { items: { templateKey: string; label: string }[] };
  expect(listAfterRemigrate.items.some((i) => i.templateKey === 'kling-omni')).toBe(false);
  expect(listAfterRemigrate.items.some((i) => i.templateKey === 'custom-vision-chat')).toBe(true);
  expect(listAfterRemigrate.items.some((i) => i.templateKey === 'kling-video-v1')).toBe(true);
  expect(listAfterRemigrate.items.find((i) => i.templateKey === 'seedream-5')?.label).toBe(
    '火山 Seedream 定制版模板',
  );
});

it('saves an Omni video template and rejects publishing that declaration on a standard Kling model', async () => {
  const routeTemplate = {
    operation: 'video.generate',
    classification: 'video',
    vendor: 'kling',
    driver: 'kling-videos',
    submitPath: '/kling/v1/videos/omni-video',
    queryPathTemplate: '/kling/v1/videos/omni-video/{task_id}',
    paramSpec: { supportedModes: ['text_to_video', 'video_ref'] },
    sourceKind: 'protocol-reference',
    source: 'Kling video protocol fixture',
    sourceVersion: 'v1',
  };
  const template = {
    templateKey: 'kling-video-ref',
    label: 'Kling video reference',
    routeTemplate,
  };
  const wrongPath = await requestApi(
    '/api/v1/admin/templates',
    'POST',
    {
      ...template,
      routeTemplate: {
        ...routeTemplate,
        submitPath: '/kling/v1/videos/text2video',
        queryPathTemplate: '/kling/v1/videos/text2video/{task_id}',
      },
    },
    adminCookie,
  );
  expect(wrongPath.status).toBe(400);
  expect(await wrongPath.json()).toMatchObject({
    error: { code: 'ROUTE_INVALID', message: expect.stringContaining('supportedModes') },
  });

  const created = await requestApi('/api/v1/admin/templates', 'POST', template, adminCookie);
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ template: { routeTemplate } });

  const wrongModel = await requestApi(
    '/api/v1/admin/routes',
    'POST',
    { route: { ...routeTemplate, rawModelId: 'video-kling-v3' } },
    adminCookie,
  );
  expect(wrongModel.status).toBe(400);
  expect(await wrongModel.json()).toMatchObject({
    error: { code: 'ROUTE_INVALID', message: expect.stringContaining('supportedModes') },
  });
});

it('reports route publication input errors without reflecting submitted values and keeps the fallback', async () => {
  const route = legacyVideoRouteEntries(['doubao-seedance-2-0'])[0]!;
  for (const [payload, reason] of [
    [{ route, routes: [route] }, /route.*routes/],
    [{ route: 'private' }, /route.*routes/],
    [{ routes: [route], expectedDeclarationVersions: ['private'] }, /expectedDeclarationVersions/],
    [{ route: { ...route, submitPath: 'https://private.invalid/tasks' } }, /submitPath/],
  ] as const) {
    const rejected = await requestApi('/api/v1/admin/routes', 'POST', payload, adminCookie);
    expect(rejected.status).toBe(400);
    const body = await rejected.json();
    expect(body).toMatchObject({
      error: { code: 'ROUTE_INVALID', message: expect.stringMatching(reason) },
    });
    expect(JSON.stringify(body)).not.toContain('private');
  }
  const fallback = await requestApi(
    '/api/v1/admin/templates',
    'POST',
    { templateKey: 'bad-shape', label: 'Bad shape', routeTemplate: null },
    adminCookie,
  );
  expect(fallback.status).toBe(400);
  expect(await fallback.json()).toMatchObject({
    error: { code: 'ROUTE_INVALID', message: 'Model route specification is invalid' },
  });
});

it('returns the static video rule when a stored route revision is no longer valid for rollback', async () => {
  const revisionId = randomUUID();
  const route = {
    ...legacyVideoRouteEntries(['doubao-seedance-2-0'])[0]!,
    rawModelId: 'rollback-' + randomUUID(),
    submitPath: 'https://private.invalid/retired-video-path',
  };
  await pool.query(
    `INSERT INTO mio_provider_model_route_revisions
       (id,raw_model_id,operation,declaration_version,action,actor_type,actor_name,after_route)
     VALUES($1,$2,'video.generate',1,'cli-import','cli','fixture',$3)`,
    [revisionId, route.rawModelId, route],
  );
  const rejected = await requestApi(
    '/api/v1/admin/routes/rollback',
    'POST',
    { revisionId },
    adminCookie,
  );
  expect(rejected.status).toBe(400);
  const body = await rejected.json();
  expect(body).toMatchObject({
    error: {
      code: 'ROUTE_INVALID',
      message: 'Video submitPath must match a fixed path for the selected driver.',
    },
  });
  expect(JSON.stringify(body)).not.toContain('private.invalid');
});

it('enforces platform catalog whitelist on C-end users, previews OneLink candidates without auto-import, and supports full model & route CRUD', async () => {
  // 0. Before importing any models into platform catalog, C-end user sees 0 models!
  const userInitial = (await (
    await requestApi('/api/v1/providers/onelink/models', 'GET', undefined, userCookie)
  ).json()) as { items: { modelId: string }[] };
  expect(userInitial.items).toEqual([]);

  const adminInitial = (await (
    await requestApi('/api/v1/admin/models', 'GET', undefined, adminCookie)
  ).json()) as { summary: { totalModels: number } };
  expect(adminInitial.summary.totalModels).toBe(0);

  // 1. Ephemeral & saved OneLink probe returns candidates with importState='new' without polluting platform catalog
  const noKey = await requestApi('/api/v1/admin/onelink/discover', 'POST', {}, adminCookie);
  expect(noKey.status).toBe(400);
  expect(((await noKey.json()) as { error: { code: string } }).error.code).toBe(
    'PROBE_KEY_REQUIRED',
  );

  const probe1 = await requestApi(
    '/api/v1/admin/onelink/discover',
    'POST',
    { apiKey: 'sk-saved-channel-key-9876', saveKey: true },
    adminCookie,
  );
  expect(probe1.status).toBe(200);
  const probe1Json = (await probe1.json()) as {
    status: string;
    discoveredCount: number;
    newCount: number;
    totalCatalogCount: number;
    savedKey: boolean;
    candidates: { rawModelId: string; importState: string }[];
  };
  expect(probe1Json.status).toBe('connected');
  expect(probe1Json.discoveredCount).toBe(3);
  expect(probe1Json.newCount).toBe(3);
  expect(probe1Json.totalCatalogCount).toBe(0);
  expect(probe1Json.savedKey).toBe(true);

  // Re-discover omitting apiKey reuses encrypted saved key, then clear saved key
  seenUpstreamAuthHeaders.length = 0;
  const reuseProbe = await requestApi('/api/v1/admin/onelink/discover', 'POST', {}, adminCookie);
  expect(reuseProbe.status).toBe(200);
  expect(seenUpstreamAuthHeaders.at(-1)).toBe('Bearer sk-saved-channel-key-9876');
  expect(
    (await requestApi('/api/v1/admin/onelink/probe', 'DELETE', undefined, adminCookie)).status,
  ).toBe(200);

  // 2. Selectively import ONLY deepseek-v4.1-flash and doubao-seedream-4.5 (leaving internal-embedding-v1 unimported)
  const importRes = await requestApi(
    '/api/v1/admin/models/import',
    'POST',
    {
      items: [
        {
          rawModelId: 'deepseek-v4.1-flash',
          displayLabel: 'DeepSeek V4.1 Flash',
          category: 'chat',
          vendorLabel: 'deepseek',
        },
        {
          rawModelId: 'doubao-seedream-4.5',
          displayLabel: 'Doubao Seedream 4.5',
          category: 'image',
          vendorLabel: 'volcengine',
        },
      ],
    },
    adminCookie,
  );
  expect(importRes.status).toBe(200);
  expect((await importRes.json()) as { imported: number }).toMatchObject({ imported: 2 });

  // Imported models start hidden until an operator publishes an enabled route and opens visibility.
  const userAfterImport = (await (
    await requestApi('/api/v1/providers/onelink/models', 'GET', undefined, userCookie)
  ).json()) as {
    provider: { revision: number };
    items: { modelId: string; modelRef: string; name: string }[];
  };
  expect(userAfterImport.items).toEqual([]);
  const importedCatalog = await (
    await requestApi('/api/v1/admin/models', 'GET', undefined, adminCookie)
  ).json();
  expect(importedCatalog.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        rawModelId: 'deepseek-v4.1-flash',
        policy: expect.objectContaining({ userVisible: false }),
      }),
      expect.objectContaining({
        rawModelId: 'doubao-seedream-4.5',
        policy: expect.objectContaining({ userVisible: false }),
      }),
    ]),
  );
  expect(importedCatalog.summary).not.toHaveProperty('curatedUndiscovered');
  expect(importedCatalog.items[0].policy).not.toHaveProperty('allowUndiscovered');
  const removedFilter = await requestApi(
    '/api/v1/admin/models?visibility=curated',
    'GET',
    undefined,
    adminCookie,
  );
  expect(removedFilter.status).toBe(400);
  for (const body of [
    { items: [{ rawModelId: 'rejected' }], overwriteMetadata: true },
    { items: [{ rawModelId: 'rejected', allowUndiscovered: true }] },
    { items: [{ rawModelId: 'rejected', category: 'unknown' }] },
  ]) {
    const response = await requestApi('/api/v1/admin/models/import', 'POST', body, adminCookie);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'ADMIN_INPUT_INVALID' } });
  }
  for (const [path, method, input] of [
    ['/api/v1/admin/models', 'POST', { rawModelId: 'visible-without-route', userVisible: true }],
    ['/api/v1/admin/models', 'PATCH', { rawModelId: 'deepseek-v4.1-flash', userVisible: true }],
    [
      '/api/v1/admin/models/import',
      'POST',
      { items: [{ rawModelId: 'visible-without-route', userVisible: true }] },
    ],
  ] as const) {
    const response = await requestApi(path, method, input, adminCookie);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: {
        code: 'MODEL_ROUTE_REQUIRED',
        message: 'Model requires at least one enabled route before becoming visible',
      },
    });
  }
  for (const method of ['POST', 'PATCH']) {
    const response = await requestApi(
      '/api/v1/admin/models',
      method,
      { rawModelId: 'deepseek-v4.1-flash', allowUndiscovered: true },
      adminCookie,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'ADMIN_INPUT_INVALID' } });
  }
  // 3. Publish chat route v1 for deepseek-v4.1-flash & set user default
  const routeV1 = makeChatRouteFixture('deepseek-v4.1-flash', 'openai', {
    contextWindow: 1_048_576,
    maxOutputTokens: 393_216,
    source: 'OneLink official chat spec',
    sourceVersion: '2026-11-01',
  });
  const pubV1 = await requestApi(
    '/api/v1/admin/routes',
    'POST',
    { route: routeV1, summary: 'Initial chat route v1' },
    adminCookie,
  );
  expect(pubV1.status).toBe(200);
  const invalidBudget = await requestApi(
    '/api/v1/admin/routes',
    'POST',
    {
      route: {
        ...routeV1,
        capabilityMetadata: { contextWindow: 384_000, maxOutputTokens: 393_216 },
      },
      summary: 'Output exceeds context',
    },
    adminCookie,
  );
  expect(invalidBudget.status).toBe(400);
  expect(await invalidBudget.json()).toMatchObject({
    error: {
      code: 'ROUTE_INVALID',
      message: expect.stringMatching(/maxOutputTokens.*contextWindow/),
    },
  });
  expect(
    (
      await pool.query(
        "SELECT capability_metadata FROM mio_provider_model_routes WHERE raw_model_id=$1 AND operation='chat'",
        [routeV1.rawModelId],
      )
    ).rows,
  ).toEqual([{ capability_metadata: { contextWindow: 1_048_576, maxOutputTokens: 393_216 } }]);
  const v1RevisionId = ((await pubV1.json()) as { revisions: { id: string }[] }).revisions[0]!.id;

  expect(
    (
      await requestApi(
        '/api/v1/admin/models',
        'PATCH',
        {
          rawModelId: 'deepseek-v4.1-flash',
          userVisible: true,
        },
        adminCookie,
      )
    ).status,
  ).toBe(200);
  const publishedCatalog = (await (
    await requestApi('/api/v1/providers/onelink/models', 'GET', undefined, userCookie)
  ).json()) as typeof userAfterImport;
  const deepseekItem = publishedCatalog.items.find((i) => i.modelId === 'deepseek-v4.1-flash')!;
  expect(deepseekItem?.name).toBe('DeepSeek V4.1 Flash');
  expect(
    (
      await requestApi(
        '/api/v1/providers/onelink/models',
        'PATCH',
        {
          modelRef: deepseekItem.modelRef,
          expectedRevision: userAfterImport.provider.revision,
          usage: 'chat',
          isDefault: true,
        },
        userCookie,
      )
    ).status,
  ).toBe(200);

  // 4. Retired /models/policy endpoint returns 404 and retired tables do not exist
  const retiredPolicyRes = await requestApi(
    '/api/v1/admin/models/policy',
    'PUT',
    {
      rawModelId: 'deepseek-v4.1-flash',
      userVisible: false,
      allowUndiscovered: false,
    },
    adminCookie,
  );
  expect(retiredPolicyRes.status).toBe(404);
  expect(
    (
      await pool.query<{ policies: string | null; adaptations: string | null }>(
        `SELECT
           to_regclass('mio_provider_model_policies')::text AS policies,
           to_regclass('mio_provider_model_adaptations')::text AS adaptations`,
      )
    ).rows[0],
  ).toEqual({ policies: null, adaptations: null });

  // Update model via PATCH /api/v1/admin/models (hide userVisible=false -> 409 MODEL_HIDDEN, then restore)
  const patchHide = await requestApi(
    '/api/v1/admin/models',
    'PATCH',
    {
      rawModelId: 'deepseek-v4.1-flash',
      userVisible: false,
      callNotes: 'Maintenance window',
    },
    adminCookie,
  );
  expect(patchHide.status).toBe(200);

  const userWhileHidden = (await (
    await requestApi('/api/v1/providers/onelink/models', 'GET', undefined, userCookie)
  ).json()) as {
    provider: { revision: number };
    items: { modelId: string }[];
    defaults: { usage: string; effective: boolean; unavailableReason: string | null }[];
  };
  expect(userWhileHidden.items).toEqual([]);
  expect(userWhileHidden.defaults.find((d) => d.usage === 'chat')).toMatchObject({
    effective: false,
    unavailableReason: 'MODEL_HIDDEN',
  });

  const blockedPatch = await requestApi(
    '/api/v1/providers/onelink/models',
    'PATCH',
    {
      modelRef: deepseekItem.modelRef,
      expectedRevision: userWhileHidden.provider.revision,
      name: 'Attempt rename',
    },
    userCookie,
  );
  expect(blockedPatch.status).toBe(409);

  await requestApi(
    '/api/v1/admin/models',
    'PATCH',
    { rawModelId: 'deepseek-v4.1-flash', userVisible: true },
    adminCookie,
  );

  // 5. Create and then publish a model the account has never discovered.
  const unlistedId = 'secret-omni-preview-v1';
  const createUnlisted = await requestApi(
    '/api/v1/admin/models',
    'POST',
    {
      rawModelId: unlistedId,
      displayLabel: 'Secret Omni Preview',
      vendorLabel: 'openai',
      category: 'chat',
      description: 'Curated unlisted model',
      callNotes: '支持多轮预览，建议 max_tokens <= 4096',
    },
    adminCookie,
  );
  expect(createUnlisted.status).toBe(201);
  expect(await createUnlisted.json()).toMatchObject({ model: { user_visible: false } });
  await requestApi(
    '/api/v1/admin/routes',
    'POST',
    {
      route: makeChatRouteFixture(unlistedId, 'openai', {
        maxOutputTokens: 4096,
        source: 'Internal channel preview doc',
        sourceVersion: '2026-11-21',
      }),
    },
    adminCookie,
  );

  expect(
    (
      await requestApi(
        '/api/v1/admin/models',
        'PATCH',
        { rawModelId: unlistedId, userVisible: true },
        adminCookie,
      )
    ).status,
  ).toBe(200);
  const userWithUnlisted = (await (
    await requestApi('/api/v1/providers/onelink/models', 'GET', undefined, userCookie)
  ).json()) as {
    items: {
      modelId: string;
      discovered: boolean;
      curated: boolean;
      runnable: boolean;
      description: string | null;
    }[];
  };
  expect(userWithUnlisted.items.find((i) => i.modelId === unlistedId)).toMatchObject({
    curated: false,
    discovered: false,
    runnable: true,
    description: 'Curated unlisted model',
  });

  // 6. Update route to v2, rollback to v1, delete the route on the unlisted model, and delete doubao-seedream-4.5 with ignoreFutureImports=true
  const routeV2 = makeChatRouteFixture('deepseek-v4.1-flash', 'openai', {
    maxOutputTokens: 8192,
    source: 'Updated chat spec',
    sourceVersion: '2026-11-21',
  });
  await requestApi('/api/v1/admin/routes', 'POST', { route: routeV2 }, adminCookie);
  const rollbackRes = await requestApi(
    '/api/v1/admin/routes/rollback',
    'POST',
    { revisionId: v1RevisionId },
    adminCookie,
  );
  expect(rollbackRes.status).toBe(200);

  const delRouteRes = await requestApi(
    '/api/v1/admin/routes',
    'DELETE',
    { rawModelId: unlistedId, operation: 'chat', summary: 'Remove preview route' },
    adminCookie,
  );
  expect(delRouteRes.status).toBe(200);

  // 6b. Publish restricted image.generate route for doubao-seedream-4.5, verify C-end image.parameters & live update
  const userBeforeImageRoute = (await (
    await requestApi('/api/v1/providers/onelink/models', 'GET', undefined, userCookie)
  ).json()) as {
    items: {
      modelId: string;
      image: { runnable: boolean; parameters: ImageParameterView | null };
    }[];
  };
  expect(
    userBeforeImageRoute.items.find((i) => i.modelId === 'doubao-seedream-4.5'),
  ).toBeUndefined();

  const seedreamBase = findFixtureRoute('doubao-seedream-4.5', 'image.generate');
  const seedreamRouteV1 = {
    ...seedreamBase,
    paramSpec: {
      ...seedreamBase.paramSpec!,
      allowedSizes: ['2K'],
      allowCustomDimensions: false,
      allowedAspectRatios: ['1:1', '16:9'],
      maxN: 2,
    },
    requestDefaults: {
      ...seedreamBase.requestDefaults!,
      defaultSize: '2K',
    },
  };
  const pubImgV1 = await requestApi(
    '/api/v1/admin/routes',
    'POST',
    { route: seedreamRouteV1, summary: 'Publish restricted Seedream 4.5 image bounds v1' },
    adminCookie,
  );
  expect(pubImgV1.status).toBe(200);
  const invalidDefaultSizeRoute = {
    ...seedreamRouteV1,
    paramSpec: { ...seedreamRouteV1.paramSpec, allowedSizes: ['4K'] },
  };
  const invalidDefaultSizeSave = await requestApi(
    '/api/v1/admin/routes',
    'POST',
    { route: invalidDefaultSizeRoute },
    adminCookie,
  );
  expect(invalidDefaultSizeSave.status).toBe(400);
  expect(await invalidDefaultSizeSave.json()).toMatchObject({
    error: { code: 'ROUTE_INVALID', message: 'Invalid image generation route configuration.' },
  });
  await expect(providerStore.importRoutes([invalidDefaultSizeRoute])).rejects.toMatchObject({
    status: 400,
    code: 'ROUTE_INVALID',
  });
  expect(
    (
      await requestApi(
        '/api/v1/admin/models',
        'PATCH',
        { rawModelId: 'doubao-seedream-4.5', userVisible: true },
        adminCookie,
      )
    ).status,
  ).toBe(200);

  const userAfterImgV1 = (await (
    await requestApi('/api/v1/providers/onelink/models', 'GET', undefined, userCookie)
  ).json()) as {
    items: {
      modelId: string;
      image: { runnable: boolean; parameters: ImageParameterView | null };
    }[];
  };
  expect(
    userAfterImgV1.items.find((i) => i.modelId === 'deepseek-v4.1-flash')?.image.parameters,
  ).toBeNull();
  const seedreamImage = userAfterImgV1.items.find(
    (i) => i.modelId === 'doubao-seedream-4.5',
  )?.image;
  expect(seedreamImage).toMatchObject({
    runnable: true,
    adaptation: {
      metadata: { image: { modes: ['generate'], references: { maxImages: 14 } } },
    },
  });
  expect(seedreamImage?.parameters).toEqual({
    allowedAspectRatios: ['1:1', '16:9'],
    allowedSizes: ['2K'],
    defaultSize: '2K',
    maxN: 2,
    maxReferenceImages: 14,
    allowedInputImageTypes: ['image/jpeg', 'image/png', 'image/webp'],
  });
  expect(
    (
      await pool.query(
        `SELECT output_spec, request_defaults FROM mio_provider_model_routes
       WHERE raw_model_id='doubao-seedream-4.5' AND operation='image.generate'`,
      )
    ).rows[0],
  ).toMatchObject({
    output_spec: { fixedOutputFormat: 'jpeg' },
    request_defaults: { watermark: false },
  });

  const videoRouteV1 = {
    rawModelId: 'doubao-seedream-4.5',
    operation: 'video.generate',
    vendor: 'kling',
    driver: 'kling-videos',
    classification: 'video',
    submitPath: '/kling/v1/videos/text2video',
    queryPathTemplate: '/kling/v1/videos/text2video/{task_id}',
    paramSpec: { supportedModes: ['text_to_video', 'first_frame'] },
    sourceKind: 'protocol-reference',
    source: 'Kling video protocol fixture',
    sourceVersion: 'v1',
    enabled: true,
  };
  const videoPublishV1 = await requestApi(
    '/api/v1/admin/routes',
    'POST',
    { route: videoRouteV1 },
    adminCookie,
  );
  expect(videoPublishV1.status).toBe(200);
  const videoRevisionId = ((await videoPublishV1.json()) as { revisions: { id: string }[] })
    .revisions[0]!.id;
  const adminVideoProjection = (await (
    await requestApi('/api/v1/admin/models?q=doubao-seedream-4.5', 'GET', undefined, adminCookie)
  ).json()) as {
    items: {
      rawModelId: string;
      videoRoute: Record<string, unknown> | null;
      videoRouteMeta: { enabled: boolean; driver: string; runtimeAvailable: boolean } | null;
      userVerifiedVideoCount: number;
    }[];
  };
  expect(
    adminVideoProjection.items.find((i) => i.rawModelId === 'doubao-seedream-4.5'),
  ).toMatchObject({
    videoRoute: { operation: 'video.generate', driver: 'kling-videos' },
    videoRouteMeta: { enabled: true, driver: 'kling-videos', runtimeAvailable: false },
    userVerifiedVideoCount: 0,
  });
  const userWithVideoRoute = (await (
    await requestApi('/api/v1/providers/onelink/models', 'GET', undefined, userCookie)
  ).json()) as {
    items: {
      modelId: string;
      video: {
        runnable: boolean;
        unavailableReason: string | null;
        modes: { mode: string; supported: boolean }[];
        adaptation: { implementation: string; sourceVersion: string } | null;
      };
    }[];
  };
  expect(
    userWithVideoRoute.items.find((i) => i.modelId === 'doubao-seedream-4.5')?.video,
  ).toMatchObject({
    runnable: false,
    unavailableReason: 'ADAPTER_PENDING',
    modes: [
      { mode: 'text_to_video', supported: false },
      { mode: 'first_frame', supported: false },
    ],
    adaptation: { implementation: 'pending', sourceVersion: 'v1' },
  });
  const videoRouteV2 = { ...videoRouteV1, sourceVersion: 'v2' };
  const videoPublishV2 = await requestApi(
    '/api/v1/admin/routes',
    'POST',
    { route: videoRouteV2 },
    adminCookie,
  );
  expect(videoPublishV2.status).toBe(200);
  const videoRollback = await requestApi(
    '/api/v1/admin/routes/rollback',
    'POST',
    { revisionId: videoRevisionId },
    adminCookie,
  );
  expect(videoRollback.status).toBe(200);
  const videoDelete = await requestApi(
    '/api/v1/admin/routes',
    'DELETE',
    { rawModelId: 'doubao-seedream-4.5', operation: 'video.generate' },
    adminCookie,
  );
  expect(videoDelete.status).toBe(200);

  // The tool catalog retains its full route projection and catalog display label.
  const ownerRow = (
    await pool.query<{ owner_id: string }>('SELECT owner_id FROM mio_provider_configs LIMIT 1')
  ).rows[0]!;
  const listedImageModels = await providerService.listImageModels({ userId: ownerRow.owner_id });
  expect(listedImageModels).toHaveLength(1);
  expect(listedImageModels[0]).toMatchObject({
    modelId: 'doubao-seedream-4.5',
    name: 'Doubao Seedream 4.5',
    allowedSizes: ['2K'],
    defaultSize: '2K',
    allowCustomDimensions: false,
    allowedAspectRatios: ['1:1', '16:9'],
    maxN: 2,
  });
  expect(Object.keys(listedImageModels[0]!).sort()).toEqual([
    'allowCustomDimensions',
    'allowExplicitN',
    'allowGenerateReferences',
    'allowMaskPng',
    'allowedAspectRatios',
    'allowedBackgrounds',
    'allowedInputImageTypes',
    'allowedOutputFormats',
    'allowedQualities',
    'allowedSizes',
    'defaultSize',
    'driver',
    'maxN',
    'maxReferenceImages',
    'modelId',
    'modelRef',
    'name',
    'requiresAsync',
    'supportedOperations',
    'vendor',
  ]);

  const seedreamRouteV2 = {
    ...seedreamRouteV1,
    paramSpec: {
      ...seedreamRouteV1.paramSpec,
      allowedSizes: ['2K', '4K'],
    },
  };
  const pubImgV2 = await requestApi(
    '/api/v1/admin/routes',
    'POST',
    { route: seedreamRouteV2, summary: 'Expand Seedream 4.5 allowedSizes to 2K/4K' },
    adminCookie,
  );
  expect(pubImgV2.status).toBe(200);

  const userAfterImgV2 = (await (
    await requestApi('/api/v1/providers/onelink/models', 'GET', undefined, userCookie)
  ).json()) as {
    items: {
      modelId: string;
      image: { runnable: boolean; parameters: ImageParameterView | null };
    }[];
  };
  expect(
    userAfterImgV2.items.find((i) => i.modelId === 'doubao-seedream-4.5')?.image.parameters,
  ).toEqual({
    allowedSizes: ['2K', '4K'],
    defaultSize: '2K',
    allowedAspectRatios: ['1:1', '16:9'],
    maxN: 2,
    maxReferenceImages: 14,
    allowedInputImageTypes: ['image/jpeg', 'image/png', 'image/webp'],
  });

  const delModelRes = await requestApi(
    '/api/v1/admin/models',
    'DELETE',
    {
      rawModelId: 'doubao-seedream-4.5',
      ignoreFutureImports: true,
      summary: 'Retire legacy Seedream 4.5',
    },
    adminCookie,
  );
  expect(delModelRes.status).toBe(200);

  // Deleted model disappears from both C-end user catalog and Admin catalog, and shows as 'ignored' in candidates!
  const userAfterDelete = (await (
    await requestApi('/api/v1/providers/onelink/models', 'GET', undefined, userCookie)
  ).json()) as { items: { modelId: string }[] };
  expect(userAfterDelete.items.some((i) => i.modelId === 'doubao-seedream-4.5')).toBe(false);

  const candidatesRes = (await (
    await requestApi('/api/v1/admin/onelink/candidates', 'GET', undefined, adminCookie)
  ).json()) as {
    newCount: number;
    existingCount: number;
    ignoredCount: number;
    candidates: { rawModelId: string; importState: string }[];
  };
  expect(candidatesRes.existingCount).toBe(1); // deepseek-v4.1-flash
  expect(candidatesRes.ignoredCount).toBe(1); // doubao-seedream-4.5
  expect(candidatesRes.newCount).toBe(1); // internal-embedding-v1
});

it('infers the import category only when the field is omitted', async () => {
  const prefix = 'image-import-category';
  const omitted = `${prefix}-omitted`;
  const explicitNull = `${prefix}-null`;
  const empty = `${prefix}-empty`;
  const imported = await requestApi(
    '/api/v1/admin/models/import',
    'POST',
    {
      items: [
        { rawModelId: omitted },
        { rawModelId: explicitNull, category: null },
        { rawModelId: empty, category: '' },
      ],
    },
    adminCookie,
  );
  expect(imported.status).toBe(200);
  expect(await imported.json()).toEqual({ imported: 3, updated: 0, skipped: 0 });

  const response = await requestApi(
    `/api/v1/admin/models?q=${prefix}`,
    'GET',
    undefined,
    adminCookie,
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    items: [
      { rawModelId: empty, category: null, policy: { userVisible: false } },
      { rawModelId: explicitNull, category: null, policy: { userVisible: false } },
      { rawModelId: omitted, category: 'image', policy: { userVisible: false } },
    ],
  });
});

it('reports runtime availability for each declared video route over HTTP', async () => {
  await providerStore.importRoutes([
    ...legacyVideoRouteEntries(['video-kling-v3', 'veo-3.1']),
    makeChatRouteFixture('video-runtime-chat-only', 'openai'),
  ]);
  const response = await requestApi('/api/v1/admin/models', 'GET', undefined, adminCookie);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    items: expect.arrayContaining([
      expect.objectContaining({
        rawModelId: 'video-kling-v3',
        videoRouteMeta: expect.objectContaining({
          enabled: true,
          driver: 'kling-videos',
          runtimeAvailable: true,
        }),
      }),
      expect.objectContaining({
        rawModelId: 'veo-3.1',
        videoRouteMeta: expect.objectContaining({
          enabled: true,
          driver: 'veo-videos',
          runtimeAvailable: false,
        }),
      }),
      expect.objectContaining({ rawModelId: 'video-runtime-chat-only', videoRouteMeta: null }),
    ]),
  });
});

it('reports image route runtime availability consistently with default eligibility over HTTP', async () => {
  const models = '/api/v1/admin/models';
  const ready = 'image-runtime-ready';
  const pending = 'image-runtime-edit-only';
  const editable = findFixtureRoute('gpt-image-2', 'image.generate');
  const published = await requestApi(
    '/api/v1/admin/routes',
    'POST',
    {
      routes: [
        { ...findFixtureRoute('image-kling-v3', 'image.generate'), rawModelId: ready },
        {
          ...editable,
          rawModelId: pending,
          queryPathTemplate: '/v1/images/tasks/{task_id}',
          paramSpec: {
            ...editable.paramSpec,
            requiresAsync: true,
            async: { operations: ['edit'], maxQueries: 16, maxAgeSeconds: 3600 },
          },
        },
      ],
    },
    adminCookie,
  );
  expect(published.status, await published.clone().text()).toBe(200);
  for (const rawModelId of [ready, pending]) {
    const visible = await requestApi(
      models,
      'PATCH',
      { rawModelId, userVisible: true },
      adminCookie,
    );
    expect(visible.status).toBe(200);
  }

  const response = await requestApi(`${models}?q=image-runtime-`, 'GET', undefined, adminCookie);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    items: [
      {
        rawModelId: pending,
        imageRoute: { paramSpec: { requiresAsync: true, async: { operations: ['edit'] } } },
        imageRouteMeta: { enabled: true, runtimeAvailable: false },
      },
      { rawModelId: ready, imageRouteMeta: { enabled: true, runtimeAvailable: true } },
    ],
  });

  const setDefault = (rawModelId: string | null) =>
    requestApi(`${models}/defaults`, 'PUT', { usage: 'image', rawModelId }, adminCookie);
  const rejected = await setDefault(pending);
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toMatchObject({ error: { code: 'ADAPTER_PENDING' } });
  const configured = await setDefault(ready);
  expect(configured.status).toBe(200);
  expect(await configured.json()).toMatchObject({
    platformDefaults: expect.arrayContaining([
      expect.objectContaining({ usage: 'image', rawModelId: ready, modelRef: expect.any(String) }),
    ]),
  });
  expect((await setDefault(null)).status).toBe(200);
});

it('falls back to the live platform chat default and can clear an invalid personal default over HTTP', async () => {
  const models = '/api/v1/providers/onelink/models';
  const adminModels = '/api/v1/admin/models';
  const defaultsPath = adminModels + '/defaults';
  const platformA = 'defaults-chat-A';
  const platformB = 'defaults-chat-B';
  const personal = 'defaults-personal';
  const ready = (id: string) =>
    makeChatRouteFixture(id, 'openai', { contextWindow: 16384, maxOutputTokens: 1024 });
  const error = async (response: Response, status: number, code: string) => {
    expect(response.status, await response.clone().text()).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
  };
  const set = (rawModelId: string | null, usage = 'chat') =>
    requestApi(defaultsPath, 'PUT', { usage, rawModelId }, adminCookie);
  const users = [];
  for (const label of ['one', 'two']) {
    const signup = await requestApi('/api/auth/sign-up/email', 'POST', {
      email: `model-defaults-${label}@example.test`,
      password: 'synthetic-test-password-5384',
      name: `Defaults ${label}`,
    });
    expect(signup.status).toBe(200);
    const cookie = extractCookie(signup.headers.getSetCookie());
    expect(
      (
        await requestApi(
          '/api/v1/providers/onelink/credential',
          'PUT',
          {
            apiKey: 'synthetic-provider-key',
            expectedRevision: 0,
          },
          cookie,
        )
      ).status,
    ).toBe(200);
    users.push(cookie);
  }
  const [one, two] = users;
  const read = async (cookie: string) =>
    (await requestApi(models, 'GET', undefined, cookie)).json();
  const edit = (cookie: string, value: Record<string, unknown>) =>
    requestApi(models, 'PATCH', value, cookie);
  const empty = (usage: string) => ({
    usage,
    rawModelId: null,
    modelRef: null,
    displayLabel: null,
    updatedBy: null,
    updatedAt: null,
  });
  expect(await (await requestApi(adminModels, 'GET', undefined, adminCookie)).json()).toMatchObject(
    {
      platformDefaults: ['chat', 'image', 'video', 'voice', 'music'].map(empty),
    },
  );
  const body = { usage: 'chat', rawModelId: platformA };
  await error(await requestApi(defaultsPath, 'PUT', body, one), 401, 'ADMIN_UNAUTHORIZED');
  await error(
    await requestApi(defaultsPath, 'PUT', body, adminCookie, { origin: origin + '/' }),
    403,
    'ORIGIN_DENIED',
  );
  await error(
    await requestApi(defaultsPath, 'PUT', body, adminCookie, { 'content-type': 'text/plain' }),
    415,
    'JSON_REQUIRED',
  );
  const preflight = await requestApi(defaultsPath, 'OPTIONS');
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toBe('PUT, OPTIONS');
  for (const invalid of [
    { usage: 'chat' },
    { rawModelId: null },
    { ...body, extra: false },
    { ...body, usage: 'audio.tts' },
    { ...body, rawModelId: '' },
    { ...body, rawModelId: 42 },
    [],
  ])
    await error(
      await requestApi(defaultsPath, 'PUT', invalid, adminCookie),
      400,
      'ADMIN_INPUT_INVALID',
    );
  await error(await set(platformA), 404, 'MODEL_NOT_FOUND');
  expect(
    (
      await requestApi(
        adminModels,
        'POST',
        { rawModelId: platformA, displayLabel: 'Platform A' },
        adminCookie,
      )
    ).status,
  ).toBe(201);
  await error(await set(platformA), 409, 'MODEL_HIDDEN');
  await providerStore.importRoutes([
    makeChatRouteFixture(platformA, 'openai'),
    ready(platformB),
    ready(personal),
    { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId: personal },
  ]);
  expect(
    (
      await requestApi(
        adminModels,
        'PATCH',
        { rawModelId: platformA, userVisible: true },
        adminCookie,
      )
    ).status,
  ).toBe(200);
  await error(await set(platformA), 409, 'MODEL_CONTEXT_WINDOW_REQUIRED');
  for (const contextWindow of [0, 1.5, '8192']) {
    await pool.query(
      "UPDATE mio_provider_model_routes SET capability_metadata=$2::jsonb WHERE raw_model_id=$1 AND operation='chat'",
      [platformA, JSON.stringify({ contextWindow })],
    );
    await error(await set(platformA), 409, 'MODEL_CONTEXT_WINDOW_REQUIRED');
  }
  await pool.query(
    "UPDATE mio_provider_model_routes SET capability_metadata=$2::jsonb WHERE raw_model_id=$1 AND operation='chat'",
    [platformA, JSON.stringify({ contextWindow: 0, inputModalities: ['audio'] })],
  );
  await error(await set(platformA), 409, 'ADAPTER_PENDING');
  await pool.query(
    "UPDATE mio_provider_model_routes SET capability_metadata=$2::jsonb WHERE raw_model_id=$1 AND operation='chat'",
    [platformA, JSON.stringify({ contextWindow: 384_000, maxOutputTokens: 393_216 })],
  );
  await error(await set(platformA), 409, 'MODEL_CONTEXT_WINDOW_REQUIRED');
  await providerStore.importRoutes([
    makeChatRouteFixture(platformA, 'openai', { contextWindow: 16384 }),
  ]);
  const missingOutputBudget = await set(platformA);
  expect(missingOutputBudget.status).toBe(409);
  expect(await missingOutputBudget.json()).toMatchObject({
    error: {
      code: 'MODEL_MAX_OUTPUT_TOKENS_REQUIRED',
      message: 'A chat platform default requires an explicit maxOutputTokens value',
    },
  });
  await error(await set(platformA, 'image'), 409, 'ADAPTER_PENDING');
  await providerStore.importRoutes([ready(platformA)]);
  const authenticate = vi.spyOn(adminService, 'authenticate');
  const response = await set(platformA);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(authenticate).toHaveBeenCalledTimes(1);
  authenticate.mockRestore();
  const {
    platformDefaults: [configured],
  } = await response.json();
  const refA = configured.modelRef;
  expect(configured).toEqual({
    usage: 'chat',
    rawModelId: platformA,
    modelRef: expect.stringMatching(/^onelink:model:/),
    displayLabel: 'Platform A',
    updatedBy: expect.any(String),
    updatedAt: expect.any(String),
  });
  expect(
    await (
      await requestApi(adminModels + '?q=does-not-match', 'GET', undefined, adminCookie)
    ).json(),
  ).toEqual({
    summary: expect.any(Object),
    items: [],
    platformDefaults: [configured, empty('image'), empty('video'), empty('voice'), empty('music')],
  });
  const enabled = {
    usage: 'chat',
    modelRef: refA,
    source: 'platform',
    effective: true,
    unavailableReason: null,
    platformModelRef: refA,
    personalFallback: null,
  };
  const initial = await read(one!);
  const refPersonal = initial.items.find(
    (item: { modelId: string }) => item.modelId === personal,
  ).modelRef;
  expect(initial.defaults[0]).toEqual(enabled);
  expect(initial.items).toContainEqual(
    expect.objectContaining({
      modelRef: refA,
      isDefault: false,
      preferences: [],
    }),
  );
  expect((await read(two!)).defaults[0]).toEqual(enabled);
  expect(
    (await edit(two!, { modelRef: refA, expectedRevision: 1, usage: 'chat', enabled: false }))
      .status,
  ).toBe(200);
  expect((await read(two!)).defaults[0]).toEqual({
    ...enabled,
    effective: false,
    unavailableReason: 'MODEL_DISABLED',
  });
  expect(
    (
      await edit(one!, {
        modelRef: refPersonal,
        expectedRevision: 1,
        usage: 'chat',
        isDefault: true,
      })
    ).status,
  ).toBe(200);
  expect((await read(one!)).defaults[0]).toEqual({
    ...enabled,
    modelRef: refPersonal,
    source: 'user',
  });

  await providerStore.importRoutes([{ ...ready(personal), enabled: false }]);
  expect((await read(one!)).defaults[0]).toEqual({
    ...enabled,
    personalFallback: { modelRef: refPersonal, unavailableReason: 'ADAPTER_PENDING' },
  });
  await error(await set(personal), 409, 'MODEL_ROUTE_DISABLED');
  const clear = { modelRef: refPersonal, expectedRevision: 2, usage: 'chat', isDefault: false };
  await error(
    await edit(one!, { ...clear, expectedRevision: 1 }),
    409,
    'PROVIDER_REVISION_CONFLICT',
  );
  for (const extra of [
    { enabled: true },
    { name: 'mixed' },
    { description: 'mixed' },
    { isDefault: true },
  ])
    await error(await edit(one!, { ...clear, ...extra }), 409, 'ADAPTER_PENDING');
  expect(
    (
      await requestApi(
        adminModels,
        'PATCH',
        { rawModelId: personal, userVisible: false },
        adminCookie,
      )
    ).status,
  ).toBe(200);
  const hiddenFallback = {
    ...enabled,
    personalFallback: { modelRef: refPersonal, unavailableReason: 'MODEL_HIDDEN' },
  };
  expect((await read(one!)).defaults[0]).toEqual(hiddenFallback);
  expect(
    (await requestApi(adminModels, 'DELETE', { rawModelId: personal }, adminCookie)).status,
  ).toBe(200);
  expect((await read(one!)).defaults[0]).toEqual(hiddenFallback);
  const recreated = await requestApi(adminModels, 'POST', { rawModelId: personal }, adminCookie);
  expect(recreated.status, await recreated.clone().text()).toBe(201);
  const { model: replacement } = await recreated.json();
  expect(replacement).toMatchObject({ raw_model_id: personal, user_visible: false });
  expect(`onelink:model:${replacement.model_key}`).not.toBe(refPersonal);
  expect((await read(one!)).defaults[0]).toEqual(hiddenFallback);
  const removed = await edit(one!, clear);
  expect(removed.status, await removed.clone().text()).toBe(200);
  expect(await removed.json()).toMatchObject({ revision: 3 });
  expect((await read(one!)).defaults[0]).toEqual(enabled);

  const changed = await set(platformB);
  expect(changed.status).toBe(200);
  const refB = (await changed.json()).platformDefaults[0].modelRef;
  for (const cookie of [one!, two!])
    expect((await read(cookie)).defaults[0]).toEqual({
      ...enabled,
      modelRef: refB,
      platformModelRef: refB,
    });
  expect((await set(null)).status).toBe(200);
  expect((await read(two!)).defaults[0]).toEqual({
    usage: 'chat',
    modelRef: null,
    source: null,
    effective: false,
    unavailableReason: 'MODEL_DEFAULT_NOT_SET',
    platformModelRef: null,
    personalFallback: null,
  });
});

it('persists, replaces and clears all five platform defaults over administrator HTTP', async () => {
  const models = '/api/v1/admin/models';
  const targets = [
    ['chat', 'five-chat-a', 'five-chat-b'],
    ['image', 'five-image-a', 'five-image-b'],
    ['video', 'video-kling-v3', 'video-kling-v3-omni'],
    ['voice', 'five-voice-a', 'five-voice-b'],
    ['music', 'five-music-a', 'five-music-b'],
  ] as const;
  const post = (path: string, value: unknown) => requestApi(path, 'POST', value, adminCookie);
  for (const rawModelId of ['five-music-a', 'five-music-b']) {
    const created = await post(models, { rawModelId, category: 'music' });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ model: { user_visible: false } });
  }
  await providerStore.importRoutes([
    ...targets[0]
      .slice(1)
      .map((id) =>
        makeChatRouteFixture(id, 'openai', { contextWindow: 16384, maxOutputTokens: 2048 }),
      ),
    ...targets[1].slice(1).map((id) => ({
      ...findFixtureRoute('gpt-image-2', 'image.generate'),
      rawModelId: id,
    })),
    ...legacyVideoRouteEntries(targets[2].slice(1)),
    ...targets[3].slice(1).map((id) => makeAudioRouteFixture(id)),
  ]);
  const set = (usage: string, rawModelId: string | null) =>
    requestApi(`${models}/defaults`, 'PUT', { usage, rawModelId }, adminCookie);
  const databaseDefaults = async () =>
    (
      await pool.query<{ raw_model_id: string }>(
        'SELECT raw_model_id FROM mio_provider_platform_defaults ORDER BY raw_model_id COLLATE "C"',
      )
    ).rows.map(({ raw_model_id }) => raw_model_id);
  for (const index of [1, 2] as const) {
    for (const target of targets) {
      const [usage] = target;
      const response = await set(usage, target[index]);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(await response.json()).toMatchObject({
        platformDefaults: expect.arrayContaining([
          expect.objectContaining({
            usage,
            rawModelId: target[index],
            modelRef: expect.stringMatching(/^onelink:model:/),
            updatedBy: expect.any(String),
            updatedAt: expect.any(String),
          }),
        ]),
      });
    }
    const response = await requestApi(
      `${models}?q=five-matches-nothing`,
      'GET',
      undefined,
      adminCookie,
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.items).toEqual([]);
    expect(
      body.platformDefaults.map(({ usage, rawModelId }: { usage: string; rawModelId: string }) => [
        usage,
        rawModelId,
      ]),
    ).toEqual(targets.map((target) => [target[0], target[index]]));
    expect(await databaseDefaults()).toEqual(targets.map((target) => target[index]).sort());
  }
  for (const [usage, , secondId] of targets) {
    expect((await set(usage, null)).status).toBe(200);
    expect(
      (
        await pool.query(
          `SELECT before_state,after_state FROM mio_admin_audit_logs
           WHERE action='model.default.clear' AND target_id=$1
           AND before_state->>'rawModelId'=$2`,
          [usage, secondId],
        )
      ).rows,
    ).toEqual([
      { before_state: { usage, rawModelId: secondId }, after_state: { usage, rawModelId: null } },
    ]);
  }
  expect(await databaseDefaults()).toEqual([]);
  const cleared = await set('music', null);
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toEqual({
    platformDefaults: targets.map(([usage]) => ({
      usage,
      rawModelId: null,
      modelRef: null,
      displayLabel: null,
      updatedBy: null,
      updatedAt: null,
    })),
  });
});

it('matches TTS availability to eligibility and keeps a saved music preset private over HTTP', async () => {
  const models = '/api/v1/admin/models';
  const routes = '/api/v1/admin/routes';
  const userProvider = '/api/v1/providers/onelink';
  const userModels = `${userProvider}/models`;
  const tts = makeAudioRouteFixture('preset-voice-target');
  const voiceList = makeAudioRouteFixture(tts.rawModelId, 'audio.voices.list');
  const broken = makeAudioRouteFixture('preset-voice-broken');
  const listOnly = makeAudioRouteFixture('preset-voice-list-only', 'audio.voices.list');
  const music = 'preset-music-hidden';
  await providerStore.importRoutes([tts, voiceList, broken, listOnly]);
  await pool.query(
    "UPDATE mio_provider_model_routes SET param_spec='{}'::jsonb WHERE raw_model_id=$1 AND operation='audio.tts'",
    [broken.rawModelId],
  );
  const admin = (path: string, method: string, body?: unknown) =>
    requestApi(path, method, body, adminCookie);
  const set = (usage: string, rawModelId: string | null) =>
    admin(`${models}/defaults`, 'PUT', { usage, rawModelId });
  const expectError = async (request: Promise<Response>, status: number, code: string) => {
    const response = await request;
    expect(response.status, await response.clone().text()).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
  };
  expect((await admin(models, 'POST', { rawModelId: music, category: 'music' })).status).toBe(201);
  await expectError(set('music', tts.rawModelId), 409, 'MODEL_USAGE_UNSUPPORTED');
  await expectError(set('voice', listOnly.rawModelId), 409, 'ADAPTER_PENDING');
  await expectError(set('voice', broken.rawModelId), 409, 'ADAPTER_PENDING');
  expect((await admin(routes, 'POST', { route: { ...tts, enabled: false } })).status).toBe(200);
  await expectError(set('voice', tts.rawModelId), 409, 'MODEL_ROUTE_DISABLED');
  const info = await admin(`${models}?q=preset-voice-`, 'GET');
  expect(info.status).toBe(200);
  expect(await info.json()).toMatchObject({
    items: [
      {
        rawModelId: broken.rawModelId,
        audioRoutes: [{ operation: 'audio.tts', enabled: true, runtimeAvailable: false }],
      },
      {
        rawModelId: listOnly.rawModelId,
        audioRoutes: [{ operation: 'audio.voices.list', enabled: true }],
      },
      {
        rawModelId: tts.rawModelId,
        audioRoutes: [
          { operation: 'audio.tts', enabled: false, runtimeAvailable: false },
          { operation: 'audio.voices.list', enabled: true },
        ],
      },
    ],
  });
  expect((await admin(routes, 'POST', { route: tts })).status).toBe(200);
  const hide = (rawModelId: string) => admin(models, 'PATCH', { rawModelId, userVisible: false });
  const reclassify = (rawModelId: string) => admin(models, 'PATCH', { rawModelId, category: null });
  const remove = (rawModelId: string) => admin(models, 'DELETE', { rawModelId });
  expect((await hide(tts.rawModelId)).status).toBe(200);
  await expectError(set('voice', tts.rawModelId), 409, 'MODEL_HIDDEN');
  expect(
    (await admin(models, 'PATCH', { rawModelId: tts.rawModelId, userVisible: true })).status,
  ).toBe(200);
  const ready = await admin(`${models}?q=${tts.rawModelId}`, 'GET');
  expect(await ready.json()).toMatchObject({
    items: [
      {
        rawModelId: tts.rawModelId,
        policy: { userVisible: true },
        audioRoutes: [
          { operation: 'audio.tts', enabled: true, runtimeAvailable: true },
          { operation: 'audio.voices.list', enabled: true },
        ],
      },
    ],
  });
  expect((await set('voice', tts.rawModelId)).status).toBe(200);
  const musicDefault = await set('music', music);
  expect(musicDefault.status).toBe(200);
  const { platformDefaults } = await musicDefault.json();
  const privateRef = platformDefaults.find(
    (item: { usage: string }) => item.usage === 'music',
  ).modelRef;
  expect(privateRef).toMatch(/^onelink:model:/);
  upstreamModels.push({ id: music });
  const expectedIds = upstreamModels.map(({ id }) => id);
  const discovery = await requestApi(`${userProvider}/test`, 'POST', {}, userCookie).finally(() => {
    upstreamModels.pop();
  });
  expect(discovery.status).toBe(200);
  const { ids, status } = await discovery.json();
  expect(status).toBe('connected');
  expect(ids).toEqual(expectedIds);
  const provider = await requestApi(userProvider, 'GET', undefined, userCookie);
  expect(provider.status).toBe(200);
  expect((await provider.json()).discovery.ids).toEqual(ids);
  await expectError(requestApi(models, 'GET', undefined, userCookie), 401, 'ADMIN_UNAUTHORIZED');
  for (const url of [userModels, `${userModels}?category=music`]) {
    const publicMusic = await requestApi(url, 'GET', undefined, userCookie);
    expect(publicMusic.status).toBe(200);
    const response = await publicMusic.json();
    expect(response.items).not.toContainEqual(expect.objectContaining({ modelId: music }));
    expect(response.items).not.toContainEqual(expect.objectContaining({ modelRef: privateRef }));
    expect(response.provider.discovery.ids).toEqual(ids);
    if (url.includes('category=')) expect(response.items).toEqual([]);
    expect(response.defaults).toContainEqual(
      expect.objectContaining({
        usage: 'music',
        source: 'platform',
        effective: false,
        unavailableReason: 'MODEL_HIDDEN',
        modelRef: null,
        platformModelRef: null,
        personalFallback: null,
      }),
    );
  }
  await expectError(hide(tts.rawModelId), 409, 'PLATFORM_DEFAULT_IN_USE');
  await expectError(
    admin(routes, 'POST', { route: { ...tts, enabled: false } }),
    409,
    'PLATFORM_DEFAULT_IN_USE',
  );
  await expectError(
    admin(routes, 'DELETE', { rawModelId: tts.rawModelId, operation: 'audio.tts' }),
    409,
    'PLATFORM_DEFAULT_IN_USE',
  );
  expect(
    (await admin(routes, 'DELETE', { rawModelId: tts.rawModelId, operation: 'audio.voices.list' }))
      .status,
  ).toBe(200);
  await expectError(remove(tts.rawModelId), 409, 'PLATFORM_DEFAULT_IN_USE');
  await expectError(remove(music), 409, 'PLATFORM_DEFAULT_IN_USE');
  await expectError(reclassify(music), 409, 'PLATFORM_DEFAULT_IN_USE');
  expect((await hide(music)).status).toBe(200);
  const musicInfo = await admin(`${models}?q=${music}`, 'GET');
  expect(await musicInfo.json()).toMatchObject({
    items: [
      { rawModelId: music, category: 'music', policy: { userVisible: false }, audioRoutes: [] },
    ],
    platformDefaults: expect.arrayContaining([
      expect.objectContaining({ usage: 'music', rawModelId: music }),
    ]),
  });
  expect((await set('voice', null)).status).toBe(200);
  expect((await set('music', null)).status).toBe(200);
  expect((await reclassify(music)).status).toBe(200);
  expect((await remove(music)).status).toBe(200);
});

it('edits visible music presets without discovery or routes and falls back only to a selectable preset', async () => {
  const models = '/api/v1/admin/models';
  const userModels = '/api/v1/providers/onelink/models';
  const personal = 'personal-music-preset';
  const platform = 'platform-music-preset';
  const imported = 'music-imported-preset';
  const create = (rawModelId: string, userVisible: boolean) =>
    requestApi(models, 'POST', { rawModelId, category: 'music', userVisible }, adminCookie);
  const patchPolicy = (rawModelId: string, policy: Record<string, unknown>) =>
    requestApi(models, 'PATCH', { rawModelId, ...policy }, adminCookie);
  const own = await create(personal, true);
  expect(own.status, await own.clone().text()).toBe(201);
  const { model: personalModel } = (await own.json()) as {
    model: { model_key: string; user_visible: boolean };
  };
  expect(personalModel.user_visible).toBe(true);
  expect((await create(platform, false)).status).toBe(201);
  const shown = await patchPolicy(platform, { userVisible: true });
  expect(shown.status, await shown.clone().text()).toBe(200);
  const { model: platformModel } = (await shown.json()) as {
    model: { model_key: string; user_visible: boolean };
  };
  expect(platformModel.user_visible).toBe(true);
  const modelRef = 'onelink:model:' + personalModel.model_key;
  const platformModelRef = 'onelink:model:' + platformModel.model_key;
  const rejectedCategoryChange = await patchPolicy(personal, { category: 'image' });
  expect(rejectedCategoryChange.status).toBe(409);
  expect(await rejectedCategoryChange.json()).toMatchObject({
    error: { code: 'MODEL_ROUTE_REQUIRED' },
  });
  const importItems = (items: readonly Record<string, unknown>[]) =>
    requestApi(models + '/import', 'POST', { items }, adminCookie);
  const musicImport = { rawModelId: imported, userVisible: true };
  const rejectedImport = await importItems([
    musicImport,
    { rawModelId: 'chat-without-route', category: 'chat', userVisible: true },
  ]);
  expect(rejectedImport.status).toBe(409);
  expect(await rejectedImport.json()).toMatchObject({ error: { code: 'MODEL_ROUTE_REQUIRED' } });
  const importedMusic = await importItems([musicImport]);
  expect(importedMusic.status, await importedMusic.clone().text()).toBe(200);
  expect(await importedMusic.json()).toEqual({ imported: 1, updated: 0, skipped: 0 });
  expect(
    (
      await pool.query(
        'SELECT raw_model_id FROM mio_provider_model_routes WHERE raw_model_id=ANY($1)',
        [[personal, platform, imported]],
      )
    ).rows,
  ).toEqual([]);
  const unfiltered = await requestApi(userModels, 'GET', undefined, userCookie);
  expect(unfiltered.status).toBe(200);
  expect((await unfiltered.json()).items).toContainEqual(
    expect.objectContaining({ modelId: imported, category: 'music' }),
  );
  const set = (rawModelId: string | null) =>
    requestApi(models + '/defaults', 'PUT', { usage: 'music', rawModelId }, adminCookie);
  expect((await set(platform)).status).toBe(200);
  const read = async () => {
    const response = await requestApi(userModels + '?category=music', 'GET', undefined, userCookie);
    expect(response.status).toBe(200);
    const catalog = await response.json();
    return {
      ...catalog,
      preset: catalog.defaults.find((item: { usage: string }) => item.usage === 'music'),
    };
  };
  const initial = await read();
  const eligibleMusic = {
    enabled: true,
    selectable: true,
    runnable: false,
    unavailableReason: 'ADAPTER_PENDING',
  };
  expect(initial.items).toEqual(
    expect.arrayContaining(
      [
        [personal, modelRef],
        [platform, platformModelRef],
      ].map(([modelId, ref]) =>
        expect.objectContaining({
          modelId,
          modelRef: ref,
          category: 'music',
          discovered: false,
          music: eligibleMusic,
        }),
      ),
    ),
  );
  const pending = {
    usage: 'music',
    modelRef: platformModelRef,
    source: 'platform',
    effective: false,
    unavailableReason: 'ADAPTER_PENDING',
    platformModelRef,
    personalFallback: null,
  };
  expect(initial.preset).toEqual(pending);
  let revision = initial.provider.revision;
  const edit = async (ref: string | null, patch: Record<string, unknown>) => {
    const response = await requestApi(
      userModels,
      'PATCH',
      {
        modelRef: ref,
        expectedRevision: revision,
        usage: 'music',
        ...patch,
      },
      userCookie,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ revision: ++revision });
  };
  const display = { name: '自选配乐', description: '个人音乐预设' };
  await edit(modelRef, { ...display, isDefault: true });
  const saved = await read();
  expect(saved.items).toContainEqual(
    expect.objectContaining({
      modelRef,
      ...display,
      music: eligibleMusic,
      preferences: [{ usage: 'music', enabled: true, isDefault: true, effectiveDefault: false }],
    }),
  );
  expect(saved.preset).toEqual({ ...pending, modelRef, source: 'user' });
  await edit(modelRef, { enabled: false });
  const unavailablePersonal = { modelRef, unavailableReason: 'MODEL_DISABLED' };
  const fallback = await read();
  expect(fallback.preset).toEqual({ ...pending, personalFallback: unavailablePersonal });
  expect(fallback.items).toContainEqual(
    expect.objectContaining({
      modelRef,
      music: {
        ...eligibleMusic,
        enabled: false,
        selectable: false,
        unavailableReason: 'MODEL_DISABLED',
      },
    }),
  );

  await edit(platformModelRef, { enabled: false });
  const invalidPersonal = { ...pending, ...unavailablePersonal, source: 'user' };
  expect((await read()).preset).toEqual(invalidPersonal);
  await edit(platformModelRef, { enabled: true });
  expect((await read()).preset).toEqual({ ...pending, personalFallback: unavailablePersonal });

  const hidden = await patchPolicy(platform, { userVisible: false });
  expect(hidden.status).toBe(200);
  const unreadable = await read();
  expect(unreadable.preset).toEqual({ ...invalidPersonal, platformModelRef: null });
  expect(JSON.stringify(unreadable)).not.toContain(platform);
  expect(JSON.stringify(unreadable)).not.toContain(platformModelRef);
  await edit(null, { isDefault: false });
  expect((await read()).preset).toEqual({
    ...pending,
    modelRef: null,
    platformModelRef: null,
    unavailableReason: 'MODEL_HIDDEN',
  });
  expect((await set(null)).status).toBe(200);
});

it('clears historical personal defaults over HTTP for every usage with null and empty references', async () => {
  const signup = await requestApi('/api/auth/sign-up/email', 'POST', {
    email: 'historical-default@example.test',
    password: 'synthetic-test-password-5384',
    name: 'Historical default',
  });
  expect(signup.status).toBe(200);
  const cookie = extractCookie(signup.headers.getSetCookie());
  const saved = await requestApi(
    '/api/v1/providers/onelink/credential',
    'PUT',
    { apiKey: 'synthetic-provider-key', expectedRevision: 0 },
    cookie,
  );
  expect(saved.status).toBe(200);
  const provider = (await saved.json()) as { id: string; revision: number };
  const path = '/api/v1/providers/onelink/models';
  const readDefault = async (usage = 'chat') =>
    (await (await requestApi(path, 'GET', undefined, cookie)).json()).defaults.find(
      (item: { usage: string }) => item.usage === usage,
    );
  const edit = (body: Record<string, unknown>) => requestApi(path, 'PATCH', body, cookie);
  const legacyRef = 'onelink:chat:historical-missing';
  const seed = (modelRef: string | null, usage = 'chat') =>
    pool.query(
      `INSERT INTO mio_provider_model_preferences(provider_id,raw_model_id,usage,enabled,is_default,model_ref)
       VALUES($1,'historical-missing',$3,true,true,$2)
       ON CONFLICT(provider_id,raw_model_id,usage) DO UPDATE SET is_default=true,model_ref=EXCLUDED.model_ref`,
      [provider.id, modelRef, usage],
    );
  await seed(null);
  const historical = await readDefault();
  expect(historical).toMatchObject({ source: 'user', modelRef: null, effective: false });
  const clear = {
    modelRef: historical.modelRef,
    expectedRevision: provider.revision,
    usage: 'chat',
    isDefault: false,
  };
  for (const [body, status, code] of [
    [{ ...clear, enabled: true }, 400, 'BODY_INVALID'],
    [{ ...clear, name: 'mixed' }, 400, 'BODY_INVALID'],
    [{ ...clear, description: 'mixed' }, 400, 'BODY_INVALID'],
    [{ ...clear, isDefault: true }, 400, 'BODY_INVALID'],
    [{ ...clear, modelRef: undefined }, 400, 'BODY_INVALID'],
    [{ ...clear, usage: undefined }, 400, 'MODEL_USAGE_REQUIRED'],
    [{ ...clear, usage: 'unknown' }, 400, 'BODY_INVALID'],
    [{ ...clear, expectedRevision: provider.revision - 1 }, 409, 'PROVIDER_REVISION_CONFLICT'],
  ] as const) {
    const response = await edit(body);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
  }
  expect(await readDefault()).toEqual(historical);
  let revision = provider.revision;
  for (const usage of ['chat', 'image', 'video', 'voice', 'music']) {
    for (const modelRef of [null, '']) {
      await seed(null, usage);
      expect(await readDefault(usage)).toMatchObject({
        source: 'user',
        modelRef: null,
        effective: false,
      });
      const cleared = await edit({ modelRef, usage, isDefault: false, expectedRevision: revision });
      expect(cleared.status, await cleared.clone().text()).toBe(200);
      expect(await cleared.json()).toMatchObject({ revision: ++revision });
      expect(await readDefault(usage)).toMatchObject({
        source: null,
        modelRef: null,
        personalFallback: null,
      });
    }
  }

  await seed(legacyRef);
  expect(await readDefault()).toMatchObject({
    source: 'user',
    modelRef: legacyRef,
    effective: false,
  });
  const legacyCleared = await edit({
    modelRef: legacyRef,
    isDefault: false,
    expectedRevision: revision,
  });
  expect(legacyCleared.status).toBe(200);
  expect(await legacyCleared.json()).toMatchObject({ revision: revision + 1 });
  expect(await readDefault()).toMatchObject({ source: null, modelRef: null });
});

it('aggregates runtime image/conversation/compute outbox monitoring plus full-tier RabbitMQ and Redis telemetry', async () => {
  // Validate Redis & RabbitMQ config guardrails
  expect(() =>
    readRedisMonitorConfig({ MIO_ADMIN_REDIS_MONITOR_URL: 'redis://remote.example.com:6379' }),
  ).toThrow('REDIS_MONITOR_CONFIG');
  expect(() =>
    readRabbitmqMonitorConfig({ MIO_ADMIN_RABBITMQ_MONITOR_URL: 'http://remote.example.com/mio' }),
  ).toThrow('RABBITMQ_MONITOR_CONFIG');

  const unconfRedis = await probeRedisMetrics(undefined);
  expect(unconfRedis.status).toBe('unconfigured');

  const deniedMq = await probeRabbitmqMetrics(
    readRabbitmqMonitorConfig({
      MIO_ADMIN_RABBITMQ_MONITOR_URL: 'http://mio-dev-monitor:bad@127.0.0.1:15680/mio-dev',
    }),
    async () => new Response('Unauthorized', { status: 401 }),
  );
  expect(deniedMq).toMatchObject({ status: 'down', errorCode: 'RABBITMQ_AUTH_DENIED' });

  // Seed image jobs + compute job & unsent outbox row
  const jobOk = randomUUID();
  const jobUpstreamFail = randomUUID();
  const jobStorageFail = randomUUID();
  const jobRejected = randomUUID();

  await pool.query(
    `INSERT INTO mio_image_jobs (id, owner_id, request_id, input_hash, command, state, error_code, route_snapshot)
     VALUES
       ($1, 'u1', $5, 'h1', '{"model":"doubao-seedream-4.5"}'::jsonb, 'completed', NULL, '{"driver":"volcengine-ark-images"}'::jsonb),
       ($2, 'u1', $6, 'h2', '{"model":"doubao-seedream-4.5"}'::jsonb, 'failed', 'UPSTREAM_GENERATION_FAILED', '{"driver":"volcengine-ark-images"}'::jsonb),
       ($3, 'u1', $7, 'h3', '{"model":"image-vidu-q2"}'::jsonb, 'materialization_failed', 'https://cos.example.com/obj?q-sign-algorithm=sha1&secret=123', '{"driver":"vidu-images"}'::jsonb),
       ($4, 'u1', $8, 'h4', '{"model":"image-vidu-q2"}'::jsonb, 'rejected', 'IMAGE_SIZE_INVALID', '{"driver":"vidu-images"}'::jsonb)`,
    [
      jobOk,
      jobUpstreamFail,
      jobStorageFail,
      jobRejected,
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ],
  );
  await pool.query(
    `INSERT INTO mio_image_executions (job_id, phase, storage_failed)
     VALUES ($1, 'done', true)`,
    [jobStorageFail],
  );

  const jobStorageRetry = randomUUID();
  await pool.query(
    `INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,state,error_code,route_snapshot)
      VALUES($1,'u1',$2,'h5','{"model":"image-vidu-q2"}','processing',
        'IMAGE_STORAGE_UNAVAILABLE','{"driver":"vidu-images"}')`,
    [jobStorageRetry, randomUUID()],
  );
  const assetId = randomUUID();
  const computeJobId = randomUUID();
  await pool.query(
    `INSERT INTO mio_assets (id, owner_id, filename, content_type, size_bytes, raw_key, state, expires_at)
     VALUES ($1, 'u1', 'clip.mp4', 'video/mp4', 1024, 'mio/raw/test', 'ready', now() + interval '1 hour')`,
    [assetId],
  );
  await pool.query(
    `INSERT INTO mio_compute_jobs (id, owner_id, request_id, input_asset_id, input_key, input_size, input_etag, state, attempt, attempt_id, command_id)
     VALUES ($1, 'u1', $2, $3, 'mio/raw/test', 1024, '"e1"', 'queued', 1, $4, $5)`,
    [computeJobId, randomUUID(), assetId, randomUUID(), randomUUID()],
  );
  await pool.query(
    `INSERT INTO mio_compute_outbox (id, job_id, command)
     VALUES ($1, $2, '{"type":"transcode.v1"}'::jsonb)`,
    [randomUUID(), computeJobId],
  );

  const monRes = await requestApi(
    '/api/v1/admin/monitoring?window=7d',
    'GET',
    undefined,
    adminCookie,
  );
  expect(monRes.status).toBe(200);
  const mon = (await monRes.json()) as {
    images: {
      enabled: boolean;
      totals: {
        total: number;
        completed: number;
        rejected: number;
        inFlight: number;
        upstreamFailed: number;
        storageFailed: number;
      };
      recentJobs: { id: string; errorCode: string | null; storageFailed: boolean }[];
    };
    compute: {
      enabled: boolean;
      jobs: { total: number; queued: number };
      outbox: { pending: number };
    };
    rabbitmq: {
      status: string;
      rabbitmqVersion: string;
      dlqMessages: number;
      queues: { name: string; isDlq: boolean }[];
    };
    redis: {
      status: string;
      redisVersion: string;
      dbsize: number;
      clockHealthy: boolean;
      memory: { maxHuman: string; oomRisk: boolean };
    };
  };
  expect(mon.images.enabled).toBe(true);
  expect(mon.images.totals).toMatchObject({
    total: 5,
    completed: 1,
    inFlight: 1,
    rejected: 1,
    upstreamFailed: 1,
    storageFailed: 1,
  });
  const redactedJob = mon.images.recentJobs.find((j) => j.id === jobStorageFail)!;
  expect(redactedJob.errorCode).toBe('REDACTED_ERROR');
  expect(redactedJob.storageFailed).toBe(true);
  expect(mon.images.recentJobs.find(({ id }) => id === jobStorageRetry)?.storageFailed).toBe(false);

  expect(mon.compute.enabled).toBe(true);
  expect(mon.compute.jobs).toMatchObject({ total: 1, queued: 1 });
  expect(mon.compute.outbox.pending).toBe(1);

  expect(mon.rabbitmq).toMatchObject({
    status: 'up',
    rabbitmqVersion: '4.4.0',
    dlqMessages: 1,
  });
  expect(mon.rabbitmq.queues).toHaveLength(2);

  expect(mon.redis).toMatchObject({
    status: 'up',
    redisVersion: '8.2.11',
    dbsize: 18,
    clockHealthy: true,
  });
  expect(mon.redis.memory).toMatchObject({ maxHuman: '128.00M', oomRisk: false });
});

it('manages global auth settings with optimistic locking, strict validation, and masked audit logs', async () => {
  // Auth / method / query / CORS gates
  expect((await requestApi('/api/v1/admin/settings/global')).status).toBe(401);
  expect(
    (await requestApi('/api/v1/admin/settings/global', 'GET', undefined, userCookie)).status,
  ).toBe(401);
  expect(
    (await requestApi('/api/v1/admin/settings/global?extra=1', 'GET', undefined, adminCookie))
      .status,
  ).toBe(400);
  const optRes = await requestApi('/api/v1/admin/settings/global', 'OPTIONS');
  expect(optRes.status).toBe(204);
  expect(optRes.headers.get('access-control-allow-methods')).toBe('GET, PATCH, OPTIONS');
  expect((await requestApi('/api/v1/admin/settings/global', 'POST', {}, adminCookie)).status).toBe(
    405,
  );

  // Initial state before any DB row exists -> revision 0 with runtime defaults
  const initialRes = await requestApi(
    '/api/v1/admin/settings/global',
    'GET',
    undefined,
    adminCookie,
  );
  expect(initialRes.status).toBe(200);
  expect(await initialRes.json()).toEqual({
    settings: {
      auth: {
        emailPasswordEnabled: true,
        smsMode: 'live',
        smsBypassCode: null,
      },
      revision: 0,
      updatedBy: null,
      updatedAt: null,
    },
    runtime: {
      envEmailPasswordDefault: true,
      smsProviderConfigured: false,
    },
  });

  // Invalid payloads -> 400 ADMIN_INPUT_INVALID
  for (const invalidBody of [
    {
      expectedRevision: 0,
      auth: { emailPasswordEnabled: true, smsMode: 'live', smsBypassCode: null },
      extra: true,
    },
    {
      expectedRevision: 0,
      auth: { emailPasswordEnabled: true, smsMode: 'live', smsBypassCode: null, extra: 1 },
    },
    {
      expectedRevision: 0,
      auth: { emailPasswordEnabled: true, smsMode: 'live' },
    },
    {
      expectedRevision: 0,
      auth: { emailPasswordEnabled: true, smsMode: 'bypass', smsBypassCode: null },
    },
    {
      expectedRevision: 0,
      auth: { emailPasswordEnabled: true, smsMode: 'bypass', smsBypassCode: '12345' },
    },
    {
      expectedRevision: 0,
      auth: { emailPasswordEnabled: true, smsMode: 'bypass', smsBypassCode: 'abcdef' },
    },
    {
      expectedRevision: 0,
      auth: { emailPasswordEnabled: true, smsMode: 'live', smsBypassCode: '' },
    },
    {
      expectedRevision: 0,
      auth: { emailPasswordEnabled: true, smsMode: 'live', smsBypassCode: '1234567' },
    },
    {
      expectedRevision: 0,
      auth: { emailPasswordEnabled: true, smsMode: 'mock', smsBypassCode: null },
    },
    {
      expectedRevision: 0,
      auth: { emailPasswordEnabled: 'true', smsMode: 'live', smsBypassCode: null },
    },
    {
      expectedRevision: -1,
      auth: { emailPasswordEnabled: true, smsMode: 'live', smsBypassCode: null },
    },
    {
      expectedRevision: 1.5,
      auth: { emailPasswordEnabled: true, smsMode: 'live', smsBypassCode: null },
    },
    {
      expectedRevision: 2_147_483_648,
      auth: { emailPasswordEnabled: true, smsMode: 'live', smsBypassCode: null },
    },
  ]) {
    const res = await requestApi(
      '/api/v1/admin/settings/global',
      'PATCH',
      invalidBody,
      adminCookie,
    );
    expect(res.status, JSON.stringify(invalidBody)).toBe(400);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
      'ADMIN_INPUT_INVALID',
    );
  }

  // Stale revision > 0 when no row exists -> 409 SETTINGS_CONFLICT
  const conflictBeforeInsert = await requestApi(
    '/api/v1/admin/settings/global',
    'PATCH',
    {
      expectedRevision: 1,
      auth: { emailPasswordEnabled: false, smsMode: 'live', smsBypassCode: null },
    },
    adminCookie,
  );
  expect(conflictBeforeInsert.status).toBe(409);
  expect(((await conflictBeforeInsert.json()) as { error: { code: string } }).error.code).toBe(
    'SETTINGS_CONFLICT',
  );

  // First save (rev 0 -> 1) with bypass code and disabled email/password
  const save1Res = await requestApi(
    '/api/v1/admin/settings/global',
    'PATCH',
    {
      expectedRevision: 0,
      auth: { emailPasswordEnabled: false, smsMode: 'bypass', smsBypassCode: '886644' },
    },
    adminCookie,
  );
  expect(save1Res.status).toBe(200);
  const save1 = (await save1Res.json()) as {
    settings: {
      auth: { emailPasswordEnabled: boolean; smsMode: string; smsBypassCode: string | null };
      revision: number;
      updatedBy: string | null;
      updatedAt: string | null;
    };
    runtime: { envEmailPasswordDefault: boolean; smsProviderConfigured: boolean };
  };
  expect(save1.settings).toMatchObject({
    auth: { emailPasswordEnabled: false, smsMode: 'bypass', smsBypassCode: '886644' },
    revision: 1,
    updatedBy: 'miioo_admin',
  });
  expect(save1.settings.updatedAt).toBeTruthy();
  expect(adminService.getAuthPolicy()).toEqual({
    emailPasswordEnabled: false,
    smsMode: 'bypass',
    smsBypassCode: '886644',
  });

  // Stale revision 0 against existing revision 1 -> 409 SETTINGS_CONFLICT
  const conflict0 = await requestApi(
    '/api/v1/admin/settings/global',
    'PATCH',
    {
      expectedRevision: 0,
      auth: { emailPasswordEnabled: true, smsMode: 'live', smsBypassCode: null },
    },
    adminCookie,
  );
  expect(conflict0.status).toBe(409);
  expect(((await conflict0.json()) as { error: { code: string } }).error.code).toBe(
    'SETTINGS_CONFLICT',
  );

  // Second save (rev 1 -> 2) switching to disabled while retaining a new bypass code
  const save2Res = await requestApi(
    '/api/v1/admin/settings/global',
    'PATCH',
    {
      expectedRevision: 1,
      auth: { emailPasswordEnabled: true, smsMode: 'disabled', smsBypassCode: '997755' },
    },
    adminCookie,
  );
  expect(save2Res.status).toBe(200);
  const save2 = (await save2Res.json()) as typeof save1;
  expect(save2.settings).toMatchObject({
    auth: { emailPasswordEnabled: true, smsMode: 'disabled', smsBypassCode: '997755' },
    revision: 2,
    updatedBy: 'miioo_admin',
  });
  expect(adminService.getAuthPolicy()).toEqual({
    emailPasswordEnabled: true,
    smsMode: 'disabled',
    smsBypassCode: '997755',
  });

  // Stale revision 1 against revision 2 -> 409 SETTINGS_CONFLICT
  const conflict1 = await requestApi(
    '/api/v1/admin/settings/global',
    'PATCH',
    {
      expectedRevision: 1,
      auth: { emailPasswordEnabled: true, smsMode: 'live', smsBypassCode: null },
    },
    adminCookie,
  );
  expect(conflict1.status).toBe(409);
  expect(((await conflict1.json()) as { error: { code: string } }).error.code).toBe(
    'SETTINGS_CONFLICT',
  );

  // GET reads persisted DB state and syncs in-memory snapshot
  const readAfter = await requestApi(
    '/api/v1/admin/settings/global',
    'GET',
    undefined,
    adminCookie,
  );
  expect(readAfter.status).toBe(200);
  expect((await readAfter.json()) as typeof save1).toMatchObject({
    settings: {
      auth: { emailPasswordEnabled: true, smsMode: 'disabled', smsBypassCode: '997755' },
      revision: 2,
      updatedBy: 'miioo_admin',
    },
  });

  // Audit logs record settings.global.update and NEVER persist plaintext smsBypassCode
  const revRes = await requestApi(
    '/api/v1/admin/revisions?rawModelId=auth&limit=10',
    'GET',
    undefined,
    adminCookie,
  );
  expect(revRes.status).toBe(200);
  const revJson = (await revRes.json()) as {
    auditLogs: {
      action: string;
      targetId: string | null;
      summary: string | null;
      beforeState: Record<string, unknown> | null;
      afterState: Record<string, unknown> | null;
    }[];
  };
  const settingsAudits = revJson.auditLogs.filter((log) => log.action === 'settings.global.update');
  expect(settingsAudits).toHaveLength(2);
  const serializedAudits = JSON.stringify(settingsAudits);
  expect(serializedAudits).not.toContain('886644');
  expect(serializedAudits).not.toContain('997755');

  const [secondAudit, firstAudit] = settingsAudits;
  expect(firstAudit).toMatchObject({
    action: 'settings.global.update',
    targetId: 'auth',
    beforeState: null,
    afterState: {
      emailPasswordEnabled: false,
      smsMode: 'bypass',
      smsBypassCodeMasked: '88****',
      revision: 1,
    },
  });
  expect(secondAudit).toMatchObject({
    action: 'settings.global.update',
    targetId: 'auth',
    beforeState: {
      emailPasswordEnabled: false,
      smsMode: 'bypass',
      smsBypassCodeMasked: '88****',
      revision: 1,
    },
    afterState: {
      emailPasswordEnabled: true,
      smsMode: 'disabled',
      smsBypassCodeMasked: '99****',
      revision: 2,
    },
  });
});

function createPolicyRaceService(initial: AdminStoredAuthSettings | null) {
  const store = new AdminStore(
    new Pool({ connectionString: database.url }),
    null,
    false,
    null,
    { revision: 0, retentionDays: null },
    { revision: 0, quotaBytes: 5_368_709_120, warningAvailableBytes: 1_073_741_824 },
    initial,
  );
  const config = readProviderConfig({
    MIO_PROVIDERS_DATABASE_URL: database.url,
    MIO_PROVIDERS_MASTER_KEY: randomBytes(32).toString('base64'),
    MIO_PROVIDERS_MASTER_KEY_ID: 'policy-race-test',
  })!;
  return { store, service: createAdminService(store, providerService, config) };
}

const racePrincipal: AdminPrincipal = {
  admin: {
    id: '00000000-0000-4000-8000-000000000001',
    username: 'policy-race-test',
    isSuperAdmin: true,
    createdAt: '2026-11-23T00:00:00Z',
    updatedAt: '2026-11-23T00:00:00Z',
  },
  sessionId: 'policy-race-session',
  tokenDigest: 'policy-race-token-digest',
};
const raceEnabledSettings: AdminStoredAuthSettings = {
  auth: { emailPasswordEnabled: true, smsMode: 'live', smsBypassCode: null },
  revision: 1,
  updatedBy: racePrincipal.admin.username,
  updatedAt: '2026-11-23T00:00:00Z',
};
const raceDisabledSettings: AdminStoredAuthSettings = {
  ...raceEnabledSettings,
  auth: { emailPasswordEnabled: false, smsMode: 'disabled', smsBypassCode: null },
  revision: 2,
};

it.each([null, raceEnabledSettings])(
  'keeps the newest auth policy when a captured settings read completes after a PATCH (%j)',
  async (initial) => {
    const { store, service } = createPolicyRaceService(initial);
    const read = Promise.withResolvers<AdminStoredAuthSettings | null>();
    vi.spyOn(store, 'readGlobalAuthSettings').mockReturnValueOnce(read.promise);
    const saved = { ...raceDisabledSettings, revision: (initial?.revision ?? 0) + 1 };
    vi.spyOn(store, 'updateGlobalAuthSettings').mockResolvedValueOnce(saved);
    try {
      const pendingRead = service.getGlobalSettings();
      await service.updateGlobalSettings(racePrincipal, {
        expectedRevision: initial?.revision ?? 0,
        auth: saved.auth,
      });
      expect(service.getAuthPolicy()).toEqual(saved.auth);
      read.resolve(initial);
      expect((await pendingRead).settings.revision).toBe(initial?.revision ?? 0);
      expect(service.getAuthPolicy()).toEqual(saved.auth);
    } finally {
      read.resolve(initial);
      await service.close();
    }
  },
);

it('keeps the newest committed auth policy when PATCH responses complete out of order', async () => {
  const { store, service } = createPolicyRaceService(null);
  const first = Promise.withResolvers<AdminStoredAuthSettings>();
  vi.spyOn(store, 'updateGlobalAuthSettings')
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(raceDisabledSettings);
  try {
    const pendingFirst = service.updateGlobalSettings(racePrincipal, {
      expectedRevision: 0,
      auth: raceEnabledSettings.auth,
    });
    await service.updateGlobalSettings(racePrincipal, {
      expectedRevision: 1,
      auth: raceDisabledSettings.auth,
    });
    expect(service.getAuthPolicy()).toEqual(raceDisabledSettings.auth);
    first.resolve(raceEnabledSettings);
    expect((await pendingFirst).settings.revision).toBe(1);
    expect(service.getAuthPolicy()).toEqual(raceDisabledSettings.auth);
  } finally {
    first.resolve(raceEnabledSettings);
    await service.close();
  }
});

it('manages voice operation templates and route revisions through the admin endpoints', async () => {
  const modelId = `speech-admin-${randomUUID()}`;
  const tts = makeAudioRouteFixture(modelId);
  const routes = [
    tts,
    makeAudioRouteFixture(modelId, 'audio.voices.list'),
    makeAudioRouteFixture(modelId, 'audio.clone'),
  ];
  const requestRoute = (body: unknown) =>
    requestApi('/api/v1/admin/routes', 'POST', body, adminCookie);
  const published = await requestRoute({ routes });
  expect(published.status).toBe(200);
  const { revisions } = (await published.json()) as {
    revisions: { id: string; operation: string }[];
  };
  expect(revisions.map((revision) => revision.operation)).toEqual(
    routes.map((route) => route.operation),
  );
  const info = () =>
    requestApi(`/api/v1/admin/models?category=voice&q=${modelId}`, 'GET', undefined, adminCookie);
  const rows = ((await (await info()).json()) as { items: { audioRoutes: unknown[] }[] }).items;
  expect(rows).toHaveLength(1);
  expect(rows[0]!.audioRoutes).toEqual(
    expect.arrayContaining(
      routes.map((route) =>
        expect.objectContaining({
          operation: route.operation,
          enabled: true,
          declarationVersion: 1,
          verifiedUserCount: 0,
        }),
      ),
    ),
  );
  const disabled = await requestRoute({ route: { ...tts, enabled: false } });
  expect(await disabled.json()).toMatchObject({
    revisions: [{ action: 'disable', declarationVersion: 2 }],
  });
  const rollback = await requestApi(
    '/api/v1/admin/routes/rollback',
    'POST',
    { revisionId: revisions[0]!.id },
    adminCookie,
  );
  expect(rollback.status).toBe(200);
  expect(await rollback.json()).toMatchObject({ operation: 'audio.tts', declarationVersion: 3 });
  const deleted = await requestApi(
    '/api/v1/admin/routes',
    'DELETE',
    { rawModelId: modelId, operation: 'audio.clone' },
    adminCookie,
  );
  expect(deleted.status).toBe(200);
  const routeHistory = await requestApi(
    `/api/v1/admin/revisions?rawModelId=${modelId}`,
    'GET',
    undefined,
    adminCookie,
  );
  expect(await routeHistory.json()).toMatchObject({
    routeRevisions: expect.arrayContaining([
      expect.objectContaining({ operation: 'audio.tts', action: 'rollback' }),
      expect.objectContaining({ operation: 'audio.clone', action: 'delete' }),
    ]),
  });
  const routeTemplate: Record<string, unknown> = { ...tts };
  delete routeTemplate.rawModelId;
  const template = await requestApi(
    '/api/v1/admin/templates',
    'POST',
    {
      templateKey: 'voice-tts-fixture',
      label: 'Speech fixture',
      routeTemplate,
    },
    adminCookie,
  );
  expect(template.status).toBe(201);
  expect(await template.json()).toMatchObject({
    template: { operation: 'audio.tts', driver: 'minimax-tts' },
  });
});

it('delegates /api/v1/admin/compute/* through createAdminHandler with and without compute handler', async () => {
  // 1. Default admin server (no computeHandler configured): 401 before 503, OPTIONS allowed
  const unconfiguredPreflight = await requestApi('/api/v1/admin/compute/summary', 'OPTIONS');
  expect(unconfiguredPreflight.status).toBe(204);
  expect(unconfiguredPreflight.headers.get('access-control-allow-origin')).toBe(origin);

  for (const probePath of [
    '/api/v1/admin/compute',
    '/api/v1/admin/compute/unknown',
    '/api/v1/admin/compute/summary',
  ]) {
    const unconfiguredAnon = await requestApi(probePath, 'GET');
    expect(unconfiguredAnon.status).toBe(401);
    expect(await unconfiguredAnon.json()).toMatchObject({ error: { code: 'ADMIN_UNAUTHORIZED' } });

    const unconfiguredUser = await requestApi(probePath, 'GET', undefined, userCookie);
    expect(unconfiguredUser.status).toBe(401);
    expect(await unconfiguredUser.json()).toMatchObject({ error: { code: 'ADMIN_UNAUTHORIZED' } });
  }

  const unconfiguredAdmin = await requestApi(
    '/api/v1/admin/compute/summary',
    'GET',
    undefined,
    adminCookie,
  );
  expect(unconfiguredAdmin.status).toBe(503);
  expect(await unconfiguredAdmin.json()).toMatchObject({
    error: { code: 'COMPUTE_OPS_UNAVAILABLE' },
  });

  // Unauthenticated PUT without Origin -> 401; authenticated PUT without Origin -> 403
  const unconfiguredAnonPut = await fetch(
    `${origin}/api/v1/admin/compute/workers/worker-a/limits`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 0, total: 2, encode: 1, probe: 1 }),
    },
  );
  expect(unconfiguredAnonPut.status).toBe(401);
  expect(await unconfiguredAnonPut.json()).toMatchObject({ error: { code: 'ADMIN_UNAUTHORIZED' } });

  const unconfiguredAuthedPutNoOrigin = await fetch(
    `${origin}/api/v1/admin/compute/workers/worker-a/limits`,
    {
      method: 'PUT',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 0, total: 2, encode: 1, probe: 1 }),
    },
  );
  expect(unconfiguredAuthedPutNoOrigin.status).toBe(403);
  expect(await unconfiguredAuthedPutNoOrigin.json()).toMatchObject({
    error: { code: 'ORIGIN_REQUIRED' },
  });

  // Legacy routes are completely absent
  expect((await requestApi('/ops/compute/', 'GET', undefined, adminCookie)).status).toBe(404);
  expect(
    (await requestApi('/api/v1/ops/compute/summary', 'GET', undefined, adminCookie)).status,
  ).toBe(404);

  // 2. Delegated admin server with computeHandler wired like src/plugin.ts
  const crossPortOrigin = 'http://localhost:4330';
  const summaryPayload = {
    now: new Date('2026-11-25T00:00:00.000Z'),
    instances: { online: 1, stale: 0, offline: 0, unseen: 0 },
    aggregate: {
      usage: { total: 1, encode: 1, probe: 0 },
      applied: { total: 2, encode: 1, probe: 1 },
      hard: { total: 2, encode: 1, probe: 1 },
      waiting: { total: 0, encode: 0, probe: 0 },
      heldResources: 0,
    },
    outbox: { transcode: 0, media: 0, total: 0 },
    broker: { ready: null, unacknowledged: null },
    peaks: [],
  };
  const requestLimits = vi.fn(
    async (
      _target: string,
      _actor: string,
      revision: number,
      limits: { total: number; encode: number; probe: number },
    ) => ({
      commandId: 'delegated-command',
      revision: revision + 1,
      limits,
      requestedAt: new Date(),
      status: 'pending',
    }),
  );
  const wake = vi.fn();
  const unusedRead = async (): Promise<never> => {
    throw new Error('Unexpected read');
  };
  const allowedOrigins = [origin, crossPortOrigin];
  const computeHandler = createComputeOpsHandler(
    {
      summary: async () => summaryPayload,
      workers: unusedRead,
      worker: unusedRead,
      executions: unusedRead,
      execution: unusedRead,
      history: unusedRead,
      limits: unusedRead,
    },
    { request: requestLimits },
    async (headers) => {
      const principal = await adminService.authenticate(
        readAdminSessionCookie(headers.get('cookie')),
      );
      return principal
        ? {
            id: principal.admin.id,
            username: principal.admin.username,
            sessionId: principal.sessionId,
          }
        : null;
    },
    allowedOrigins,
    wake,
  );
  const delegatedHandler = createAdminHandler(adminService, allowedOrigins, computeHandler);
  const delegatedServer = createServer((req, res) => {
    void delegatedHandler(req, res);
  });
  delegatedServer.listen(0, '127.0.0.1');
  await once(delegatedServer, 'listening');
  try {
    const address = delegatedServer.address();
    if (!address || typeof address === 'string') throw new Error('Missing port');
    const base = `http://127.0.0.1:${address.port}`;

    for (const probePath of [
      '/api/v1/admin/compute',
      '/api/v1/admin/compute/unknown',
      '/api/v1/admin/compute/summary',
    ]) {
      const anonProbe = await fetch(`${base}${probePath}`, {
        headers: { origin: crossPortOrigin },
      });
      expect(anonProbe.status).toBe(401);
      expect(await anonProbe.json()).toMatchObject({ error: { code: 'ADMIN_UNAUTHORIZED' } });

      const userProbe = await fetch(`${base}${probePath}`, {
        headers: { origin: crossPortOrigin, cookie: userCookie },
      });
      expect(userProbe.status).toBe(401);
      expect(await userProbe.json()).toMatchObject({ error: { code: 'ADMIN_UNAUTHORIZED' } });
    }

    const authedUnknown = await fetch(`${base}/api/v1/admin/compute/unknown`, {
      headers: { origin: crossPortOrigin, cookie: adminCookie },
    });
    expect(authedUnknown.status).toBe(404);
    expect(await authedUnknown.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });

    const okSummary = await fetch(`${base}/api/v1/admin/compute/summary`, {
      headers: { origin: crossPortOrigin, cookie: adminCookie },
    });
    expect(okSummary.status).toBe(200);
    expect(okSummary.headers.get('access-control-allow-origin')).toBe(crossPortOrigin);
    expect(await okSummary.json()).toEqual({
      ...summaryPayload,
      now: summaryPayload.now.toISOString(),
    });

    const putRes = await fetch(`${base}/api/v1/admin/compute/workers/worker-a/limits`, {
      method: 'PUT',
      headers: {
        origin: crossPortOrigin,
        cookie: adminCookie,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ expectedRevision: 0, total: 2, encode: 1, probe: 1 }),
    });
    expect(putRes.status).toBe(202);
    expect(requestLimits).toHaveBeenCalledWith('worker-a', 'miioo_admin', 0, {
      total: 2,
      encode: 1,
      probe: 1,
    });
    expect(wake).toHaveBeenCalledOnce();

    const meRes = await fetch(`${base}/api/v1/admin/auth/me`, {
      headers: { origin: crossPortOrigin, cookie: adminCookie },
    });
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toMatchObject({ admin: { username: 'miioo_admin' } });
  } finally {
    delegatedServer.close();
  }
});

it('upgrades only old default image polling budgets and preserves verified route identity on replay', async () => {
  const database = await authDatabase();
  const setup = new Pool({ connectionString: database.url });
  const config = {
    databaseURL: database.url,
    masterKey: randomBytes(32),
    masterKeyId: 'image-budget-fixture',
  };
  let service: ReturnType<typeof createProviderService> | undefined;
  try {
    await setup.query(providerSchemaSQL);
    await setup.query(adminSchemaSQL);
    const defaults = ['kling-standard', 'kling-omni', 'vidu-async'];
    const templates = () =>
      setup.query(
        `SELECT template_key,route_template#>'{paramSpec,async,maxQueries}' AS queries,
        route_template#>'{paramSpec,async,maxAgeSeconds}' AS age
        FROM mio_admin_route_templates WHERE template_key=ANY($1::text[]) ORDER BY template_key`,
        [[...defaults, 'kling-image']],
      );
    expect((await templates()).rows.map(({ queries, age }) => [queries, age])).toEqual([
      [120, 600],
      [120, 600],
      [120, 600],
    ]);
    await setup.query(
      `UPDATE mio_admin_route_templates SET
        route_template=jsonb_set(route_template,'{paramSpec,async,maxQueries}',
          CASE WHEN template_key='vidu-async' THEN '21'::jsonb ELSE '8'::jsonb END)
        WHERE template_key=ANY($1::text[])`,
      [defaults],
    );
    await setup.query(
      `INSERT INTO mio_admin_route_templates(id,template_key,label,operation,vendor,driver,route_template)
        SELECT gen_random_uuid(),'kling-image',label,operation,vendor,driver,
          jsonb_set(route_template,'{paramSpec,async,maxQueries}','"8"')
        FROM mio_admin_route_templates WHERE template_key='kling-standard'`,
    );
    await setup.query(
      "DELETE FROM mio_admin_seed_history WHERE seed_key='image_async_query_budget_v1'",
    );

    const store = await createProviderStore(config);
    const kling = findFixtureRoute('image-kling-v3', 'image.generate');
    const vidu = findFixtureRoute('image-vidu-q2', 'image.generate');
    const models = [
      [kling, 'fixture-kling-old', 8],
      [vidu, 'fixture-vidu-old', 8],
      [kling, 'fixture-kling-custom', 41],
      [kling, 'fixture-kling-invalid', 41],
    ] as const;
    service = createProviderService(store, config, async () =>
      Response.json({ data: models.map(([, id]) => ({ id, object: 'model' })) }),
    );
    await store.importRoutes(
      models.map(([fixture, rawModelId, maxQueries]) => ({
        ...fixture,
        rawModelId,
        paramSpec: {
          ...fixture.paramSpec,
          async: { operations: ['generate'], maxQueries, maxAgeSeconds: 600 },
        },
      })),
    );
    await setup.query(
      `UPDATE mio_provider_model_routes SET capability_metadata='{}',
        param_spec=jsonb_set(param_spec,'{async,maxQueries}','"8"')
        WHERE raw_model_id='fixture-vidu-old'`,
    );
    await setup.query(
      `UPDATE mio_provider_model_routes
        SET param_spec=jsonb_set(param_spec,'{async,maxQueries}','"custom"')
        WHERE raw_model_id='fixture-kling-invalid'`,
    );
    const actor = { userId: randomUUID(), sessionId: 'image-budget' };
    await service.save(actor, 0, 'offline-fixture-key');
    await service.discover(actor);
    const discovered = (await service.catalog(actor)).items.find(
      ({ modelId }) => modelId === 'fixture-kling-old',
    )!;
    const snapshot = await service.snapshotImage(actor, discovered.modelRef);
    await service.recordVerification(
      actor,
      { ...snapshot, operation: 'image.generate' },
      'offline fixture',
    );
    const verified = () => setup.query('SELECT * FROM mio_provider_model_verifications');
    const before = (await verified()).rows;
    expect(before).toHaveLength(1);
    expect(before[0].verification_status).toBe('verified');

    await setup.query(adminSchemaSQL);
    const routes = () =>
      setup.query(
        `SELECT raw_model_id,param_spec->'async' AS spec,capability_metadata#>'{image,async}' AS copy,
        declaration_version,updated_at FROM mio_provider_model_routes ORDER BY raw_model_id`,
      );
    const after = (await routes()).rows;
    expect(
      after.map(({ raw_model_id, spec, copy, declaration_version }) => ({
        raw_model_id,
        queries: spec.maxQueries,
        age: spec.maxAgeSeconds,
        copiedQueries: copy?.maxQueries,
        declaration_version,
      })),
    ).toEqual([
      {
        raw_model_id: 'fixture-kling-custom',
        queries: 41,
        age: 600,
        copiedQueries: 41,
        declaration_version: 1,
      },
      {
        raw_model_id: 'fixture-kling-invalid',
        queries: 'custom',
        age: 600,
        copiedQueries: 41,
        declaration_version: 1,
      },
      {
        raw_model_id: 'fixture-kling-old',
        queries: 120,
        age: 600,
        copiedQueries: 120,
        declaration_version: 1,
      },
      {
        raw_model_id: 'fixture-vidu-old',
        queries: 120,
        age: 600,
        copiedQueries: undefined,
        declaration_version: 1,
      },
    ]);
    const expected = (await templates()).rows;
    expect(expected.map(({ template_key, queries, age }) => [template_key, queries, age])).toEqual([
      ['kling-image', 120, 600],
      ['kling-omni', 120, 600],
      ['kling-standard', 120, 600],
      ['vidu-async', 21, 600],
    ]);
    expect((await verified()).rows).toEqual(before);
    expect(
      (await service.snapshotImage(actor, discovered.modelRef)).route.paramSpec.async?.maxQueries,
    ).toBe(120);
    await setup.query(adminSchemaSQL);
    expect((await routes()).rows).toEqual(after);
    expect((await templates()).rows).toEqual(expected);
    expect((await verified()).rows).toEqual(before);
    expect(
      (
        await setup.query(
          "SELECT seed_key FROM mio_admin_seed_history WHERE seed_key='image_async_query_budget_v1'",
        )
      ).rowCount,
    ).toBe(1);
  } finally {
    await service?.close();
    await setup.end();
    await database.close();
  }
});
