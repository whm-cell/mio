import type { LookupAddress } from 'node:dns';
import { createServer } from 'node:http';
import type { LookupFunction } from 'node:net';
import { Agent, MockAgent, Response as UndiciResponse } from 'undici';
import { expect, it, vi } from 'vitest';
import {
  createCustomProviderFetch,
  createPublicHttpsFetch,
  parseCustomProviderBaseUrl,
  parsePublicHttpsBaseUrl,
  parsePublicHttpsUrl,
  publicHttpsFetch,
} from '../../src/integrations/onelink/public-https.ts';
import { listenLoopback } from '../support/http-server.ts';

const modelsUrl = 'https://gateway.example/v1/models';
const transports = [
  { origin: 'https://gateway.example', createFetch: createPublicHttpsFetch },
  {
    origin: 'http://gateway.example:11434',
    createFetch: (options: Parameters<typeof createPublicHttpsFetch>[0]) =>
      createCustomProviderFetch({ ...options, allowLoopback: false }),
  },
];

function lookupAnswers(lookup: LookupFunction, family = 0): Promise<LookupAddress[]> {
  return new Promise((resolve, reject) => {
    lookup('gateway.example', { all: true, family }, (error, results) => {
      if (error) reject(error);
      else resolve(results as LookupAddress[]);
    });
  });
}

it.each([
  ['http://Gateway.Example:11434/api/v3///', 'public', 'http://gateway.example:11434/api/v3'],
  ['https://gateway.example./v1/', 'public', 'https://gateway.example./v1'],
  ['https://8.8.8.8/v1', 'public', 'https://8.8.8.8/v1'],
  ['https://[64:ff9b::808:808]/v1', 'public', 'https://[64:ff9b::808:808]/v1'],
  ['http://LOCALHOST:11434/v1/', 'loopback', 'http://localhost:11434/v1'],
  ['http://127.88.0.4:11434', 'loopback', 'http://127.88.0.4:11434'],
  ['http://127.9/v1', 'loopback', 'http://127.0.0.9/v1'],
  ['https://[::1]:8443/v1', 'loopback', 'https://[::1]:8443/v1'],
  ['http://[::ffff:127.0.0.1]/v1', 'loopback', 'http://[::ffff:7f00:1]/v1'],
])('classifies and normalizes the custom base %s', (url, kind, baseUrl) => {
  expect(parseCustomProviderBaseUrl(url)).toEqual({ kind, baseUrl });
});

it.each([
  'ftp://gateway.example/v1',
  'http://gateway.example/v1?',
  'http://gateway.example/v1#',
  'http://@gateway.example/v1',
  'http://synthetic-key@gateway.example/v1',
  'http://gateway.example /v1',
  'http://gateway.example/\nv1',
  'http://gateway.example/\u007fv1',
  'http://gateway.example\\v1',
  'http://singlelabel./v1',
  'http://localhost./v1',
  'http://service.localhost/v1',
  'http://service.local/v1',
  'http://service.localdomain/v1',
  'http://service.INTERNAL./v1',
  'http://service.home.arpa/v1',
  'http://10.0.0.1/v1',
  'http://172.16.2.8/v1',
  'http://192.168.4.8/v1',
  'http://169.254.1.2/v1',
  'http://0.1.2.3/v1',
  'http://224.0.0.3/v1',
  'http://[fe80::1]/v1',
  'http://[fc00::1]/v1',
  'http://[ff02::1]/v1',
  'http://[::ffff:192.168.4.8]/v1',
  'http://[64:ff9b::a00:1]/v1',
  'http://[64:ff9b::7f00:1]/v1',
  'http://[64:ff9b:1::808:808]/v1',
  'http://gateway.example/'.padEnd(2049, '/'),
  `http://gateway.example/${'测'.repeat(256)}`,
])('rejects the invalid custom base %s', (url) => {
  expect(parseCustomProviderBaseUrl(url)).toEqual({ kind: 'invalid' });
});

