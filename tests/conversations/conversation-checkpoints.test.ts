import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import type {
  ConversationEvent,
  ConversationImageJobView,
  ConversationImageTools,
  ConversationRun,
  ConversationVision,
  ConversationVideoTools,
} from '../../src/conversations/contracts.ts';
import { applyConversationPolicies } from '../../src/dsh/conversation-checkpoints.ts';
import { createDshConversationEngine } from '../../src/dsh/conversations.ts';
import { createConversationVision } from '../../src/dsh/vision.ts';
import { protocolResponse } from '../onelink/fixture.ts';
import { kernelRuntime, ScriptedModel } from '../support/kernel-runtime.ts';

const sessionId = 'mio-checkpoint-fixture';
const ids = [
  'c9a4701e-d436-4d9a-940a-e0ac5fab93a1',
  'c9a4701e-d436-4d9a-940a-e0ac5fab93a2',
  'c9a4701e-d436-4d9a-940a-e0ac5fab93a3',
] as const;
const job: ConversationImageJobView = {
  jobId: ids[0],
  status: 'submitted',
  requestedCount: 1,
  errorCode: null,
  assetIds: [],
  outputs: [],
};
const snapshot = {
  providerConfigId: 'fixture-provider',
  providerRevision: 1,
  credentialVersion: 1,
  modelKey: 'fixture-model',
  catalogVersion: 1,
  adaptationVersion: 1,
  operation: 'chat',
  profile: 'openai-chat',
  modelRef: 'onelink:chat:fixture-model',
  modelId: 'fixture-model',
  protocol: 'openai-chat',
  capabilityVersion: 'onelink-text-v1',
  apiKey: 'synthetic-private-key',
} as const;

type MediaCall = {
  name:
    | 'submit_image_job'
    | 'get_image_job'
    | 'inspect_image_asset'
    | 'submit_video_job'
    | 'get_video_job'
    | 'recover_video_job';
  args: Record<string, string>;
};
const submit: MediaCall = {
  name: 'submit_image_job',
  args: { modelRef: 'onelink:image:fixture', prompt: 'fixture image' },
};

