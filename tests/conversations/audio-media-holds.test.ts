import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { AudioJobView } from '../../src/audio/contracts.ts';
import type { FrozenAudioContext } from '../../src/audio/jobs/service.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { createHistoryStore } from '../../src/asset-library/history.ts';
import type {
  ConversationAudioTools,
  ConversationEvent,
} from '../../src/conversations/contracts.ts';
import { conversationSchemaSQL } from '../../src/conversations/schema.ts';
import { createConversationService } from '../../src/conversations/service.ts';
import { createConversationStore } from '../../src/conversations/store.ts';
import { createDshConversationEngine } from '../../src/dsh/conversations.ts';
import { parseAudioJobPresentationMeta } from '../../src/dsh/audio-tools.ts';
import { installConversationTitles } from '../../src/dsh/conversation-titles.ts';
import { ONELINK_ORIGIN } from '../../src/integrations/onelink/models.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { protocolResponse } from '../onelink/fixture.ts';
import { makeChatRouteFixture } from '../providers/fixtures/onelink-routes-fixture.ts';
import { authDatabase } from '../support/auth-database.ts';
import { kernelRuntime, ScriptedModel } from '../support/kernel-runtime.ts';

const chatModelId = 'audio-media-retention-chat';
const chatKey = 'synthetic-audio-media-chat-key';
const callId = 'audio-ready-call';
const requestId = 'ready-audio-retention';
const audioModelRef = 'onelink:model:' + randomUUID();

function toolResponse(name: string, args: Record<string, unknown>) {
  const chunk = {
    id: 'chatcmpl_audio_media_hold',
    object: 'chat.completion.chunk',
    model: chatModelId,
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
              id: callId,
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
      headers: { 'content-type': 'text/event-stream', 'x-request-id': 'fixture-audio-media-hold' },
    },
  );
}

