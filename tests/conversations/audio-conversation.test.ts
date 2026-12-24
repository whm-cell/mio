import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as Mio from '../../src/plugin.ts';
import * as Auth from '../../src/auth/service.ts';
import type { Authentication } from '../../src/auth/service.ts';
import * as AudioMedia from '../../src/audio/media.ts';
import * as Cos from '../../src/integrations/cos.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { createAudioJobService } from '../../src/audio/jobs/service.ts';
import { submitAudio } from '../../src/integrations/onelink/audio.ts';
import { createProviderBridge } from '../../src/custom-providers/bridge/index.ts';
import { createCustomProviderStore } from '../../src/custom-providers/storage/index.ts';
import {
  readCustomProviderPolicy,
  writeCustomProviderPolicy,
} from '../../src/custom-providers/storage/policy.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import { withLocalTestBroker } from '../support/local-broker-fixture.ts';
import { expect, it, vi } from 'vitest';
import type { AudioJobView } from '../../src/audio/contracts.ts';
import type { FrozenAudioContext } from '../../src/audio/jobs/service.ts';
import type {
  Conversation,
  ConversationAudioTools,
  HistoryPage,
  Receipt,
} from '../../src/conversations/contracts.ts';
import { createConversationHandler } from '../../src/conversations/http.ts';
import { checkConversationSchema, conversationSchemaSQL } from '../../src/conversations/schema.ts';
import { createConversationService } from '../../src/conversations/service.ts';
import { createConversationStore } from '../../src/conversations/store.ts';
import { authorizeConversationAudioTools } from '../../src/dsh/policy.ts';
import { parseAudioJobPresentationMeta } from '../../src/dsh/audio-tools.ts';
import { installConversationTitles } from '../../src/dsh/conversation-titles.ts';
import { createDshConversationEngine } from '../../src/dsh/conversations.ts';
import { authDatabase } from '../support/auth-database.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import { ONELINK_ORIGIN } from '../../src/integrations/onelink/models.ts';
import { protocolResponse } from '../onelink/fixture.ts';
import { makeChatRouteFixture } from '../providers/fixtures/onelink-routes-fixture.ts';
import { kernelRuntime, ScriptedModel, textResponse } from '../support/kernel-runtime.ts';

const base = '/api/v1/conversations';
const localRequestTimeoutMs = 5_000;
const voiceA = randomUUID();
const voiceB = randomUUID();
const sourceAsset = randomUUID();
const ttsModel = 'onelink:model:' + randomUUID();
const cloneModel = 'onelink:model:' + randomUUID();
const sample = {
  assetId: sourceAsset,
  authorized: true,
  name: '测试样本',
  auditionText: '试听测试',
} as const;
const fingerprint = 'fixture-asset-fingerprint';

function job(kind: 'tts' | 'clone' = 'tts'): AudioJobView {
  return {
    jobId: randomUUID(),
    kind,
    status: 'queued',
    errorCode: null,
    errorMessage: null,
    recordId: null,
    voiceRef: null,
    text: '公开卡片正文',
    parameters: null,
    recoverable: false,
    cancelRequested: false,
    assetIds: [],
    outputs: [],
  };
}

const chatModelId = 'audio-conversation-chat-fixture';
const chatKey = 'synthetic-owner-only-chat-key';

function tool(name: string, args: Record<string, unknown>) {
  return () => {
    const chunk = { id: 'chatcmpl_fixture', object: 'chat.completion.chunk', model: chatModelId };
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
                function: { name, arguments: JSON.stringify(args) },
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
        headers: { 'content-type': 'text/event-stream', 'x-request-id': 'fixture-audio-chat' },
      },
    );
  };
}

function fixtureAudio() {
  const create = vi.fn<ConversationAudioTools['create']>(async () => ({
    created: true,
    job: job(),
  }));
  const clone = vi.fn<ConversationAudioTools['clone']>(async () => ({
    created: true,
    job: job('clone'),
  }));
  const freeze = vi.fn<ConversationAudioTools['freezeContext']>(async (_actor, raw) => {
    const value = structuredClone(raw as FrozenAudioContext);
    if (value.sample) value.sample.fingerprint = fingerprint;
    return value;
  });
  return {
    create,
    clone,
    freezeContext: freeze,
    async listModels() {
      return [];
    },
    async listVoices() {
      return { items: [] };
    },
    async get() {
      return job();
    },
    async resolveVoice(_actor, voiceRef) {
      return { voiceRef, name: voiceRef === voiceA ? 'A' : 'B' };
    },
  } satisfies ConversationAudioTools;
}