function toolResponse(turn: number, calls: readonly MediaCall[]): Response {
  const delta = {
    role: 'assistant',
    tool_calls: calls.map(({ name, args }, index) => ({
      index,
      id: `call_${turn}_${index}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    })),
  };
  const chunks = [
    { delta, finish_reason: null },
    { delta: {}, finish_reason: 'tool_calls' },
  ].map((choice) => ({
    id: `fixture_${turn}`,
    object: 'chat.completion.chunk',
    model: snapshot.modelId,
    choices: [{ index: 0, ...choice }],
  }));
  return new Response(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`,
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

const contexts: Context[] = [];
const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await Promise.all(contexts.splice(0).map((ctx) => ctx.fiber.dispose()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function setup(
  respond: (request: Request, count: number) => Response | Promise<Response>,
  createImage = vi.fn<ConversationImageTools['createImage']>().mockResolvedValue(job),
  vision?: ConversationVision,
  retainToolOutputs?: ConversationRun['retainToolOutputs'],
  videoTools?: ConversationVideoTools,
) {
  const root = await mkdtemp(join(tmpdir(), 'mio-checkpoints-'));
  roots.push(root);
  const ctx = await kernelRuntime(root, new ScriptedModel([]));
  contexts.push(ctx);
  await ctx.plugin({
    name: 'mio-conversation-policies',
    inject: ['mioKernel', 'sessions', 'tools'],
    apply: applyConversationPolicies,
  });
  const requests: { messages: unknown[] }[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push((await request.clone().json()) as { messages: unknown[] });
    return respond(request, requests.length);
  });
  const getImage = vi.fn<ConversationImageTools['getImage']>(async (_actor, jobId) => ({
    ...job,
    jobId,
    status: 'completed',
  }));
  const engine = createDshConversationEngine(
    ctx,
    { databaseURL: 'unused', byok: true },
    {
      createImage,
      getImage,
      listModels: async () => [],
    },
    vision,
    undefined,
    videoTools,
  );
  const selected = vision ? { ...snapshot, inputModalities: ['text', 'image'] as const } : snapshot;
  await engine.create(sessionId, selected);
  const published: ConversationEvent[] = [];
  return {
    ctx,
    engine,
    requests,
    createImage,
    getImage,
    published,
    run: (requestId = 'turn-one') =>
      engine.run(
        sessionId,
        requestId,
        'fixture user input',
        async () => {},
        (event) => {
          published.push(event);
        },
        {
          userId: 'owner',
          conversationId: 'conversation',
          dshSessionId: sessionId,
          requestId,
          snapshot: selected,
          ...(retainToolOutputs ? { retainToolOutputs } : {}),
          observe: async () => {},
        },
      ),
    async coldHistory() {
      const reader = await kernelRuntime(root, new ScriptedModel([]));
      try {
        expect(reader.agents.list()).toEqual([]);
        return await createDshConversationEngine(reader, { databaseURL: 'unused' }).history(
          sessionId,
          -1,
          100,
        );
      } finally {
        await reader.fiber.dispose();
      }
    },
  };
}

it.each([
  { eventType: 'request/header', failure: 'reject', modelCalls: 0 },
  { eventType: 'tool/call', failure: 'reject', modelCalls: 1 },
  { eventType: 'tool/call', failure: 'no listener', modelCalls: 1 },
] as const)(
  'stops at native $eventType checkpoint with $failure and allows a new turn',
  async ({ eventType, failure, modelCalls }) => {
    let manual = false;
    const run = await setup((request, count) =>
      !manual && count === 1
        ? toolResponse(count, [submit])
        : protocolResponse(request, 'fresh turn'),
    );
    let reached = false;
    let injected = false;
    run.ctx.on('session/event', (session, event) => {
      if (session.id === sessionId && event.type === eventType) reached = true;
    });
    run.ctx.on('session/flush', (session) => {
      if (failure !== 'reject' || session.id !== sessionId || !reached || injected) return;
      injected = true;
      throw new Error('synthetic private persistence diagnostic');
    });
    const flush = run.ctx.sessions.flush.bind(run.ctx.sessions);
    const spy = vi.spyOn(run.ctx.sessions, 'flush').mockImplementation((session) => {
      if (failure === 'no listener' && session.id === sessionId && reached && !injected) {
        injected = true;
        return Promise.resolve(false);
      }
      return flush(session);
    });
    try {
      expect(await run.run()).toBe('unknown');
      expect(injected).toBe(true);
      expect(run.requests).toHaveLength(modelCalls);
      expect(run.createImage).toHaveBeenCalledTimes(0);
      expect((await run.coldHistory()).items.some((item) => item.role === 'tool')).toBe(false);
      manual = true;
      expect(await run.run('manual-second')).toBe('completed');
      expect(run.requests).toHaveLength(modelCalls + 1);
      expect(run.createImage).toHaveBeenCalledTimes(0);
    } finally {
      spy.mockRestore();
    }
  },
);

it.each(['after tool result', 'before next model response'] as const)(
  'cold reads the successful card before cleanup when interrupted %s',
  async (boundary) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const run = await setup(async (_request, count) => {
      if (count === 1) return toolResponse(count, [submit]);
      if (boundary === 'before next model response') {
        entered.resolve();
        await release.promise;
      }
      return new Response('{"error":{"message":"private upstream"}}', { status: 504 });
    });
    let resultSeen = false;
    let cardCheckpointStarted = false;
    let faultArmed = false;
    run.ctx.on('session/event', (session, event) => {
      if (session.id === sessionId && event.type === 'tool/result') resultSeen = true;
    });
    run.ctx.on('session/flush', (session) => {
      if (session.id !== sessionId) return;
      if (resultSeen) cardCheckpointStarted = true;
      if (faultArmed) {
        faultArmed = false;
        throw new Error('synthetic step checkpoint refusal');
      }
    });
    run.ctx.on(
      'agent/pre-step',
      async ({ agent, step }, next) => {
        if (agent.id === sessionId && step === 2 && boundary === 'after tool result') {
          entered.resolve();
          await release.promise;
          faultArmed = true;
        }
        return next();
      },
      { prepend: true },
    );
    const running = run.run();
    try {
      await entered.promise;
      expect(cardCheckpointStarted).toBe(true);
      expect(run.createImage).toHaveBeenCalledOnce();
      expect(run.ctx.agents.list()).toHaveLength(1);
      const stored = await run.coldHistory();
      expect(stored.items.filter((item) => item.role === 'status')).toMatchObject([
        { status: 'interrupted' },
      ]);
      expect(stored.items.filter((item) => item.role === 'tool')).toMatchObject([
        { tool: 'submit_image_job', job },
      ]);
      expect(run.published.filter((event) => event.type === 'tool')).toMatchObject([
        { tool: 'submit_image_job', job },
      ]);
    } finally {
      release.resolve();
      expect(await running).toEqual(
        boundary === 'after tool result' ? 'unknown' : { status: 'failed', error: 'MODEL_TIMEOUT' },
      );
    }
    expect(run.requests).toHaveLength(boundary === 'after tool result' ? 1 : 2);
  },
);

it.each(['four identical calls', 'different arguments in parallel'] as const)(
  'continues and finishes with native tool reminder policy for %s',
  async (sequence) => {
    const repeated = sequence === 'four identical calls';
    const polls = (jobIds: readonly string[]): MediaCall[] =>
      jobIds.map((jobId) => ({ name: 'get_image_job', args: { jobId } }));
    const run = await setup((request, count) => {
      if (repeated && count <= 4) return toolResponse(count, polls([ids[0]]));
      if (!repeated && count === 1) return toolResponse(count, polls(ids));
      return protocolResponse(request, 'no more calls needed');
    });
    expect(await run.run()).toBe('completed');
    expect(run.getImage).toHaveBeenCalledTimes(repeated ? 4 : 3);
    expect(run.requests).toHaveLength(repeated ? 5 : 2);
    if (repeated) {
      expect(JSON.stringify(run.requests[1])).not.toContain('identical arguments');
      expect(JSON.stringify(run.requests[2])).toContain('identical arguments');
      expect(JSON.stringify(run.requests[4])).toContain('consecutive_calls: 4');
    } else {
      expect(JSON.stringify(run.requests)).not.toMatch(
        /identical arguments|Repeated tool call detected/,
      );
    }
    expect(JSON.stringify(await run.coldHistory())).not.toMatch(
      /identical arguments|Repeated tool call detected/,
    );
  },
);

it('passes the inspection deadline to its read and keeps the submitted job handle', async () => {
  const inspecting = Promise.withResolvers<AbortSignal>();
  const submitting = Promise.withResolvers<AbortSignal>();
  const releaseJob = Promise.withResolvers<ConversationImageJobView>();
  const vision = createConversationVision(async (_owner, _asset, _expected, signal) => {
    inspecting.resolve(signal);
    return new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  const createImage = vi.fn<ConversationImageTools['createImage']>(async (...args) => {
    submitting.resolve(args[4]);
    return releaseJob.promise;
  });
  const run = await setup(
    (request, count) => {
      if (count === 1) {
        return toolResponse(count, [{ name: 'inspect_image_asset', args: { assetId: ids[1] } }]);
      }
      if (count === 2) return toolResponse(count, [submit]);
      return protocolResponse(request, 'submitted');
    },
    createImage,
    vision,
  );
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const running = run.run();
  try {
    const inspectionSignal = await inspecting.promise;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(inspectionSignal.reason).toMatchObject({ code: 'TOOL_TIMEOUT' });
    const submissionSignal = await submitting.promise;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(submissionSignal.aborted).toBe(false);
  } finally {
    releaseJob.resolve(job);
  }
  expect(await running).toBe('completed');
  expect(JSON.stringify(run.requests[1])).toContain('tool call timed out');
  expect((await run.coldHistory()).items.filter((item) => item.role === 'tool')).toMatchObject([
    { tool: 'submit_image_job', job },
  ]);
});

it.each(['submit_image_job', 'get_image_job'] as const)(
  'retains completed image positions before %s becomes a persisted or live card',
  async (name) => {
    const completed: ConversationImageJobView = {
      ...job,
      status: 'completed',
      requestedCount: 2,
      assetIds: [ids[2], ids[1]],
      outputs: [
        { index: 0, assetId: ids[2] },
        { index: 1, assetId: ids[1] },
      ],
    };
    const gate = Promise.withResolvers<void>();
    const retain = vi.fn<NonNullable<ConversationRun['retainToolOutputs']>>(() => gate.promise);
    const f = await setup(
      (request, count) =>
        count === 1
          ? toolResponse(count, [
              name === 'submit_image_job' ? submit : { name, args: { jobId: ids[0] } },
            ])
          : protocolResponse(request, 'Saved.'),
      vi.fn<ConversationImageTools['createImage']>().mockResolvedValue(completed),
      undefined,
      retain,
    );
    f.getImage.mockResolvedValue(completed);
    const pending = f.run();
    await vi.waitFor(() => expect(retain).toHaveBeenCalledWith([ids[2], ids[1]], 'call_1_0'));
    expect(f.requests).toHaveLength(1);
    expect(f.published.filter((event) => event.type === 'tool')).toEqual([]);
    expect((await f.coldHistory()).items.filter((item) => item.role === 'tool')).toEqual([]);
    gate.resolve();
    expect(await pending).toBe('completed');
    expect(f.published.filter((event) => event.type === 'tool')).toHaveLength(1);
    expect((await f.coldHistory()).items).toContainEqual(
      expect.objectContaining({
        role: 'tool',
        tool: name,
        job: completed,
      }),
    );
  },
);

it.each(['submit_image_job', 'get_image_job'] as const)(
  'does not persist a successful %s card when its asset hold fails',
  async (name) => {
    const completed: ConversationImageJobView = {
      ...job,
      status: 'completed',
      assetIds: [ids[1]],
      outputs: [{ index: 0, assetId: ids[1] }],
    };
    const retain = vi
      .fn<NonNullable<ConversationRun['retainToolOutputs']>>()
      .mockRejectedValue(new Error('private SQL detail'));
    const f = await setup(
      (request, count) =>
        count === 1
          ? toolResponse(count, [
              name === 'submit_image_job' ? submit : { name, args: { jobId: ids[0] } },
            ])
          : protocolResponse(request, 'Output unavailable.'),
      vi.fn<ConversationImageTools['createImage']>().mockResolvedValue(completed),
      undefined,
      retain,
    );
    f.getImage.mockResolvedValue(completed);
    expect(await f.run()).toBe('completed');
    expect(retain).toHaveBeenCalledOnce();
    expect(f.published.filter((event) => event.type === 'tool')).toEqual([]);
    expect((await f.coldHistory()).items.filter((item) => item.role === 'tool')).toEqual([]);
    expect(JSON.stringify(f.requests)).not.toContain('private SQL detail');
    expect(JSON.stringify(f.requests)).toContain('IMAGE_UNAVAILABLE');
  },
);

it('retains the committed image hold when the following native result checkpoint is unknown', async () => {
  const retain = vi.fn<NonNullable<ConversationRun['retainToolOutputs']>>(async () => {});
  const completed: ConversationImageJobView = {
    ...job,
    status: 'completed',
    assetIds: [ids[1]],
    outputs: [{ index: 0, assetId: ids[1] }],
  };
  const f = await setup(
    (request, count) =>
      count === 1 ? toolResponse(count, [submit]) : protocolResponse(request, 'later'),
    vi.fn<ConversationImageTools['createImage']>().mockResolvedValue(completed),
    undefined,
    retain,
  );
  let resultSeen = false;
  let injected = false;
  f.ctx.on('session/event', (session, event) => {
    if (session.id === sessionId && event.type === 'tool/result') {
      expect(retain).toHaveBeenCalledWith([ids[1]], 'call_1_0');
      resultSeen = true;
    }
  });
  f.ctx.on('session/flush', (session) => {
    if (session.id === sessionId && resultSeen && !injected) {
      injected = true;
      throw new Error('synthetic persistence failure after committed hold');
    }
  });
  expect(await f.run()).toBe('unknown');
  expect(injected).toBe(true);
  expect(retain).toHaveBeenCalledOnce();
  expect(f.requests).toHaveLength(1);
  expect(f.published.filter((event) => event.type === 'tool')).toEqual([]);
});

it('extracts and forks only the settled prefix of real persisted generation cards', async () => {
  const first: ConversationImageJobView = {
    ...job,
    status: 'completed',
    assetIds: [ids[2], ids[1]],
    outputs: [
      { index: 0, assetId: ids[2] },
      { index: 1, assetId: ids[1] },
    ],
  };
  const f = await setup((request, count) =>
    count % 2 === 1
      ? toolResponse(count, [{ name: 'get_image_job', args: { jobId: ids[0] } }])
      : protocolResponse(request, 'Saved.'),
  );
  f.getImage.mockResolvedValueOnce(first).mockResolvedValueOnce({
    ...job,
    status: 'completed',
    assetIds: [ids[0]],
    outputs: [{ index: 0, assetId: ids[0] }],
  });
  expect(await f.run('first-card')).toBe('completed');
  const boundary = await f.engine.resolveForkBoundary!(sessionId);
  const seq = (await f.coldHistory()).items.find((item) => item.role === 'tool')!.seq;
  expect(await f.run('later-card')).toBe('completed');
  expect(await f.engine.persistedImageReferences!(sessionId, boundary)).toEqual([
    { seq, assetIds: [ids[2], ids[1]] },
  ]);
  await f.engine.fork!(sessionId, 'card-child', boundary, snapshot);
  expect(await f.engine.persistedImageReferences!('card-child', boundary)).toEqual([
    { seq, assetIds: [ids[2], ids[1]] },
  ]);
  expect(
    (await f.engine.history('card-child', -1, 100)).items.filter((item) => item.role === 'tool'),
  ).toEqual([{ seq, role: 'tool', tool: 'get_image_job', job: first }]);
});

it.each([
  ['submit_video_job', false],
  ['submit_video_job', true],
  ['get_video_job', false],
  ['get_video_job', true],
  ['recover_video_job', false],
  ['recover_video_job', true],
] as const)('joins the native %s result to output holds (rejected=%s)', async (name, rejected) => {
  const retain = vi.fn<NonNullable<ConversationRun['retainToolOutputs']>>(async () => {
    if (rejected) throw new Error('private SQL detail');
  });
  const complete: Awaited<ReturnType<ConversationVideoTools['getVideo']>> = {
    id: ids[0],
    requestId: ids[2],
    modelRef: 'onelink:model:fixture',
    mode: 'text_to_video',
    state: 'completed',
    stage: 'done',
    createdAt: '2026-11-27T00:00:00.000Z',
    updatedAt: '2026-11-27T00:00:01.000Z',
    completedAt: '2026-11-27T00:00:01.000Z',
    effectiveParameters: { mode: 'text_to_video', prompt: 'Lake' },
    inputSnapshot: [],
    outputs: [
      {
        index: 0,
        assetId: ids[1],
        mediaType: 'video',
        status: 'registered',
        errorCode: null,
        sizeBytes: 128,
        sha256: '0'.repeat(64),
        width: 16,
        height: 16,
        durationSeconds: 1,
        hasAudio: false,
      },
    ],
    error: null,
    cancellation: { requested: false, supported: false, status: null },
    recovery: { available: false, reason: null },
  };
  const videoTools: ConversationVideoTools = {
    listModels: async () => [],
    capabilities: async () => ({
      modelRef: complete.modelRef,
      capabilitiesVersion: 'v1',
      available: true,
      unavailableReason: null,
      modes: [{ mode: 'text_to_video', supported: true }],
      cancellation: { supported: false },
    }),
    createVideo: vi.fn(async () => complete),
    getVideo: vi.fn(async () => complete),
    recoverVideo: vi.fn(async () => complete),
  };
  const args =
    name === 'submit_video_job'
      ? { modelRef: complete.modelRef, prompt: 'Lake' }
      : { jobId: ids[0] };
  const f = await setup(
    (request, count) =>
      count === 1 ? toolResponse(count, [{ name, args }]) : protocolResponse(request, 'Finished.'),
    undefined,
    undefined,
    retain,
    videoTools,
  );
  f.ctx.on('session/event', (session, event) => {
    if (session.id === sessionId && event.type === 'tool/result' && !event.data.message.isError)
      expect(retain).toHaveBeenCalledWith([ids[1]], 'call_1_0');
  });
  expect(await f.run()).toBe('completed');
  expect(retain).toHaveBeenCalledOnce();
  const live = f.published.filter((event) => event.type === 'tool');
  const cold = (await f.coldHistory()).items.filter((item) => item.role === 'tool');
  if (rejected) {
    expect(live).toEqual([]);
    expect(cold).toEqual([]);
    expect(JSON.stringify(f.requests)).toContain('VIDEO_UNAVAILABLE');
  } else {
    expect(live).toHaveLength(1);
    expect(cold).toHaveLength(1);
    expect(cold[0]).toMatchObject({
      tool: name === 'submit_video_job' ? name : 'get_video_job',
      job: { outputs: [{ assetId: ids[1] }] },
    });
  }
  expect(JSON.stringify(f.requests)).not.toContain('private SQL detail');
});
