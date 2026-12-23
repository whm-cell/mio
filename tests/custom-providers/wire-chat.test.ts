import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import type { StreamChunk } from '@deepseek-ai/dsh-llm';
import sharp from 'sharp';
import { fetch as undiciFetch, Response as UndiciResponse } from 'undici';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ConversationRun } from '../../src/conversations/contracts.ts';
import { createDshConversationEngine } from '../../src/dsh/conversations.ts';
import { OneLinkAdapter, onelinkRoute, requestAdapter } from '../../src/dsh/onelink.ts';
import { callPromptModel } from '../../src/dsh/prompt-caller.ts';
import { createConversationVision } from '../../src/dsh/vision.ts';
import { ProviderError } from '../../src/providers/contracts.ts';
import type {
  ChatProtocol,
  ChatRuntimeSnapshot,
  CustomProviderAuthMode,
} from '../../src/providers/contracts.ts';
import { protocolResponse } from '../onelink/fixture.ts';
import { kernelRuntime, ScriptedModel } from '../support/kernel-runtime.ts';

vi.mock(import('undici'), async (original) => ({
  ...(await original()),
  fetch: vi.fn(),
}));

const transport = vi.mocked(undiciFetch);
const key = 'synthetic-custom-provider-key';
const text = '{"character":"C01"}';
const requests: { request: Request; body: Record<string, unknown> }[] = [];

beforeEach(() => {
  requests.length = 0;
  transport.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new Error('Native fetch must stay unused');
    }),
  );
});

afterEach(() => vi.unstubAllGlobals());

function snapshot(
  protocol: ChatProtocol,
  baseUrl: string,
  authMode: CustomProviderAuthMode,
  allowLoopback = false,
): ChatRuntimeSnapshot {
  return {
    providerConfigId: 'custom-provider-fixture',
    providerRevision: 1,
    credentialVersion: 1,
    modelKey: 'model-fixture',
    modelRef: 'custom:model:15c47ed5-af5b-4d14-8fc5-5be46f85d601',
    modelId: 'provider/fixture-model',
    capabilityVersion: 'fixture-v1',
    catalogVersion: null,
    adaptationVersion: 1,
    operation: 'chat',
    profile: protocol,
    protocol,
    endpoint: { baseUrl, authMode, allowLoopback },
    maxOutputTokens: 1024,
    contextWindow: 128000,
    reasoning: { supported: true, efforts: ['low'] },
    apiKey: key,
  };
}

function responseFor(protocol: ChatProtocol): UndiciResponse {
  if (protocol !== 'openai-responses') {
    const path = protocol === 'anthropic-messages' ? '/v1/messages' : '/v1/chat/completions';
    const response = protocolResponse(new Request(`https://fixture.example${path}`), text);
    return new UndiciResponse(response.body, { headers: [...response.headers] });
  }
  const item = {
    id: 'msg_fixture',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text }],
  };
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: {
        id: 'resp_fixture',
        status: 'completed',
        output: [item],
        usage: {
          input_tokens: 5,
          output_tokens: 4,
          total_tokens: 9,
          output_tokens_details: { reasoning_tokens: 2 },
        },
      },
    },
  ];
  return new UndiciResponse(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream', 'x-request-id': 'fixture-request-id' },
  });
}

function serveProtocol(protocol: ChatProtocol, onDispatch?: () => void) {
  transport.mockImplementation(async (input, init) => {
    expect(init?.dispatcher).toBeDefined();
    expect(init?.redirect).toBe('error');
    const request = new Request(String(input), init as RequestInit);
    requests.push({ request, body: (await request.json()) as Record<string, unknown> });
    onDispatch?.();
    return responseFor(protocol);
  });
}

function prompt(selected: ChatRuntimeSnapshot) {
  const observe = vi.fn(async () => {});
  return callPromptModel({
    snapshot: selected,
    signal: new AbortController().signal,
    ownerId: 'fixture-owner',
    input: { system: 'Return JSON.', prompt: 'Choose C01.' },
    purpose: 'structured',
    reasoningEffort: 'low',
    observe,
  });
}