type Hold = Awaited<ReturnType<typeof createHistoryStore>>['holdConversationInputs'];
async function fixture(
  options: {
    tool?: 'submit_audio_job' | 'get_audio_job' | 'clone_audio_voice';
    beforeHold?: Hold;
    omitHold?: boolean;
    outputOwner?: string;
    outputState?: string;
    queued?: boolean;
  } = {},
) {
  const closers: (() => Promise<unknown>)[] = [];
  onTestFinished(async () => {
    const failures: unknown[] = [];
    try {
      for (const close of closers.reverse()) {
        try {
          await close();
        } catch (error) {
          failures.push(error);
        }
      }
    } finally {
      vi.unstubAllGlobals();
    }
    if (failures.length) throw new AggregateError(failures, 'audio media fixture cleanup failed');
  });
  const conversations = await authDatabase();
  closers.push(() => conversations.close());
  const assets = await authDatabase();
  closers.push(() => assets.close());
  const conversationPool = new Pool({
    connectionString: conversations.observerURL,
    statement_timeout: 5000,
  });
  closers.push(() => conversationPool.end());
  const assetPool = new Pool({ connectionString: assets.observerURL, statement_timeout: 5000 });
  closers.push(() => assetPool.end());
  await conversationPool.query(conversationSchemaSQL + providerSchemaSQL);
  await assetPool.query(assetSchemaSQL + assetLibrarySchemaSQL);
  const root = await mkdtemp(join(tmpdir(), 'mio-audio-media-holds-'));
  closers.push(() => rm(root, { recursive: true, force: true }));
  const ctx = await kernelRuntime(root, new ScriptedModel([]));
  closers.push(() => ctx.fiber.dispose());
  await ctx.inject(['sessions', 'sessionProjections', 'agents'], async (titleCtx) => {
    await installConversationTitles(titleCtx);
  });
  const actor = { userId: randomUUID(), sessionId: 'audio-media-owner-session' };
  const voiceRef = randomUUID(),
    outputId = randomUUID(),
    sampleAssetId = randomUUID();
  await assetPool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at)
     VALUES($1::uuid,$2,'output.mp3','audio/mpeg',3,'stage/'||$1::text,'mio/raw/'||$1::text||'/'||$1::text,$3,'audio-etag',now())`,
    [outputId, options.outputOwner ?? actor.userId, options.outputState ?? 'ready'],
  );
  const result: AudioJobView = {
    jobId: randomUUID(),
    kind: options.tool === 'clone_audio_voice' ? 'clone' : 'tts',
    status: options.queued ? 'queued' : 'ready',
    errorCode: null,
    recordId: options.queued ? null : randomUUID(),
    voiceRef: options.queued ? null : voiceRef,
    text: 'Synthetic retained audio card',
    parameters: null,
    recoverable: false,
    cancelRequested: false,
    assetIds: options.queued ? [] : [outputId],
    outputs: options.queued
      ? []
      : [{ index: 0, assetId: outputId, durationMs: 1000, format: 'mp3' }],
  };
  const audio = {
    create: vi.fn<ConversationAudioTools['create']>(async () => ({ created: true, job: result })),
    clone: vi.fn<ConversationAudioTools['clone']>(async () => ({ created: true, job: result })),
    get: vi.fn<ConversationAudioTools['get']>(async () => result),
    async freezeContext(_actor, raw) {
      const frozen = structuredClone(raw as FrozenAudioContext);
      if (frozen.sample) frozen.sample.fingerprint = 'fixture-authorized-sample-fingerprint';
      return frozen;
    },
    async listModels() {
      return [];
    },
    async listVoices() {
      return { items: [] };
    },
    async resolveVoice(_actor, id) {
      return { voiceRef: id, name: 'Fixture voice' };
    },
  } satisfies ConversationAudioTools;
  const providerConfig = {
    databaseURL: conversations.url,
    masterKey: randomBytes(32),
    masterKeyId: 'audio-media-fixture',
  };
  const providerStore = await createProviderStore(providerConfig);
  const providers = createProviderService(providerStore, providerConfig, async () =>
    Response.json({ data: [{ id: chatModelId }] }),
  );
  closers.push(() => providers.close());
  await providers.save(actor, 0, chatKey);
  await providers.discover(actor);
  await providerStore.importRoutes(makeChatRouteFixture(chatModelId, 'openai'));
  const chatModelRef = (await providers.catalog(actor, 'chat')).items[0]!.modelRef;
  const historyStore = await createHistoryStore(assets.url, 'fixture-history-secret', {
    downloadUrl: () => 'fixture-not-used',
  });
  closers.push(() => historyStore.close());
  const hold = vi.fn<Hold>(async (...args) => {
    await options.beforeHold?.(...args);
    await historyStore.holdConversationInputs(...args);
  });
  const engine = createDshConversationEngine(
    ctx,
    { databaseURL: conversations.url, byok: true },
    undefined,
    undefined,
    audio,
  );
  const store = await createConversationStore(conversations.url);
  const service = createConversationService(
    store,
    engine,
    providers,
    undefined,
    undefined,
    audio,
    options.omitHold ? undefined : hold,
  );
  closers.push(() => service.close());
  const name = options.tool ?? 'submit_audio_job';
  let modelCalls = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init),
      url = new URL(request.url);
    if (url.origin !== ONELINK_ORIGIN || url.pathname !== '/v1/chat/completions')
      throw new Error('unexpected audio fixture network target');
    expect(request.headers.get('authorization')).toBe(`Bearer ${chatKey}`);
    const body = (await request.clone().json()) as { tools?: { function?: { name?: string } }[] };
    expect(body.tools?.some((tool) => tool.function?.name === name)).toBe(true);
    modelCalls++;
    if (modelCalls === 1)
      return toolResponse(
        name,
        name === 'submit_audio_job'
          ? { text: 'Create retained audio' }
          : name === 'get_audio_job'
            ? { jobId: result.jobId }
            : {},
      );
    return protocolResponse(request, 'The audio operation could not be published.');
  });
  const conversation = await service.create(actor, chatModelRef, 'audio');
  await service.selectAudioVoice(actor, conversation.id, voiceRef, 0);
  const events: ConversationEvent[] = [];
  const publishedHolds: Promise<unknown[]>[] = [];
  const subscription = await service.subscribe(actor, conversation.id, (event) => {
    events.push(event);
    if (event.type === 'tool' && event.job && 'assetIds' in event.job && event.job.assetIds.length)
      publishedHolds.push(
        assetPool
          .query(
            'SELECT owner_id,asset_id,consumer_kind,resource_id,position_key FROM mio_library_references ORDER BY id',
          )
          .then((value) => value.rows),
      );
  });
  closers.push(async () => subscription.close());
  const send = () =>
    service.send(actor, conversation.id, requestId, 'Please synthesize this audio', [], undefined, {
      modelRef: audioModelRef,
      ...(name === 'clone_audio_voice'
        ? {
            sample: {
              assetId: sampleAssetId,
              authorized: true,
              name: 'Authorized sample',
              auditionText: 'Fixture audition',
            },
          }
        : {}),
    });
  const settled = async () => {
    await expect
      .poll(async () => (await service.request(actor, conversation.id, requestId)).status, {
        timeout: 5000,
        interval: 25,
      })
      .not.toMatch(/^(accepted|input-persisted)$/);
    return service.request(actor, conversation.id, requestId);
  };
  const references = async () =>
    (await assetPool.query('SELECT * FROM mio_library_references ORDER BY id')).rows;
  return {
    actor,
    outputId,
    result,
    conversation,
    audio,
    hold,
    historyStore,
    assetPool,
    conversationPool,
    providers,
    ctx,
    engine,
    store,
    service,
    events,
    publishedHolds,
    send,
    settled,
    references,
    root,
    conversations,
    assets,
  };
}

it('holds ready audio card before native publication', async () => {
  const f = await fixture();
  await f.send();
  const receipt = await f.settled();
  expect(receipt.status, JSON.stringify({ receipt, events: f.events })).toBe('completed');
  const history = await f.service.history(f.actor, f.conversation.id, 0, 100);
  expect(history.items).toContainEqual(
    expect.objectContaining({ role: 'tool', tool: 'submit_audio_job', job: f.result }),
  );
  expect(f.publishedHolds).toHaveLength(1);
  expect(await Promise.all(f.publishedHolds)).toEqual([
    [
      {
        owner_id: f.actor.userId,
        asset_id: f.outputId,
        consumer_kind: 'conversation-image',
        resource_id: JSON.stringify([f.conversation.id, requestId, `tool:result:${callId}`]),
        position_key: 'input:0',
      },
    ],
  ]);
  expect(f.hold).toHaveBeenCalledExactlyOnceWith(
    f.actor.userId,
    f.conversation.id,
    requestId,
    `tool:result:${callId}`,
    [f.outputId],
  );
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function persisted(f: Fixture, id = f.conversation.id) {
  const row = await f.store.owned(f.actor, id);
  return f.ctx.mioKernel.readPersistedHistory(row.dsh_session_id);
}

async function noPublicAudio(f: Fixture) {
  expect(f.events.filter((event) => event.type === 'tool' && event.job)).toEqual([]);
  expect(f.publishedHolds).toEqual([]);
  const history = await f.service.history(f.actor, f.conversation.id, 0, 100);
  expect(history.items.filter((item) => item.role === 'tool')).toEqual([]);
  const native = await persisted(f);
  expect(
    native.events.some((event) => event.type === 'tool/result' && event.data.message.isError),
  ).toBe(true);
  expect(
    native.events.some(
      (event) =>
        event.type === 'tool/result' &&
        !event.data.message.isError &&
        parseAudioJobPresentationMeta(event.data.meta),
    ),
  ).toBe(false);
  return native;
}

it.each(['clone_audio_voice', 'get_audio_job'] as const)(
  'holds validated ready outputs through the service binding for %s',
  async (tool) => {
    const f = await fixture({ tool });
    await f.send();
    expect((await f.settled()).status).toBe('completed');
    expect(f.hold).toHaveBeenCalledExactlyOnceWith(
      f.actor.userId,
      f.conversation.id,
      requestId,
      `tool:result:${callId}`,
      [f.outputId],
    );
    const refs = await f.references();
    expect(refs).toEqual([
      expect.objectContaining({
        owner_id: f.actor.userId,
        asset_id: f.outputId,
        consumer_kind: 'conversation-image',
        resource_id: JSON.stringify([f.conversation.id, requestId, `tool:result:${callId}`]),
        position_key: 'input:0',
      }),
    ]);
    expect((await f.service.history(f.actor, f.conversation.id, 0, 100)).items).toContainEqual(
      expect.objectContaining({ role: 'tool', tool, job: f.result }),
    );
    const original = await persisted(f);
    expect((await f.send()).status).toBe('completed');
    expect(f.hold).toHaveBeenCalledTimes(1);
    expect(f.audio.clone).toHaveBeenCalledTimes(tool === 'clone_audio_voice' ? 1 : 0);
    expect(f.audio.get).toHaveBeenCalledTimes(tool === 'get_audio_job' ? 1 : 0);
    expect(await f.references()).toEqual(refs);
    expect((await persisted(f)).events).toEqual(original.events);
  },
);

it.each(['submit_audio_job', 'clone_audio_voice', 'get_audio_job'] as const)(
  'publishes queued %s cards without invoking output retention',
  async (tool) => {
    const f = await fixture({ tool, queued: true });
    await f.send();
    expect((await f.settled()).status).toBe('completed');
    expect(f.hold).not.toHaveBeenCalled();
    expect(await f.references()).toEqual([]);
    expect((await f.service.history(f.actor, f.conversation.id, 0, 100)).items).toContainEqual(
      expect.objectContaining({ role: 'tool', tool, job: f.result }),
    );
    expect(f.publishedHolds).toEqual([]);
  },
);

it.each(['submit_audio_job', 'clone_audio_voice', 'get_audio_job'] as const)(
  'preserves omitted retention-hook compatibility for native %s',
  async (tool) => {
    const f = await fixture({ tool, omitHold: true });
    await f.send();
    expect((await f.settled()).status).toBe('completed');
    expect(f.hold).not.toHaveBeenCalled();
    expect(await f.references()).toEqual([]);
    expect((await f.service.history(f.actor, f.conversation.id, 0, 100)).items).toContainEqual(
      expect.objectContaining({ role: 'tool', tool, job: f.result }),
    );
  },
);

it('awaits the actual asset transaction before publishing a successful native audio card', async () => {
  const f = await fixture();
  const writer = await f.assetPool.connect();
  try {
    await writer.query('BEGIN');
    await writer.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE', [f.outputId]);
    const blocker = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
      .pid;
    await f.send();
    await expect
      .poll(
        async () =>
          (
            await f.assetPool.query(
              `SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND $2=ANY(pg_blocking_pids(pid))
       AND query LIKE 'SELECT id FROM mio_assets%FOR UPDATE'`,
              [f.assets.applicationName, blocker],
            )
          ).rows,
        { timeout: 4000, interval: 25 },
      )
      .toEqual([expect.objectContaining({ pid: expect.any(Number) })]);
    expect(f.hold).toHaveBeenCalledTimes(1);
    expect(f.audio.create).toHaveBeenCalledTimes(1);
    expect(f.events.filter((event) => event.type === 'tool' && event.job)).toEqual([]);
    expect(await f.references()).toEqual([]);
    const pending = await persisted(f);
    expect(
      pending.events.some(
        (event) =>
          event.type === 'tool/result' &&
          !event.data.message.isError &&
          parseAudioJobPresentationMeta(event.data.meta),
      ),
    ).toBe(false);
    expect((await f.service.request(f.actor, f.conversation.id, requestId)).status).toBe(
      'input-persisted',
    );
    await writer.query('COMMIT');
    expect((await f.settled()).status).toBe('completed');
    expect(f.publishedHolds).toHaveLength(1);
    expect(await Promise.all(f.publishedHolds)).toEqual([
      [
        expect.objectContaining({
          asset_id: f.outputId,
          resource_id: JSON.stringify([f.conversation.id, requestId, `tool:result:${callId}`]),
          position_key: 'input:0',
        }),
      ],
    ]);
    expect((await f.service.history(f.actor, f.conversation.id, 0, 100)).items).toContainEqual(
      expect.objectContaining({ role: 'tool', job: f.result }),
    );
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
});

it.each([
  'callback rejection',
  'foreign asset',
  'pending asset',
  'missing raw key',
  'conflicting tuple',
] as const)('prevents successful publication and unauthorized holds after %s', async (scenario) => {
  const privateError = 'private-audio-hold-database-error';
  const f = await fixture({
    ...(scenario === 'callback rejection'
      ? {
          beforeHold: async () => {
            throw new Error(privateError);
          },
        }
      : {}),
    ...(scenario === 'foreign asset' ? { outputOwner: 'foreign-owner' } : {}),
    ...(scenario === 'pending asset' ? { outputState: 'pending' } : {}),
  });
  if (scenario === 'missing raw key')
    await f.assetPool.query('UPDATE mio_assets SET raw_key=NULL WHERE id=$1', [f.outputId]);
  if (scenario === 'conflicting tuple') {
    const other = randomUUID();
    await f.assetPool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
         VALUES($1::uuid,$2,'existing.mp3','audio/mpeg',3,'stage/'||$1::text,'mio/raw/'||$1::text||'/'||$1::text,'ready',now())`,
      [other, f.actor.userId],
    );
    await f.assetPool.query(
      `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
         VALUES($1,$2,$3,'conversation-image',$4,'input:0')`,
      [
        randomUUID(),
        f.actor.userId,
        other,
        JSON.stringify([f.conversation.id, requestId, `tool:result:${callId}`]),
      ],
    );
  }
  const before = await f.references();
  await f.send();
  await f.settled();
  expect(f.hold).toHaveBeenCalledExactlyOnceWith(
    f.actor.userId,
    f.conversation.id,
    requestId,
    `tool:result:${callId}`,
    [f.outputId],
  );
  expect(f.audio.create).toHaveBeenCalledTimes(1);
  const native = await noPublicAudio(f);
  expect(JSON.stringify(native.events)).not.toContain(privateError);
  expect(await f.references()).toEqual(before);
  expect((await f.references()).some((ref) => ref.asset_id === f.outputId)).toBe(false);
});

