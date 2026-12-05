import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AttachmentId } from '@deepseek-ai/dsh-attachment';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { Pool } from 'pg';
import sharp from 'sharp';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { createMediaAssetGc } from '../../src/assets/gc.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { createAssetService } from '../../src/assets/service.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import type { StorageHolderSource } from '../../src/assets/storage-worker.ts';
import { readAuthConfig } from '../../src/auth/config.ts';
import { createAuthHandler } from '../../src/auth/http.ts';
import { createAuthentication } from '../../src/auth/service.ts';
import type { FrozenAudioContext } from '../../src/audio/jobs/service.ts';
import type {
  ConversationAudioTools,
  ConversationEngine,
  ConversationImageReference,
  ConversationVision,
} from '../../src/conversations/contracts.ts';
import { createConversationHandler } from '../../src/conversations/http.ts';
import { conversationSchemaSQL } from '../../src/conversations/schema.ts';
import { createConversationService } from '../../src/conversations/service.ts';
import { createConversationStore } from '../../src/conversations/store.ts';
import { createDshConversationEngine } from '../../src/dsh/conversations.ts';
import { installConversationTitles } from '../../src/dsh/conversation-titles.ts';
import { ONELINK_ORIGIN } from '../../src/integrations/onelink/models.ts';
import { createMaterialHandler } from '../../src/materials/http.ts';
import type { ChatRuntimeSnapshot } from '../../src/providers/contracts.ts';
import { materialFixture } from '../materials/fixture.ts';
import { protocolResponse } from '../onelink/fixture.ts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';
import { kernelRuntime, modelOptions, ScriptedModel } from '../support/kernel-runtime.ts';
import { libraryFixture } from './fixture.ts';

