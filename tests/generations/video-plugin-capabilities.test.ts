import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import * as Auth from '../../src/auth/service.ts';
import type { Authentication } from '../../src/auth/service.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { dramaSchemaSQL } from '../../src/drama/schema.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import type { VideoCapabilitiesView } from '../../src/generations/video/contracts.ts';
import * as MaterialsUpstream from '../../src/integrations/onelink/materials.ts';
import { materialSchemaSQL } from '../../src/materials/schema.ts';
import * as Mio from '../../src/plugin.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import { writeCustomProviderPolicy } from '../../src/custom-providers/storage/policy.ts';
import * as Providers from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { authDatabase } from '../support/auth-database.ts';
import { kernelRuntime, ScriptedModel } from '../support/kernel-runtime.ts';
import { withLocalTestBroker } from '../support/local-broker-fixture.ts';

async function checkCustomRuntime(
  ctx: Awaited<ReturnType<typeof kernelRuntime>>,
  pool: Pool,
  origin: string,
) {
  const policy = (expectedRevision: number, allowLoopback: boolean) =>
    writeCustomProviderPolicy(pool, {
      expectedRevision,
      enabled: true,
      allowLoopback,
      updatedBy: 'fixture',
    });
  await policy(0, true);
  const request = async (path: string, body?: unknown) => {
    const response = await fetch(origin + '/api/v1/' + path, {
      headers: { origin, cookie: 'session=fixture', 'content-type': 'application/json' },
      ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
    });
    expect(response.status, await response.clone().text()).toBe(body ? 201 : 200);
    return response.json();
  };
  vi.stubEnv('MIO_COMPUTE_ENABLED', undefined);
  const plugin = await ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  try {
    const card = await request('providers/custom', {
      displayName: 'Local relay',
      baseUrl: 'http://127.0.0.1:9/v1',
      authMode: 'bearer',
      defaultProtocol: 'openai-chat',
      apiKey: 'fixture-key',
    });
    const models = 'providers/custom/' + card.id + '/models';
    const { model: chat } = await request(models, {
      usage: 'chat',
      rawModelId: 'text',
      isDefault: true,
    });
    const { model: video } = await request(models, {
      usage: 'video',
      rawModelId: 'movie',
      operation: 'video.generate',
      driver: 'vidu-videos',
      submitPath: '/text2video',
      isDefault: true,
    });
    const { model: voice } = await request(models, {
      usage: 'voice',
      rawModelId: 'speech',
      operation: 'audio.tts',
      driver: 'minimax-tts',
      isDefault: true,
    });
    for (const [revision, allowed] of [
      [1, false],
      [2, true],
    ] as const) {
      await policy(revision, allowed);
      const catalog = await request('providers/models?category=chat');
      expect(catalog.items).toMatchObject(allowed ? [{ modelRef: chat.modelRef }] : []);
      expect(catalog.defaults).toContainEqual(
        expect.objectContaining({
          usage: 'chat',
          effective: allowed,
          modelRef: allowed ? chat.modelRef : null,
        }),
      );
    }
    const check = async (enabled: boolean) => {
      const catalog = await request('providers/models?category=video');
      if (enabled)
        expect(catalog.items).toContainEqual(
          expect.objectContaining({
            modelRef: video.modelRef,
            video: expect.objectContaining({ runnable: true }),
          }),
        );
      else expect(catalog.items).toEqual([]);
      expect(catalog.defaults).toContainEqual(
        expect.objectContaining({
          usage: 'video',
          effective: enabled,
          modelRef: enabled ? video.modelRef : null,
        }),
      );
      const capabilities = await request(
        'generations/videos/capabilities?modelRef=' + encodeURIComponent(video.modelRef),
      );
      expect(capabilities).toMatchObject({
        available: enabled,
        unavailableReason: enabled ? null : 'ADAPTER_PENDING',
      });
      if (!enabled) expect(capabilities.modes).toEqual([]);
      const manual = await request('providers/custom/voices', {
        modelRef: voice.modelRef,
        upstreamId: 'voice',
        name: 'Voice',
      });
      expect(manual).toMatchObject({ available: true, generationAvailable: enabled });
      expect(await request('audio/voices/' + manual.voiceRef)).toEqual(manual);
    };
    await check(false);
    return check;
  } finally {
    await plugin.dispose();
    vi.stubEnv('MIO_COMPUTE_ENABLED', 'true');
  }
}