async function openEvents(origin: string, id: string) {
  const abort = new AbortController();
  const deadline = setTimeout(
    () => abort.abort(new Error('Audio SSE handshake timed out')),
    localRequestTimeoutMs,
  );
  const response = await fetch(`${origin}${base}/${id}/events`, {
    headers: { origin, cookie: 'synthetic=owner' },
    signal: abort.signal,
  }).finally(() => clearTimeout(deadline));
  expect(response.status, 'audio SSE handshake').toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const received: Record<string, unknown>[] = [];
  const reading = (async () => {
    let pending = '';
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        pending += decoder.decode(next.value, { stream: true });
        for (let end = pending.indexOf('\n\n'); end >= 0; end = pending.indexOf('\n\n')) {
          const data = pending
            .slice(0, end)
            .split('\n')
            .find((line) => line.startsWith('data: '));
          if (data) received.push(JSON.parse(data.slice(6)) as Record<string, unknown>);
          pending = pending.slice(end + 2);
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) throw error;
    } finally {
      reader.releaseLock();
    }
  })();
  void reading.catch(() => {});
  return {
    received,
    close: () => {
      if (!abort.signal.aborted) {
        // Release a pending reader even if the client socket has not processed the abort yet.
        void reader.cancel().catch(() => {});
        abort.abort();
      }
      return reading;
    },
  };
}

