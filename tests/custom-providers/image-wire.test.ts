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
import {
  createRoutedImageProtocol,
  defaultRouteAsyncTransport,
} from '../../src/integrations/onelink/router.ts';
import type { ReadImage } from '../../src/integrations/onelink/router.ts';
import { createCustomProviderFetch } from '../../src/integrations/outbound/http.ts';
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

async function serveRelay(replies: readonly unknown[]) {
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
    outgoing.writeHead(reply === undefined ? 500 : 200, { 'content-type': 'application/json' });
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
  expect(form.get('model')).toBe(input.model);
  expect(form.get('prompt')).toBe(input.prompt);
  const image = form.get('image');
  expect(image).toBeInstanceOf(File);
  expect(Buffer.from(await (image as File).arrayBuffer())).toEqual(reference.bytes);
});

it('uses the native Ark generation path and sends only the configured API key header', async () => {
  const relay = await serveRelay([syncReply]);
  const endpoint = {
    baseUrl: relay.origin + '/api/v3',
    authMode: 'x-api-key',
    allowLoopback: true,
  } as const;
  expect(validateImageRouteConfig(ark, 'custom')).toBe(true);
  await expect(protocol(ark, 'generate', endpoint).submit(input, key)).resolves.toMatchObject({
    state: 'returned',
    images: [{ base64: 'YWJj' }],
  });
  expect(relay.requests).toHaveLength(1);
  const [request] = relay.requests;
  expect(request!.url).toBe(endpoint.baseUrl + '/images/generations');
  expect(request!.method).toBe('POST');
  expect(request!.headers.get('x-api-key')).toBe(key);
  expect(request!.headers.has('authorization')).toBe(false);
  expect(await request!.json()).toMatchObject(input);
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