it('mounts generation paths, gates material capabilities and enforces the drama portrait type through the plugin', async () => {
  await withLocalTestBroker(async (broker) => {
    const database = await authDatabase();
    const pool = new Pool({ connectionString: database.url });
    const directory = await mkdtemp(join(tmpdir(), 'mio-video-capabilities-'));
    const ctx = await kernelRuntime(directory, new ScriptedModel([]));
    const actor = { userId: randomUUID(), sessionId: 'video-capabilities' };
    const modelId = 'doubao-seedance-2-0-fast';
    const config = {
      databaseURL: database.url,
      masterKey: randomBytes(32),
      masterKeyId: 'video-capabilities',
    };
    try {
      for (const sql of [
        assetSchemaSQL,
        computeSchemaSQL,
        generationSchemaSQL,
        providerSchemaSQL,
        customProviderSchemaSQL,
        materialSchemaSQL,
        dramaSchemaSQL,
      ])
        await pool.query(sql);
      const routes = await createProviderStore(config);
      const createProviderService = Providers.createProviderService;
      const provider = createProviderService(
        routes,
        config,
        async () => Response.json({ data: [{ id: modelId }] }),
        true,
      );
      let modelRef: string;
      try {
        await routes.importRoutes(legacyVideoRouteEntries([modelId]));
        await provider.save(actor, 0, 'synthetic-video-capabilities-key');
        await provider.discover(actor);
        modelRef = (await provider.catalog(actor, 'video')).items[0]!.modelRef;
      } finally {
        await provider.close();
      }

      const groupId = randomUUID();
      const imageId = randomUUID();
      const videoId = randomUUID();
      await pool.query(
        `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,upstream_scope,
          upstream_group_id,group_type,name,auth_status,state)
          VALUES($1,$2,'onelink',$3,'onelink-volc-ark','group-20261130000000-Plgin','aigc','group','not_applicable','ready')`,
        [groupId, actor.userId, randomUUID()],
      );
      for (const [id, type] of [
        [imageId, 'image'],
        [videoId, 'video'],
      ])
        await pool.query(
          `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,asset_type,
            name,state,registration_credential_version)
            VALUES($1,$2,'onelink',$3,$4,$4,'active',1)`,
          [id, actor.userId, groupId, type],
        );

      const outbound = vi
        .fn<typeof fetch>()
        .mockRejectedValue(new Error('unexpected upstream request'));
      vi.spyOn(Providers, 'createProviderService').mockImplementation(
        (store, config, _transport, videoEnabled) =>
          createProviderService(store, config, outbound, videoEnabled),
      );
      const createMaterialUpstream = MaterialsUpstream.createMaterialUpstream;
      vi.spyOn(MaterialsUpstream, 'createMaterialUpstream').mockImplementation(() =>
        createMaterialUpstream(outbound),
      );
      vi.spyOn(Auth, 'createAuthentication').mockResolvedValue({
        setDeletionDomains: () => {},
        identity: async (headers: Headers) =>
          headers.get('cookie') === 'session=fixture' ? actor : null,
        close: async () => {},
      } as unknown as Authentication);

      await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
      const origin = ctx.webServer.getOrigin();
      for (const [key, value] of Object.entries({
        MIO_API_TOKEN: randomBytes(32).toString('hex'),
        MIO_AUTH_DATABASE_URL: database.url,
        MIO_AUTH_BASE_URL: origin,
        MIO_AUTH_SECRET: randomBytes(40).toString('hex'),
        MIO_AUTH_RATE_LIMIT_BACKEND: 'database',
        MIO_ASSETS_DATABASE_URL: database.url,
        MIO_COS_BUCKET: 'mio-fixture-1234567890',
        MIO_COS_REGION: 'ap-shanghai',
        MIO_COS_SECRET_ID: 'fixture',
        MIO_COS_SECRET_KEY: 'fixture',
        MIO_COMPUTE_ENABLED: 'true',
        RABBITMQ_URL: broker.appBrokerUrl,
        MIO_COMPUTE_BROKER_USER: broker.userA,
        MIO_COMPUTE_EXPECTED_RESULT_USER: broker.userB,
        MIO_PROVIDERS_DATABASE_URL: config.databaseURL,
        MIO_PROVIDERS_MASTER_KEY: config.masterKey.toString('base64'),
        MIO_PROVIDERS_MASTER_KEY_ID: config.masterKeyId,
        MIO_GENERATIONS_ENABLED: 'true',
        MIO_VIDEO_GENERATIONS_ENABLED: 'true',
        MIO_GENERATIONS_DATA_DIR: directory,
      }))
        vi.stubEnv(key, value);

      const checkCustom = await checkCustomRuntime(ctx, pool, origin);
      const modes = async (materials: boolean) => {
        vi.stubEnv('MIO_MATERIALS_ENABLED', materials ? 'true' : undefined);
        const plugin = await ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
        try {
          if (!materials) await checkCustom(true);
          const response = await fetch(
            `${origin}/api/v1/compute/video-capabilities/${encodeURIComponent(modelRef)}`,
            {
              headers: { cookie: 'session=fixture' },
            },
          );
          expect(response.status).toBe(200);
          const view: VideoCapabilitiesView = await response.json();
          expect(view).toMatchObject({ modelRef, available: true });
          expect(view.modes).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ mode: 'full' }),
              expect.objectContaining({ mode: 'text_to_video' }),
            ]),
          );
          const capabilityPath = `${origin}/api/v1/generations/videos/capabilities`;
          const headers = { cookie: 'session=fixture' };
          const alias = await fetch(capabilityPath + '?modelRef=' + encodeURIComponent(modelRef), {
            headers,
          });
          expect(alias.status).toBe(200);
          expect(await alias.json()).toEqual(view);
          expect((await fetch(capabilityPath, { headers })).status).toBe(400);
          expect((await fetch(capabilityPath + '?modelRef=a&modelRef=b', { headers })).status).toBe(
            400,
          );
          const post = (path: string, body: unknown) =>
            fetch(origin + path, {
              method: 'POST',
              headers: { ...headers, origin, 'content-type': 'application/json' },
              body: JSON.stringify(body),
            });
          if (materials) {
            const rejected = await post('/api/v1/generations/videos', {
              requestId: randomUUID(),
              modelRef,
              expectedCapabilitiesVersion: view.capabilitiesVersion,
              parameters: {
                mode: 'full',
                prompt: 'fixture',
                references: [{ materialId: randomUUID() }],
              },
            });
            expect(rejected.status, await rejected.clone().text()).toBe(404);
            expect(await rejected.json()).toMatchObject({ error: { code: 'MATERIAL_NOT_FOUND' } });
            const project = await post('/api/v1/drama-projects', {
              requestId: randomUUID(),
              name: 'fixture',
              aspectRatio: '16:9',
              creationMode: 'dialogue',
              visualStyle: '水墨',
            });
            expect(project.status, await project.clone().text()).toBe(201);
            const subjectPath = '/api/v1/drama-projects/' + (await project.json()).id + '/subjects';
            const subject = (materialId: string) =>
              post(subjectPath, {
                requestId: randomUUID(),
                kind: 'character',
                name: 'portrait',
                materialId,
              });
            const denied = await subject(videoId);
            expect(denied.status).toBe(409);
            expect(await denied.json()).toMatchObject({ error: { code: 'MATERIAL_NOT_ACTIVE' } });
            const allowed = await subject(imageId);
            expect(allowed.status).toBe(201);
            expect(await allowed.json()).toMatchObject({ materialId: imageId });
          }
          return Object.fromEntries(
            view.modes.map(({ mode, parameters }) => [
              mode,
              {
                certifiedImages: parameters?.certifiedImages,
                certifiedVideos: parameters?.certifiedVideos,
              },
            ]),
          );
        } finally {
          await plugin.dispose();
        }
      };
      const withoutMaterials = await modes(false);
      const withMaterials = await modes(true);
      expect(Object.keys(withoutMaterials)).toEqual(Object.keys(withMaterials));
      expect(Object.values(withoutMaterials)).toEqual(
        Object.keys(withoutMaterials).map(() => ({
          certifiedImages: false,
          certifiedVideos: false,
        })),
      );
      expect(withMaterials).toMatchObject({
        full: { certifiedImages: true, certifiedVideos: true },
        text_to_video: { certifiedImages: false, certifiedVideos: false },
      });
      expect(outbound).not.toHaveBeenCalled();
    } finally {
      await ctx.fiber.dispose();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await pool.end();
      await database.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}, 60_000);