it('allows the operation path to extend a valid 2048-character custom base', async () => {
  const baseUrl = 'http://gateway.example:8080/'.padEnd(2048, 'x');
  expect(parseCustomProviderBaseUrl(baseUrl)).toEqual({ kind: 'public', baseUrl });
  const transport = vi.fn(async () => new UndiciResponse('[]'));
  const fetch = createCustomProviderFetch({ allowLoopback: false, fetch: transport });
  const url = `${baseUrl}/models`;
  expect(await (await fetch(url)).json()).toEqual([]);
  expect(transport).toHaveBeenCalledExactlyOnceWith(new URL(url), expect.any(Object));
});

it('rejects unsafe custom request URLs before passing the credential to Undici', async () => {
  const transport = vi.fn(async () => new UndiciResponse('[]'));
  const fetch = createCustomProviderFetch({ allowLoopback: true, fetch: transport });
  for (const url of [
    'http://@gateway.example/v1/models',
    'http://gateway.example/\nv1/models',
    'http://gateway.example/v1/models?',
    'http://gateway.example/v1/models#',
    'http://10.0.0.1/v1/models',
    'http://[64:ff9b::7f00:1]/v1/models',
  ]) {
    await expect(
      fetch(url, { headers: { authorization: 'Bearer synthetic-key' } }),
    ).rejects.toThrow(/^PUBLIC_HTTPS_REQUEST_FAILED$/);
  }
  expect(transport).not.toHaveBeenCalled();
});

