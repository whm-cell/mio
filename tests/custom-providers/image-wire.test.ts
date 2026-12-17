import { createServer } from 'node:http';
import sharp from 'sharp';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  isKlingExpandRoute,
  validateImageRouteConfig,
} from '../../src/generations/image/contracts.ts';
import type {
  ImageAssetRef,
  ImageOperation,
  ImageRouteConfig,
} from '../../src/generations/image/contracts.ts';
import { createImageDecoder } from '../../src/generations/image/decode.ts';
import {
  createRoutedImageProtocol,
  defaultRouteAsyncTransport,
} from '../../src/integrations/onelink/router.ts';
import type { ReadImage } from '../../src/integrations/onelink/router.ts';
import {
  createCustomProviderFetch,
  createPublicHttpsDownloader,
  type withPublicHttps,
} from '../../src/integrations/outbound/http.ts';
import type { CustomProviderEndpoint } from '../../src/providers/contracts.ts';
import {
  findFixtureImageRouteConfig,
  makeKlingExpandRoute,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { listenLoopback } from '../support/http-server.ts';

const key = 'synthetic-image-key';
const input = { model: 'fixture-model', prompt: 'A blue square' };
const taskId = 'fixture:task';
const oneLinkOpenAi = findFixtureImageRouteConfig('gpt-image-2');
const oneLinkKling = findFixtureImageRouteConfig('image-kling-v3');
const openAi: ImageRouteConfig = {
  ...oneLinkOpenAi,
  submitPath: '/images/generations',
  editPath: '/images/edits',
};
const ark: ImageRouteConfig = {
  ...findFixtureImageRouteConfig('doubao-seedream-5.0-lite'),
  submitPath: '/images/generations',
};
const vidu: ImageRouteConfig = {
  ...findFixtureImageRouteConfig('image-vidu-q2'),
  submitPath: '/reference2image',
  queryPathTemplate: '/tasks/{task_id}/creations',
};
const kling: ImageRouteConfig = {
  ...oneLinkKling,
  submitPath: '/images/generations',
  queryPathTemplate: '/images/generations/{task_id}',
};
const expandFixture = makeKlingExpandRoute('fixture-expand');
const expand: ImageRouteConfig = {
  ...kling,
  submitPath: '/images/editing/expand',
  queryPathTemplate: '/images/editing/expand/{task_id}',
  paramSpec: expandFixture.paramSpec,
  requestDefaults: { referenceFormat: 'image' },
};
const syncReply = { data: [{ b64_json: 'YWJj' }] };

async function serveRelay(replies: readonly unknown[], status = 200) {
  const requests: Request[] = [];
  const server = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const url = `http://127.0.0.1:${incoming.socket.localPort}${incoming.url}`;
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      for (const entry of Array.isArray(value) ? value : [value]) {
        if (entry !== undefined) headers.append(name, entry);
      }
    }
    requests.push(
      new Request(url, {
        method: incoming.method!,
        headers,
        ...(chunks.length ? { body: Uint8Array.from(Buffer.concat(chunks)) } : {}),
      }),
    );
    const reply = replies[requests.length - 1];
    outgoing.writeHead(reply === undefined ? 500 : status, { 'content-type': 'application/json' });
    outgoing.end(JSON.stringify(reply ?? {}));
  });
  const { port } = await listenLoopback(server);
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((done, fail) =>
      server.close((error) => (error ? fail(error) : done())),
    );
  });
  return { requests, origin: `http://127.0.0.1:${port}` };
}

function protocol(
  route: ImageRouteConfig,
  operation: ImageOperation,
  endpoint?: CustomProviderEndpoint,
  transport = createCustomProviderFetch({ allowLoopback: endpoint?.allowLoopback ?? false }),
  read?: ReadImage,
) {
  const asyncTransport = defaultRouteAsyncTransport(
    route,
    transport,
    read,
    undefined,
    undefined,
    endpoint,
  );
  return createRoutedImageProtocol(
    route,
    operation,
    transport,
    read,
    asyncTransport,
    undefined,
    undefined,
    endpoint,
  );
}

