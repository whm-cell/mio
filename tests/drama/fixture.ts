import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import type { MediaCommand, MediaResult } from '@mio/compute-contracts';
import { Context } from '@deepseek-ai/cordis';
import Tools from '@deepseek-ai/dsh-tools';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import { Pool } from 'pg';
import { expect, vi } from 'vitest';
import * as Mio from '../../src/plugin.ts';
import * as Cos from '../../src/integrations/cos.ts';
import * as Providers from '../../src/providers/service.ts';
import * as Drama from '../../src/drama/service.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import { authDatabase } from '../support/auth-database.ts';
import { registerAssetHistory } from '../../src/asset-library/history.ts';
import { transaction } from '../../src/generations/transaction.ts';
import { makeChatRouteFixture } from '../providers/fixtures/onelink-routes-fixture.ts';
import { kernelRuntime, ScriptedModel } from '../support/kernel-runtime.ts';
import { conversationSchemaSQL } from '../../src/conversations/schema.ts';
import { protocolResponse } from '../onelink/fixture.ts';
import * as Generations from '../../src/generations/image/service.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { materialSchemaSQL } from '../../src/materials/schema.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import type { DramaVideos } from '../../src/drama/shot-video-contracts.ts';
import { ComputeBroker } from '../../src/integrations/rabbitmq.ts';
import { findFixtureRoute } from '../providers/fixtures/onelink-routes-fixture.ts';
import sharp from 'sharp';
import { createHash } from 'node:crypto';