it('permits a real loopback connection only through an authorized custom fetch', async () => {
  const observed = vi.fn();
  const server = createServer((request, response) => {
    observed(request.url, request.headers.authorization);
    response.end('[]');
  });
  const { port } = await listenLoopback(server);
  try {
    const url = `http://127.0.0.1:${port}/api/v3/models`;
    const init = { headers: { authorization: 'Bearer synthetic-key' } };
    const denied = createCustomProviderFetch({
      allowLoopback: false,
      resolveAll: (_name, done) => done(null, [{ address: '127.0.0.1', family: 4 }]),
    });
    await expect(denied(url, init)).rejects.toThrow(/^PUBLIC_HTTPS_REQUEST_FAILED$/);
    await expect(denied(`http://gateway.example:${port}/api/v3/models`, init)).rejects.toThrow(
      /^PUBLIC_HTTPS_REQUEST_FAILED$/,
    );
    await expect(publicHttpsFetch(url, init)).rejects.toThrow(/^PUBLIC_HTTPS_REQUEST_FAILED$/);
    expect(observed).not.toHaveBeenCalled();

    const allowed = createCustomProviderFetch({ allowLoopback: true });
    expect(await (await allowed(url, init)).json()).toEqual([]);
    expect(observed).toHaveBeenCalledExactlyOnceWith('/api/v3/models', 'Bearer synthetic-key');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('keeps the public HTTPS URL checks used by site images', () => {
  const suffix = '/logo.png?version=2#brand';
  const url = `https://gateway.example:8443${suffix}`;
  expect(parsePublicHttpsUrl(url)?.href).toBe(url);
  expect(parsePublicHttpsUrl(`http://gateway.example${suffix}`)).toBeNull();
  expect(parsePublicHttpsUrl(`https://127.0.0.1${suffix}`)).toBeNull();
  expect(parsePublicHttpsUrl('https://singlelabel./logo.png')?.hostname).toBe('singlelabel.');
});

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
  expect(await lookupAnswers(lookup!)).toEqual([publicIPv4, publicIPv6]);
  answers.splice(answers.indexOf(publicIPv6), 2);
  await expect(lookupAnswers(lookup!)).rejects.toMatchObject({ code: 'ENOTFOUND' });
});

it.each([false, true])(
  'vets every custom DNS answer with allowLoopback = %s',
  async (allowLoopback) => {
    const ipv4Loopback = { address: '127.88.0.4', family: 4 };
    const ipv6Loopbacks = [
      { address: '::1', family: 6 },
      { address: '::ffff:127.88.0.4', family: 6 },
    ];
    const publicIPv4 = { address: '8.8.8.8', family: 4 };
    const publicNAT64 = { address: '64:ff9b::808:808', family: 6 };
    const answers: LookupAddress[] = [
      ...ipv6Loopbacks,
      ipv4Loopback,
      { address: '169.254.1.2', family: 4 },
      { address: '0.1.2.3', family: 4 },
      { address: '224.0.0.3', family: 4 },
      { address: 'fe80::a', family: 6 },
      { address: 'fc00::b', family: 6 },
      { address: '::ffff:10.12.0.8', family: 6 },
      { address: '64:ff9b::a0c:8', family: 6 },
      { address: '64:ff9b::7f00:1', family: 6 },
      { address: '2606:4700:4700::1111', family: 4 },
      publicNAT64,
      publicIPv4,
    ];
    const createAgent = vi.fn<(lookup: LookupFunction) => Agent>(() => new Agent());
    const fetch = createCustomProviderFetch({
      allowLoopback,
      resolveAll: (_hostname, done) => done(null, answers),
      createAgent,
      fetch: async () => new UndiciResponse('[]'),
    });
    expect(await (await fetch('http://gateway.example:11434/v1/models')).json()).toEqual([]);
    const [lookup] = createAgent.mock.calls[0]!;
    const expectedIPv6 = allowLoopback ? [...ipv6Loopbacks, publicNAT64] : [publicNAT64];
    expect(await lookupAnswers(lookup, 6)).toEqual(expectedIPv6);
    expect(await lookupAnswers(lookup)).toEqual([
      ...(allowLoopback ? [ipv4Loopback] : []),
      publicIPv4,
      ...expectedIPv6,
    ]);
  },
);

it('rejects a private DNS answer using the real Undici connection path', async () => {
  const resolveAll = vi.fn((_hostname, done) => done(null, [{ address: '127.0.0.1', family: 4 }]));
  const fetch = createPublicHttpsFetch({ resolveAll });
  await expect(fetch(modelsUrl)).rejects.toThrow(/^PUBLIC_HTTPS_REQUEST_FAILED$/);
  expect(resolveAll).toHaveBeenCalledExactlyOnceWith('gateway.example', expect.any(Function));
});

it.each(transports)(
  'refuses redirects carrying credentials from $origin',
  async ({ origin, createFetch }) => {
    const dispatcher = new MockAgent();
    dispatcher.disableNetConnect();
    const destroy = vi.fn(async () => {});
    Object.assign(dispatcher, { destroy });
    const requested = dispatcher.get(origin);
    const other = dispatcher.get('https://different.example');
    const headers = { authorization: 'Bearer synthetic-credential' };
    requested.intercept({ method: 'GET', path: '/v1/models', headers }).reply(302, '', {
      headers: { location: 'https://different.example/redirect-target' },
    });
    other.intercept({ method: 'GET', path: '/redirect-target' }).reply(200, '[]');
    try {
      const fetch = createFetch({ createAgent: () => dispatcher });
      await expect(fetch(`${origin}/v1/models`, { headers, redirect: 'follow' })).rejects.toThrow(
        /^PUBLIC_HTTPS_REQUEST_FAILED$/,
      );
      expect(dispatcher.pendingInterceptors()).toMatchObject([
        { origin: 'https://different.example', path: '/redirect-target' },
      ]);
      expect(destroy).toHaveBeenCalledOnce();
    } finally {
      await dispatcher.close();
    }
  },
);

it.each(transports)(
  'bounds response bytes and tears down the connection to $origin',
  async ({ origin, createFetch }) => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5, 6]));
      },
      cancel,
    });
    const agent = new Agent();
    const fetch = createFetch({
      fetch: async () => new UndiciResponse(body),
      createAgent: () => agent,
      maxResponseBytes: 5,
    });
    const reader = (await fetch(`${origin}/v1/models`)).body!.getReader();
    expect(await reader.read()).toMatchObject({ value: new Uint8Array([1, 2, 3]), done: false });
    await expect(reader.read()).rejects.toThrow(/^PUBLIC_HTTPS_RESPONSE_TOO_LARGE$/);
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(agent.destroyed).toBe(true);
  },
);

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