it.each([
  ['openai-chat', 'bearer', 'https://gateway.example/v1', '/chat/completions', false],
  ['openai-chat', 'bearer', 'http://gateway.example:11434/api/v3', '/chat/completions', false],
  ['openai-chat', 'bearer', 'http://127.0.0.8:11434/v1beta/openai', '/chat/completions', true],
  ['anthropic-messages', 'x-api-key', 'https://gateway.example/proxy/v1', '/messages', false],
  ['anthropic-messages', 'bearer', 'http://localhost:11434/api/paas/v4', '/messages', true],
  ['openai-responses', 'bearer', 'https://gateway.example/api/v3', '/responses', false],
  ['openai-responses', 'bearer', 'http://[::1]:11434/api/v3', '/responses', true],
] as const)(
  'dispatches %s with %s from DSH and structured prompts at %s',
  async (protocol, authMode, baseUrl, path, allowLoopback) => {
    const assetId = '15c47ed5-af5b-4d14-8fc5-5be46f85d602';
    const image =
      protocol === 'openai-responses'
        ? await sharp({ create: { width: 2, height: 2, channels: 3, background: '#405678' } })
            .png()
            .toBuffer()
        : undefined;
    const vision =
      image &&
      createConversationVision(async (owner, id) => {
        expect(owner).toBe('fixture-owner');
        expect(id).toBe(assetId);
        const digest = createHash('sha256').update(image).digest('hex');
        return {
          assetId,
          contentType: 'image/png',
          data: image,
          etagDigest: digest,
          sourceDigest: digest,
        };
      });
    const selected: ChatRuntimeSnapshot = {
      ...snapshot(protocol, baseUrl, authMode, allowLoopback),
      submitPath: path,
      ...(vision ? { inputModalities: ['text', 'image'] } : {}),
    };
    serveProtocol(protocol);
    const root = await mkdtemp(join(tmpdir(), 'mio-custom-chat-'));
    const ctx = await kernelRuntime(root, new ScriptedModel([]));
    const engine = createDshConversationEngine(
      ctx,
      { databaseURL: 'unused', byok: true },
      undefined,
      vision,
    );
    const run: ConversationRun = {
      userId: 'fixture-owner',
      conversationId: 'conversation',
      dshSessionId: 'chat',
      requestId: 'request',
      reasoningEffort: 'low',
      snapshot: selected,
      observe: vi.fn(async () => {}),
    };
    try {
      const images = vision
        ? [await vision.prepare(run.userId, assetId, new AbortController().signal)]
        : [];
      await engine.create('chat', selected);
      expect(
        await engine.run(
          'chat',
          'request',
          'Choose C01.',
          async () => {},
          () => {},
          run,
          images,
        ),
      ).toBe('completed');
      const result = await prompt(selected);
      expect(result).toMatchObject({ status: 'succeeded', text });
      expect(JSON.stringify(await ctx.mioKernel.history('chat'))).not.toContain(key);
      expect(run.observe).toHaveBeenCalledTimes(1);
      if (protocol === 'openai-responses')
        expect(result).toMatchObject({ observation: { usage: { reasoningTokens: 2 } } });
      if (vision) {
        expect(JSON.stringify(requests[0]?.body.input)).toContain('"type":"input_image"');
        expect(JSON.stringify(requests[0]?.body.input)).toContain('data:image/png;base64,');
      }
    } finally {
      await engine.close();
      await ctx.fiber.dispose();
      await rm(root, { recursive: true, force: true });
    }
    expect(transport).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();
    for (const { request, body } of requests) {
      expect(request.url).toBe(`${baseUrl}${path}`);
      expect(request.method).toBe('POST');
      expect(request.headers.get('authorization')).toBe(
        authMode === 'bearer' ? `Bearer ${key}` : null,
      );
      expect(request.headers.get('x-api-key')).toBe(authMode === 'x-api-key' ? key : null);
      expect(body).toMatchObject({ model: selected.modelId, stream: true });
      if (protocol === 'openai-chat') {
        expect(body).not.toHaveProperty('store');
        expect(body.messages).toEqual(
          expect.arrayContaining([expect.objectContaining({ role: 'system' })]),
        );
        expect(JSON.stringify(body.messages)).not.toContain('"developer"');
      } else if (protocol === 'anthropic-messages') {
        expect(request.headers.get('anthropic-version')).toBe('2023-06-01');
      } else {
        expect(body).toMatchObject({
          input: expect.any(Array),
          store: false,
          max_output_tokens: 1024,
        });
      }
    }
  },
);