async function referenceImage() {
  const bytes = await sharp({
    create: { width: 32, height: 64, channels: 3, background: 'blue' },
  })
    .png()
    .toBuffer();
  const image: ImageAssetRef = {
    assetId: '00000000-0000-4000-8000-000000000001',
    key: 'mio/raw/00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002',
    contentType: 'image/png',
    sizeBytes: bytes.byteLength,
    etag: 'fixture-etag',
  };
  return { bytes, image, read: async () => bytes };
}

it('dispatches native OpenAI generate and multipart edit under the configured version path', async () => {
  const relay = await serveRelay([syncReply, syncReply]);
  const endpoint = {
    baseUrl: relay.origin + '/relay/v1',
    authMode: 'bearer',
    allowLoopback: true,
  } as const;
  const reference = await referenceImage();
  expect(validateImageRouteConfig(openAi, 'custom')).toBe(true);
  await expect(protocol(openAi, 'generate', endpoint).submit(input, key)).resolves.toMatchObject({
    state: 'returned',
    images: [{ base64: 'YWJj' }],
  });
  const edited = { ...input, operation: 'edit' as const, images: [reference.image] };
  await expect(
    protocol(openAi, 'edit', endpoint, undefined, reference.read).submit(edited, key),
  ).resolves.toMatchObject({ state: 'returned', images: [{ base64: 'YWJj' }] });
  expect(relay.requests.map(({ url }) => url)).toEqual([
    endpoint.baseUrl + '/images/generations',
    endpoint.baseUrl + '/images/edits',
  ]);
  for (const request of relay.requests) {
    expect(request.method).toBe('POST');
    expect(request.headers.get('authorization')).toBe('Bearer ' + key);
    expect(request.headers.has('x-api-key')).toBe(false);
  }
  const [generate, edit] = relay.requests;
  expect(await generate!.json()).toEqual(input);
  expect(edit!.headers.get('content-type')).toMatch(/^multipart\/form-data; boundary=/);
  const form = await edit!.formData();
  expect(form.has('response_format')).toBe(false);
  expect(form.get('model')).toBe(input.model);
  expect(form.get('prompt')).toBe(input.prompt);
  const image = form.get('image');
  expect(image).toBeInstanceOf(File);
  expect(Buffer.from(await (image as File).arrayBuffer())).toEqual(reference.bytes);
});

it('uses the native Ark generation path and sends only the configured API key header', async () => {
  const relay = await serveRelay([syncReply, syncReply]);
  const endpoint = {
    baseUrl: relay.origin + '/api/v3',
    authMode: 'x-api-key',
    allowLoopback: true,
  } as const;
  expect(validateImageRouteConfig(ark, 'custom')).toBe(true);
  await expect(
    protocol(ark, 'generate', endpoint).submit({ ...input, n: 2 }, key),
  ).resolves.toMatchObject({
    state: 'returned',
    images: [{ base64: 'YWJj' }, { base64: 'YWJj' }],
  });
  expect(relay.requests).toHaveLength(2);
  for (const request of relay.requests) {
    expect(request.url).toBe(endpoint.baseUrl + '/images/generations');
    expect(request.method).toBe('POST');
    expect(request.headers.get('x-api-key')).toBe(key);
    expect(request.headers.has('authorization')).toBe(false);
    expect(await request.json()).toEqual({
      ...input,
      size: '2K',
      response_format: 'b64_json',
      watermark: false,
    });
  }
});

