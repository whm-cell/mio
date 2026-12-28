import { createLogger } from '@mio/foundation/logging';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callPromptModel } from '../../src/dsh/prompt-caller.ts';
import { UNTRUSTED_MATERIAL_DECLARATION } from '../../src/prompts/envelope.ts';
import { DEFAULT_CHAT_IMAGE_BUDGET } from '../../src/providers/contracts.ts';
import { protocolResponse, protocolToolResponse } from '../onelink/fixture.ts';
import { fixture, profiles, system, thinkingResponse, validOutput } from './fixture.ts';

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'mio-prompt-no-sessions-'));
  vi.stubEnv('DSH_HOME', home);
});
afterEach(async () => {
  try {
    expect(await readdir(home, { recursive: true })).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it('keeps the system wire role and omits thinking on other non-reasoning Chat Completions requests', async () => {
  const f = fixture('openai-chat');
  const result = await f.runtime.executeStructuredPrompt({
    ...f.request,
    snapshot: { ...f.request.snapshot, vendor: 'openai' },
  });
  expect(result.status).toBe('succeeded');
  expect(f.requests).toHaveLength(1);
  const { body } = f.requests[0]!;
  expect(body).not.toHaveProperty('thinking');
  expect(body).not.toHaveProperty('reasoning_effort');
  expect(body.messages).toMatchObject([
    { role: 'system', content: system + '\n\n' + UNTRUSTED_MATERIAL_DECLARATION },
    { role: 'user' },
    { role: 'user' },
  ]);
  await f.runtime.close();
});

it('emits only fixed diagnostics even if a validator passes arbitrary messages, paths, codes or keys', () => {
  let emitted = '';
  const logger = createLogger('app', 'drama', (line) => {
    emitted = line;
  });
  const injected = {
    path: ['subjects', 0, 'attributes', 'displayPrompt', 'PRIVATE_PATH_LABEL'],
    code: 'PRIVATE_CODE',
    message: 'PRIVATE_MESSAGE'.repeat(20),
    PRIVATE_EXTRA_KEY: 'PRIVATE_EXTRA_VALUE',
  };
  logger.warn('MODEL_OUTPUT_INVALID', {
    validationIssues: { structured: Array.from({ length: 12 }, () => injected) },
  });
  expect(emitted).not.toContain('PRIVATE');
  const parsed = JSON.parse(emitted);
  expect(parsed.validationIssues.structured).toHaveLength(10);
  expect(parsed.validationIssues.structured[0]).toEqual({
    path: ['subjects', 0, 'attributes', '*', '*'],
    code: 'VALIDATION_ERROR',
    message: 'Model output failed validation.',
  });
});

it('blocks unsupported modalities, formats and image budgets before dispatch', async () => {
  const f = fixture('openai-chat');
  const data = await sharp({ create: { width: 3, height: 2, channels: 3, background: 'red' } })
    .jpeg()
    .toBuffer();
  const image = { data, mediaType: 'image/jpeg', width: 3, height: 2 } as const;
  const visual = { ...f.request.snapshot, inputModalities: ['text', 'image'] as const };
  const budget = DEFAULT_CHAT_IMAGE_BUDGET;
  for (const snapshot of [
    f.request.snapshot,
    { ...visual, allowedInputImageTypes: ['image/png'] },
    { ...visual, imageBudget: { ...budget, maxRequestImages: 1 } },
    { ...visual, imageBudget: { ...budget, requestImageMaxBytes: data.byteLength - 1 } },
    { ...visual, imageBudget: { ...budget, requestImagePixelBudget: 5 } },
    {
      ...visual,
      imageBudget: { ...budget, maxRequestImageBytes: 8 * Math.ceil(data.byteLength / 3) - 1 },
    },
  ]) {
    await expect(
      f.runtime.executeTextPrompt({
        ...f.request,
        snapshot,
        input: { system, prompt: 'describe both', images: [image, image] },
      }),
    ).rejects.toMatchObject({ code: 'SCENE_MODEL_CAPABILITY_MISMATCH' });
  }
  expect(f.transport).not.toHaveBeenCalled();
  expect(f.request.observe).not.toHaveBeenCalled();
  expect(f.recordVerification).not.toHaveBeenCalled();
  await f.runtime.close();
});

describe.each(profiles)('stateless prompt SDK boundary (%s)', (profile) => {
  it('sends the prompt and both inline images in order, with a single observation and no files', async () => {
    const f = fixture(profile, (request) => thinkingResponse(request, validOutput, 7));
    const pixels = sharp({ create: { width: 3, height: 2, channels: 4, background: '#00ff0060' } });
    const images = [
      {
        data: await pixels.clone().jpeg().toBuffer(),
        mediaType: 'image/jpeg',
        width: 3,
        height: 2,
      },
      { data: await pixels.clone().png().toBuffer(), mediaType: 'image/png', width: 3, height: 2 },
    ] as const;
    const result = await f.runtime.executeStructuredPrompt({
      ...f.request,
      snapshot: { ...f.request.snapshot, inputModalities: ['text', 'image'] },
      spec: {
        ...f.request.spec,
        buildInput: (input) => ({ ...f.request.spec.buildInput(input), images }),
      },
    });
    expect(result).toMatchObject({
      status: 'succeeded',
      value: { characterId: 'business-character' },
      observations: [
        {
          status: 200,
          purpose: 'structured',
          usageStatus: 'reported',
          usage: { reasoningTokens: 7 },
        },
      ],
    });
    expect(f.transport).toHaveBeenCalledOnce();
    expect(f.request.observe).toHaveBeenCalledOnce();
    const { body } = f.requests[0]!;
    expect(JSON.stringify(body)).toContain(UNTRUSTED_MATERIAL_DECLARATION);
    const last = (body.messages as { role: string; content: { type: string }[] }[]).at(-1)!;
    expect(last.role).toBe('user');
    expect(last.content[0]).toMatchObject({ type: 'text', text: f.request.input.prompt });
    expect(last.content.filter((block) => block.type !== 'text')).toMatchObject(
      images.map(({ data, mediaType }) =>
        profile === 'openai-chat'
          ? {
              type: 'image_url',
              image_url: { url: 'data:' + mediaType + ';base64,' + data.toString('base64') },
            }
          : {
              type: 'image',
              source: { type: 'base64', media_type: mediaType, data: data.toString('base64') },
            },
      ),
    );
    expect(body).not.toHaveProperty('tools');
    await f.runtime.close();
  });

  it('succeeds once, persists one observation, preserves prefixes, and has no session/tools/files or JSON wire override', async () => {
    const f = fixture(profile);
    const result = await f.runtime.executeStructuredPrompt(f.request);
    expect(result).toMatchObject({
      status: 'succeeded',
      value: { characterId: 'business-character' },
      observations: [
        { status: 200, finish: 'stop', purpose: 'structured', usageStatus: 'reported' },
      ],
    });
    expect(result.observations).toHaveLength(1);
    expect(f.request.observe).toHaveBeenCalledOnce();
    expect(f.callModel.mock.calls[0]![0].snapshot).toBe(f.request.snapshot);
    expect(f.callModel.mock.calls[0]![0].ownerId).toBe(f.request.ownerId);
    expect(f.callModel.mock.calls[0]![0].signal).toBe(f.request.signal);
    expect(f.recordVerification).toHaveBeenCalledExactlyOnceWith(
      f.request.ownerId,
      f.request.snapshot,
      'fixture-task:fixture-request',
    );
    expect(f.requests).toHaveLength(1);
    const { request, body } = f.requests[0]!;
    expect(request.headers.get('authorization')).toBe('Bearer synthetic-prompt-owner-key');
    expect(request.headers.has('x-api-key')).toBe(false);
    expect(request.redirect).toBe('error');
    expect(new URL(request.url).pathname).toBe(
      profile === 'openai-chat' ? '/v1/chat/completions' : '/v1/messages',
    );
    expect(body.max_tokens).toBe(1024);
    expect(body.model).toBe(f.request.snapshot.modelId);
    if (profile === 'openai-chat') expect(body.thinking).toEqual({ type: 'disabled' });
    else expect(body).not.toHaveProperty('thinking');
    const encoded = JSON.stringify(body);
    expect(encoded).toContain(system);
    expect(encoded).toContain(UNTRUSTED_MATERIAL_DECLARATION);
    for (const absent of [
      'tools',
      'tool_choice',
      'response_format',
      'json_object',
      'session_id',
      'attachments',
      'reasoning_effort',
    ])
      expect(body).not.toHaveProperty(absent);
    for (const header of [
      'x-session-id',
      'x-session-affinity',
      'session_id',
      'x-client-request-id',
    ])
      expect(request.headers.has(header)).toBe(false);
    const messages = body.messages as { role: string }[];
    if (profile === 'openai-chat') {
      const input = f.request.spec.buildInput(f.request.input);
      expect(messages).toEqual([
        { role: 'system', content: system + '\n\n' + UNTRUSTED_MATERIAL_DECLARATION },
        { role: 'user', content: input.sharedContext },
        { role: 'user', content: input.prompt },
      ]);
    } else {
      expect(messages.map((message) => message.role)).toEqual(['user', 'user']);
    }
    await f.runtime.close();
  });

  it.each([0, 19])(
    'strips unsolicited thinking while keeping reasoningTokens=%s and default effort absent',
    async (tokens) => {
      const f = fixture(profile, (request) => thinkingResponse(request, validOutput, tokens));
      const result = await f.runtime.executeStructuredPrompt(f.request);
      expect(result).toMatchObject({
        status: 'succeeded',
        observations: [{ usage: { reasoningTokens: tokens } }],
      });
      expect(JSON.stringify(result)).not.toContain('PRIVATE THINKING');
      const { body } = f.requests[0]!;
      for (const field of ['reasoning_effort', 'output_config'])
        expect(body).not.toHaveProperty(field);
      if (profile === 'openai-chat') expect(body.thinking).toEqual({ type: 'disabled' });
      else expect(body).not.toHaveProperty('thinking');
      await f.runtime.close();
    },
  );

  it('passes only explicitly supported reasoning effort at the original output budget', async () => {
    const f = fixture(profile);
    await f.runtime.executeStructuredPrompt({
      ...f.request,
      reasoningEffort: 'high',
    });
    expect(f.requests[0]!.body).toMatchObject(
      profile === 'openai-chat'
        ? { reasoning_effort: 'high', thinking: { type: 'enabled' }, max_tokens: 1024 }
        : { thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, max_tokens: 1024 },
    );
    if (profile === 'openai-chat')
      expect((f.requests[0]!.body.messages as { role: string }[])[0]?.role).toBe('system');
    await f.runtime.close();
  });

  it.each(['minimum', 'effort'] as const)(
    'rejects %s in preflight with zero calls and observations',
    async (kind) => {
      const f = fixture(profile);
      const result = await f.runtime.executeStructuredPrompt({
        ...f.request,
        ...(kind === 'effort' ? { reasoningEffort: 'medium' as const } : {}),
        ...(kind === 'minimum' ? { spec: { ...f.request.spec, minOutputTokens: 1025 } } : {}),
      });
      expect(result).toEqual({
        status: 'failed',
        error: kind === 'minimum' ? 'MODEL_MAX_TOKENS_INSUFFICIENT' : 'MODEL_REASONING_UNSUPPORTED',
        observations: [],
      });
      expect(f.transport).not.toHaveBeenCalled();
      expect(f.request.observe).not.toHaveBeenCalled();
      expect(f.recordVerification).not.toHaveBeenCalled();
      await f.runtime.close();
    },
  );

  it('rejects a spec with a minimum above its own output budget before dispatch', async () => {
    const f = fixture(profile);
    await expect(
      f.runtime.executeStructuredPrompt({
        ...f.request,
        spec: { ...f.request.spec, minOutputTokens: 769, maxOutputTokens: 768 },
      }),
    ).rejects.toThrow('Prompt minOutputTokens exceeds maxOutputTokens');
    expect(f.transport).not.toHaveBeenCalled();
    await f.runtime.close();
  });

  it.each(['{"character":7}', '{"character":"C99"}'])(
    'performs exactly one repair for invalid output %s, preserving system/shared prefix',
    async (bad) => {
      const f = fixture(profile, (request, index) =>
        protocolResponse(request, index === 1 ? bad : validOutput),
      );
      const current = f.request.spec;
      const repair = vi.fn(current.repair!);
      const result = await f.runtime.executeStructuredPrompt({
        ...f.request,
        spec: { ...current, repair },
      });
      expect(result).toMatchObject({
        status: 'succeeded',
        value: { characterId: 'business-character' },
      });
      expect(result.observations.map((value) => value.purpose)).toEqual([
        'structured',
        'structured-repair',
      ]);
      expect(repair).toHaveBeenCalledOnce();
      expect(f.requests).toHaveLength(2);
      expect(f.recordVerification).toHaveBeenCalledTimes(2);
      expect(f.requests.map(({ body }) => body.max_tokens)).toEqual([1024, 512]);
      expect(f.callModel.mock.calls.map(([request]) => request.temperature)).toEqual([
        undefined,
        0.1,
      ]);
      expect(f.requests[0]!.body).not.toHaveProperty('temperature');
      expect(f.requests[1]!.body.temperature).toBe(0.1);
      const first = f.requests[0]!.body;
      const second = f.requests[1]!.body;
      expect(second.system).toEqual(first.system);
      const messages = (value: Record<string, unknown>) => value.messages as unknown[];
      expect(messages(second).slice(0, -1)).toEqual(messages(first).slice(0, -1));
      expect(JSON.stringify(messages(second).at(-1))).toContain('Repair exactly these issues');
      await f.runtime.close();
    },
  );

  it('uses an explicit zero sampling temperature in both attempts', async () => {
    const f = fixture(profile, (request, index) =>
      protocolResponse(request, index === 1 ? 'bad' : validOutput),
    );
    const current = f.request.spec;
    const result = await f.runtime.executeStructuredPrompt({
      ...f.request,
      spec: {
        ...current,
        temperature: 0,
        repair: (...args) => ({ ...current.repair!(...args), temperature: 0 }),
      },
    });
    expect(result.status).toBe('succeeded');
    expect(f.callModel.mock.calls.map(([request]) => request.temperature)).toEqual([0, 0]);
    expect(f.requests.map(({ body }) => body.temperature)).toEqual([0, 0]);
    await f.runtime.close();
  });

  it.each(['{"character":7}', '{"character":"C99"}'])(
    'fails after an invalid repair %s with no third dispatch',
    async (bad) => {
      const f = fixture(profile, (request) => protocolResponse(request, bad));
      const result = await f.runtime.executeStructuredPrompt(f.request);
      expect(result).toMatchObject({
        status: 'failed',
        error: 'MODEL_OUTPUT_INVALID',
        issues: [{ code: bad.includes('C99') ? 'UNKNOWN_REF_CODE' : 'INVALID_FIELD' }],
      });
      expect(result.observations).toHaveLength(2);
      expect(f.requests).toHaveLength(2);
      await f.runtime.close();
    },
  );

  it('returns the separately validated initial and repair issues after observing both calls', async () => {
    const f = fixture(profile, (request, index) =>
      protocolResponse(request, index === 1 ? 'invalid-json' : '{"character":"C99"}'),
    );
    const result = await f.runtime.executeStructuredPrompt(f.request);
    expect(result).toMatchObject({
      status: 'failed',
      error: 'MODEL_OUTPUT_INVALID',
      initialIssues: [{ code: 'INVALID_JSON' }],
      issues: [{ code: 'UNKNOWN_REF_CODE' }],
    });
    expect(vi.mocked(f.request.observe).mock.calls.map(([observed]) => observed.purpose)).toEqual([
      'structured',
      'structured-repair',
    ]);
    expect(
      vi
        .mocked(f.request.observe)
        .mock.calls.flat()
        .every((observed) => !('validationIssues' in observed)),
    ).toBe(true);
    await f.runtime.close();
  });

  it.each([undefined, 4096])(
    'uses the spec budget for an omitted repair limit and caps an explicit limit %s at the route',
    async (limit) => {
      const f = fixture(profile, (request, index) =>
        protocolResponse(request, index === 1 ? 'bad' : validOutput),
      );
      const current = f.request.spec;
      await f.runtime.executeStructuredPrompt({
        ...f.request,
        spec: {
          ...current,
          maxOutputTokens: 768,
          repair: (...args) => {
            const repair = current.repair!(...args);
            return {
              prompt: repair.prompt,
              parse: repair.parse,
              ...(limit === undefined ? {} : { maxOutputTokens: limit }),
            };
          },
        },
      });
      expect(f.requests.map(({ body }) => body.max_tokens)).toEqual([
        768,
        limit === undefined ? 768 : 1024,
      ]);
      expect(f.callModel.mock.calls.map(([request]) => request.maxOutputTokens)).toEqual([
        768,
        limit ?? 768,
      ]);
      await f.runtime.close();
    },
  );

  it('fails max-tokens without parsing or repair and still verifies an actual 200 body call', async () => {
    const f = fixture(profile, (request) =>
      protocolResponse(request, validOutput, false, { ending: 'max-tokens' }),
    );
    const current = f.request.spec;
    const parse = vi.fn(current.parseAndValidate);
    const repair = vi.fn(current.repair!);
    const result = await f.runtime.executeStructuredPrompt({
      ...f.request,
      spec: { ...current, parseAndValidate: parse, repair },
    });
    expect(result).toMatchObject({
      status: 'failed',
      error: 'MODEL_OUTPUT_TRUNCATED',
      observations: [{ finish: 'max-tokens' }],
    });
    expect(f.requests).toHaveLength(1);
    expect(parse).not.toHaveBeenCalled();
    expect(repair).not.toHaveBeenCalled();
    expect(f.recordVerification).toHaveBeenCalledOnce();
    await f.runtime.close();
  });

  it.each([
    [8192, 384],
    [4096, 1],
  ] as const)(
    'preserves empty shared context, filters thinking, and sends one text request in a %i-token window',
    async (contextWindow, wireMaxTokens) => {
      const f = fixture(profile, (request) => thinkingResponse(request, 'canvas plain text', 12));
      const result = await f.runtime.executeTextPrompt({
        ...f.request,
        snapshot: { ...f.request.snapshot, contextWindow },
        input: { system, sharedContext: '', prompt: 'Transform upstream text' },
        maxOutputTokens: 384,
      });
      expect(result).toMatchObject({
        status: 'succeeded',
        value: 'canvas plain text',
        observations: [{ purpose: 'prompt-text', usage: { reasoningTokens: 12 } }],
      });
      expect(f.callModel.mock.calls[0]![0]).toMatchObject({
        input: { sharedContext: '' },
        maxOutputTokens: 384,
      });
      expect(f.requests).toHaveLength(1);
      expect(f.requests[0]!.body.max_tokens).toBe(wireMaxTokens);
      await f.runtime.close();
    },
  );

  it.each([
    ['empty', '', UNTRUSTED_MATERIAL_DECLARATION],
    [
      'existing-declaration',
      'Custom system.\n\n' + UNTRUSTED_MATERIAL_DECLARATION,
      'Custom system.\n\n' + UNTRUSTED_MATERIAL_DECLARATION,
    ],
  ])(
    'normalizes %s system declaration without duplicating or adding leading blanks',
    async (_caseName, customSystem, expectedSystem) => {
      const f = fixture(profile);
      const result = await f.runtime.executeTextPrompt({
        ...f.request,
        input: { system: customSystem, prompt: 'text' },
      });
      expect(result.status).toBe('succeeded');
      const body = f.requests[0]!.body;
      const wireSystem =
        profile === 'openai-chat'
          ? ((body.messages as { role: string; content: string }[])[0]?.content ?? '')
          : ((body.system as { text: string }[])[0]?.text ?? '');
      expect(wireSystem).toBe(expectedSystem);
      expect(wireSystem.split(UNTRUSTED_MATERIAL_DECLARATION)).toHaveLength(2);
      await f.runtime.close();
    },
  );

  it('keeps the public diagnostic on a failed text result only, preserving overflow detection', async () => {
    const f = fixture(profile, () =>
      Response.json(
        {
          error: { code: 'context_length_exceeded', message: '  输入过长\n请缩短  ' },
        },
        { status: 400 },
      ),
    );
    const result = await f.runtime.executeTextPrompt({
      ...f.request,
      input: { system, prompt: 'text' },
    });
    expect(result).toMatchObject({
      status: 'failed',
      error: 'MODEL_CONTEXT_OVERFLOW',
      errorMessage: '输入过长 请缩短',
    });
    expect(JSON.stringify(result.observations)).not.toContain('输入过长');
    expect(JSON.stringify(vi.mocked(f.request.observe).mock.calls)).not.toContain('输入过长');
    expect(f.requests).toHaveLength(1);
    await f.runtime.close();
  });

  it.each([401, 402, 429, 504, 'overflow'] as const)(
    'sanitizes rejection %s, with one dispatch, zero repair and zero verification',
    async (code) => {
      const f = fixture(
        profile,
        () =>
          new Response(
            JSON.stringify({
              error: {
                code: 'context_length_exceeded',
                message: 'synthetic-prompt-owner-key PRIVATE UPSTREAM DETAIL',
              },
            }),
            {
              status: code === 'overflow' ? 400 : code,
              headers: { 'content-type': 'application/json' },
            },
          ),
      );
      const result = await f.runtime.executeStructuredPrompt(f.request);
      const error = {
        401: 'MODEL_AUTH_FAILED',
        402: 'MODEL_QUOTA_EXCEEDED',
        429: 'MODEL_RATE_LIMITED',
        504: 'MODEL_TIMEOUT',
        overflow: 'MODEL_CONTEXT_OVERFLOW',
      }[code];
      expect(result).toMatchObject({ status: 'failed', error });
      expect(f.requests).toHaveLength(1);
      expect(f.request.observe).toHaveBeenCalledOnce();
      expect(f.recordVerification).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toMatch(
        /synthetic-prompt-owner-key|PRIVATE UPSTREAM DETAIL/,
      );
      await f.runtime.close();
    },
  );

  it('does not verify a non-200 success or unsolicited tool output', async () => {
    const f = fixture(profile, async (request, index) =>
      index === 1
        ? new Response(await protocolResponse(request, validOutput).text(), {
            status: 201,
            headers: { 'content-type': 'text/event-stream' },
          })
        : protocolToolResponse(profile === 'anthropic-messages'),
    );
    const first = await f.runtime.executeStructuredPrompt(f.request);
    expect(first.status).toBe('succeeded');
    const second = await f.runtime.executeStructuredPrompt(f.request);
    expect(second.status).toBe('failed');
    expect(f.requests).toHaveLength(2);
    expect(f.recordVerification).not.toHaveBeenCalled();
    await f.runtime.close();
  });
});

describe.each(profiles)('admission and terminal boundaries (%s)', (profile) => {
  it('cancels before entry with zero dispatch, observation and verification', async () => {
    const f = fixture(profile);
    const controller = new AbortController();
    controller.abort();
    expect(
      await f.runtime.executeStructuredPrompt({
        ...f.request,
        signal: controller.signal,
      }),
    ).toEqual({ status: 'cancelled', observations: [] });
    expect(f.transport).not.toHaveBeenCalled();
    expect(f.request.observe).not.toHaveBeenCalled();
    expect(f.recordVerification).not.toHaveBeenCalled();
    await f.runtime.close();
  });

  it('cancels during SDK preparation without inventing an outbound observation', async () => {
    const f = fixture(profile);
    const controller = new AbortController();
    const pending = callPromptModel({
      ...f.request,
      signal: controller.signal,
      input: { system, prompt: 'text' },
      purpose: 'prompt-text',
    });
    controller.abort();
    expect(await pending).toEqual({ status: 'cancelled' });
    expect(f.transport).not.toHaveBeenCalled();
    expect(f.request.observe).not.toHaveBeenCalled();
    await f.runtime.close();
  });

  it('uses the route idle timeout and retains unknown without automatic resend', async () => {
    const f = fixture(profile, (request) => protocolResponse(request, 'partial', true));
    const selected = Object.freeze({ ...f.request.snapshot, streamIdleTimeoutMs: 25 });
    const result = await f.runtime.executeStructuredPrompt({
      ...f.request,
      snapshot: selected,
    });
    expect(result).toMatchObject({
      status: 'unknown',
      error: 'MODEL_STREAM_INTERRUPTED',
      observations: [{ finish: 'unknown', failureCode: 'TIMEOUT' }],
    });
    expect(f.requests).toHaveLength(1);
    expect(f.recordVerification).not.toHaveBeenCalled();
    await f.runtime.close();
  });

  it('persists aborted after active cancellation with zero repair or verification', async () => {
    const entered = Promise.withResolvers<void>();
    const controller = new AbortController();
    const f = fixture(profile, (request) => {
      entered.resolve();
      return protocolResponse(request, 'partial', true);
    });
    const pending = f.runtime.executeStructuredPrompt({
      ...f.request,
      signal: controller.signal,
    });
    await entered.promise;
    controller.abort();
    const result = await pending;
    expect(result).toMatchObject({
      status: 'cancelled',
      observations: [{ finish: 'aborted', failureCode: 'ABORTED' }],
    });
    expect(f.requests).toHaveLength(1);
    expect(f.request.observe).toHaveBeenCalledOnce();
    expect(f.recordVerification).not.toHaveBeenCalled();
    await f.runtime.close();
  });

  it.each(['incomplete', 'network', 'body-drop'] as const)(
    'closes an unconfirmed %s drop as unknown and never resends',
    async (kind) => {
      const f = fixture(profile, async (request) => {
        if (kind === 'body-drop') {
          const prefix = await protocolResponse(request, validOutput, false, {
            ending: 'incomplete',
          }).text();
          let started = false;
          return new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (!started) {
                  started = true;
                  controller.enqueue(new TextEncoder().encode(prefix));
                } else controller.error(new Error('PRIVATE BODY DROPPED'));
              },
            }),
            { headers: { 'content-type': 'text/event-stream' } },
          );
        }
        if (kind === 'network')
          throw new Error('synthetic-prompt-owner-key PRIVATE NETWORK DETAIL');
        return protocolResponse(request, validOutput, false, { ending: 'incomplete' });
      });
      const result = await f.runtime.executeStructuredPrompt(f.request);
      expect(result).toMatchObject({
        status: 'unknown',
        error: 'MODEL_STREAM_INTERRUPTED',
        observations: [{ finish: 'unknown' }],
      });
      expect(f.requests).toHaveLength(1);
      expect(f.recordVerification).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain('PRIVATE');
      await f.runtime.close();
    },
  );

  it.each([false, true])(
    'observation failure has unknown priority even when active cancellation=%s',
    async (cancel) => {
      const entered = Promise.withResolvers<void>();
      const controller = new AbortController();
      const f = fixture(profile, (request) => {
        entered.resolve();
        return protocolResponse(request, validOutput, cancel);
      });
      const observe = vi.fn(async () => {
        throw new Error('PRIVATE OBSERVATION FAILURE');
      });
      const pending = f.runtime.executeStructuredPrompt({
        ...f.request,
        observe,
        signal: controller.signal,
      });
      await entered.promise;
      if (cancel) controller.abort();
      const result = await pending;
      expect(result).toMatchObject({ status: 'unknown', error: 'OBSERVATION_UNAVAILABLE' });
      expect(result.observations).toHaveLength(1);
      expect(observe).toHaveBeenCalledOnce();
      expect(f.requests).toHaveLength(1);
      expect(f.recordVerification).not.toHaveBeenCalled();
      await f.runtime.close();
    },
  );

  it.each(['structured', 'text'] as const)(
    'enforces the fixed cap of sixteen for %s without a FIFO',
    async (kind) => {
      const entered = Promise.withResolvers<void>();
      const f = fixture(profile, (request, index) => {
        if (index === 16) entered.resolve();
        return protocolResponse(request, validOutput, true);
      });
      const execute = (signal: AbortSignal) =>
        kind === 'structured'
          ? f.runtime.executeStructuredPrompt({ ...f.request, signal })
          : f.runtime.executeTextPrompt({
              ...f.request,
              signal,
              input: { system, prompt: 'text' },
            });
      const controllers = Array.from({ length: 16 }, () => new AbortController());
      const pending = controllers.map((controller) => execute(controller.signal));
      await entered.promise;
      expect(() => execute(new AbortController().signal)).toThrow(
        expect.objectContaining({ status: 503, code: 'PROMPT_RUNTIME_UNAVAILABLE' }),
      );
      expect(f.requests).toHaveLength(16);
      for (const controller of controllers) controller.abort();
      await Promise.all(pending);
      await f.runtime.close();
      expect(f.requests).toHaveLength(16);
    },
  );

  it('stops admission synchronously and drains observation, verification and the admitted repair', async () => {
    const f = fixture(profile, (request, index) =>
      protocolResponse(request, index === 1 ? 'invalid' : validOutput),
    );
    const observationEntered = Promise.withResolvers<void>();
    const resumeObservation = Promise.withResolvers<void>();
    const verificationEntered = Promise.withResolvers<void>();
    const resumeVerification = Promise.withResolvers<void>();
    const observe = vi
      .fn(async () => {})
      .mockImplementationOnce(async () => {
        observationEntered.resolve();
        await resumeObservation.promise;
      });
    f.recordVerification.mockImplementationOnce(async () => {
      verificationEntered.resolve();
      await resumeVerification.promise;
    });
    const request = { ...f.request, observe };
    const pending = f.runtime.executeStructuredPrompt(request);
    await observationEntered.promise;
    let closed = false;
    const closing = f.runtime.close();
    void closing.then(() => {
      closed = true;
    });
    expect(f.runtime.close()).toBe(closing);
    expect(() => f.runtime.executeStructuredPrompt(request)).toThrow(
      expect.objectContaining({ status: 503 }),
    );
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(f.recordVerification).not.toHaveBeenCalled();
    resumeObservation.resolve();
    await verificationEntered.promise;
    expect(closed).toBe(false);
    resumeVerification.resolve();
    expect((await pending).status).toBe('succeeded');
    await closing;
    expect(closed).toBe(true);
    expect(f.requests).toHaveLength(2);
    expect(observe).toHaveBeenCalledTimes(2);
    expect(f.recordVerification).toHaveBeenCalledTimes(2);
  });

  it('keeps durable success when verification fails, with a sanitized diagnostic', async () => {
    const f = fixture(profile);
    f.recordVerification.mockRejectedValueOnce(new Error('PRIVATE VERIFICATION FAILURE'));
    const result = await f.runtime.executeTextPrompt({
      ...f.request,
      input: { system, prompt: 'text' },
    });
    expect(result.status).toBe('succeeded');
    expect(f.request.observe).toHaveBeenCalledOnce();
    expect(f.recordVerification).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    await f.runtime.close();
  });

  it('rejects invalid output without a declared repair, and text truncation without a second dispatch', async () => {
    const f = fixture(profile, (request, index) =>
      protocolResponse(
        request,
        'prefix ' + validOutput,
        false,
        index === 2 ? { ending: 'max-tokens' } : {},
      ),
    );
    const noRepair = { ...f.request.spec };
    delete noRepair.repair;
    const first = await f.runtime.executeStructuredPrompt({
      ...f.request,
      spec: noRepair,
    });
    expect(first).toMatchObject({
      status: 'failed',
      error: 'MODEL_OUTPUT_INVALID',
      issues: [{ code: 'INVALID_JSON' }],
    });
    const second = await f.runtime.executeTextPrompt({
      ...f.request,
      input: { system, prompt: 'text' },
    });
    expect(second).toMatchObject({ status: 'failed', error: 'MODEL_OUTPUT_TRUNCATED' });
    expect(f.requests).toHaveLength(2);
    await f.runtime.close();
  });
});