it('runs the audio conversation through HTTP, PostgreSQL, native DSH tools, durable cards and fork/reconnect', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  const root = await mkdtemp(join(tmpdir(), 'mio-audio-conversation-'));
  const script: ((request: Request) => Response)[] = [
    tool('select_audio_voice', { voiceRef: voiceB }),
    (request) => protocolResponse(request, '已选 B'),
    tool('submit_audio_job', { text: '原正文', voiceRef: voiceB }),
    tool('clone_audio_voice', {}),
    tool('clone_audio_voice', { modelRef: cloneModel }),
    (request) => protocolResponse(request, '请在本轮提供授权样本'),
    tool('select_audio_voice', { voiceRef: voiceB }),
    tool('submit_audio_job', { text: '分叉后重配', voiceRef: voiceB }),
  ];
  const legacyModel = new ScriptedModel([textResponse('普通 legacy 回复')]);
  const audio = fixtureAudio();
  const ctx = await kernelRuntime(root, legacyModel);
  const realFetch = globalThis.fetch;
  const advertised: { name?: string }[][] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const target = new URL(request.url);
    if (target.origin !== ONELINK_ORIGIN) {
      if (target.hostname !== '127.0.0.1') throw new Error('Unexpected fixture network target');
      return realFetch(request);
    }
    expect(target.pathname).toBe('/v1/chat/completions');
    expect(request.headers.get('authorization')).toBe(`Bearer ${chatKey}`);
    const body = (await request.clone().json()) as {
      model: string;
      tools?: { function?: { name?: string } }[];
    };
    expect(body.model).toBe(chatModelId);
    advertised.push(body.tools?.map((entry) => entry.function ?? {}) ?? []);
    const next = script.shift();
    if (!next) throw new Error('Unexpected OneLink call');
    return next(request);
  });
  await ctx.inject(['sessions', 'sessionProjections', 'agents'], async (titleCtx) => {
    await installConversationTitles(titleCtx);
  });
  const server = createServer();
  await pool.query(conversationSchemaSQL);
  const legacyId = randomUUID();
  const actor = { userId: randomUUID(), sessionId: 'fixture-session' };
  await pool.query(`ALTER TABLE mio_conversations DROP CONSTRAINT mio_conversations_purpose_check,
    ADD CONSTRAINT mio_conversations_purpose_check CHECK(purpose IN ('general','drama-script'))`);
  await pool.query(
    `INSERT INTO mio_conversations(id,owner_id,dsh_session_id,state) VALUES($1,$2,$3,'ready')`,
    [legacyId, actor.userId, `mio-${legacyId}`],
  );
  await expect(checkConversationSchema(pool)).rejects.toThrow('conversation purpose constraint');
  await pool.query(conversationSchemaSQL);
  await pool.query(conversationSchemaSQL);
  await pool.query(providerSchemaSQL + customProviderSchemaSQL + assetSchemaSQL);
  const providerConfig = {
    databaseURL: database.url,
    masterKey: randomBytes(32),
    masterKeyId: 'audio-conversation-fixture',
  };
  const providerStore = await createProviderStore(providerConfig);
  const providers = createProviderService(providerStore, providerConfig, async () =>
    Response.json({ data: [{ id: chatModelId }] }),
  );
  await providers.save(actor, 0, chatKey);
  await providers.discover(actor);
  await providerStore.importRoutes(makeChatRouteFixture(chatModelId, 'openai'));
  const chatModelRef = (await providers.catalog(actor, 'chat')).items[0]!.modelRef;
  const custom = await createCustomProviderStore(providerConfig);
  const bridge = createProviderBridge(providers, providerStore, custom, false, false);
  const policy = await custom.policy();
  await writeCustomProviderPolicy(pool, {
    expectedRevision: policy.revision,
    enabled: true,
    allowLoopback: true,
    updatedBy: 'native-tool-fixture',
  });
  const card = await custom.createProvider(actor.userId, {
    displayName: 'Native tool TTS only',
    baseUrl: 'http://127.0.0.1:1/v1',
    authMode: 'bearer',
    defaultProtocol: 'openai-chat',
    apiKey: 'native-tool-synthetic',
  });
  const customModel = (
    await custom.createModel(actor.userId, card.id, {
      rawModelId: 'custom-tool-speech',
      usage: 'voice',
      operation: 'audio.tts',
      driver: 'minimax-tts',
      isDefault: true,
    })
  ).model;
  const nativeAssets = new AssetStore(pool);
  const nativeOwned = vi.spyOn(nativeAssets, 'owned');
  const nativeHead = vi.fn(async () => {
    throw new Error('unexpected custom clone sample HEAD');
  });
  const nativeInspect = vi.fn(async () => {
    throw new Error('unexpected custom clone inspection');
  });
  const nativeSubmit = vi.fn(submitAudio);
  const nativeJobs = createAudioJobService(
    providers.audioStore,
    bridge,
    {
      head: nativeHead,
      readMedia: async () => {
        throw new Error('unexpected sample read');
      },
      uploadUrl: () => {
        throw new Error('unexpected upload URL');
      },
      downloadUrl: () => {
        throw new Error('unexpected download URL');
      },
      copy: async () => {
        throw new Error('unexpected object copy');
      },
      delete: async () => {
        throw new Error('unexpected object deletion');
      },
    },
    { inspect: nativeInspect, close: async () => {} },
    nativeAssets,
    { submit: nativeSubmit, pollMs: 5 },
  );
  const nativeClone = vi.fn(nativeJobs.cloneFromTool);
  const legacyClone = audio.clone.getMockImplementation()!;
  audio.clone.mockImplementation((owner, input, expectedFingerprint) =>
    (input as { modelRef?: string }).modelRef === customModel.modelRef
      ? nativeClone(owner, input, expectedFingerprint)
      : legacyClone(owner, input, expectedFingerprint),
  );
  const config = { databaseURL: database.url, byok: true };
  const engine = createDshConversationEngine(ctx, config, undefined, undefined, audio);
  const legacyEngine = createDshConversationEngine(
    ctx,
    { databaseURL: database.url, provider: 'mio-test-only', model: 'scripted' },
    undefined,
    undefined,
    audio,
  );
  const store = await createConversationStore(database.url);
  const service = createConversationService(store, engine, providers, undefined, undefined, audio);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server unavailable');
  const origin = `http://127.0.0.1:${address.port}`;
  const handler = createConversationHandler(
    service,
    async (headers) => {
      if (headers.get('cookie') === 'synthetic=owner') return actor;
      return { userId: 'other-fixture', sessionId: 'other-fixture' };
    },
    [origin],
  );
  server.on('request', handler.handler);
  const call = (path: string, method = 'GET', input?: unknown, owner = true) =>
    fetch(`${origin}${base}${path}`, {
      method,
      signal: AbortSignal.timeout(localRequestTimeoutMs),
      headers: {
        origin,
        cookie: owner ? 'synthetic=owner' : 'synthetic=stranger',
        'content-type': 'application/json',
      },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    });
  const create = async (purpose?: 'audio' | 'drama-script') => {
    const response = await call('', 'POST', { purpose, modelRef: chatModelRef });
    expect(response.status).toBe(201);
    return response.json() as Promise<Conversation>;
  };
  const terminal = async (id: string, requestId: string) =>
    vi.waitFor(
      async () => {
        const response = await call(`/${id}/requests/${requestId}`);
        expect(response.status).toBe(200);
        expect(((await response.json()) as Receipt).status, requestId).toBe('completed');
      },
      { timeout: 5000, interval: 25 },
    );
  const streams: Awaited<ReturnType<typeof openEvents>>[] = [];
  try {
    const general = await create();
    const drama = await create('drama-script');
    const recording = await create('audio');
    const id = recording.id;
    const legacy = createConversationService(
      store,
      legacyEngine,
      undefined,
      undefined,
      undefined,
      audio,
    );
    await expect(legacy.create(actor, undefined, 'audio')).rejects.toMatchObject({
      code: 'AUDIO_UNAVAILABLE',
    });
    await expect(
      Promise.resolve().then(() => legacy.send(actor, id, 'legacy-unbound', '尝试无绑定工具')),
    ).rejects.toMatchObject({ code: 'AUDIO_UNAVAILABLE' });
    await legacyEngine.create('legacy-direct');
    expect(
      await legacyEngine.run(
        'legacy-direct',
        'legacy-audio-attempt',
        '尝试无绑定工具',
        async () => {},
        () => {},
        undefined,
        [],
        undefined,
        undefined,
        {
          purpose: 'audio',
          audio: {
            userId: actor.userId,
            conversationId: id,
            requestId: 'legacy-audio-attempt',
            audioContext: {},
            audioSelection: { voiceRef: voiceA, name: 'A', revision: 1 },
            selectAudioVoice: vi.fn(),
          },
        },
      ),
    ).toBe('completed');
    expect((legacyModel.requests[0]?.tools ?? []).some(({ name }) => name.includes('audio'))).toBe(
      false,
    );
    expect(audio.create).not.toHaveBeenCalled();
    expect(recording).toMatchObject({
      purpose: 'audio',
      audioSelection: { voiceRef: null, name: null, revision: 0 },
    });
    const ordinary = ((await (await call('')).json()) as { items: Conversation[] }).items;
    expect(new Set(ordinary.map((item) => item.id))).toEqual(
      new Set([general.id, drama.id, legacyId]),
    );
    expect(
      ((await (await call('?purpose=audio')).json()) as { items: Conversation[] }).items.map(
        (item) => item.id,
      ),
    ).toEqual([id]);
    expect(
      (
        await call(`/${general.id}/messages`, 'POST', {
          requestId: 'wrong-purpose',
          text: 'no',
          audioContext: {},
        })
      ).status,
    ).toBe(400);
    const patch = (voiceRef: string, expectedRevision: number, owner = true) =>
      call(`/${id}/audio-selection`, 'PATCH', { voiceRef, expectedRevision }, owner);
    expect((await patch(voiceA, 0, false)).status).toBe(404);
    const competing = await Promise.all([patch(voiceA, 0), patch(voiceB, 0)]);
    expect(competing.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await competing.find((r) => r.status === 409)!.json()).toMatchObject({
      error: { code: 'AUDIO_SELECTION_CONFLICT' },
    });
    const selectedA = (await (await patch(voiceA, 1)).json()) as {
      revision: number;
      voiceRef: string;
    };
    expect(selectedA.voiceRef).toBe(voiceA);

    const live = await openEvents(origin, id);
    streams.push(live);
    await vi.waitFor(() =>
      expect(live.received, 'audio live stream').toContainEqual(
        expect.objectContaining({ type: 'snapshot', audioSelection: selectedA }),
      ),
    );
    expect(
      (await call(`/${id}/messages`, 'POST', { requestId: 'voice-switch', text: '换成 B' })).status,
    ).toBe(202);
    await terminal(id, 'voice-switch');
    expect(audio.create).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(live.received, 'audio live stream').toContainEqual(
        expect.objectContaining({
          type: 'audio-selection',
          selection: { voiceRef: voiceB, name: 'B', revision: selectedA.revision + 1 },
        }),
      ),
    );
    const firstHistory = (await (await call(`/${id}/history`)).json()) as HistoryPage;
    const cutoff = firstHistory.items.findLast((item) => item.role === 'status')!.seq;

    const input = {
      requestId: 'voice-redo',
      text: '用 B 重配上一条',
      audioContext: { modelRef: ttsModel },
    };
    expect((await call(`/${id}/messages`, 'POST', input)).status).toBe(202);
    await vi.waitFor(() =>
      expect(live.received, 'audio live stream').toContainEqual(
        expect.objectContaining({
          type: 'tool',
          tool: 'submit_audio_job',
          requestId: input.requestId,
          job: expect.objectContaining({ status: 'queued' }),
        }),
      ),
    );
    await live.close();
    await terminal(id, input.requestId);
    expect(audio.create).toHaveBeenCalledExactlyOnceWith(
      { userId: actor.userId },
      expect.objectContaining({ modelRef: ttsModel, voiceRef: voiceB, text: '原正文' }),
    );
    const reconnected = await openEvents(origin, id);
    streams.push(reconnected);
    await vi.waitFor(() =>
      expect(reconnected.received, 'audio reconnect snapshot').toContainEqual(
        expect.objectContaining({
          type: 'snapshot',
          receipt: expect.objectContaining({ requestId: input.requestId, status: 'completed' }),
        }),
      ),
    );
    const pendingLookups = audio.freezeContext.mock.calls.length;
    expect(await (await call(`/${id}/messages`, 'POST', input)).json()).toMatchObject({
      requestId: input.requestId,
      status: 'completed',
    });
    expect(
      (await call(`/${id}/messages`, 'POST', { ...input, audioContext: { modelRef: cloneModel } }))
        .status,
    ).toBe(409);
    expect(audio.freezeContext).toHaveBeenCalledTimes(pendingLookups);
    const history = (await (await call(`/${id}/history`)).json()) as HistoryPage;
    expect(history.items).toContainEqual(
      expect.objectContaining({
        role: 'tool',
        tool: 'submit_audio_job',
        job: expect.objectContaining({ text: '公开卡片正文' }),
      }),
    );

    const clone = {
      requestId: 'voice-clone',
      text: '使用授权样本复刻',
      audioContext: { modelRef: cloneModel, sample },
    };
    expect((await call(`/${id}/messages`, 'POST', clone)).status).toBe(202);
    await terminal(id, 'voice-clone');
    expect(audio.clone).toHaveBeenCalledExactlyOnceWith(
      { userId: actor.userId },
      expect.objectContaining({
        modelRef: cloneModel,
        sampleAssetId: sourceAsset,
        sampleAuthorization: true,
      }),
      fingerprint,
    );
    const frozen = await pool.query(
      'SELECT audio_context FROM mio_conversation_requests WHERE conversation_id=$1 AND request_id=$2',
      [id, clone.requestId],
    );
    expect(frozen.rows[0]!.audio_context).toMatchObject({
      sample: { assetId: sourceAsset, fingerprint },
    });

    const forkResponse = await call(`/${id}/forks`, 'POST', {
      requestId: 'audio-fork',
      turnEndSeq: cutoff,
    });
    expect(forkResponse.status).toBe(201);
    const fork = (await forkResponse.json()) as Conversation;
    expect(fork).toMatchObject({
      purpose: 'audio',
      forkedFromConversationId: id,
      forkedUntilSeq: cutoff,
      audioSelection: { voiceRef: null, name: null, revision: 0 },
    });
    const forkHistory = (await (await call(`/${fork.id}/history`)).json()) as HistoryPage;
    expect(forkHistory.items.filter((item) => item.role === 'tool')).toEqual([]);
    const verifyOldVoice = await call(`/${fork.id}/messages`, 'POST', {
      requestId: 'fork-old-voice',
      text: '使用原来的音色',
      audioContext: { modelRef: ttsModel, voiceRef: voiceB },
    });
    expect(verifyOldVoice.status).toBe(409);
    expect(await verifyOldVoice.json()).toMatchObject({
      error: { code: 'AUDIO_SELECTION_CONFLICT' },
    });
    expect(audio.create).toHaveBeenCalledTimes(1);
    expect(
      (
        await call(`/${fork.id}/messages`, 'POST', {
          requestId: 'fork-clone',
          text: '复刻上次样本',
        })
      ).status,
    ).toBe(202);
    await terminal(fork.id, 'fork-clone');
    expect(audio.clone).toHaveBeenCalledTimes(1);
    expect(
      (
        await call(`/${fork.id}/messages`, 'POST', {
          requestId: 'fork-confirm-voice',
          text: '换 B 并配音',
          audioContext: { modelRef: ttsModel },
        })
      ).status,
    ).toBe(202);
    await terminal(fork.id, 'fork-confirm-voice');
    expect(audio.create).toHaveBeenCalledTimes(2);
    expect(audio.create).toHaveBeenLastCalledWith(
      { userId: actor.userId },
      expect.objectContaining({ voiceRef: voiceB, text: '分叉后重配' }),
    );

    // This native-tool layer intentionally uses the existing authorized frozen-context
    // fixture. The separate full-plugin test below checks real ingress preflight.
    script.push(
      tool('clone_audio_voice', {}),
      (request) => protocolResponse(request, 'Custom cloning is unavailable'),
      tool('clone_audio_voice', {}),
      (request) => protocolResponse(request, 'Custom providers are disabled'),
    );
    for (const [enabled, code, status] of [
      [true, 'MODEL_USAGE_UNSUPPORTED', 409],
      [false, 'CUSTOM_PROVIDER_DISABLED', 403],
    ] as const) {
      if (!enabled) {
        const current = await custom.policy();
        await writeCustomProviderPolicy(pool, {
          expectedRevision: current.revision,
          enabled: false,
          allowLoopback: true,
          updatedBy: 'native-tool-fixture',
        });
      }
      const requestId = enabled ? 'custom-clone-native' : 'custom-clone-disabled-native';
      expect(
        (
          await call(`/${id}/messages`, 'POST', {
            requestId,
            text: 'Use this authorized sample',
            audioContext: { modelRef: customModel.modelRef, sample },
          })
        ).status,
      ).toBe(202);
      await terminal(id, requestId);
      const observed = nativeClone.mock.results.at(-1)!;
      expect(observed.type).toBe('return');
      await expect(observed.value).rejects.toMatchObject({ code, status });
      expect(nativeClone).toHaveBeenLastCalledWith(
        { userId: actor.userId },
        expect.objectContaining({
          modelRef: customModel.modelRef,
          sampleAssetId: sourceAsset,
          sampleAuthorization: true,
        }),
        fingerprint,
      );
    }
    expect(nativeClone).toHaveBeenCalledTimes(2);
    expect(nativeOwned).not.toHaveBeenCalled();
    expect(nativeHead).not.toHaveBeenCalled();
    expect(nativeInspect).not.toHaveBeenCalled();
    expect(nativeSubmit).not.toHaveBeenCalled();
    expect(
      (await pool.query('SELECT id FROM mio_audio_jobs WHERE owner_id=$1', [actor.userId])).rows,
    ).toEqual([]);

    expect(script).toHaveLength(0);
    expect(
      advertised.every(
        (tools) =>
          tools.some((item) => item.name === 'submit_audio_job') &&
          !tools.some((item) => item.name === 'submit_image_job'),
      ),
    ).toBe(true);
  } finally {
    handler.close();
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await Promise.all([stopped, ...streams.map((stream) => stream.close())]);
    await service.close();
    await legacyEngine.close();
    await nativeJobs.close();
    await bridge.voices.close();
    await custom.close();
    await providers.close();
    vi.unstubAllGlobals();
    await ctx.fiber.dispose();
    await pool.end();
    await database.close();
    await rm(root, { recursive: true, force: true });
  }
}, 25_000);