it('validates audio presentation metadata before invoking the retention callback', async () => {
  const f = await fixture();
  f.result.outputs[0]!.assetId = randomUUID();
  await f.send();
  await f.settled();
  expect(f.audio.create).toHaveBeenCalledTimes(1);
  expect(f.hold).not.toHaveBeenCalled();
  await noPublicAudio(f);
  expect(await f.references()).toEqual([]);
});

it('forks persisted audio into its own exact holds after the original output hold is removed and reopens unchanged', async () => {
  const f = await fixture();
  await f.assetPool.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
     VALUES($1,$2,$3,'audio-output',$4,'output')`,
    [randomUUID(), f.actor.userId, f.outputId, f.result.jobId],
  );
  await f.send();
  expect((await f.settled()).status).toBe('completed');
  const source = await persisted(f);
  const audio = source.events.find(
    (event) =>
      event.type === 'tool/result' &&
      !event.data.message.isError &&
      parseAudioJobPresentationMeta(event.data.meta),
  );
  expect(audio).toBeDefined();
  const cutoff = source.events.findLast((event) => event.type === 'turn/end')!.seq;
  await f.assetPool.query(
    "DELETE FROM mio_library_references WHERE consumer_kind='audio-output' AND resource_id=$1",
    [f.result.jobId],
  );
  const { conversation: fork, created } = await f.service.fork(
    f.actor,
    f.conversation.id,
    'fork-retained-audio',
    cutoff,
  );
  expect(created).toBe(true);
  const expectedHistory = await f.service.history(f.actor, fork.id, 0, 100);
  expect(expectedHistory.items).toContainEqual(
    expect.objectContaining({ role: 'tool', tool: 'submit_audio_job', job: f.result }),
  );
  const forkRef = (await f.references()).filter(
    (ref) => JSON.parse(ref.resource_id)[0] === fork.id,
  );
  expect(forkRef).toEqual([
    expect.objectContaining({
      owner_id: f.actor.userId,
      asset_id: f.outputId,
      consumer_kind: 'conversation-image',
      resource_id: JSON.stringify([fork.id, `fork:${audio!.seq}`, 'persisted']),
      position_key: 'input:0',
    }),
  ]);
  expect(f.hold).toHaveBeenLastCalledWith(
    f.actor.userId,
    fork.id,
    `fork:${audio!.seq}`,
    'persisted',
    [f.outputId],
  );
  expect((await f.references()).some((ref) => ref.consumer_kind === 'audio-output')).toBe(false);
  expect((await f.historyStore.resolve(f.actor.userId, [f.outputId])).items).toEqual([
    { assetId: f.outputId, available: false },
  ]);
  expect((await f.assetPool.query('SELECT id FROM mio_library_outputs')).rows).toEqual([]);
  expect((await f.assetPool.query('SELECT id FROM mio_library_history')).rows).toEqual([]);
  const refsBeforeReopen = await f.references();
  await f.service.close();
  const reopenedContext = await kernelRuntime(f.root, new ScriptedModel([]));
  const reopenedEngine = createDshConversationEngine(
    reopenedContext,
    { databaseURL: f.conversations.url, byok: true },
    undefined,
    undefined,
    f.audio,
  );
  const reopenedStore = await createConversationStore(f.conversations.url);
  const reopenedService = createConversationService(
    reopenedStore,
    reopenedEngine,
    f.providers,
    undefined,
    undefined,
    f.audio,
    f.hold,
  );
  try {
    expect(await reopenedService.history(f.actor, fork.id, 0, 100)).toEqual(expectedHistory);
    expect(await f.references()).toEqual(refsBeforeReopen);
    const row = await reopenedStore.owned(f.actor, fork.id);
    const reopened = await reopenedContext.mioKernel.readPersistedHistory(row.dsh_session_id);
    expect(
      reopened.events.some(
        (event) =>
          event.type === 'tool/result' &&
          !event.data.message.isError &&
          parseAudioJobPresentationMeta(event.data.meta)?.job.assetIds[0] === f.outputId,
      ),
    ).toBe(true);
  } finally {
    await reopenedService.close();
    await reopenedContext.fiber.dispose();
  }
});
