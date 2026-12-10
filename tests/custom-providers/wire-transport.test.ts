import type { LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { Agent, MockAgent, Response as UndiciResponse } from 'undici';
import { expect, it, vi } from 'vitest';
import {
  createPublicHttpsFetch,
  parsePublicHttpsBaseUrl,
} from '../../src/integrations/onelink/public-https.ts';

const modelsUrl = 'https://gateway.example/v1/models';

it.each([
  'http://gateway.example/v1',
  'https://gateway.example/v1?',
  'https://gateway.example/v1?key=secret',
  'https://gateway.example/v1#',
  'https://gateway.example/v1#anchor',
  'https://key@gateway.example/v1',
  'https://@gateway.example/v1',
  'https://service.home.arpa/v1',
  'https://service.INTERNAL./v1',
  'https://unqualified/v1',
  'https://127.0.0.1/v1',
  'https://0x7f000001/v1',
  'https://[::ffff:127.0.0.1]/v1',
  'https://[64:ff9b::a00:1]/v1',
])('rejects an unsafe Base URL %s', (url) => {
  expect(parsePublicHttpsBaseUrl(url)).toBeNull();
});

it('normalizes a public Base URL and preserves the entire version prefix', () => {
  expect(parsePublicHttpsBaseUrl('https://Gateway.Example:443/api/paas/v4///')).toBe(
    'https://gateway.example/api/paas/v4',
  );
});

it('uses the stored length after canonicalization and allows appending the operation path', async () => {
  expect(parsePublicHttpsBaseUrl(`https://gateway.example/${'测'.repeat(256)}`)).toBeNull();
  const baseUrl = 'https://gateway.example/'.padEnd(2048, 'x');
  expect(parsePublicHttpsBaseUrl(baseUrl)).toBe(baseUrl);
  const fetch = createPublicHttpsFetch({ fetch: async () => new UndiciResponse('[]') });
  expect(await (await fetch(`${baseUrl}/models`)).json()).toEqual([]);
});

it('supplies only individually vetted DNS answers to the socket connector', async () => {
  const publicIPv4 = { address: '8.8.8.8', family: 4 };
  const publicIPv6 = { address: '2606:4700:4700::1111', family: 6 };
  const answers: LookupAddress[] = [
    { address: '127.0.0.1', family: 4 },
    { address: '10.12.0.8', family: 4 },
    { address: '::ffff:10.12.0.8', family: 6 },
    { address: '64:ff9b::a0c:8', family: 6 },
    { address: '64:ff9b:1::808:808', family: 6 },
    { address: 'fc00::b', family: 6 },
    publicIPv6,
    publicIPv4,
  ];
  let lookup: LookupFunction | undefined;
  const fetch = createPublicHttpsFetch({
    resolveAll: (_hostname, done) => done(null, answers),
    createAgent: (candidate) => {
      lookup = candidate;
      return new Agent();
    },
    fetch: async () => new UndiciResponse('[]'),
  });
  expect(await (await fetch(modelsUrl)).json()).toEqual([]);
  const addresses = () =>
    new Promise<LookupAddress[]>((resolve, reject) =>
      lookup!('gateway.example', { all: true }, (error, results) => {
        if (error) reject(error);
        else resolve(results as LookupAddress[]);
      }),
    );
  expect(await addresses()).toEqual([publicIPv4, publicIPv6]);
  answers.splice(answers.indexOf(publicIPv6), 2);
  await expect(addresses()).rejects.toMatchObject({ code: 'ENOTFOUND' });
});

it('rejects a private DNS answer using the real Undici connection path', async () => {
  const resolveAll = vi.fn((_hostname, done) => done(null, [{ address: '127.0.0.1', family: 4 }]));
  const fetch = createPublicHttpsFetch({ resolveAll });
  await expect(fetch(modelsUrl)).rejects.toThrow(/^PUBLIC_HTTPS_REQUEST_FAILED$/);
  expect(resolveAll).toHaveBeenCalledExactlyOnceWith('gateway.example', expect.any(Function));
});

it('uses Undici redirect refusal and sends authentication only to the requested authority', async () => {
  const dispatcher = new MockAgent();
  dispatcher.disableNetConnect();
  const destroy = vi.fn(async () => {});
  Object.assign(dispatcher, { destroy });
  const requested = dispatcher.get('https://gateway.example');
  const other = dispatcher.get('https://different.example');
  const headers = { authorization: 'Bearer synthetic-credential' };
  requested.intercept({ method: 'GET', path: '/v1/models', headers }).reply(302, '', {
    headers: { location: 'https://different.example/redirect-target' },
  });
  other.intercept({ method: 'GET', path: '/redirect-target' }).reply(200, '[]');
  try {
    const fetch = createPublicHttpsFetch({ createAgent: () => dispatcher });
    await expect(fetch(modelsUrl, { headers, redirect: 'follow' })).rejects.toThrow(
      /^PUBLIC_HTTPS_REQUEST_FAILED$/,
    );
    expect(dispatcher.pendingInterceptors()).toMatchObject([
      { origin: 'https://different.example', path: '/redirect-target' },
    ]);
    expect(destroy).toHaveBeenCalledOnce();
  } finally {
    await dispatcher.close();
  }
});

it('bounds bytes incrementally and tears down upstream when a stream crosses the limit', async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.enqueue(new Uint8Array([4, 5, 6]));
    },
    cancel,
  });
  const agent = new Agent();
  const fetch = createPublicHttpsFetch({
    fetch: async () => new UndiciResponse(body),
    createAgent: () => agent,
    maxResponseBytes: 5,
  });
  const reader = (await fetch(modelsUrl)).body!.getReader();
  expect(await reader.read()).toMatchObject({ value: new Uint8Array([1, 2, 3]), done: false });
  await expect(reader.read()).rejects.toThrow(/^PUBLIC_HTTPS_RESPONSE_TOO_LARGE$/);
  expect(cancel).toHaveBeenCalledOnce();
  expect(body.locked).toBe(false);
  expect(agent.destroyed).toBe(true);
});