it.each([
  {
    label: 'Vidu',
    route: vidu,
    versionPath: '/ent/v2',
    submitPath: '/reference2image',
    queryPath: '/tasks/fixture%3Atask/creations',
    submission: { task_id: taskId },
    query: { task_id: taskId, state: 'processing' },
    body: input,
  },
  {
    label: 'Kling',
    route: kling,
    versionPath: '/v1',
    submitPath: '/images/generations',
    queryPath: '/images/generations/fixture%3Atask',
    submission: { code: 0, data: { task_id: taskId } },
    query: { code: 0, data: { task_id: taskId, task_status: 'processing' } },
    body: { model_name: input.model, prompt: input.prompt, n: 1 },
  },
])('submits and queries native $label tasks with Token auth', async (fixture) => {
  const relay = await serveRelay([fixture.submission, fixture.query]);
  const endpoint = {
    baseUrl: relay.origin + fixture.versionPath,
    authMode: 'token',
    allowLoopback: true,
  } as const;
  expect(validateImageRouteConfig(fixture.route, 'custom')).toBe(true);
  const imageProtocol = protocol(fixture.route, 'generate', endpoint);
  const request = { ...input, async: true };
  await expect(imageProtocol.submitAsync(request, key)).resolves.toMatchObject({
    state: 'submitted',
    upstreamTaskId: taskId,
  });
  await expect(imageProtocol.queryAsync(request, key, taskId, 1)).resolves.toMatchObject({
    state: 'processing',
    upstreamTaskId: taskId,
  });
  expect(relay.requests.map(({ url, method }) => [url, method])).toEqual([
    [endpoint.baseUrl + fixture.submitPath, 'POST'],
    [endpoint.baseUrl + fixture.queryPath, 'GET'],
  ]);
  for (const captured of relay.requests) {
    expect(captured.headers.get('authorization')).toBe('Token ' + key);
    expect(captured.headers.has('x-api-key')).toBe(false);
  }
  expect(await relay.requests[0]!.json()).toEqual(fixture.body);
});

it('uses native Kling expansion ratios across submit and task query', async () => {
  const relay = await serveRelay([
    { code: 0, data: { task_id: taskId } },
    { code: 0, data: { task_id: taskId, task_status: 'processing' } },
  ]);
  const endpoint = {
    baseUrl: relay.origin + '/native/v1',
    authMode: 'x-api-key',
    allowLoopback: true,
  } as const;
  const reference = await referenceImage();
  expect(validateImageRouteConfig(expand, 'custom')).toBe(true);
  expect(isKlingExpandRoute(expand, 'custom')).toBe(true);
  expect(isKlingExpandRoute(expand)).toBe(false);
  const request = {
    ...input,
    operation: 'outpaint' as const,
    async: true,
    images: [reference.image],
    geometry: { left: 8, right: 16, top: 16, bottom: 16 },
  };
  const imageProtocol = protocol(expand, 'outpaint', endpoint, undefined, reference.read);
  await expect(imageProtocol.submitAsync(request, key)).resolves.toMatchObject({
    state: 'submitted',
    upstreamTaskId: taskId,
  });
  await expect(imageProtocol.queryAsync(request, key, taskId, 1)).resolves.toMatchObject({
    state: 'processing',
    upstreamTaskId: taskId,
  });
  expect(relay.requests.map(({ url }) => url)).toEqual([
    endpoint.baseUrl + '/images/editing/expand',
    endpoint.baseUrl + '/images/editing/expand/fixture%3Atask',
  ]);
  expect(await relay.requests[0]!.json()).toEqual({
    model_name: input.model,
    prompt: input.prompt,
    n: 1,
    image: reference.bytes.toString('base64'),
    left_expansion_ratio: 0.25,
    right_expansion_ratio: 0.5,
    up_expansion_ratio: 0.25,
    down_expansion_ratio: 0.25,
  });
  for (const captured of relay.requests) {
    expect(captured.headers.get('x-api-key')).toBe(key);
    expect(captured.headers.has('authorization')).toBe(false);
  }
  expect(
    validateImageRouteConfig({ ...expand, queryPathTemplate: kling.queryPathTemplate }, 'custom'),
  ).toBe(false);
});

const publicEndpoint = {
  baseUrl: 'https://relay.example/v1',
  authMode: 'bearer',
  allowLoopback: false,
} as const;

it.each([openAi, ark, kling, vidu])(
  'reads only bounded public refusals for $driver submissions',
  async (route) => {
    const relay = await serveRelay(
      [
        { error: { message: '  版权限制\n请更换图片  ' } },
        { error: { message: 'invalid ' + key }, message: 'must not fall back' },
        { message: 'oversized', padding: 'x'.repeat(16384) },
      ],
      422,
    );
    const image = protocol(route, 'generate', {
      ...publicEndpoint,
      baseUrl: relay.origin,
      allowLoopback: true,
    });
    const submit = () =>
      route === kling || route === vidu
        ? image.submitAsync({ ...input, async: true }, key)
        : image.submit(input, key);
    await expect(submit()).resolves.toMatchObject({
      state: 'rejected',
      code: 'IMAGE_REJECTED',
      publicMessage: '版权限制 请更换图片',
    });
    for (const refusal of [await submit(), await submit()]) {
      expect(refusal).toMatchObject({ state: 'rejected', code: 'IMAGE_REJECTED' });
      expect(refusal).not.toHaveProperty('publicMessage');
    }
    expect(relay.requests).toHaveLength(3);
  },
);