/** Real plugin, auth, media PostgreSQL and HTTP; COS/provider transports are counted substitutes. */
export async function dramaFixture(
  options: {
    dialogue?: boolean;
    images?: boolean;
    materials?: boolean;
    imports?: boolean;
    media?: boolean;
    exports?: boolean;
  } = {},
) {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  const imageRoot = options.images ? await mkdtemp(join(tmpdir(), 'mio-drama-images-')) : undefined;
  const stored = new Map<
    string,
    { bytes: Buffer; etag: string; sha256: string; contentType?: string }
  >();
  const pendingWrites = new Set<string>();
  const archiveTransport = vi.fn(async (key: string, input: Uint8Array, sha256: string) => {
    const bytes = Buffer.from(input);
    const etag = randomUUID();
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(sha256);
    expect(stored.has(key)).toBe(false);
    const contentType = 'application/zip';
    stored.set(key, { bytes, etag, sha256, contentType });
    return { key, sizeBytes: bytes.length, sha256, etag, contentType };
  });
  const mediaCommands: MediaCommand[] = [];
  let receiveMedia: ((event: MediaResult) => Promise<void>) | undefined;
  const imageBytes = options.images
    ? await sharp({ create: { width: 3, height: 2, channels: 4, background: '#7799bb' } })
        .png()
        .toBuffer()
    : undefined;
  const imageTransport = vi
    .fn<typeof fetch>()
    .mockImplementation(async () =>
      Response.json({ data: [{ b64_json: imageBytes!.toString('base64') }] }),
    );
  const root = options.dialogue ? await mkdtemp(join(tmpdir(), 'mio-drama-dialogue-')) : undefined;
  const ctx = root === undefined ? new Context() : await kernelRuntime(root, new ScriptedModel([]));
  let plugin: ReturnType<Context['plugin']> | undefined;
  let images: Generations.GenerationService | undefined;
  const objects = {
    uploadUrl: vi.fn((key: string) => {
      if (!options.imports) throw new Error('unexpected upload');
      return 'https://cos.invalid/' + key + '?upload';
    }),
    originalUrl: vi.fn((key: string) => `https://cos.invalid/${key}?inline`),
    downloadUrl: vi.fn((key: string) => `https://cos.invalid/${key}?attachment`),
    head: vi.fn(async (key: string) => {
      const object = stored.get(key);
      if (object === undefined)
        throw Object.assign(new Error('object absent'), { statusCode: 404 });
      return {
        size: object.bytes.length,
        etag: object.etag,
        sha256: object.sha256,
        ...(object.contentType === undefined ? {} : { contentType: object.contentType }),
      };
    }),
    readMedia: vi.fn(async (key: string, etag: string, size: number, signal: AbortSignal) => {
      signal.throwIfAborted();
      const object = stored.get(key);
      if (
        (!options.imports && !options.media) ||
        !object ||
        object.etag !== etag ||
        object.bytes.length !== size
      )
        throw new Error('unexpected media read');
      return object.bytes;
    }),
    readImage: vi.fn(async (key: string) => {
      const object = stored.get(key);
      if (object === undefined) throw new Error('unexpected object read');
      return object.bytes;
    }),
    putImage: vi.fn<
      NonNullable<Parameters<typeof Generations.createGenerationService>[1]['putImage']>
    >(async (key, input, format, sha256) => {
      const bytes = Buffer.from(input);
      const etag = `fixture-${stored.size}`;
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(sha256);
      stored.set(key, { bytes, etag, sha256 });
      return { key, sizeBytes: bytes.length, sha256, etag, contentType: `image/${format}` };
    }),
    copy: vi.fn(async (source: string, target: string, etag: string) => {
      const object = stored.get(source);
      if (!options.imports || !object || object.etag !== etag)
        throw new Error('unexpected physical copy');
      stored.set(target, object);
    }),
    ...(options.exports
      ? {
          async putArchive(key: string, bytes: Uint8Array, sha256: string, signal: AbortSignal) {
            signal.throwIfAborted();
            pendingWrites.add(key);
            try {
              return await archiveTransport(key, bytes, sha256);
            } finally {
              pendingWrites.delete(key);
            }
          },
        }
      : {}),
    hasPendingWrites: (key: string) => pendingWrites.has(key),
    delete: vi.fn(async (key: string) => {
      if (options.exports) stored.delete(key);
    }),
    archiveAccountDeletion: vi.fn(async () => {}),
  };
  const close = async () => {
    try {
      await ctx.fiber.dispose();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await pool.end();
      await database.close();
      if (root !== undefined) await rm(root, { recursive: true, force: true });
      if (imageRoot !== undefined) await rm(imageRoot, { recursive: true, force: true });
    }
  };
  try {
    if (!options.dialogue) {
      await ctx.plugin(SystemPrompt);
      await ctx.plugin(Tools);
    }
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
    const origin = ctx.webServer.getOrigin();
    for (const key of [
      'MIO_PROVIDERS_DATABASE_URL',
      'MIO_PROVIDERS_MASTER_KEY',
      'MIO_PROVIDERS_MASTER_KEY_ID',
      'MIO_COMPUTE_ENABLED',
      'MIO_GENERATIONS_ENABLED',
      'MIO_MATERIALS_ENABLED',
      'MIO_CONVERSATIONS_DATABASE_URL',
      'MIO_ADMIN_ENABLED',
      'MIO_NOTIFICATIONS_ENABLED',
      'MIO_AUTH_SMS_ENABLED',
      'MIO_AUTH_WECHAT_ENABLED',
      'MIO_COS_SESSION_TOKEN',
      'MIO_ASSETS_GC_DELETE_ENABLED',
    ])
      vi.stubEnv(key, undefined);
    for (const [key, value] of Object.entries({
      MIO_API_TOKEN: randomBytes(32).toString('hex'),
      MIO_AUTH_DATABASE_URL: database.url,
      MIO_AUTH_BASE_URL: origin,
      MIO_AUTH_SECRET: randomBytes(40).toString('hex'),
      MIO_AUTH_RATE_LIMIT_BACKEND: 'database',
      MIO_AUTH_ALLOWED_ORIGINS: JSON.stringify([origin]),
      MIO_ASSETS_DATABASE_URL: database.url,
      MIO_COS_BUCKET: 'mio-test-1234567890',
      MIO_COS_REGION: 'ap-shanghai',
      MIO_COS_SECRET_ID: 'fixture',
      MIO_COS_SECRET_KEY: 'fixture',
      ...(options.exports ? { MIO_ASSETS_GC_DELETE_ENABLED: 'true' } : {}),
    }))
      vi.stubEnv(key, value);
    for (const name of ['auth', 'assets', 'drama', 'drama']) {
      const result = spawnSync(
        process.execPath,
        [`scripts/service/migrate-${name}.ts`, '--apply'],
        { encoding: 'utf8', timeout: 30000 },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }
    await pool.query(providerSchemaSQL);
    await pool.query(customProviderSchemaSQL);
    if (options.media) {
      await pool.query(computeSchemaSQL);
      vi.stubEnv('MIO_COMPUTE_ENABLED', 'true');
      vi.stubEnv('RABBITMQ_URL', 'amqp://drama-media:fixture@127.0.0.1/fixture');
      vi.stubEnv('MIO_COMPUTE_BROKER_USER', 'drama-media');
      vi.stubEnv('MIO_COMPUTE_EXPECTED_RESULT_USER', 'drama-media-worker');
      vi.stubEnv('MIO_COMPUTE_WORKER_INSTANCE_IDS', undefined);
      vi.stubEnv('MIO_COMPUTE_WORKER_RESULT_USERS', undefined);
      vi.spyOn(ComputeBroker, 'connect').mockImplementation(
        async () =>
          ({
            onClose: () => {},
            close: async () => {},
            consume: async () => {},
            consumeMedia: async (consume: NonNullable<typeof receiveMedia>) => {
              receiveMedia = consume;
            },
            publishMedia: async (message: { type: string }) => {
              if (message.type === 'media.request') mediaCommands.push(message as MediaCommand);
            },
          }) as unknown as ComputeBroker,
      );
    }
    if (imageRoot !== undefined) {
      await pool.query(generationSchemaSQL);
      vi.stubEnv('MIO_GENERATIONS_ENABLED', 'true');
      vi.stubEnv('MIO_GENERATIONS_DATA_DIR', imageRoot);
      const createImages = Generations.createGenerationService;
      vi.spyOn(Generations, 'createGenerationService').mockImplementation(
        async (store, storage, config, provider) => {
          images = await createImages(store, storage, config, provider, {
            transport: imageTransport,
            download: async (url, _signal, consume) => {
              if (url.protocol !== 'https:' || url.hostname !== 'cdn.kling.example')
                throw new Error('unexpected fixture image download');
              return consume(new Response(Uint8Array.from(imageBytes!)));
            },
          });
          return images;
        },
      );
    }
    if (options.materials) {
      await pool.query(materialSchemaSQL);
      vi.stubEnv('MIO_MATERIALS_ENABLED', 'true');
    }
    if (options.dialogue) {
      await pool.query(conversationSchemaSQL);
      vi.stubEnv('MIO_CONVERSATIONS_DATABASE_URL', database.url);
    }
    const modelRequests: { request: Request; body: Record<string, unknown> }[] = [];
    const modelResponses: ((request: Request) => Response | Promise<Response>)[] = [];
    const localFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).origin === origin) return localFetch(input, init);
      modelRequests.push({
        request,
        body: (await request.clone().json()) as Record<string, unknown>,
      });
      const respond = modelResponses.shift();
      if (!respond) throw new Error('unexpected model request');
      return respond(request);
    });
    const providerConfig = {
      databaseURL: database.url,
      masterKey: randomBytes(32),
      masterKeyId: 'drama-voice-fixture',
    };
    const providerTransport = vi.fn(async () => {
      throw new Error('unexpected provider request');
    });
    const createProviders = Providers.createProviderService;
    vi.spyOn(Providers, 'createProviderService').mockImplementation((store, config) =>
      createProviders(store, config, providerTransport),
    );
    vi.stubEnv('MIO_PROVIDERS_DATABASE_URL', database.url);
    vi.stubEnv('MIO_PROVIDERS_MASTER_KEY', providerConfig.masterKey.toString('base64'));
    vi.stubEnv('MIO_PROVIDERS_MASTER_KEY_ID', providerConfig.masterKeyId);
    vi.spyOn(Cos, 'createCosStorage').mockReturnValue(objects);
    let drama: ReturnType<typeof Drama.createDramaService>;
    let dramaStore: Parameters<typeof Drama.createDramaService>[0];
    const createDrama = Drama.createDramaService;
    let fixtureVideo: DramaVideos | undefined;
    let media: NonNullable<Parameters<typeof Drama.createDramaService>[1]>['media'];
    vi.spyOn(Drama, 'createDramaService').mockImplementation((store, ports) => {
      dramaStore = store;
      media = ports?.media;
      drama = createDrama(store, { ...ports, videos: () => fixtureVideo ?? ports?.videos?.() });
      return drama;
    });
    const load = async () => {
      plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
      await plugin;
    };
    await load();
    const api = (
      path: string,
      body?: unknown,
      cookie = '',
      method = body === undefined ? 'GET' : 'POST',
      extra: Record<string, string> = {},
    ) =>
      fetch(origin + path, {
        method,
        headers: {
          origin,
          cookie,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...extra,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const register = async () => {
      const response = await api('/api/auth/sign-up/email', {
        name: 'Fixture',
        email: `${randomUUID()}@example.test`,
        password: 'drama-test-password-2026',
      });
      expect(response.status, await response.clone().text()).toBe(200);
      const cookie = response.headers
        .getSetCookie()
        .map((value) => value.split(';')[0])
        .join('; ');
      const identity = await api('/api/v1/me', undefined, cookie);
      expect(identity.status).toBe(200);
      return { cookie, userId: ((await identity.json()) as { userId: string }).userId };
    };
    const owner = await register(),
      other = await register();
    // The fixture has no Worker. Settle both automatic jobs through the actual result consumer
    // so they don't occupy the owner's quota throughout unrelated waveform/export tests.
    function automaticCommands(assetId: string) {
      return vi.waitFor(
        () => {
          const matches = mediaCommands.filter(
            (command) =>
              command.operation === 'video.derivatives' && command.inputs[0]?.assetId === assetId,
          );
          expect(
            matches
              .map(
                (command) =>
                  command.operation === 'video.derivatives' && command.parameters.profile,
              )
              .sort(),
          ).toEqual(['ordinary', 'poster']);
          return matches;
        },
        { timeout: 5000 },
      );
    }
    async function settleAutoDerivatives(assetId: string) {
      for (const command of await automaticCommands(assetId))
        await receiveMedia!({
          version: command.version,
          type: 'media.result',
          messageId: randomUUID(),
          commandId: command.messageId,
          jobId: command.jobId,
          attemptId: command.attemptId,
          attempt: command.attempt,
          state: 'cancelled',
        });
    }

    async function uploadOriginal(
      filename: string,
      contentType: string,
      bytes: Buffer,
      actor = owner,
      complete = true,
      uploadLease = false,
    ) {
      const signed = await api(
        '/api/v1/assets/uploads',
        { filename, contentType, size: bytes.length, ...(uploadLease && { uploadLease }) },
        actor.cookie,
      );
      expect(signed.status, await signed.clone().text()).toBe(201);
      const { assetId, uploadUrl } = (await signed.json()) as {
        assetId: string;
        uploadUrl: string;
      };
      if (complete) {
        const key = new URL(uploadUrl).pathname.slice(1);
        stored.set(key, {
          bytes,
          etag: randomUUID(),
          sha256: createHash('sha256').update(bytes).digest('hex'),
        });
        const response = await api('/api/v1/assets/' + assetId + '/complete', {}, actor.cookie);
        expect(response.status, await response.clone().text()).toBe(200);
        expect(await response.json()).toMatchObject({ assetId, status: 'ready' });
        if (options.media && contentType.startsWith('video/')) await settleAutoDerivatives(assetId);
      }
      return assetId;
    }
    async function asset(ownerId = owner.userId, state = 'ready') {
      const id = randomUUID();
      await pool.query(
        `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,staging_deleted_at)
        VALUES($1,$2,'cover.png','image/png',42,$3,$4,$5,now()+interval '1 day',now())`,
        [id, ownerId, `mio/staging/${id}`, state === 'ready' ? `mio/raw/${id}` : null, state],
      );
      return id;
    }
    async function history(assetId: string) {
      return transaction(pool, (client) =>
        registerAssetHistory(client, {
          ownerId: owner.userId,
          producerKind: 'image',
          businessTaskId: randomUUID(),
          outputIndex: 0,
          assetId,
          mediaType: 'image',
          completedAt: '2026-11-28T12:00:00Z',
          outputKind: 'generation',
          displayPrompt: '封面',
          transcript: null,
          sourceLabel: '生图',
          sourceSnapshot: { name: '封面' },
          width: 100,
          height: 200,
          durationSeconds: null,
        }),
      );
    }
    async function voice(ownerId = owner.userId) {
      const store = await createProviderStore(providerConfig);
      const modelId = `drama-voice-${randomUUID()}`;
      const service = createProviders(store, providerConfig, async () =>
        Response.json({ data: [{ id: modelId }] }),
      );
      try {
        const actor = { userId: ownerId, sessionId: 'voice-setup' };
        if (
          !(await pool.query('SELECT id FROM mio_provider_configs WHERE owner_id=$1', [ownerId]))
            .rowCount
        )
          await service.save(actor, 0, 'synthetic-drama-key');
        await service.discover(actor);
        await store.importRoutes([
          makeAudioRouteFixture(modelId),
          makeAudioRouteFixture(modelId, 'audio.voices.list'),
        ]);
        const providerId = (
          await pool.query<{ id: string }>(
            'SELECT id FROM mio_provider_configs WHERE owner_id=$1',
            [ownerId],
          )
        ).rows[0]!.id;
        return (
          await pool.query<{ id: string }>(
            `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq)
          VALUES($1,'system',$2,'旁白','[]',1) RETURNING id`,
            [providerId, randomUUID()],
          )
        ).rows[0]!.id;
      } finally {
        await service.close();
      }
    }
    return {
      imageTransport,
      archiveTransport,
      stored,
      mediaCommands,
      automaticCommands,
      settleAutoDerivatives,
      async receiveMedia(event: MediaResult) {
        if (!receiveMedia) throw new Error('media result consumer not connected');
        await receiveMedia(event);
      },
      async imageModel(ownerId = owner.userId, modelId = 'gpt-image-2') {
        const store = await createProviderStore(providerConfig);
        const service = createProviders(store, providerConfig, async () =>
          Response.json({ data: [{ id: modelId }] }),
        );
        try {
          const actor = { userId: ownerId, sessionId: 'image-setup' };
          const current = (
            await pool.query<{ revision: number }>(
              'SELECT revision FROM mio_provider_configs WHERE owner_id=$1',
              [ownerId],
            )
          ).rows[0];
          if (current === undefined) await service.save(actor, 0, 'synthetic-drama-key');
          await service.discover(actor);
          await store.importRoutes([findFixtureRoute(modelId, 'image.generate')]);
          return (await service.catalog(actor, 'image')).items.find(
            (item) => item.modelId === modelId,
          )!.modelRef;
        } finally {
          await service.close();
        }
      },
      async material(ownerId = owner.userId, state = 'active') {
        const groupId = randomUUID(),
          id = randomUUID();
        await pool.query(
          `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,upstream_scope,upstream_group_id,group_type,name,auth_status,state)
          VALUES($1,$2,'onelink',$3,'onelink-volc-ark',$4,'aigc','fixture','not_applicable','ready')`,
          [groupId, ownerId, randomUUID(), randomUUID()],
        );
        await pool.query(
          `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,asset_type,name,state,registration_credential_version,upstream_asset_id)
          VALUES($1,$2,'onelink',$3,'image','fixture',$4,1,$5)`,
          [id, ownerId, groupId, state, 'private-supplier-' + id],
        );
        return id;
      },
      modelRequests,
      modelResponses,
      async chat(
        ownerId = owner.userId,
        contextWindow = 32768,
        route?: ReturnType<typeof makeChatRouteFixture>,
      ) {
        const store = await createProviderStore(providerConfig);
        const modelId = route?.rawModelId ?? `drama-chat-${randomUUID()}`;
        const service = createProviders(store, providerConfig, async () =>
          Response.json({ data: [{ id: modelId }] }),
        );
        try {
          const actor = { userId: ownerId, sessionId: 'chat-setup' };
          if (
            !(await pool.query('SELECT id FROM mio_provider_configs WHERE owner_id=$1', [ownerId]))
              .rowCount
          )
            await service.save(actor, 0, 'synthetic-drama-key');
          await service.discover(actor);
          await store.importRoutes([
            route ??
              makeChatRouteFixture(modelId, 'openai', { maxOutputTokens: 2048, contextWindow }),
          ]);
          const model = (await service.catalog(actor, 'chat')).items.find(
            (item) => item.modelId === modelId,
          )!;
          return { modelRef: model.modelRef, modelId, actor };
        } finally {
          await service.close();
        }
      },
      respond(text: string, ending?: 'incomplete' | 'max-tokens') {
        modelResponses.push((request) =>
          protocolResponse(request, text, false, ending === undefined ? {} : { ending }),
        );
      },
      get drama() {
        return drama;
      },
      get dramaStore() {
        return dramaStore;
      },
      get dramaMedia() {
        return media?.();
      },
      installDramaVideoPort(native: DramaVideos) {
        fixtureVideo = native;
        return () => {
          fixtureVideo = undefined;
        };
      },
      get images() {
        return images!;
      },
      database,
      voice,
      providerTransport,
      pool,
      ctx,
      origin,
      objects,
      api,
      owner,
      other,
      register,
      asset,
      uploadOriginal,
      history,
      close,
      async pauseCopies() {
        const service = drama;
        const held = vi.spyOn(dramaStore.copies, 'round').mockResolvedValue();
        await service.run(async () => {});
        let resumed = false;
        return () => {
          if (resumed) return;
          resumed = true;
          held.mockRestore();
          service.wake('dispatch');
        };
      },
      async reload() {
        await plugin!.dispose();
        await load();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