it('releases the dispatcher after a successful body and sanitizes an upstream disconnect', async () => {
  const completed = new Agent();
  const read = createPublicHttpsFetch({
    fetch: async () => new UndiciResponse('{"data":[]}'),
    createAgent: () => completed,
  });
  expect(await (await read(modelsUrl)).json()).toEqual({ data: [] });
  expect(completed.destroyed).toBe(true);

  const disconnected = new Agent();
  const failedBody = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new Error('upstream echo of synthetic-credential'));
    },
  });
  const fail = createPublicHttpsFetch({
    fetch: async () => new UndiciResponse(failedBody),
    createAgent: () => disconnected,
  });
  await expect((await fail(modelsUrl)).text()).rejects.toThrow(/^PUBLIC_HTTPS_REQUEST_FAILED$/);
  expect(disconnected.destroyed).toBe(true);
});

it.each(['consumer', 'signal', 'deadline'] as const)(
  'cleans up a live body on %s cancellation',
  async (kind) => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const agent = new Agent();
    const controller = new AbortController();
    const fetch = createPublicHttpsFetch({
      fetch: async () => new UndiciResponse(body),
      createAgent: () => agent,
      timeoutMs: 100,
    });
    const response = await fetch(modelsUrl, { signal: controller.signal });
    if (kind === 'consumer') await response.body!.cancel();
    else {
      const read = response.body!.getReader().read();
      if (kind === 'signal') controller.abort(new Error('synthetic-credential'));
      await expect(read).rejects.toThrow(
        kind === 'signal' ? /^PUBLIC_HTTPS_CANCELLED$/ : /^PUBLIC_HTTPS_TIMEOUT$/,
      );
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(agent.destroyed).toBe(true);
  },
);