it.each([
  ['https://gateway.example/v1', null],
  ['http://127.0.0.1:11434/v1', 'CUSTOM_PROVIDER_LOOPBACK_DISABLED'],
] as const)(
  'loads queued snapshots without a loopback permission at %s',
  async (baseUrl, error) => {
    const { apiKey, ...selected } = snapshot('openai-chat', baseUrl, 'bearer');
    const saved = JSON.parse(
      JSON.stringify({
        ...selected,
        endpoint: { baseUrl, authMode: 'bearer', enforcePublicHttps: true },
      }),
    ) as Omit<ChatRuntimeSnapshot, 'apiKey'>;
    serveProtocol('openai-chat');
    const result = prompt({ ...saved, apiKey });
    if (error) {
      await expect(result).rejects.toMatchObject({ code: error });
      expect(transport).not.toHaveBeenCalled();
    } else {
      await expect(result).resolves.toMatchObject({ status: 'succeeded', text });
      expect(transport).toHaveBeenCalledTimes(1);
      expect(requests[0]?.request.url).toBe(`${baseUrl}/chat/completions`);
    }
  },
);

it('surfaces revoked loopback permission as a failed conversation before dispatch', async () => {
  const selected = snapshot('openai-chat', 'http://localhost:11434/v1', 'bearer', true);
  const root = await mkdtemp(join(tmpdir(), 'mio-custom-chat-'));
  const ctx = await kernelRuntime(root, new ScriptedModel([]));
  const engine = createDshConversationEngine(ctx, { databaseURL: 'unused', byok: true });
  const run: ConversationRun = {
    userId: 'fixture-owner',
    conversationId: 'conversation',
    dshSessionId: 'chat',
    requestId: 'request',
    snapshot: selected,
    async beforeModelDispatch() {
      throw new ProviderError(403, 'CUSTOM_PROVIDER_LOOPBACK_DISABLED');
    },
    observe: vi.fn(async () => {}),
  };
  try {
    await engine.create('chat', selected);
    expect(
      await engine.run(
        'chat',
        'request',
        'Choose C01.',
        async () => {},
        () => {},
        run,
      ),
    ).toEqual({
      status: 'failed',
      error: 'CUSTOM_PROVIDER_LOOPBACK_DISABLED',
    });
    expect(run.observe).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  } finally {
    await engine.close();
    await ctx.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ['openai-responses', 400],
  ['openai-chat', 403],
  ['anthropic-messages', 429],
  ['openai-responses', 408],
  ['openai-chat', 421],
  ['anthropic-messages', 504],
] as const)(
  'isolates the public failure from %s observation at HTTP %i',
  async (protocol, status) => {
    const selected = snapshot(protocol, 'https://gateway.example/v1', 'bearer');
    const message = '内容涉及版权，无法生成';
    transport.mockResolvedValueOnce(
      new UndiciResponse(JSON.stringify({ error: { message } }), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const result = await prompt(selected);
    expect(result.status).toBe('failed');
    if (status === 408 || status === 421 || status === 504)
      expect(result).not.toHaveProperty('errorMessage');
    else expect(result).toHaveProperty('errorMessage', message);
    expect(JSON.stringify(result.observation)).not.toContain(message);
    expect(transport).toHaveBeenCalledTimes(1);
  },
);

it('keeps upstream errors and retry hints from exposing credentials or sending another request', async () => {
  const selected = snapshot('openai-responses', 'https://gateway.example/v1', 'bearer');
  transport.mockResolvedValueOnce(
    new UndiciResponse(JSON.stringify({ error: { message: key } }), {
      status: 503,
      headers: {
        'content-type': 'application/json',
        'x-request-id': key,
        'x-should-retry': 'true',
        'retry-after': '0',
      },
    }),
  );
  const result = await prompt(selected);
  expect(result).toMatchObject({
    status: 'failed',
    error: 'MODEL_UPSTREAM_ERROR',
    observation: { status: 503 },
  });
  expect(JSON.stringify(result)).not.toContain(key);
  expect(transport).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps success response echoes out of SDK debug logs', async () => {
  const response = responseFor('openai-responses');
  response.headers.set('x-request-id', `echo-${key}`);
  response.headers.set('x-vendor-diagnostic', key);
  response.headers.set(`x-credential-${key}`, 'echo');
  transport.mockResolvedValueOnce(response);
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.stubEnv('OPENAI_LOG', 'debug');
  try {
    const result = await prompt(
      snapshot('openai-responses', 'https://gateway.example/v1', 'bearer'),
    );
    expect(result).toMatchObject({ status: 'succeeded' });
    expect(result.observation).not.toHaveProperty('providerRequestId');
    expect(debug).toHaveBeenCalled();
    expect(inspect(debug.mock.calls, { depth: Infinity })).not.toContain(key);
  } finally {
    vi.unstubAllEnvs();
    debug.mockRestore();
  }
});

it('rejects any mismatch between model identity and its credential destination before dispatch', () => {
  const { endpoint, ...custom } = snapshot('openai-chat', 'https://gateway.example/v1', 'bearer');
  expect(() => requestAdapter(custom, {}, { started: false })).toThrow('endpoint does not match');
  expect(() =>
    requestAdapter(
      {
        ...custom,
        ...(endpoint ? { endpoint } : {}),
        modelRef: 'onelink:model:15c47ed5-af5b-4d14-8fc5-5be46f85d602',
      },
      {},
      { started: false },
    ),
  ).toThrow('endpoint does not match');
  expect(transport).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['CUSTOM_PROVIDER_DISABLED', 'CUSTOM_PROVIDER_LOOPBACK_DISABLED'] as const)(
  'checks for %s before every model dispatch and lets an admitted stream finish',
  async (failureCode) => {
    let enabled = true;
    serveProtocol('openai-chat', () => {
      enabled = false;
    });
    const selected =
      failureCode === 'CUSTOM_PROVIDER_LOOPBACK_DISABLED'
        ? snapshot('openai-chat', 'http://localhost:11434/v1', 'bearer', true)
        : snapshot('openai-chat', 'https://gateway.example/v1', 'bearer');
    const signal = new AbortController().signal;
    const adapter = new OneLinkAdapter();
    const beforeModelDispatch = vi.fn(async () => {
      if (!enabled) throw new ProviderError(403, failureCode);
    });
    const run: ConversationRun = {
      userId: 'fixture-owner',
      conversationId: 'conversation',
      dshSessionId: 'chat',
      requestId: 'request',
      snapshot: selected,
      beforeModelDispatch,
      observe: vi.fn(async () => {}),
    };
    const provider = onelinkRoute(selected);
    adapter.bind(signal, run);
    const dispatch = async () => {
      const call = await adapter.prepareCall(provider, selected.modelId, signal);
      const chunks: StreamChunk[] = [];
      for await (const chunk of call.stream({
        provider,
        model: selected.modelId,
        sessionId: run.dshSessionId as never,
        signal,
        maxTokens: 1024,
        messages: [
          createSystemMessage('Return JSON.'),
          createUserMessage({
            content: [{ type: 'text', text: 'Choose C01.' }],
            source: { kind: 'user' },
          }),
        ],
      }))
        chunks.push(chunk);
      return chunks;
    };
    expect((await dispatch()).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } });
    await expect(dispatch()).rejects.toMatchObject({ code: failureCode });
    expect(beforeModelDispatch).toHaveBeenCalledTimes(2);
    expect(run.observe).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
  },
);