async function loopback() {
  const server = createServer();
  const { port } = await listenLoopback(server);
  const origin = `http://127.0.0.1:${port}`;
  onTestFinished(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const call = (path: string, method: string, body?: unknown, cookie = 'owner') =>
    fetch(origin + path, {
      method,
      headers: {
        origin,
        cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { server, origin, call };
}

function media(
  pool: Pool,
  objects: AssetObjectStore,
  sources: readonly StorageHolderSource[] = [],
) {
  const storage = new StorageAccounting(pool, () => defaultStoragePolicy);
  return {
    storage,
    gc: createMediaAssetGc(new AccountDomainStore(pool), objects, sources, true),
    releaseUpload(owner: string, id: string) {
      return storage.replaceHolder(owner, { type: 'asset', id, assetIds: [] });
    },
    async holders(owner: string, type: string, id: string) {
      return (
        await pool.query<{ asset_id: string }>(
          'SELECT asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2 AND holder_id=$3 ORDER BY asset_id',
          [owner, type, id],
        )
      ).rows.map((row) => row.asset_id);
    },
  };
}

async function missing(response: Response) {
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
}

it('protects a real HTTP avatar update before auth commits and reconciles a rolled-back update', async () => {
  const f = await libraryFixture();
  const authDb = await authDatabase();
  onTestFinished(() => authDb.close());
  const http = await loopback();
  const env = {
    MIO_AUTH_BASE_URL: http.origin,
    MIO_AUTH_DATABASE_URL: authDb.url,
    MIO_AUTH_SECRET: randomBytes(40).toString('hex'),
  };
  const migrated = spawnSync(process.execPath, ['scripts/service/migrate-auth.ts', '--apply'], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(migrated.status, migrated.stderr).toBe(0);
  const auth = await createAuthentication(readAuthConfig(env)!);
  onTestFinished(() => auth.close());
  const objects = {
    ...f.objects,
    head: async () => ({ size: 42, etag: 'avatar-fixture-etag', contentType: 'image/png' }),
  };
  const assets = createAssetService(new AssetStore(f.pool), objects);
  const avatarSource: StorageHolderSource = {
    type: 'avatar',
    async read(owner) {
      const assetId = await auth.avatarAssetId(owner);
      return assetId ? [{ type: 'avatar', id: owner, assetIds: [assetId] }] : [];
    },
  };
  const { gc, storage, releaseUpload, holders } = media(f.pool, objects, [avatarSource]);
  let interrupt: ((assetId: string) => Promise<void>) | undefined;
  http.server.on(
    'request',
    createAuthHandler(readAuthConfig(env)!, auth, assets.verifyAvatar, undefined, {
      async avatarProtect(owner, assetId) {
        await storage.protectHolder(owner, { type: 'avatar', id: owner, assetIds: [assetId] });
        await interrupt?.(assetId);
      },
    }),
  );
  const signup = await http.call('/api/auth/sign-up/email', 'POST', {
    email: `${randomUUID()}@example.test`,
    name: 'Avatar fixture',
    password: 'fixture-password-58',
  });
  expect(signup.status).toBe(200);
  const cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = await (await http.call('/api/v1/me', 'GET', undefined, cookie)).json();
  const owner = me.userId as string;
  const bind = (assetId: string) =>
    http.call('/api/v1/me/profile', 'PATCH', { avatarAssetId: assetId }, cookie);
  const old = await f.asset(owner);
  const fresh = await f.asset(owner);
  expect((await bind(old)).status).toBe(200);
  await releaseUpload(owner, old);
  await releaseUpload(owner, fresh);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  interrupt = async (assetId) => {
    expect(assetId).toBe(fresh);
    reached.resolve();
    await release.promise;
    throw new Error('injected auth transaction rollback');
  };
  const update = bind(fresh);
  try {
    await reached.promise;
    expect(await holders(owner, 'avatar', owner)).toEqual([fresh, old].sort());
    // An independent pool sees the source write lock instead of replacing holds from stale auth.
    await expect(storage.reconcileOwner(owner, [avatarSource])).rejects.toMatchObject({
      code: '55P03',
    });
    await expect(gc.inspect(owner, fresh)).rejects.toMatchObject({ code: '55P03' });
    expect(await holders(owner, 'avatar', owner)).toEqual([fresh, old].sort());
  } finally {
    release.resolve();
  }
  expect((await update).status).toBe(503);
  interrupt = undefined;
  expect(await auth.avatarAssetId(owner)).toBe(old);
  await storage.reconcileOwner(owner, [avatarSource]);
  expect(await holders(owner, 'avatar', owner)).toEqual([old]);
  expect(await gc.inspect(owner, old)).toBeNull();
  expect(await gc.inspect(owner, fresh)).toMatchObject({ assetId: fresh, ownerId: owner });
  await missing(await bind(fresh));
  expect(await auth.avatarAssetId(owner)).toBe(old);
  expect(await holders(owner, 'avatar', owner)).toEqual([old]);
});

const chatModel: ChatRuntimeSnapshot = {
  providerConfigId: 'cross-db-fixture',
  providerRevision: 1,
  credentialVersion: 1,
  catalogVersion: 1,
  adaptationVersion: 1,
  operation: 'chat',
  profile: 'openai-chat',
  protocol: 'openai-chat',
  modelId: 'gc-fixture-chat',
  modelKey: 'gc-fixture-chat',
  modelRef: 'onelink:chat:gc-fixture-chat',
  capabilityVersion: 'fixture-v1',
  maxOutputTokens: 1024,
  inputModalities: ['text', 'image'],
  imageBudget: {
    maxRequestImages: 4,
    maxRequestImageBytes: 1024,
    requestImagePixelBudget: 64,
    requestImageMaxBytes: 64,
  },
  apiKey: 'synthetic-cross-db-chat-only',
};
const providers = {
  selectChat: async () => chatModel,
  resolveChat: async () => chatModel,
  recordVerification: async () => {},
};

function image(id: string): ConversationImageReference {
  return {
    attachmentId: `mio-v1:${id}:${'a'.repeat(64)}:${'b'.repeat(64)}:${'c'.repeat(64)}`,
    bytes: 16,
    width: 2,
    height: 2,
    mediaType: 'image/png',
  };
}

it('guards HTTP vision input and frozen audio samples across conversation DB admission and abort', async () => {
  const f = await libraryFixture();
  const conversationDb = await authDatabase();
  onTestFinished(() => conversationDb.close());
  const pool = new Pool({ connectionString: conversationDb.url });
  onTestFinished(() => pool.end());
  await pool.query(conversationSchemaSQL);
  const store = await createConversationStore(conversationDb.url);
  const { storage, releaseUpload, holders } = media(f.pool, f.objects);
  const runs = new Map<string, PromiseWithResolvers<void>>();
  const engine: ConversationEngine = {
    available: true,
    create: async () => {},
    rename: async (_, title) => title,
    history: async (_, after) => ({ items: [], nextAfterSeq: after, hasMore: false }),
    retainedAssetIds: async () => [],
    run: async (id) => {
      const gate = Promise.withResolvers<void>();
      runs.set(id, gate);
      await gate.promise;
      return 'cancelled';
    },
    cancel: async (id) => runs.get(id)?.resolve(),
    close: async () => {
      for (const gate of runs.values()) gate.resolve();
    },
  };
  const unexpected = () => {
    throw new Error('unexpected fixture operation');
  };
  const vision: ConversationVision = {
    prepareRequest: async (_, id) => ({ reference: image(id), previewBytes: 16 }),
    prepare: unexpected,
    target: unexpected,
    preview: unexpected,
    assetId: unexpected,
    acquireRequest: unexpected,
  };
  const audio: ConversationAudioTools = {
    freezeContext: async (_, value) => {
      const context = value as FrozenAudioContext;
      if (context.sample) context.sample.fingerprint = 'synthetic-sample-fingerprint';
      return context;
    },
    listModels: unexpected,
    listVoices: unexpected,
    create: unexpected,
    clone: unexpected,
    get: unexpected,
    resolveVoice: unexpected,
  };
  const service = createConversationService(
    store,
    engine,
    providers,
    vision,
    undefined,
    audio,
    (owner, id, read) =>
      storage.replaceHolder(owner, async () => ({
        type: 'conversation',
        id,
        assetIds: await read(),
      })),
    {
      strict: (owner, id, assetIds) =>
        storage.protectHolder(owner, { type: 'conversation', id, assetIds }),
      available: (owner, id, assetIds) =>
        storage.protectAvailableConversationAssets(owner, id, assetIds),
    },
  );
  onTestFinished(() => service.close());
  const sources = [{ type: 'conversation', read: service.storageHolders }];
  const { gc } = media(f.pool, f.objects, sources);
  const photo = await service.create(f.actor);
  const speech = await service.create(f.actor, undefined, 'audio');
  const http = await loopback();
  const handler = createConversationHandler(service, async () => f.actor, [http.origin]);
  onTestFinished(() => handler.close());
  http.server.on('request', handler.handler);
  const send = (id: string, body: Record<string, unknown>) =>
    http.call(`/api/v1/conversations/${id}/messages`, 'POST', {
      requestId: randomUUID(),
      text: 'Request fixture',
      ...body,
    });
  const imageId = await f.asset();
  const audioId = await f.asset(f.ownerId, 'audio/wav');
  const alreadyClaimed = await f.asset();
  const unrelated = await f.asset();
  for (const id of [imageId, audioId, alreadyClaimed, unrelated])
    await releaseUpload(f.ownerId, id);
  expect(await gc.inspect(f.ownerId, alreadyClaimed)).toMatchObject({ assetId: alreadyClaimed });
  await missing(await send(photo.id, { imageAssetIds: [alreadyClaimed] }));
  expect(runs.size).toBe(0);
  const photoResponse = await send(photo.id, { imageAssetIds: [imageId] });
  expect(photoResponse.status, await photoResponse.clone().text()).toBe(202);
  const { requestId: photoRequest } = await photoResponse.json();
  const sample = { assetId: audioId, name: 'sample', auditionText: 'sample', authorized: true };
  const speechResponse = await send(speech.id, { audioContext: { sample } });
  expect(speechResponse.status, await speechResponse.clone().text()).toBe(202);
  expect(await gc.inspect(f.ownerId, imageId)).toBeNull();
  expect(await gc.inspect(f.ownerId, audioId)).toBeNull();
  expect(await gc.inspect(f.ownerId, unrelated)).toMatchObject({
    assetId: unrelated,
    ownerId: f.ownerId,
  });
  expect(
    (
      await f.pool.query(
        'SELECT 1 FROM mio_asset_gc_objects WHERE media_asset_id=ANY($1::uuid[])',
        [[imageId, audioId]],
      )
    ).rowCount,
  ).toBe(0);
  await storage.reconcileOwner(f.ownerId, sources);
  expect(await holders(f.ownerId, 'conversation', photo.id)).toEqual([imageId]);
  expect(await holders(f.ownerId, 'conversation', speech.id)).toEqual([audioId]);

  await service.cancel(f.actor, photo.id);
  await vi.waitFor(async () => {
    expect((await service.request(f.actor, photo.id, photoRequest)).status).toBe('cancelled');
  });
  await storage.reconcileOwner(f.ownerId, sources);
  expect(await holders(f.ownerId, 'conversation', photo.id)).toEqual([]);
  await service.cancel(f.actor, speech.id);
  await vi.waitFor(async () => {
    expect((await store.owned(f.actor, speech.id)).active_request).toBeNull();
  });
  expect(await gc.inspect(f.ownerId, imageId)).toMatchObject({ assetId: imageId });
  await storage.reconcileOwner(f.ownerId, sources);
  expect(await holders(f.ownerId, 'conversation', speech.id)).toEqual([audioId]);
  await service.archive(f.actor, speech.id);
  expect(await gc.inspect(f.ownerId, audioId)).toMatchObject({ assetId: audioId });
  const nextSpeech = await service.create(f.actor, undefined, 'audio');
  await missing(await send(nextSpeech.id, { audioContext: { sample } }));
});

function imageToolRequest(inputId: string) {
  const chunk = {
    id: 'gc-fixture-completion',
    object: 'chat.completion.chunk',
    model: chatModel.modelId,
  };
  const open = {
    ...chunk,
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_${randomUUID()}`,
              type: 'function',
              function: {
                name: 'submit_image_job',
                arguments: JSON.stringify({
                  modelRef: 'fixture-image-model',
                  prompt: 'edit image',
                  imageAssetIds: [inputId],
                }),
              },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  };
  const close = {
    ...chunk,
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
  };
  return new Response(
    `data: ${JSON.stringify(open)}\n\ndata: ${JSON.stringify(close)}\n\ndata: [DONE]\n\n`,
    {
      headers: { 'content-type': 'text/event-stream' },
    },
  );
}

it('protects tool inputs and outputs before native append, and forks only the protected persisted prefix', async () => {
  const f = await libraryFixture();
  const conversationDb = await authDatabase();
  onTestFinished(() => conversationDb.close());
  const pool = new Pool({ connectionString: conversationDb.url });
  await pool.query(conversationSchemaSQL);
  await pool.end();
  const store = await createConversationStore(conversationDb.url);
  const root = await mkdtemp(join(tmpdir(), 'cross-db-native-fixture-'));
  const ctx = await kernelRuntime(root, new ScriptedModel([]));
  await ctx.inject(['sessions', 'sessionProjections', 'agents'], installConversationTitles);

  const inputId = await f.asset();
  const outputId = await f.asset();
  const laterOutput = await f.asset();
  const lateId = await f.asset();
  const unrelated = await f.asset();
  const { storage, releaseUpload, holders } = media(f.pool, f.objects);
  for (const id of [inputId, outputId, laterOutput, lateId, unrelated])
    await releaseUpload(f.ownerId, id);
  let output = outputId;
  const engine = createDshConversationEngine(
    ctx,
    { databaseURL: conversationDb.url, byok: true },
    {
      listModels: async () => [],
      createImage: async () => ({
        jobId: randomUUID(),
        status: 'completed',
        requestedCount: 1,
        assetIds: [output],
        errorCode: null,
        outputs: [{ index: 0, assetId: output }],
      }),
      getImage: async () => {
        throw new Error('unexpected image polling');
      },
    },
  );
  const gated = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let gateNext = true;
  let failFork = false;
  const service = createConversationService(
    store,
    engine,
    providers,
    undefined,
    undefined,
    undefined,
    (owner, id, read) =>
      storage.replaceHolder(owner, async () => ({
        type: 'conversation',
        id,
        assetIds: await read(),
      })),
    {
      async strict(owner, id, assetIds) {
        await storage.protectHolder(owner, { type: 'conversation', id, assetIds });
        if (failFork) {
          await expect(storage.reconcileOwner(owner, sources)).rejects.toMatchObject({
            code: '55P03',
          });
          expect(await holders(owner, 'conversation', id)).toEqual([inputId, outputId].sort());
          throw new Error('interrupted before native materialization');
        }
        if (!gateNext) return;
        gateNext = false;
        gated.resolve();
        await release.promise;
      },
      available: (owner, id, assetIds) =>
        storage.protectAvailableConversationAssets(owner, id, assetIds),
    },
  );
  onTestFinished(async () => {
    release.resolve();
    await service.close();
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });
  const realFetch = globalThis.fetch;
  let dispatched = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === '127.0.0.1') return realFetch(request);
    expect(url.origin).toBe(ONELINK_ORIGIN);
    expect(url.pathname).toBe('/v1/chat/completions');
    return dispatched++ % 2 === 0
      ? imageToolRequest(inputId)
      : protocolResponse(request, 'fixture answer');
  });

  const sources = [{ type: 'conversation', read: service.storageHolders }];
  const { gc } = media(f.pool, f.objects, sources);
  const source = await service.create(f.actor);
  const nativeId = (await store.owned(f.actor, source.id)).dsh_session_id;
  const first = await service.send(f.actor, source.id, randomUUID(), 'fixture tool turn');
  try {
    await gated.promise;
    expect(await holders(f.ownerId, 'conversation', source.id)).toEqual([inputId, outputId].sort());
    expect(await engine.retainedAssetIds!(nativeId)).toEqual([]);
    expect(await gc.inspect(f.ownerId, inputId)).toBeNull();
    expect(await gc.inspect(f.ownerId, outputId)).toBeNull();
    expect(await gc.inspect(f.ownerId, unrelated)).toMatchObject({
      assetId: unrelated,
      ownerId: f.ownerId,
    });
    expect(
      (
        await f.pool.query(
          'SELECT 1 FROM mio_asset_gc_objects WHERE media_asset_id=ANY($1::uuid[])',
          [[inputId, outputId]],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    release.resolve();
  }
  await vi.waitFor(async () => {
    expect((await service.request(f.actor, source.id, first.requestId)).status).toBe('completed');
  });
  const cutoff = await engine.resolveForkBoundary!(nativeId);
  expect(await engine.retainedAssetIds!(nativeId)).toEqual([outputId, inputId]);

  output = laterOutput;
  const later = await service.send(f.actor, source.id, randomUUID(), 'fixture later tool turn');
  await vi.waitFor(async () => {
    expect((await service.request(f.actor, source.id, later.requestId)).status).toBe('completed');
  });
  expect(await gc.inspect(f.ownerId, lateId)).toMatchObject({ assetId: lateId });
  output = lateId;
  const second = await service.send(f.actor, source.id, randomUUID(), 'fixture late tool turn');
  await vi.waitFor(async () => {
    expect((await service.request(f.actor, source.id, second.requestId)).status).toBe('completed');
  });
  const events = (await ctx.mioKernel.readPersistedHistory(nativeId)).events;
  expect(events.filter((event) => event.type === 'tool/result').at(-1)).toMatchObject({
    data: { message: { isError: true }, error: { code: 'ASSET_NOT_FOUND' } },
  });
  expect(await engine.retainedAssetIds!(nativeId)).toEqual([outputId, inputId, laterOutput]);

  failFork = true;
  const interrupted = randomUUID();
  await expect(service.fork(f.actor, source.id, interrupted, cutoff)).rejects.toMatchObject({
    code: 'CONVERSATION_UNKNOWN',
  });
  const reservation = await store.reserveFork(
    f.actor,
    source.id,
    interrupted,
    cutoff,
    async () => cutoff,
  );
  expect(await holders(f.ownerId, 'conversation', reservation.targetId)).toEqual(
    [inputId, outputId].sort(),
  );
  await storage.reconcileOwner(f.ownerId, sources);
  expect(await holders(f.ownerId, 'conversation', reservation.targetId)).toEqual([]);

  failFork = false;
  const fork = await service.fork(f.actor, source.id, interrupted, cutoff);
  expect(fork).toMatchObject({ conversation: { id: reservation.targetId, state: 'ready' } });
  await service.archive(f.actor, source.id);
  expect(await gc.inspect(f.ownerId, outputId)).toBeNull();
  expect(await gc.inspect(f.ownerId, laterOutput)).toMatchObject({ assetId: laterOutput });
  await service.archive(f.actor, fork.conversation.id);
  expect(await gc.inspect(f.ownerId, outputId)).toMatchObject({ assetId: outputId });

  const http = await loopback();
  const handler = createConversationHandler(service, async () => f.actor, [http.origin]);
  http.server.on('request', handler.handler);
  onTestFinished(() => handler.close());
  await missing(
    await http.call(`/api/v1/conversations/${source.id}/forks`, 'POST', {
      requestId: randomUUID(),
      turnEndSeq: cutoff,
    }),
  );
});

it('keeps protected references through a lost metadata lease until the old native writer drains', async () => {
  const f = await libraryFixture();
  const conversationDb = await authDatabase();
  onTestFinished(() => conversationDb.close());
  const pool = new Pool({ connectionString: conversationDb.url });
  onTestFinished(() => pool.end());
  await pool.query(conversationSchemaSQL);
  const root = await mkdtemp(join(tmpdir(), 'cross-db-native-recovery-'));
  const stale = await kernelRuntime(root, new ScriptedModel([]));
  const next = await kernelRuntime(root, new ScriptedModel([]));
  onTestFinished(async () => {
    await next.fiber.dispose();
    await stale.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  });
  const oldStore = await createConversationStore(conversationDb.url);
  onTestFinished(() => oldStore.close());
  const conversationId = randomUUID();
  const row = await oldStore.create(f.actor, conversationId);
  const writer = await stale.mioKernel.create(row.dsh_session_id, modelOptions);
  await stale.mioKernel.flush(writer.agent.session);
  await oldStore.setReady(conversationId, true);
  const written = await f.asset();
  const abandoned = await f.asset();
  const { storage, releaseUpload, holders } = media(f.pool, f.objects);
  await releaseUpload(f.ownerId, written);
  await releaseUpload(f.ownerId, abandoned);
  const requestId = randomUUID();
  const protect = (owner: string, id: string, assetIds: readonly string[]) =>
    storage.protectHolder(owner, { type: 'conversation', id, assetIds });
  await oldStore.receive(
    f.actor,
    conversationId,
    requestId,
    'test-digest',
    async () => undefined,
    undefined,
    () => protect(f.ownerId, conversationId, [written, abandoned]),
  );
  const { rows } = await pool.query<{ stopped: boolean }>(
    `SELECT pg_terminate_backend(pid) AS stopped FROM pg_locks
      WHERE locktype='advisory' AND objsubid=2
        AND classid::bigint=(hashtext(current_database())::bigint & 4294967295)
        AND objid::bigint=(hashtext(current_schema()||':mio-conversations')::bigint & 4294967295)`,
  );
  expect(rows).toEqual([{ stopped: true }]);
  await vi.waitFor(() => expect(oldStore.ownerSignal.aborted).toBe(true));
  const recover = () =>
    createConversationStore(conversationDb.url, (id) => next.mioKernel.assertSessionSettled(id));
  await expect(recover()).rejects.toThrow('previous native writer is still active');
  expect(
    await pool.query('SELECT active_request FROM mio_conversations WHERE id=$1', [conversationId]),
  ).toMatchObject({ rows: [{ active_request: requestId }] });
  expect(await holders(f.ownerId, 'conversation', conversationId)).toEqual(
    [written, abandoned].sort(),
  );

  const session = writer.agent.session;
  session.append('turn/start', { turn: 1 });
  session.append('step/start', { turn: 1, step: 1 });
  const { attachmentId, ...attachment } = image(written);
  session.append(
    'user/message',
    createUserMessage({
      source: { kind: 'user' },
      content: [
        { type: 'image', attachment: { ...attachment, attachmentId: AttachmentId(attachmentId) } },
      ],
    }),
    { surfaceOp: 'append' },
  );
  session.append('step/end', { turn: 1, step: 1 });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  await stale.mioKernel.flush(session);
  await writer.dispose();
  const store = await recover();
  const engine = createDshConversationEngine(next, {
    databaseURL: conversationDb.url,
    ...modelOptions,
  });
  const service = createConversationService(
    store,
    engine,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      strict: protect,
      available: (owner, id, assetIds) =>
        storage.protectAvailableConversationAssets(owner, id, assetIds),
    },
  );
  onTestFinished(() => service.close());
  expect(await service.request(f.actor, conversationId, requestId)).toMatchObject({
    status: 'unknown',
    error: 'PROCESS_INTERRUPTED',
  });
  const sources = [{ type: 'conversation', read: service.storageHolders }];
  const { gc } = media(f.pool, f.objects, sources);
  await storage.reconcileOwner(f.ownerId, sources);
  expect(await holders(f.ownerId, 'conversation', conversationId)).toEqual([written]);
  expect(await gc.inspect(f.ownerId, written)).toBeNull();
  expect(await gc.inspect(f.ownerId, abandoned)).toMatchObject({ assetId: abandoned });
});

it('serializes real material registration against a claim after media preflight', async () => {
  const data = await sharp({
    create: { width: 300, height: 300, channels: 3, background: 'blue' },
  })
    .png()
    .toBuffer();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const gatedAsset = randomUUID();
  const lookup = new Map<string, string>();
  const f = await materialFixture({
    readMaterialSource: async (_owner, assetId) => ({
      assetId,
      rawKey: lookup.get(assetId)!,
      rawEtag: 'fixture-etag',
      size: data.length,
      contentType: 'image/png',
      etagDigest: 'b'.repeat(64),
      sourceDigest: 'a'.repeat(64),
      data,
    }),
    materialUrl: async (_owner, source) => {
      if (source.assetId === gatedAsset) {
        reached.resolve();
        await release.promise;
      }
      return `https://cos.invalid/${source.rawKey}`;
    },
  });
  onTestFinished(() => f.close());
  const objects: AssetObjectStore = {
    uploadUrl: () => {
      throw new Error('unexpected upload');
    },
    downloadUrl: () => {
      throw new Error('unexpected download');
    },
    head: async () => {
      throw new Error('unexpected COS HEAD');
    },
    copy: async () => {
      throw new Error('unexpected copy');
    },
    delete: async () => {
      throw new Error('unexpected delete');
    },
  };
  const { gc, releaseUpload } = media(f.pool, objects);
  const addAsset = async (id = randomUUID()) => {
    const key = `mio/raw/${id}/${randomUUID()}`;
    await f.pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
        VALUES($1,$2,'fixture.png','image/png',$3,$4,$5,'ready',now())`,
      [id, f.actor.userId, data.length, `mio/staging/${id}`, key],
    );
    lookup.set(id, key);
    await releaseUpload(f.actor.userId, id);
    return id;
  };
  const firstAsset = await addAsset();
  await addAsset(gatedAsset);
  const group = await f.create();
  const http = await loopback();
  http.server.on(
    'request',
    createMaterialHandler(f.service, async () => f.actor, [http.origin]),
  );
  const register = (assetId: string, requestId = randomUUID()) =>
    http.call(`/api/v1/materials/groups/${group.groupId}/materials`, 'POST', {
      assetId,
      requestId,
    });
  expect((await register(firstAsset)).status).toBe(201);
  expect(await gc.inspect(f.actor.userId, firstAsset)).toBeNull();
  const lateRequest = randomUUID();
  const late = register(gatedAsset, lateRequest);
  try {
    await reached.promise;
    expect(await gc.inspect(f.actor.userId, gatedAsset)).toMatchObject({ assetId: gatedAsset });
  } finally {
    release.resolve();
  }
  await missing(await late);
  expect(
    await f.pool.query(
      "SELECT 1 FROM mio_material_operations WHERE owner_id=$1 AND kind='register_material' AND request_id=$2",
      [f.actor.userId, lateRequest],
    ),
  ).toMatchObject({ rowCount: 0 });
  expect(
    f.transport.mock.calls.filter(
      ([url]) => new URL(String(url)).searchParams.get('Action') === 'CreateAsset',
    ),
  ).toHaveLength(1);
});