it('authorizes one audio submit across tool names and only for the active audio agent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mio-audio-guard-'));
  const ctx = await kernelRuntime(root, new ScriptedModel([]));
  const other = await ctx.mioKernel.create('ordinary', {});
  let revoke: (() => void) | undefined;
  const handle = await ctx.mioKernel.create('audio', {}, (agentCtx, agent) => {
    revoke = authorizeConversationAudioTools(agentCtx, agent);
  });
  const exec = (name: string, agent = handle.agent) =>
    Object.freeze({
      name,
      agent,
      signal: new AbortController().signal,
    }) as unknown as ToolExecution;
  try {
    expect(ctx.tools.checkGuards(exec('submit_audio_job', other.agent))).toContain(
      'MIO_TOOL_DENIED',
    );
    expect(ctx.tools.checkGuards(exec('submit_image_job'))).toContain('MIO_TOOL_DENIED');
    const first = exec('submit_audio_job');
    expect(ctx.tools.checkGuards(first)).toBeUndefined();
    expect(ctx.tools.checkGuards(first)).toBeUndefined();
    expect(ctx.tools.checkGuards(exec('clone_audio_voice'))).toContain('one audio submission');
    expect(ctx.tools.checkGuards(exec('get_audio_job'))).toBeUndefined();
    revoke?.();
    expect(ctx.tools.checkGuards(exec('get_audio_job'))).toContain('MIO_TOOL_DENIED');
  } finally {
    await other.dispose();
    await handle.dispose();
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('validates durable audio cards without leaking provider metadata or sample identity', () => {
  const { errorMessage, ...card } = job('clone');
  const confirmed = {
    ...card,
    status: 'failed',
    errorCode: 'AUDIO_AUDITION_MISSING',
    upstreamConfirmed: true,
  };
  const metadata = { kind: 'mio.audio-job', tool: 'clone_audio_voice', job: confirmed };
  expect(
    parseAudioJobPresentationMeta({ ...metadata, job: { ...confirmed, errorMessage } }),
  ).toBeNull();
  expect(parseAudioJobPresentationMeta(metadata)).toMatchObject({
    job: { upstreamConfirmed: true },
  });
  expect(
    parseAudioJobPresentationMeta({
      ...metadata,
      job: { ...confirmed, sample, providerKey: 'invalid' },
    }),
  ).toBeNull();
});

it('runs real audio tools and public TTS through the full plugin, then isolates workbench history', async () => {
  await withLocalTestBroker(async (broker) => {
    const database = await authDatabase();
    const pool = new Pool({ connectionString: database.url });
    const root = await mkdtemp(join(tmpdir(), 'mio-workbench-audio-plugin-'));
    const ctx = await kernelRuntime(root, new ScriptedModel([]));
    const actor = { userId: randomUUID(), sessionId: 'workbench-audio-fixture' };
    try {
      for (const sql of [
        assetSchemaSQL,
        computeSchemaSQL,
        providerSchemaSQL,
        customProviderSchemaSQL,
        conversationSchemaSQL,
      ])
        await pool.query(sql);
      const config = {
        databaseURL: database.url,
        masterKey: randomBytes(32),
        masterKeyId: 'workbench-audio-fixture',
      };
      const modelId = 'speech-2.8-turbo';
      const providerStore = await createProviderStore(config);
      const setup = createProviderService(providerStore, config, async () =>
        Response.json({ data: [{ id: chatModelId }, { id: modelId }] }),
      );
      let chatModelRef: string, audioModelRef: string, systemVoiceRef: string;
      try {
        await setup.save(actor, 0, chatKey);
        await setup.discover(actor);
        await providerStore.importRoutes([
          makeChatRouteFixture(chatModelId, 'openai'),
          makeAudioRouteFixture(modelId),
          makeAudioRouteFixture(modelId, 'audio.clone'),
        ]);
        chatModelRef = (await setup.catalog(actor, 'chat')).items[0]!.modelRef;
        audioModelRef = (await setup.listAudioModels(actor, 'tts'))[0]!.modelRef;
        systemVoiceRef = (
          await pool.query<{ id: string }>(
            `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq)
             SELECT id,'system','fixture-system','合成样本','[]',1
             FROM mio_provider_configs WHERE owner_id=$1 RETURNING id`,
            [actor.userId],
          )
        ).rows[0]!.id;
      } finally {
        await setup.close();
      }

      const bytes = Buffer.from('controlled audio object');
      const sampleId = randomUUID();
      const sampleKey = `mio/raw/${sampleId}/${randomUUID()}`;
      const sampleTag = '"sample"';
      const digest = createHash('sha256').update(bytes).digest('hex');
      const objects = new Map([
        [sampleKey, { bytes, etag: sampleTag, sha256: digest, contentType: 'audio/wav' }],
      ]);
      await pool.query(
        `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,raw_key,state,source_etag,expires_at)
         VALUES($1,$2,'sample.wav','audio/wav',$3,$4,'ready',$5,now())`,
        [sampleId, actor.userId, bytes.length, sampleKey, sampleTag],
      );
      const sampleRead = vi.fn(async (key: string, etag: string) => {
        const object = objects.get(key)!;
        expect(object.etag).toBe(etag);
        return object.bytes;
      });
      vi.spyOn(Cos, 'createCosStorage').mockReturnValue({
        head: async (key: string) => {
          const object = objects.get(key);
          if (!object)
            throw Object.assign(new Error('fixture object missing'), { statusCode: 404 });
          return { size: object.bytes.length, etag: object.etag, sha256: object.sha256 };
        },
        readMedia: async () => {
          throw new Error('unexpected general media read');
        },
        originalUrl: () => 'https://cos.fixture/synthetic-original',
        readAudio: sampleRead,
        ensureAudioPrivate: async () => {},
        putAudio: async (key: string, value: Uint8Array, format: string, sha256: string) => {
          const etag = '"' + randomUUID() + '"';
          const contentType = format === 'mp3' ? 'audio/mpeg' : `audio/${format}`;
          objects.set(key, { bytes: Buffer.from(value), etag, sha256, contentType });
          return { key, sizeBytes: value.length, sha256, etag, contentType };
        },
        downloadUrl: () => 'https://cos.fixture/synthetic-preview',
      } as unknown as ReturnType<typeof Cos.createCosStorage>);
      vi.spyOn(AudioMedia, 'createAudioMediaClient').mockReturnValue({
        async compose() {
          throw new Error('conversation audio must not compose segments');
        },
        inspect: async ({ key, etag, purpose }) => {
          const object = objects.get(key)!;
          expect(object.etag).toBe(etag);
          return {
            ...(object.contentType === 'audio/mpeg'
              ? ({ durationMs: 4000, format: 'mp3', mimeType: 'audio/mpeg', codec: 'mp3' } as const)
              : ({
                  durationMs: purpose === 'sample' ? 14000 : 1200,
                  format: 'wav',
                  mimeType: 'audio/wav',
                  codec: 'pcm_s16le',
                } as const)),
            sampleRate: 16000,
            channels: 1,
            sizeBytes: object.bytes.length,
            sha256: object.sha256,
          };
        },
        close: async () => {},
      });
      vi.spyOn(Auth, 'createAuthentication').mockResolvedValue({
        setDeletionDomains: () => {},
        identity: async (headers: Headers) =>
          headers.get('cookie') === 'session=fixture' ? actor : null,
        close: async () => {},
      } as unknown as Authentication);
      const script = [
        tool('submit_audio_job', { text: '工具配音' }),
        tool('clone_audio_voice', {}),
      ];
      const wire: { path: string; text: string }[] = [];
      const realFetch = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.hostname === '127.0.0.1') return realFetch(request);
        expect(url.origin).toBe(ONELINK_ORIGIN);
        expect(request.method).toBe('POST');
        if (url.pathname === '/v1/chat/completions') {
          const response = script.shift();
          if (!response) throw new Error('unexpected conversation step');
          return response();
        }
        if (url.pathname === '/minimax/v1/t2a_pro/voice_clone') {
          const form = await request.formData();
          expect(form.get('file')).toBeInstanceOf(Blob);
          wire.push({ path: 'clone', text: String(form.get('audition_text')) });
        } else {
          expect(url.pathname).toBe('/minimax/v1/t2a_v2');
          wire.push({ path: 'tts', text: (await request.json()).text });
        }
        return Response.json({
          base_resp: { status_code: 0 },
          data: { audio: bytes.toString('hex') },
        });
      });

      await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
      const origin = ctx.webServer.getOrigin();
      for (const [key, value] of Object.entries({
        MIO_API_TOKEN: randomBytes(32).toString('hex'),
        MIO_AUTH_DATABASE_URL: database.url,
        MIO_AUTH_BASE_URL: origin,
        MIO_AUTH_SECRET: randomBytes(40).toString('hex'),
        MIO_AUTH_ALLOWED_ORIGINS: JSON.stringify([origin]),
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
        MIO_CONVERSATIONS_DATABASE_URL: database.url,
      }))
        vi.stubEnv(key, value);
      await ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
      const call = (path: string, method = 'GET', body?: unknown) =>
        fetch(origin + path, {
          method,
          signal: AbortSignal.timeout(8000),
          headers: {
            origin,
            cookie: 'session=fixture',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      const added = await call(base, 'POST', { purpose: 'audio', modelRef: chatModelRef });
      expect(added.status, await added.clone().text()).toBe(201);
      const conversation = base + '/' + (await added.json()).id;
      expect(
        (
          await call(conversation + '/audio-selection', 'PATCH', {
            voiceRef: systemVoiceRef,
            expectedRevision: 0,
          })
        ).status,
      ).toBe(200);
      const settle = async (id: string): Promise<AudioJobView> => {
        let job: AudioJobView;
        await vi.waitFor(
          async () => {
            const response = await call('/api/v1/audio/jobs/' + id);
            expect(response.status).toBe(200);
            job = await response.json();
            expect(job).toMatchObject({ status: 'ready', errorCode: null });
          },
          { timeout: 6000, interval: 30 },
        );
        return job!;
      };
      const toolJob = async (
        requestId: string,
        name: 'submit_audio_job' | 'clone_audio_voice',
        audioContext: object,
      ) => {
        const response = await call(conversation + '/messages', 'POST', {
          requestId,
          text: '测试音频工具',
          audioContext,
        });
        expect(response.status, await response.clone().text()).toBe(202);
        await vi.waitFor(
          async () => {
            const receipt = await call(conversation + '/requests/' + requestId);
            expect(await receipt.json()).toMatchObject({ status: 'completed' });
          },
          { timeout: 6000, interval: 30 },
        );
        const history: HistoryPage = await (await call(conversation + '/history')).json();
        const item = history.items.find((i) => i.role === 'tool' && i.tool === name);
        expect(item?.role).toBe('tool');
        if (item?.role !== 'tool') throw new Error('tool result missing');
        return settle(item.job.jobId);
      };
      const tts = await toolJob('tool-tts', 'submit_audio_job', { modelRef: audioModelRef });
      const clone = await toolJob('tool-clone', 'clone_audio_voice', {
        modelRef: audioModelRef,
        sample: {
          assetId: sampleId,
          authorized: true,
          name: '工具音色',
          auditionText: '工具的原始试听文案',
        },
      });
      expect(clone.voiceRef).toBeTypeOf('string');
      const text = '公开配音<#0.1#>完成。';
      const posted = await call('/api/v1/audio/jobs', 'POST', {
        requestId: randomUUID(),
        modelRef: audioModelRef,
        voiceRef: clone.voiceRef,
        text,
        mode: 'standard',
      });
      expect(posted.status, await posted.clone().text()).toBe(202);
      const publicJob = await settle((await posted.json()).jobId);
      await vi.waitFor(
        async () => {
          const all = await call('/api/v1/asset-history?mediaType=audio');
          const workbench = await call('/api/v1/asset-history?source=workbench&mediaType=audio');
          expect(all.status).toBe(200);
          expect(workbench.status).toBe(200);
          expect(
            (await all.json()).items.map((row: { taskId: string }) => row.taskId).sort(),
          ).toEqual([tts.jobId, clone.jobId, publicJob.jobId].sort());
          expect((await workbench.json()).items).toEqual([
            expect.objectContaining({
              taskId: publicJob.jobId,
              assetId: publicJob.assetIds[0],
              sourceSnapshot: {
                modelRef: audioModelRef,
                voiceRef: clone.voiceRef,
                voiceSnapshot: { name: '工具音色', source: 'voice_cloning' },
                text,
                mode: 'standard',
                parameters: { format: 'wav', pitch: 0, speed: 1, volume: 1 },
              },
            }),
          ]);
        },
        { timeout: 9000, interval: 100 },
      );
      expect(wire).toEqual([
        { path: 'tts', text: '工具配音' },
        { path: 'clone', text: '工具的原始试听文案' },
        { path: 'tts', text },
      ]);
      // Real Mio conversation ingress calls AudioJobService.freezeContext. A custom
      // TTS model cannot freeze clone authorization, so no native tool runs here.
      const disabledPolicy = await readCustomProviderPolicy(pool);
      await writeCustomProviderPolicy(pool, {
        expectedRevision: disabledPolicy.revision,
        enabled: true,
        allowLoopback: true,
        updatedBy: 'conversation-plugin-fixture',
      });
      const customCard = await call('/api/v1/providers/custom', 'POST', {
        displayName: 'Conversation custom TTS',
        baseUrl: origin + '/supplier/v1',
        authMode: 'bearer',
        defaultProtocol: 'openai-chat',
        apiKey: 'custom-conversation-synthetic',
      });
      expect(customCard.status, await customCard.clone().text()).toBe(201);
      const customCardId = (await customCard.json()).id;
      const customCreated = await call(
        '/api/v1/providers/custom/' + customCardId + '/models',
        'POST',
        {
          rawModelId: 'custom-conversation-speech',
          usage: 'voice',
          operation: 'audio.tts',
          driver: 'minimax-tts',
          isDefault: true,
        },
      );
      expect(customCreated.status, await customCreated.clone().text()).toBe(201);
      const customRef = (await customCreated.json()).model.modelRef;
      const readCount = sampleRead.mock.calls.length;
      const jobCount = (
        await pool.query('SELECT count(*)::int AS total FROM mio_audio_jobs WHERE owner_id=$1', [
          actor.userId,
        ])
      ).rows[0]!.total;
      for (const [enabled, code, status] of [
        [true, 'MODEL_USAGE_UNSUPPORTED', 409],
        [false, 'CUSTOM_PROVIDER_DISABLED', 403],
      ] as const) {
        if (!enabled) {
          const current = await readCustomProviderPolicy(pool);
          await writeCustomProviderPolicy(pool, {
            expectedRevision: current.revision,
            enabled: false,
            allowLoopback: true,
            updatedBy: 'conversation-plugin-fixture',
          });
        }
        const response = await call(conversation + '/messages', 'POST', {
          requestId: enabled ? 'custom-clone-preflight' : 'custom-clone-disabled-preflight',
          text: 'Use this authorized sample',
          audioContext: {
            modelRef: customRef,
            sample: {
              assetId: sampleId,
              authorized: true,
              name: 'Custom clone refused',
              auditionText: 'No generation should occur',
            },
          },
        });
        expect(response.status, await response.clone().text()).toBe(status);
        expect(await response.json()).toMatchObject({ error: { code } });
      }
      expect(script).toHaveLength(0);
      expect(wire).toHaveLength(3);
      expect(sampleRead).toHaveBeenCalledTimes(readCount);
      expect(
        (
          await pool.query('SELECT count(*)::int AS total FROM mio_audio_jobs WHERE owner_id=$1', [
            actor.userId,
          ])
        ).rows[0]!.total,
      ).toBe(jobCount);
      const deletion = await call('/api/v1/audio/voices/' + clone.voiceRef, 'DELETE');
      expect(deletion.status).toBe(204);
      expect((await call('/api/v1/audio/voices/' + clone.voiceRef)).status).toBe(404);
      expect((await call('/api/v1/audio/records/' + publicJob.recordId)).status).toBe(200);
    } finally {
      await ctx.fiber.dispose();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await pool.end();
      await database.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}, 60_000);