it.each([kling, vidu])(
  'uses only the matched terminal task message on $driver queries',
  async (route) => {
    const failure = (message: string | null | undefined, id = taskId) =>
      route === kling
        ? {
            code: 0,
            data: { task_id: id, task_status: 'failed', task_status_msg: message },
            message: 'SUCCEED',
          }
        : { task_id: id, state: 'failed', message };
    const relay = await serveRelay([
      failure('内容不合规'),
      failure('unsafe ' + key),
      failure('wrong task', 'other'),
      ...(route === kling
        ? [failure(undefined), failure(null)]
        : [{ task_id: taskId, state: 'processing', message: 'in flight' }]),
    ]);
    const image = protocol(route, 'generate', {
      ...publicEndpoint,
      baseUrl: relay.origin,
      allowLoopback: true,
    });
    const query = (attempt: number) =>
      image.queryAsync({ ...input, async: true }, key, taskId, attempt);
    await expect(query(1)).resolves.toMatchObject({
      state: 'failed',
      code: 'IMAGE_QUERY_FAILED',
      publicMessage: '内容不合规',
    });
    const sensitive = await query(2);
    expect(sensitive.state).toBe('failed');
    expect(sensitive).not.toHaveProperty('publicMessage');
    const mismatch = await query(3);
    expect(mismatch.state).toBe('unknown');
    expect(mismatch).not.toHaveProperty('publicMessage');
    if (route === kling) {
      for (const attempt of [4, 5]) {
        const failed = await query(attempt);
        expect(failed).toMatchObject({ state: 'failed', code: 'IMAGE_QUERY_FAILED' });
        expect(failed).not.toHaveProperty('publicMessage');
      }
    } else {
      const last = await query(4);
      expect(last.state).toBe('processing');
      expect(last).not.toHaveProperty('publicMessage');
    }
    expect(relay.requests.map(({ method }) => method)).toEqual(
      Array(route === kling ? 5 : 4).fill('GET'),
    );
  },
);

it('selects the first Ark refusal and omits per-slot reasons when partial or uncertain', async () => {
  const first = () =>
    Response.json({ ResponseMetadata: { Error: { Message: 'first' } } }, { status: 400 });
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(first())
    .mockResolvedValueOnce(Response.json({ message: 'later' }, { status: 429 }))
    .mockResolvedValueOnce(first())
    .mockResolvedValueOnce(Response.json(syncReply))
    .mockResolvedValueOnce(first())
    .mockResolvedValueOnce(Response.json({ message: 'unconfirmed' }, { status: 503 }));
  const image = protocol(ark, 'generate', publicEndpoint, transport);
  const submit = () => image.submit({ ...input, n: 2 }, key);
  await expect(submit()).resolves.toEqual({
    state: 'rejected',
    code: 'IMAGE_REJECTED',
    publicMessage: 'first',
  });
  await expect(submit()).resolves.toEqual({
    state: 'returned',
    images: [null, { base64: 'YWJj' }],
  });
  await expect(submit()).resolves.toEqual({ state: 'unknown', code: 'IMAGE_SUBMISSION_UNKNOWN' });
  expect(transport).toHaveBeenCalledTimes(6);
});

