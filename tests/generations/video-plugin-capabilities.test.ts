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
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import type { VideoCapabilitiesView } from '../../src/generations/video/contracts.ts';
import * as MaterialsUpstream from '../../src/integrations/onelink/materials.ts';
import { materialSchemaSQL } from '../../src/materials/schema.ts';
import * as Mio from '../../src/plugin.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import * as Providers from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { authDatabase } from '../support/auth-database.ts';
import { kernelRuntime, ScriptedModel } from '../support/kernel-runtime.ts';
import { withLocalTestBroker } from '../support/local-broker-fixture.ts';

it('advertises certified images only when the full plugin mounts materials and the mode supports them', async () => {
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
        materialSchemaSQL,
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

      const modes = async (materials: boolean) => {
        vi.stubEnv('MIO_MATERIALS_ENABLED', materials ? 'true' : undefined);
        const plugin = await ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
        try {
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
          return Object.fromEntries(
            view.modes.map(({ mode, parameters }) => [mode, parameters?.certifiedImages]),
          );
        } finally {
          await plugin.dispose();
        }
      };
      const withoutMaterials = await modes(false);
      const withMaterials = await modes(true);
      expect(Object.keys(withoutMaterials)).toEqual(Object.keys(withMaterials));
      expect(Object.values(withoutMaterials)).toEqual(
        Object.keys(withoutMaterials).map(() => false),
      );
      expect(withMaterials).toMatchObject({ full: true, text_to_video: false });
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
