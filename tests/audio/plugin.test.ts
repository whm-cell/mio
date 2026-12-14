import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import { Pool } from 'pg';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import * as Mio from '../../src/plugin.ts';
import * as Auth from '../../src/auth/service.ts';
import type { Authentication } from '../../src/auth/service.ts';
import * as Cos from '../../src/integrations/cos.ts';
import { ComputeBroker } from '../../src/integrations/rabbitmq.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import * as ProviderBridge from '../../src/custom-providers/bridge/index.ts';
import { CustomProviderStore } from '../../src/custom-providers/storage/index.ts';
import { writeCustomProviderPolicy } from '../../src/custom-providers/storage/policy.ts';
import { listenLoopback } from '../support/http-server.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import { authDatabase } from '../support/auth-database.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([false, true])(
  'reports the real capabilities of mounted audio HTTP routes (jobs=%s)',
  async (jobs) => {
    const database = await authDatabase();
    const pool = new Pool({ connectionString: database.url });
    const ctx = new Context();
    onTestFinished(async () => {
      await ctx.fiber.dispose();
      await pool.end();
      await database.close();
    });
    await pool.query(providerSchemaSQL);
    await pool.query(customProviderSchemaSQL);
    const actor = { userId: randomUUID(), sessionId: 'audio-plugin-test' };
    const config = {
      databaseURL: database.url,
      masterKey: randomBytes(32),
      masterKeyId: 'audio-plugin-test',
    };
    const store = await createProviderStore(config);
    const modelId = 'speech-2.8-turbo';
    const providers = createProviderService(store, config, async () =>
      Response.json({ data: [{ id: modelId }] }),
    );
    let modelRef: string;
    try {
      await store.importRoutes([makeAudioRouteFixture(modelId)]);
      await providers.save(actor, 0, 'synthetic-audio-key');
      await providers.discover(actor);
      modelRef = (await providers.listAudioModels(actor, 'tts'))[0]!.modelRef;
      await pool.query(
        "INSERT INTO mio_provider_platform_defaults(usage,raw_model_id) VALUES('voice',$1)",
        [modelId],
      );
    } finally {
      await providers.close();
    }

    const jobId = randomUUID();
    await pool.query(
      `INSERT INTO mio_audio_jobs
       (id,owner_id,request_id,digest,kind,status,input,admission,output_asset_id,output_key,upstream_voice_id)
     SELECT $2,owner_id,$3,'fixture','clone','ready','{}',
       jsonb_build_object('providerConfigId',id,'credentialVersion',credential_version),
       $4,'fixture','ready-upstream'
     FROM mio_provider_configs WHERE owner_id=$1`,
      [actor.userId, jobId, randomUUID(), randomUUID()],
    );
    const { rows: voices } = await pool.query<{ voiceRef: string; cloneStatus: string }>(
      `INSERT INTO mio_provider_voices
       (provider_id,source,upstream_id,name,descriptions,seen_seq,clone_status,local_clone_job_id)
     SELECT c.id,'voice_cloning',v.upstream_id,v.status,'[]',1,v.status,v.job_id
     FROM mio_provider_configs c
     CROSS JOIN (VALUES ('ready','ready-upstream',$2::uuid),('pending',NULL,NULL),('failed',NULL,NULL))
       v(status,upstream_id,job_id)
     WHERE c.owner_id=$1
     RETURNING id AS "voiceRef",clone_status AS "cloneStatus"`,
      [actor.userId, jobId],
    );
    await ctx.plugin(SystemPrompt);
    await ctx.plugin(Tools);
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
    const origin = ctx.webServer.getOrigin();
    const env = {
      MIO_AUDIO_PLUGIN_TOKEN: randomBytes(32).toString('hex'),
      MIO_AUTH_DATABASE_URL: database.url,
      MIO_AUTH_BASE_URL: origin,
      MIO_AUTH_SECRET: randomBytes(40).toString('hex'),
      MIO_AUTH_RATE_LIMIT_BACKEND: 'database',
      MIO_AUTH_ALLOWED_ORIGINS: JSON.stringify([origin]),
      MIO_PROVIDERS_DATABASE_URL: database.url,
      MIO_PROVIDERS_MASTER_KEY: config.masterKey.toString('base64'),
      MIO_PROVIDERS_MASTER_KEY_ID: config.masterKeyId,
      MIO_ASSETS_DATABASE_URL: jobs ? database.url : undefined,
      MIO_COMPUTE_ENABLED: jobs ? 'true' : undefined,
      ...(jobs
        ? {
            MIO_COS_BUCKET: 'mio-fixture-1234567890',
            MIO_COS_REGION: 'ap-shanghai',
            MIO_COS_SECRET_ID: 'fixture',
            MIO_COS_SECRET_KEY: 'fixture',
            RABBITMQ_URL: 'amqp://fixture-a:unused@127.0.0.1:1/unused',
            MIO_COMPUTE_BROKER_USER: 'fixture-a',
            MIO_COMPUTE_EXPECTED_RESULT_USER: 'fixture-b',
          }
        : {}),
    };
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    vi.spyOn(Auth, 'createAuthentication').mockResolvedValue({
      setDeletionDomains: () => {},
      cleanupDeletedAccount: async () => ({ done: true, remaining: 0 }),
      identity: async (headers: Headers) =>
        headers.get('cookie') === 'session=fixture' ? actor : null,
      close: async () => {},
    } as unknown as Authentication);
    if (jobs) {
      await pool.query(assetSchemaSQL);
      await pool.query(computeSchemaSQL);
      vi.spyOn(Cos, 'createCosStorage').mockReturnValue({
        head: vi.fn().mockRejectedValue(new Error('unexpected COS')),
        readMedia: vi.fn().mockRejectedValue(new Error('unexpected COS')),
      } as unknown as ReturnType<typeof Cos.createCosStorage>);
      vi.spyOn(ComputeBroker, 'connect').mockImplementation(
        async () =>
          ({
            close: async () => {},
            consume: async () => {},
            consumeMedia: async () => {},
            onClose: () => {},
          }) as unknown as ComputeBroker,
      );
    }
    await ctx.plugin(Mio, { tokenEnv: 'MIO_AUDIO_PLUGIN_TOKEN', allowedOrigins: [] });
    const audio = origin + '/api/v1/audio';
    const headers = { cookie: 'session=fixture', origin };
    const list = await fetch(audio + '/voices', { headers });
    expect(list.status).toBe(200);
    const expected = voices.map((voice) => ({
      ...voice,
      available: voice.cloneStatus === 'ready',
      generationAvailable: jobs && voice.cloneStatus === 'ready',
    }));
    const { items } = await list.json();
    expect(items).toHaveLength(3);
    expect(items).toEqual(
      expect.arrayContaining(expected.map((voice) => expect.objectContaining(voice))),
    );
    for (const voice of expected) {
      const detail = await fetch(audio + '/voices/' + voice.voiceRef, { headers });
      expect(detail.status).toBe(200);
      expect(await detail.json()).toMatchObject(voice);
    }
    const ready = expected.find((voice) => voice.cloneStatus === 'ready')!;
    const favorite = await fetch(audio + '/voices/' + ready.voiceRef, {
      method: 'PATCH',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ favorite: true }),
    });
    expect(favorite.status).toBe(200);
    expect(await favorite.json()).toMatchObject({ ...ready, favorite: true });
    const modelResponse = await fetch(audio + '/models?operation=tts', { headers });
    expect(modelResponse.status).toBe(200);
    const models = await modelResponse.json();
    if (jobs) {
      expect(models).toEqual({
        items: [expect.objectContaining({ modelRef })],
        defaultModelRef: modelRef,
      });
    } else {
      expect(models).toEqual({ items: [], defaultModelRef: null });
      const create = await fetch(audio + '/jobs', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: randomUUID(),
          modelRef,
          voiceRef: ready.voiceRef,
          text: '测试语音',
          mode: 'standard',
        }),
      });
      expect(create.status).toBe(503);
      expect(await create.json()).toMatchObject({ error: { code: 'AUDIO_UNAVAILABLE' } });
    }
  },
);