it.each(['onelink', 'custom'] as const)(
  'prefers safe OpenAI base64 and downloads URL-only or unusable-base64 results for %s',
  async (kind) => {
    const { bytes } = await referenceImage();
    const base64 = bytes.toString('base64');
    const urls = [0, 1, 2, 3].map((index) => `https://results.example/${index}.png`);
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({
        data: [
          { b64_json: base64, url: urls[0] },
          { b64_json: 'bad!', url: urls[1] },
          { b64_json: 'YWJj', url: urls[2] },
          { url: urls[3] },
          { b64_json: 'bad!' },
          null,
        ],
      }),
    );
    const downloaded = vi.fn<(url: string, signal: AbortSignal) => void>();
    const download: typeof withPublicHttps = async (url, signal, consume) => {
      downloaded(url.href, signal);
      return consume(new Response(bytes));
    };
    const imageProtocol = createRoutedImageProtocol(
      kind === 'custom' ? openAi : oneLinkOpenAi,
      'generate',
      transport,
      undefined,
      undefined,
      download,
      'buffer',
      kind === 'custom' ? publicEndpoint : undefined,
    );
    await expect(imageProtocol.submit({ ...input, n: 6 }, 'YWJj')).resolves.toEqual({
      state: 'returned',
      images: [
        kind === 'custom' ? { base64, format: 'png' } : { base64 },
        { base64, format: 'png' },
        { base64, format: 'png' },
        { base64, format: 'png' },
        null,
        null,
      ],
    });
    expect(downloaded.mock.calls).toEqual(
      urls.slice(1).map((url) => [url, transport.mock.calls[0]![1]!.signal]),
    );
    expect(transport).toHaveBeenCalledOnce();
    expect(JSON.parse(String(transport.mock.calls[0]![1]!.body))).toEqual({ ...input, n: 6 });
  },
);

it.each([
  { requested: 'png', fixed: null },
  { requested: undefined, fixed: 'webp' },
] as const)(
  'never overrides a declared OpenAI output format with the Base64 signature ($requested, $fixed)',
  async ({ requested, fixed }) => {
    const { bytes, image, read } = await referenceImage();
    const base64 = (await sharp(bytes).jpeg().toBuffer()).toString('base64');
    const relay = await serveRelay([{ data: [{ b64_json: base64 }] }]);
    const route = { ...openAi, outputSpec: { fixedOutputFormat: fixed } };
    const endpoint = { ...publicEndpoint, baseUrl: relay.origin, allowLoopback: true };
    const result = await protocol(route, 'edit', endpoint, undefined, read).submit(
      { ...input, operation: 'edit', image, ...(requested && { output_format: requested }) },
      key,
    );
    expect(relay.requests).toHaveLength(1);
    const form = await relay.requests[0]!.formData();
    expect(form.get('output_format')).toBe(requested ?? null);
    expect(form.has('response_format')).toBe(false);
    expect(result).toEqual({ state: 'returned', images: [{ base64 }] });
    const output = result.state === 'returned' && result.images[0];
    if (!output || !('base64' in output)) throw new Error('expected Base64 image');
    const format = output.format ?? fixed ?? requested ?? 'png';
    await expect(
      createImageDecoder()(Buffer.from(output.base64, 'base64'), format),
    ).rejects.toThrow('IMAGE_OUTPUT_INVALID');
  },
);

it.each(['onelink', 'custom'] as const)(
  'defers OpenAI URL download for %s until the result is consumed',
  async (kind) => {
    const { bytes } = await referenceImage();
    const url = 'https://results.example/deferred.png';
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ url }] }));
    const downloaded = vi.fn<(href: string) => void>();
    const download: typeof withPublicHttps = async (target, _signal, consume) => {
      downloaded(target.href);
      return consume(new Response(bytes));
    };
    const result = await createRoutedImageProtocol(
      kind === 'custom' ? openAi : oneLinkOpenAi,
      'generate',
      transport,
      undefined,
      undefined,
      download,
      'deferred',
      kind === 'custom' ? publicEndpoint : undefined,
    ).submit(input, key);
    expect(result.state).toBe('returned');
    expect(downloaded).not.toHaveBeenCalled();
    if (result.state !== 'returned') throw new Error('expected returned image');
    const image = result.images[0];
    if (!image || !('download' in image)) throw new Error('expected deferred image');
    let consumed: Buffer | undefined;
    await image.download(async (response) => {
      consumed = Buffer.from(await response.arrayBuffer());
    });
    expect(consumed).toEqual(bytes);
    expect(downloaded).toHaveBeenCalledExactlyOnceWith(url);
    expect(transport).toHaveBeenCalledOnce();
  },
);

it.each([
  { url: 'http://127.0.0.1/result.png', state: 'returned' },
  { url: 'https://user:pass@results.example/result.png', state: 'returned' },
  { url: 'https://results.example:8443/result.png', state: 'returned' },
  { url: 'https://127.0.0.1/result.png', state: 'unknown' },
  { url: 'https://10.0.0.1/result.png', state: 'unknown' },
  { url: 'https://169.254.169.254/result.png', state: 'unknown' },
  { url: 'https://[::1]/result.png', state: 'unknown' },
])('keeps the public HTTPS result guard for OpenAI URL $url', async ({ url, state }) => {
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: [{ url }] }));
  const resultTransport = vi.fn();
  const downloader = createPublicHttpsDownloader({ fetch: resultTransport });
  onTestFinished(() => downloader.close());
  const result = await createRoutedImageProtocol(
    openAi,
    'generate',
    transport,
    undefined,
    undefined,
    downloader.download,
    'buffer',
    { baseUrl: 'http://127.0.0.1:4030/v1', authMode: 'bearer', allowLoopback: true },
  ).submit(input, key);
  expect(result).toEqual(
    state === 'returned'
      ? { state: 'returned', images: [null] }
      : { state: 'unknown', code: 'IMAGE_SUBMISSION_UNKNOWN' },
  );
  expect(resultTransport).not.toHaveBeenCalled();
  expect(transport).toHaveBeenCalledOnce();
});

it('keeps OneLink on its fixed origin and rejects the custom route without an endpoint', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(syncReply));
  expect(validateImageRouteConfig(oneLinkOpenAi)).toBe(true);
  expect(validateImageRouteConfig(openAi)).toBe(false);
  await expect(
    protocol(oneLinkOpenAi, 'generate', undefined, transport).submit(input, key),
  ).resolves.toMatchObject({ state: 'returned' });
  await expect(
    protocol(openAi, 'generate', undefined, transport).submit(input, key),
  ).resolves.toEqual({ state: 'rejected', code: 'IMAGE_INPUT_INVALID' });
  expect(transport).toHaveBeenCalledExactlyOnceWith(
    'https://api.onelinkai.cloud/v1/images/generations',
    expect.objectContaining({
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    }),
  );
});

it('rejects unsafe custom submit routes before invoking the transport', async () => {
  const transport = vi.fn<typeof fetch>();
  for (const submitPath of [
    'https://different.example/images/generations',
    '//different.example/images/generations',
    '/images/../generations',
    '/images/./generations',
    '/images/%2e%2e/generations',
    '/images/generations?unexpected=1',
    '/images/{task_id}',
  ]) {
    const route = { ...openAi, submitPath };
    expect(validateImageRouteConfig(route, 'custom')).toBe(false);
    await expect(
      protocol(route, 'generate', publicEndpoint, transport).submit(input, key),
    ).resolves.toEqual({ state: 'rejected', code: 'IMAGE_INPUT_INVALID' });
  }
  expect(transport).not.toHaveBeenCalled();
});

it.each([
  { kind: 'onelink', route: oneLinkKling, endpoint: undefined, dotTaskIds: ['..'] },
  { kind: 'custom', route: kling, endpoint: publicEndpoint, dotTaskIds: ['..', '.'] },
] as const)(
  'keeps invalid query templates and task IDs out of the $kind transport',
  async (fixture) => {
    const transport = vi.fn<typeof fetch>();
    const request = { ...input, async: true };
    for (const suffix of ['//{task_id}', '/{wrong_id}', '/{task_id}/{task_id}', '/{task_id}}']) {
      const route = { ...fixture.route, queryPathTemplate: fixture.route.submitPath + suffix };
      expect(validateImageRouteConfig(route, fixture.kind)).toBe(false);
      await expect(
        protocol(route, 'generate', fixture.endpoint, transport).queryAsync(
          request,
          key,
          taskId,
          1,
        ),
      ).resolves.toMatchObject({ state: 'unknown', code: 'IMAGE_QUERY_UNKNOWN' });
    }
    const valid = protocol(fixture.route, 'generate', fixture.endpoint, transport);
    await expect(valid.queryAsync(request, key, '../unrelated', 1)).resolves.toMatchObject({
      state: 'failed',
      code: 'IMAGE_QUERY_FAILED',
    });
    for (const invalidTaskId of fixture.dotTaskIds) {
      await expect(valid.queryAsync(request, key, invalidTaskId, 1)).resolves.toMatchObject({
        state: 'unknown',
        code: 'IMAGE_QUERY_UNKNOWN',
      });
    }
    expect(transport).not.toHaveBeenCalled();
  },
);