it('drains an admitted custom voice refresh before the mounted plugin closes its custom pool', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  const ctx = new Context();
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const events: string[] = [];
  const supplier = createServer((request, response) => {
    void (async () => {
      expect(request.url).toBe('/custom/v1/get_voice');
      expect(request.headers.authorization).toBe('Bearer refresh-synthetic');
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      expect(JSON.parse(Buffer.concat(chunks).toString())).toEqual({ voice_type: 'all' });
      entered.resolve();
      await released.promise;
      if (!response.destroyed)
        response.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            base_resp: { status_code: 0 },
            system_voice: [{ voice_id: 'held-voice', voice_name: 'Held voice' }],
            voice_generation: [],
          }),
        );
    })();
  });
  const supplierAddress = await listenLoopback(supplier);
  let disposal: Promise<void> | undefined;
  let refresh: Promise<Response> | undefined;
  try {
    await pool.query(providerSchemaSQL + customProviderSchemaSQL);
    const actor = { userId: randomUUID(), sessionId: 'refresh-drain' };
    const config = {
      databaseURL: database.url,
      masterKey: randomBytes(32),
      masterKeyId: 'refresh-drain',
    };
    await writeCustomProviderPolicy(pool, {
      expectedRevision: 0,
      enabled: true,
      allowLoopback: true,
      updatedBy: 'plugin-fixture',
    });
    const createBridge = ProviderBridge.createProviderBridge;
    vi.spyOn(ProviderBridge, 'createProviderBridge').mockImplementation((...args) => {
      const bridge = createBridge(...args);
      const close = bridge.voices.close;
      vi.spyOn(bridge.voices, 'close').mockImplementation(async () => {
        events.push('voice-close-start');
        await close();
        events.push('voice-drained');
      });
      return bridge;
    });
    const closePool = CustomProviderStore.prototype.close;
    vi.spyOn(CustomProviderStore.prototype, 'close').mockImplementation(async function (
      this: CustomProviderStore,
    ) {
      events.push('custom-pool-close');
      await closePool.call(this);
    });
    await ctx.plugin(SystemPrompt);
    await ctx.plugin(Tools);
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
    const origin = ctx.webServer.getOrigin();
    for (const [key, value] of Object.entries({
      MIO_AUDIO_PLUGIN_TOKEN: randomBytes(32).toString('hex'),
      MIO_AUTH_DATABASE_URL: database.url,
      MIO_AUTH_BASE_URL: origin,
      MIO_AUTH_SECRET: randomBytes(40).toString('hex'),
      MIO_AUTH_RATE_LIMIT_BACKEND: 'database',
      MIO_AUTH_ALLOWED_ORIGINS: JSON.stringify([origin]),
      MIO_PROVIDERS_DATABASE_URL: database.url,
      MIO_PROVIDERS_MASTER_KEY: config.masterKey.toString('base64'),
      MIO_PROVIDERS_MASTER_KEY_ID: config.masterKeyId,
    }))
      vi.stubEnv(key, value);
    vi.spyOn(Auth, 'createAuthentication').mockResolvedValue({
      setDeletionDomains: () => {},
      identity: async () => actor,
      close: async () => {},
    } as unknown as Authentication);
    await ctx.plugin(Mio, { tokenEnv: 'MIO_AUDIO_PLUGIN_TOKEN', allowedOrigins: [] });
    const call = (path: string, body: unknown) =>
      fetch(origin + path, {
        method: 'POST',
        signal: AbortSignal.timeout(8000),
        headers: { origin, cookie: 'session=fixture', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const card = await call('/api/v1/providers/custom', {
      displayName: 'Held voice refresh',
      baseUrl: `http://127.0.0.1:${supplierAddress.port}/custom/v1`,
      authMode: 'bearer',
      defaultProtocol: 'openai-chat',
      apiKey: 'refresh-synthetic',
    });
    expect(card.status, await card.clone().text()).toBe(201);
    const cardId = (await card.json()).id;
    const model = await call('/api/v1/providers/custom/' + cardId + '/models', {
      rawModelId: 'held-speech',
      usage: 'voice',
      operation: 'audio.tts',
      driver: 'minimax-tts',
      isDefault: true,
    });
    expect(model.status, await model.clone().text()).toBe(201);
    const modelRef = (await model.json()).model.modelRef;
    refresh = call('/api/v1/audio/voices/refresh', { modelRef });
    // Attach a rejection observer before disposal can close the inbound socket.
    void refresh.catch(() => {});
    await entered.promise;
    expect(events).toEqual([]);
    disposal = ctx.fiber.dispose();
    await disposal;
    expect(events).toEqual(['voice-close-start', 'voice-drained', 'custom-pool-close']);
    const [outcome] = await Promise.allSettled([refresh]);
    if (outcome!.status === 'fulfilled') expect(outcome!.value.status).toBe(503);
  } finally {
    released.resolve();
    await (disposal ?? ctx.fiber.dispose());
    if (refresh) await Promise.allSettled([refresh]);
    supplier.closeAllConnections();
    await new Promise<void>((resolve) => supplier.close(() => resolve()));
    await pool.end();
    await database.close();
  }
});
