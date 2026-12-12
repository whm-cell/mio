import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { accountClosureSchemaSQL } from '../../src/account-deletion/domain-schema.ts';
import { createCustomProviderHandler } from '../../src/custom-providers/http.ts';
import { createCustomProviderStore } from '../../src/custom-providers/storage/index.ts';
import { writeCustomProviderPolicy } from '../../src/custom-providers/storage/policy.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';
import { customVoiceTemplates } from '../../src/custom-providers/templates/voice.ts';

const origin = 'https://mio.example.com';
const path = '/api/v1/providers';
const cardInput = {
  displayName: 'Text relay',
  baseUrl: 'https://relay.example.com/v1/',
  authMode: 'bearer',
  defaultProtocol: 'openai-chat',
  apiKey: 'private-custom-key',
};

async function fixture(fetchPublic?: typeof fetch) {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  await pool.query(accountClosureSchemaSQL([]));
  await pool.query(customProviderSchemaSQL);
  const store = await createCustomProviderStore({
    databaseURL: db.url,
    masterKey: randomBytes(32),
    masterKeyId: 'http-fixture',
  });
  const handler = createCustomProviderHandler(
    store,
    async (headers) => {
      const owner = headers.get('cookie');
      return owner === 'alice' || owner === 'bob' ? { userId: owner, sessionId: 'fixture' } : null;
    },
    [origin],
    {
      audioGenerationEnabled: true,
      providers: async (actor) => ({
        owner: actor.userId,
        providers: await store.listProviders(actor.userId),
      }),
      models: async (actor, category) => ({ owner: actor.userId, category }),
      suggestionTargets: async () => ['deepseek-chat', 'Vendor/Claude'],
      ...(fetchPublic && { fetchPublic }),
    },
  );
  const server = createServer((request, response) => void handler(request, response));
  const address = await listenLoopback(server);
  const request = (
    suffix: string,
    method = 'GET',
    body?: unknown,
    cookie = 'alice',
    from = origin,
  ) =>
    fetch(`http://127.0.0.1:${address.port}${path}${suffix}`, {
      method,
      headers: {
        origin: from,
        cookie,
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  return {
    store,
    pool,
    request,
    async switchPolicy(enabled: boolean, expectedRevision: number, allowLoopback?: boolean) {
      await writeCustomProviderPolicy(pool, {
        enabled,
        expectedRevision,
        updatedBy: 'test',
        ...(allowLoopback === undefined ? {} : { allowLoopback }),
      });
    },
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await store.close();
      await pool.end();
      await db.close();
    },
  };
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
}

it('applies login, origin, strict body parsing, CAS and hot-policy gates at the HTTP boundary', async () => {
  const upstream = vi.fn<typeof fetch>();
  const f = await fixture(upstream);
  try {
    await expectError(
      await f.request('/custom', 'POST', cardInput),
      403,
      'CUSTOM_PROVIDER_DISABLED',
    );
    await expectError(await f.request('/custom', 'GET', undefined, 'invalid'), 401, 'UNAUTHORIZED');
    await expectError(
      await f.request('/custom', 'POST', cardInput, 'alice', 'https://other.example.com'),
      403,
      'ORIGIN_DENIED',
    );
    await f.switchPolicy(true, 0);
    await expectError(
      await f.request('/custom', 'POST', { ...cardInput, baseUrl: 'https://10.0.0.1/v1' }),
      400,
      'PROVIDER_BASE_URL_INVALID',
    );
    await expectError(
      await f.request('/custom', 'POST', { ...cardInput, baseUrl: 'https://127.0.0.1/v1' }),
      403,
      'CUSTOM_PROVIDER_LOOPBACK_DISABLED',
    );
    const created = await f.request('/custom', 'POST', cardInput);
    expect(created.status).toBe(201);
    const card = await created.json();
    expect(card).toMatchObject({
      baseUrl: 'https://relay.example.com/v1',
      revision: 1,
      hasKey: true,
    });
    expect(JSON.stringify(card)).not.toContain(cardInput.apiKey);
    const address = `/custom/${card.id}`;
    await expectError(
      await f.request(address, 'PATCH', { expectedRevision: 1, apiKey: 'leaked' }),
      400,
      'BODY_INVALID',
    );
    await expectError(
      await f.request(address, 'PATCH', { expectedRevision: 1, enabled: false }, 'bob'),
      404,
      'PROVIDER_NOT_CONFIGURED',
    );
    const changed = await f.request(address, 'PATCH', { expectedRevision: 1, sortOrder: -1 });
    expect(await changed.json()).toMatchObject({ sortOrder: -1, revision: 2 });
    await expectError(
      await f.request(`${address}/credential`, 'PUT', { expectedRevision: 1, apiKey: 'next-key' }),
      409,
      'PROVIDER_REVISION_CONFLICT',
    );
    const added = await f.request(`${address}/models`, 'POST', {
      rawModelId: 'chat-1',
      usage: 'chat',
    });
    expect(added.status).toBe(201);
    const { model } = await added.json();
    expect(model).toMatchObject({ rawModelId: 'chat-1', driver: 'openai-chat' });
    await f.switchPolicy(false, 1);
    for (const [url, method, body] of [
      [address, 'PATCH', { expectedRevision: 2, enabled: false }],
      [`${address}/credential`, 'PUT', { expectedRevision: 2, apiKey: 'next-key' }],
      [`${address}/test`, 'POST', undefined],
      [`${address}/models`, 'POST', { rawModelId: 'chat-2', usage: 'chat' }],
      [`${address}/models/${model.modelKey}`, 'PATCH', { vision: true }],
    ] as const) {
      await expectError(await f.request(url, method, body), 403, 'CUSTOM_PROVIDER_DISABLED');
    }
    expect(upstream).not.toHaveBeenCalled();
    expect(await (await f.request('')).json()).toMatchObject({
      owner: 'alice',
      providers: [{ id: card.id, modelCount: 1 }],
    });
    expect(await (await f.request('/models?category=chat')).json()).toEqual({
      owner: 'alice',
      category: 'chat',
    });
    expect(await (await f.request(`${address}/models?category=chat`)).json()).toMatchObject({
      models: [{ modelKey: model.modelKey }],
    });
    expect((await f.request(`${address}/models/${model.modelKey}`, 'DELETE')).status).toBe(204);
    expect((await f.request(address, 'DELETE')).status).toBe(204);
    expect(await (await f.request('/custom')).json()).toEqual({ providers: [] });
  } finally {
    await f.close();
  }
});

it('requires a credential on origin changes and restricts the rotation body to connection fields', async () => {
  const upstream = vi.fn<typeof fetch>();
  const f = await fixture(upstream);
  try {
    await f.switchPolicy(true, 0);
    const card = await (await f.request('/custom', 'POST', cardInput)).json();
    const address = `/custom/${card.id}`;
    const credential = `${address}/credential`;
    for (const baseUrl of [
      'http://relay.example.com/v1',
      'https://other.example.com/v1',
      'https://relay.example.com:8443/v1',
    ])
      await expectError(
        await f.request(address, 'PATCH', { expectedRevision: 1, baseUrl, displayName: 'Changed' }),
        400,
        'PROVIDER_CREDENTIAL_REQUIRED',
      );
    const rotation = { expectedRevision: 1, apiKey: 'replacement-key' };
    for (const [baseUrl, status, code] of [
      ['https://169.254.169.254/v1', 400, 'PROVIDER_BASE_URL_INVALID'],
      ['http://localhost:8080/v1', 403, 'CUSTOM_PROVIDER_LOOPBACK_DISABLED'],
    ] as const) {
      await expectError(
        await f.request(address, 'PATCH', { expectedRevision: 1, baseUrl }),
        status,
        code,
      );
      await expectError(await f.request(credential, 'PUT', { ...rotation, baseUrl }), status, code);
    }
    for (const extra of [
      { enabled: false },
      { sortOrder: 1 },
      { defaultImageWatermark: true },
      { defaultVideoWatermark: false },
      { patch: { displayName: 'nested' } },
      { displayName: ' ' },
      { defaultProtocol: 'unknown' },
      { authMode: 'unknown' },
      { baseUrl: null },
      { apiKey: undefined },
      { apiKey: '' },
      { apiKey: '********' },
      { expectedRevision: undefined },
    ])
      await expectError(
        await f.request(credential, 'PUT', { ...rotation, ...extra }),
        400,
        'BODY_INVALID',
      );
    await expectError(
      await f.request(credential, 'PUT', rotation, 'bob'),
      404,
      'PROVIDER_NOT_CONFIGURED',
    );
    expect(await f.store.listProviders('alice')).toEqual([{ ...card, modelCount: 0 }]);
    const changed = await f.request(address, 'PATCH', {
      expectedRevision: 1,
      baseUrl: 'HTTPS://RELAY.EXAMPLE.COM:443/v2///',
    });
    expect(changed.status).toBe(200);
    const baseUrl = 'https://relay.example.com/v2';
    expect(await changed.json()).toMatchObject({ baseUrl, revision: 2, credentialVersion: 1 });
    expect(await f.store.testTarget('alice', card.id)).toMatchObject({
      apiKey: cardInput.apiKey,
      endpoint: { baseUrl },
    });
    const rotated = await f.request(credential, 'PUT', { ...rotation, expectedRevision: 2 });
    expect(rotated.status).toBe(200);
    expect(await rotated.json()).toMatchObject({ baseUrl, revision: 3, credentialVersion: 2 });
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it('pairs each connection test with its saved endpoint and key and discards a stale result', async () => {
  const reply = Promise.withResolvers<Response>();
  const upstream = vi.fn<typeof fetch>().mockReturnValueOnce(reply.promise);
  const f = await fixture(upstream);
  try {
    await f.switchPolicy(true, 0);
    const card = await (await f.request('/custom', 'POST', cardInput)).json();
    const address = `/custom/${card.id}`;
    const pending = f.request(`${address}/test`, 'POST');
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(1));
    expect(upstream.mock.calls[0]?.[0]).toBe('https://relay.example.com/v1/models');
    expect(new Headers(upstream.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
      `Bearer ${cardInput.apiKey}`,
    );
    const fields = {
      displayName: 'New relay',
      baseUrl: 'https://next.example.com/v2',
      authMode: 'x-api-key',
      defaultProtocol: 'anthropic-messages',
    };
    const apiKey = 'next-private-key';
    const saved = await f.request(`${address}/credential`, 'PUT', {
      ...fields,
      baseUrl: fields.baseUrl + '/',
      apiKey,
      expectedRevision: 1,
    });
    expect(saved.status).toBe(200);
    const view = await saved.json();
    expect(view).toMatchObject({
      ...fields,
      id: card.id,
      revision: 2,
      credentialVersion: 2,
      masked: '********',
      lastTestStatus: null,
    });
    expect(JSON.stringify(view)).not.toContain(apiKey);
    expect(JSON.stringify(view)).not.toContain(cardInput.apiKey);
    upstream.mockResolvedValueOnce(Response.json({ data: [] }));
    expect((await f.request(`${address}/test`, 'POST')).status).toBe(200);
    expect(upstream.mock.calls[1]?.[0]).toBe(fields.baseUrl + '/models');
    const headers = new Headers(upstream.mock.calls[1]?.[1]?.headers);
    expect(headers.get('x-api-key')).toBe(apiKey);
    expect(headers.has('authorization')).toBe(false);
    expect(headers.get('anthropic-version')).toBe('2023-06-01');
    reply.resolve(new Response(null, { status: 401 }));
    await expectError(await pending, 409, 'PROVIDER_REVISION_CONFLICT');
    expect(await f.store.listProviders('alice')).toMatchObject([
      { ...fields, revision: 2, credentialVersion: 2, lastTestStatus: 'connected' },
    ]);
    expect(upstream).toHaveBeenCalledTimes(2);
  } finally {
    reply.resolve(new Response(null, { status: 401 }));
    await f.close();
  }
});

it('tests an explicitly allowed loopback relay and lets an admitted test finish across a hot disable', async () => {
  const f = await fixture();
  const received = vi.fn();
  const reply = Promise.withResolvers<void>();
  const relay = createServer((request, response) => {
    received(request.method, request.url, request.headers.authorization);
    void reply.promise.then(() => {
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ data: [{ id: 'loopback-model' }] }));
    });
  });
  try {
    const { port } = await listenLoopback(relay);
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    await f.switchPolicy(true, 0, true);
    const created = await f.request('/custom', 'POST', { ...cardInput, baseUrl: `${baseUrl}///` });
    expect(created.status).toBe(201);
    const card = await created.json();
    expect(card).toMatchObject({ baseUrl, revision: 1, lastTestStatus: null });
    const address = `/custom/${card.id}`;
    const admitted = f.request(`${address}/test`, 'POST');
    await vi.waitFor(() =>
      expect(received).toHaveBeenCalledExactlyOnceWith(
        'GET',
        '/v1/models',
        `Bearer ${cardInput.apiKey}`,
      ),
    );

    await f.switchPolicy(true, 1, false);
    await expectError(
      await f.request(`${address}/test`, 'POST'),
      403,
      'CUSTOM_PROVIDER_LOOPBACK_DISABLED',
    );
    await expectError(
      await f.request(address, 'PATCH', { expectedRevision: 1, baseUrl }),
      403,
      'CUSTOM_PROVIDER_LOOPBACK_DISABLED',
    );
    expect(await (await f.request('/custom')).json()).toMatchObject({
      providers: [{ id: card.id, baseUrl, revision: 1, lastTestStatus: null }],
    });
    reply.resolve();
    const tested = await admitted;
    expect(tested.status).toBe(200);
    expect(await tested.json()).toMatchObject({
      status: 'connected',
      ids: ['loopback-model'],
      provider: { id: card.id, lastTestStatus: 'connected' },
    });
    expect(received).toHaveBeenCalledTimes(1);

    const moved = await f.request(`${address}/credential`, 'PUT', {
      expectedRevision: 1,
      apiKey: 'public-relay-key',
      baseUrl: 'http://relay.example.com:8080/new/v1///',
    });
    expect(moved.status).toBe(200);
    expect(await moved.json()).toMatchObject({
      baseUrl: 'http://relay.example.com:8080/new/v1',
      revision: 2,
      credentialVersion: 2,
      lastTestStatus: null,
    });
  } finally {
    reply.resolve();
    await f.close();
    if (relay.listening)
      await new Promise<void>((resolve, reject) =>
        relay.close((error) => (error ? reject(error) : resolve())),
      );
  }
});

it('fetches one bounded list per test, suggests case-insensitive ID matches and exposes only sanitized results', async () => {
  const upstream = vi.fn<typeof fetch>();
  const f = await fixture(upstream);
  try {
    await f.switchPolicy(true, 0);
    const card = await (await f.request('/custom', 'POST', cardInput)).json();
    const address = `/custom/${card.id}`;
    upstream.mockResolvedValueOnce(
      Response.json({
        data: [
          { id: 'PROXY/DeepSeek-Chat' },
          null,
          { id: 'vEnDoR/cLaUdE' },
          { id: 7 },
          { id: ' ' },
          { name: 'missing ID' },
          { id: 'invalid\u0000id' },
          { id: 'x'.repeat(257) },
          { id: 'provider-embedding' },
          { id: 'PROXY/DeepSeek-Chat' },
        ],
        metadata: 'ignored',
      }),
    );
    const test = await f.request(`${address}/test`, 'POST');
    expect(test.status).toBe(200);
    const result = await test.json();
    expect(result).toMatchObject({
      status: 'connected',
      discoveryAvailable: true,
      checkedAt: expect.any(String),
      error: null,
      ids: ['PROXY/DeepSeek-Chat', 'vEnDoR/cLaUdE', 'provider-embedding'],
      suggestedIds: ['PROXY/DeepSeek-Chat', 'vEnDoR/cLaUdE'],
    });
    expect(JSON.stringify(result)).not.toContain(cardInput.apiKey);
    expect(upstream).toHaveBeenCalledExactlyOnceWith(
      'https://relay.example.com/v1/models',
      expect.objectContaining({ method: 'GET', headers: expect.any(Headers), redirect: 'error' }),
    );
    expect(new Headers(upstream.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
      `Bearer ${cardInput.apiKey}`,
    );
    expect(await (await f.request(`${address}/models`)).json()).toEqual({ models: [] });
    upstream.mockRejectedValueOnce(new Error(`unexpected upstream failure: ${cardInput.apiKey}`));
    const failure = await (await f.request(`${address}/test`, 'POST', {})).json();
    expect(failure).toMatchObject({
      status: 'failed',
      error: 'PROVIDER_TEST_UPSTREAM_ERROR',
      ids: [],
    });
    const {
      rows: [row],
    } = await f.pool.query(
      'SELECT last_test_status,last_test_error FROM mio_custom_provider_configs WHERE id=$1',
      [card.id],
    );
    expect(row).toEqual({
      last_test_status: 'failed',
      last_test_error: 'PROVIDER_TEST_UPSTREAM_ERROR',
    });

    upstream.mockResolvedValueOnce(Response.json({ data: [{ id: `echo-${cardInput.apiKey}` }] }));
    const echo = await (await f.request(`${address}/test`, 'POST')).json();
    expect(echo).toMatchObject({
      status: 'failed',
      error: 'PROVIDER_TEST_RESPONSE_INVALID',
      ids: [],
    });
    expect(JSON.stringify(echo)).not.toContain(cardInput.apiKey);
    upstream.mockResolvedValueOnce(Response.json({ data: [{}] }));
    const empty = await (await f.request(`${address}/test`, 'POST')).json();
    expect(empty).toMatchObject({
      status: 'connected',
      discoveryAvailable: true,
      error: null,
      ids: [],
      suggestedIds: [],
    });

    upstream.mockResolvedValueOnce(
      Response.json({ data: [{ id: 'valid' }], secret: cardInput.apiKey }),
    );
    const leakedMetadata = await (await f.request(`${address}/test`, 'POST')).json();
    expect(leakedMetadata).toMatchObject({
      status: 'failed',
      error: 'PROVIDER_TEST_RESPONSE_INVALID',
      ids: [],
    });
    expect(JSON.stringify(leakedMetadata)).not.toContain(cardInput.apiKey);

    const anthropic = await (
      await f.request('/custom', 'POST', {
        ...cardInput,
        defaultProtocol: 'anthropic-messages',
        authMode: 'x-api-key',
      })
    ).json();
    upstream.mockResolvedValueOnce(new Response(cardInput.apiKey, { status: 404 }));
    const missing = await (await f.request(`/custom/${anthropic.id}/test`, 'POST')).json();
    expect(missing).toMatchObject({
      status: 'connected',
      discoveryAvailable: false,
      ids: [],
      error: null,
    });
    expect(JSON.stringify(missing)).not.toContain(cardInput.apiKey);
    const headers = new Headers(upstream.mock.calls[5]?.[1]?.headers);
    expect(headers.get('x-api-key')).toBe(cardInput.apiKey);
    expect(headers.get('anthropic-version')).toBe('2023-06-01');
  } finally {
    await f.close();
  }
});

it('rejects escaped credential echoes even in ignored entries and keeps validating the catalog envelope', async () => {
  const upstream = vi.fn<typeof fetch>();
  const f = await fixture(upstream);
  try {
    await f.switchPolicy(true, 0);
    const card = await (await f.request('/custom', 'POST', cardInput)).json();
    const address = `/custom/${card.id}`;
    const escapedKey = Array.from(
      cardInput.apiKey,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
    ).join('');
    const corruptBodies = [
      `{"data":[{"id":"kept"}],"metadata":{"nested":["${escapedKey}"]}}`,
      `{"data":[{"id":"kept"},{"id":"${escapedKey}\\u0000"}]}`,
      `{"data":[{"id":"${escapedKey}","id":null},{"id":"kept"}]}`,
      `{"data":[{"id":"kept"}],"${escapedKey}":"ignored"}`,
      '{"data":{"id":"kept"}}',
      '{"data":',
    ];
    for (const body of corruptBodies) {
      upstream.mockResolvedValueOnce(new Response(body));
      const result = await f.request(`${address}/test`, 'POST');
      expect(result.status).toBe(200);
      const view = await result.json();
      expect(view).toMatchObject({
        status: 'failed',
        discoveryAvailable: false,
        error: 'PROVIDER_TEST_RESPONSE_INVALID',
        ids: [],
        suggestedIds: [],
      });
      expect(JSON.stringify(view)).not.toContain(cardInput.apiKey);
    }

    const punctuationKey = 'left","right';
    const punctuationCard = await (
      await f.request('/custom', 'POST', { ...cardInput, apiKey: punctuationKey })
    ).json();
    const punctuationTest = '/custom/' + punctuationCard.id + '/test';
    const separateFields =
      '{"data":[{"id":"kept"}],"metadata":{"a":"\\u006ceft","right":"separate"}}';
    upstream.mockResolvedValueOnce(new Response(separateFields));
    expect(await (await f.request(punctuationTest, 'POST')).json()).toMatchObject({
      status: 'connected',
      discoveryAvailable: true,
      error: null,
      ids: ['kept'],
    });

    upstream.mockResolvedValueOnce(
      Response.json({ data: [{ id: 'kept' }], metadata: punctuationKey }),
    );
    const echo = await (await f.request(punctuationTest, 'POST')).json();
    expect(echo).toMatchObject({
      status: 'failed',
      discoveryAvailable: false,
      error: 'PROVIDER_TEST_RESPONSE_INVALID',
      ids: [],
    });
    expect(JSON.stringify(echo)).not.toContain(punctuationKey);
    expect(upstream).toHaveBeenCalledTimes(corruptBodies.length + 2);
    expect(await (await f.request(`${address}/models`)).json()).toEqual({ models: [] });
  } finally {
    await f.close();
  }
});

it('keeps later valid IDs when short and unicode escapes in an invalid ID do not spell the key', async () => {
  const upstream = vi.fn<typeof fetch>();
  const f = await fixture(upstream);
  try {
    await f.switchPolicy(true, 0);
    for (const control of ['b', 'f', 'n', 'r', 't']) {
      const card = await (
        await f.request('/custom', 'POST', { ...cardInput, apiKey: control + 'fixture-key' })
      ).json();
      upstream.mockResolvedValueOnce(
        new Response('{"data":[{"id":"\\' + control + '\\u0066ixture-key"},{"id":"kept"}]}'),
      );
      const result = await f.request('/custom/' + card.id + '/test', 'POST');
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        status: 'connected',
        discoveryAvailable: true,
        error: null,
        ids: ['kept'],
      });
    }
  } finally {
    await f.close();
  }
});

it('publishes five fixed image templates and only persists server-owned route declarations', async () => {
  const f = await fixture();
  try {
    const endpoint = '/custom/image-templates';
    await expectError(await f.request(endpoint, 'GET', undefined, 'unknown'), 401, 'UNAUTHORIZED');
    await expectError(await f.request(endpoint, 'POST', {}), 405, 'METHOD_NOT_ALLOWED');
    await expectError(await f.request(`${endpoint}?category=image`), 400, 'QUERY_INVALID');
    const response = await f.request(endpoint);
    expect(response.status).toBe(200);
    const { templates } = await response.json();
    expect(templates).toMatchObject([
      {
        name: 'OpenAI Images',
        driver: 'openai-images',
        operation: 'image.generate',
        submitPath: '/images/generations',
        editPath: '/images/edits',
        queryPathTemplate: null,
        paramSpec: {
          supportedOperations: ['generate', 'edit', 'outpaint'],
          allowMaskPng: true,
          allowOutpaintGeometry: true,
        },
      },
      {
        driver: 'volcengine-ark-images',
        operation: 'image.generate',
        submitPath: '/images/generations',
        queryPathTemplate: null,
      },
      {
        driver: 'vidu-images',
        operation: 'image.generate',
        submitPath: '/reference2image',
        queryPathTemplate: '/tasks/{task_id}/creations',
      },
      {
        driver: 'kling-images',
        operation: 'image.generate',
        submitPath: '/images/generations',
        queryPathTemplate: '/images/generations/{task_id}',
      },
      {
        driver: 'kling-images',
        operation: 'image.outpaint',
        submitPath: '/images/editing/expand',
        queryPathTemplate: '/images/editing/expand/{task_id}',
        paramSpec: { supportedOperations: ['outpaint'], allowOutpaintGeometry: true },
      },
    ]);
    await f.switchPolicy(true, 0);
    const cardResponse = await f.request('/custom', 'POST', cardInput);
    expect(cardResponse.status).toBe(201);
    const card = await cardResponse.json();
    const path = `/custom/${card.id}/models`;
    const input = {
      rawModelId: 'relay/images',
      usage: 'image',
      driver: 'openai-images',
      operation: 'image.generate',
    };
    for (const patch of [
      { operation: undefined },
      { driver: 'unsupported' },
      { operation: 'image.edit' },
    ]) {
      await expectError(
        await f.request(path, 'POST', { ...input, ...patch }),
        400,
        'MODEL_USAGE_UNSUPPORTED',
      );
    }
    await expectError(
      await f.request(path, 'POST', { ...input, submitPath: '/own/endpoint' }),
      400,
      'BODY_INVALID',
    );
    const created = await f.request(path, 'POST', { ...input, isDefault: true });
    expect(created.status).toBe(201);
    const { model } = await created.json();
    expect(model).toMatchObject({
      usage: 'image',
      driver: input.driver,
      operation: input.operation,
      submitPath: templates[0].submitPath,
      editPath: templates[0].editPath,
      queryPathTemplate: null,
      paramSpec: templates[0].paramSpec,
      requestDefaults: templates[0].requestDefaults,
      outputSpec: templates[0].outputSpec,
      declarationVersion: 1,
      isDefault: true,
      capabilityMetadata: {
        image: {
          modes: ['generate', 'edit', 'outpaint'],
          mask: { format: 'png' },
          geometry: { unit: 'pixels', edges: ['left', 'top', 'right', 'bottom'] },
        },
      },
    });
    const modelPath = `${path}/${model.modelKey}`;
    const expand = { driver: 'kling-images', operation: 'image.outpaint' };
    await expectError(
      await f.request(modelPath, 'PATCH', { ...expand, isDefault: true }),
      409,
      'MODEL_USAGE_UNSUPPORTED',
    );
    await expectError(
      await f.request(modelPath, 'PATCH', { ...expand, queryPathTemplate: '/override/{task_id}' }),
      400,
      'BODY_INVALID',
    );
    const updated = await f.request(modelPath, 'PATCH', expand);
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({
      model: {
        modelRef: model.modelRef,
        driver: expand.driver,
        operation: expand.operation,
        submitPath: templates[4].submitPath,
        queryPathTemplate: templates[4].queryPathTemplate,
        editPath: null,
        paramSpec: templates[4].paramSpec,
        requestDefaults: templates[4].requestDefaults,
        outputSpec: templates[4].outputSpec,
        capabilityMetadata: {
          image: {
            modes: ['outpaint'],
            geometry: { unit: 'pixels' },
            async: { operations: ['outpaint'] },
          },
        },
        declarationVersion: 2,
        isDefault: false,
      },
    });
    const active = await f.pool.query('SELECT usage FROM mio_custom_provider_active_defaults');
    expect(active.rows).toEqual([]);
  } finally {
    await f.close();
  }
});

it('serves five authenticated video templates and accepts only their exact binding keys', async () => {
  const f = await fixture();
  try {
    const endpoint = '/custom/video-templates';
    await expectError(await f.request(endpoint, 'GET', undefined, 'unknown'), 401, 'UNAUTHORIZED');
    await expectError(await f.request(endpoint, 'POST', {}), 405, 'METHOD_NOT_ALLOWED');
    await expectError(await f.request(endpoint + '?category=video'), 400, 'QUERY_INVALID');
    expect((await f.request(endpoint, 'OPTIONS')).status).toBe(204);
    const listed = await f.request(endpoint);
    expect(listed.status).toBe(200);
    const { templates } = await listed.json();
    expect(
      templates.map(
        ({
          driver,
          operation,
          submitPath,
        }: {
          driver: string;
          operation: string;
          submitPath: string;
        }) => [driver, operation, submitPath],
      ),
    ).toEqual([
      ['volcengine-ark-videos', 'video.generate', '/contents/generations/tasks'],
      ['kling-videos', 'video.generate', '/videos/text2video'],
      ['kling-videos', 'video.generate', '/videos/omni-video'],
      ['vidu-videos', 'video.generate', '/text2video'],
      ['veo-videos', 'video.generate', '/models/{model}:predictLongRunning'],
    ]);
    expect(templates[1].paramSpec.supportedModes).toEqual([
      'text_to_video',
      'first_frame',
      'start_end',
    ]);
    expect(templates[2].paramSpec.supportedModes).toEqual([
      'text_to_video',
      'first_frame',
      'start_end',
      'video_ref',
    ]);
    await f.switchPolicy(true, 0);
    const card = await (
      await f.request('/custom', 'POST', { ...cardInput, authMode: 'token' })
    ).json();
    const modelsPath = `/custom/${card.id}/models`;
    const standard = {
      rawModelId: 'vendor/kling-standard',
      usage: 'video',
      driver: 'kling-videos',
      operation: 'video.generate',
      submitPath: '/videos/text2video',
    };
    for (const patch of [
      { driver: undefined },
      { operation: undefined },
      { submitPath: undefined },
      { driver: 'happyhorse-videos' },
      { submitPath: '/arbitrary' },
      { operation: 'video.edit' },
    ])
      await expectError(
        await f.request(modelsPath, 'POST', { ...standard, ...patch }),
        400,
        'MODEL_USAGE_UNSUPPORTED',
      );
    for (const patch of [
      { paramSpec: {} },
      { queryPathTemplate: '/evil/{task_id}' },
      { outputSpec: {} },
      { rawModelId: 'vendor/../bad' },
    ])
      await expectError(
        await f.request(modelsPath, 'POST', { ...standard, ...patch }),
        400,
        'BODY_INVALID',
      );
    let standardKey = '';
    for (const [index, template] of templates.entries()) {
      const response = await f.request(modelsPath, 'POST', {
        rawModelId: `vendor/native-${index}`,
        usage: 'video',
        driver: template.driver,
        operation: template.operation,
        submitPath: template.submitPath,
        isDefault: true,
      });
      expect(response.status).toBe(201);
      const { model } = await response.json();
      expect(model).toMatchObject({
        submitPath: template.submitPath,
        queryPathTemplate: template.queryPathTemplate,
        paramSpec: template.paramSpec,
        requestDefaults: {},
        outputSpec: {},
        isDefault: true,
        capabilityMetadata: {
          video: { modes: template.paramSpec.supportedModes, cancellation: { supported: false } },
        },
      });
      const changed = await f.request(`${modelsPath}/${model.modelKey}`, 'PATCH', {
        displayName: 'Renamed video',
      });
      expect(changed.status).toBe(200);
      expect(await changed.json()).toMatchObject({
        model: {
          submitPath: template.submitPath,
          paramSpec: template.paramSpec,
          declarationVersion: 2,
        },
      });
      if (index === 1) standardKey = model.modelKey;
    }
    const omni = await f.request(`${modelsPath}/${standardKey}`, 'PATCH', {
      submitPath: '/videos/omni-video',
    });
    expect(omni.status).toBe(200);
    expect(await omni.json()).toMatchObject({
      model: {
        driver: 'kling-videos',
        submitPath: '/videos/omni-video',
        paramSpec: templates[2].paramSpec,
        declarationVersion: 3,
      },
    });
    const image = await (
      await f.request(modelsPath, 'POST', {
        rawModelId: 'image-native',
        usage: 'image',
        driver: 'openai-images',
        operation: 'image.generate',
      })
    ).json();
    await expectError(
      await f.request(`${modelsPath}/${image.model.modelKey}`, 'PATCH', {
        submitPath: '/videos/text2video',
      }),
      400,
      'BODY_INVALID',
    );
    await expectError(
      await f.request(modelsPath, 'POST', {
        rawModelId: 'image-other',
        usage: 'image',
        driver: 'openai-images',
        operation: 'image.generate',
        submitPath: '/images/generations',
      }),
      400,
      'BODY_INVALID',
    );
  } finally {
    await f.close();
  }
});

it('serves the single voice template without network and binds only its closed TTS declaration/default', async () => {
  const upstream = vi.fn<typeof fetch>();
  const f = await fixture(upstream);
  try {
    const templates = await f.request('/custom/voice-templates');
    expect(templates.status).toBe(200);
    expect(await templates.json()).toEqual({ templates: customVoiceTemplates });
    expect(customVoiceTemplates).toHaveLength(1);
    expect(customVoiceTemplates[0]!.paramSpec).toEqual({
      speed: { min: 0.5, max: 2, default: 1 },
      volume: { min: 0.01, max: 10, default: 1 },
      pitch: { min: -12, max: 12, default: 0 },
      formats: ['mp3', 'wav', 'flac'],
      defaultFormat: 'mp3',
      textMaxCodePoints: 10000,
      textMaxBytes: 81920,
      sampleMaxBytes: 20971520,
      sampleMinSeconds: 10,
      sampleMaxSeconds: 300,
      voiceModify: null,
      emotions: [],
      textMarkers: { pause: false, interjections: [], segmentedEmotion: false },
    });
    await f.switchPolicy(true, 0);
    const card = await (await f.request('/custom', 'POST', cardInput)).json();
    const models = '/custom/' + card.id + '/models';
    const valid = {
      usage: 'voice',
      rawModelId: 'speech-any',
      operation: 'audio.tts',
      driver: 'minimax-tts',
      isDefault: true,
    };
    const response = await f.request(models, 'POST', valid);
    expect(response.status).toBe(201);
    const { model } = await response.json();
    expect(model).toMatchObject({
      submitPath: '/t2a_v2',
      editPath: null,
      queryPathTemplate: null,
      paramSpec: customVoiceTemplates[0]!.paramSpec,
      isDefault: true,
    });
    const changed = await f.request(models + '/' + model.modelKey, 'PATCH', {
      displayName: 'Renamed voice',
    });
    expect(await changed.json()).toMatchObject({
      model: {
        driver: 'minimax-tts',
        operation: 'audio.tts',
        submitPath: '/t2a_v2',
        paramSpec: model.paramSpec,
        isDefault: true,
      },
    });
    for (const [index, declaration] of [
      { operation: 'audio.clone', driver: 'minimax-clone' },
      { operation: 'audio.voices.list', driver: 'minimax-voices' },
      { operation: 'audio.tts', driver: 'unknown' },
      { driver: 'minimax-tts' },
    ].entries())
      await expectError(
        await f.request(models, 'POST', {
          usage: 'voice',
          rawModelId: 'invalid-' + index,
          ...declaration,
        }),
        400,
        'MODEL_USAGE_UNSUPPORTED',
      );
    await expectError(
      await f.request(models, 'POST', {
        ...valid,
        rawModelId: 'path-override',
        submitPath: '/t2a_v2',
      }),
      400,
      'BODY_INVALID',
    );
    await expectError(
      await f.request(models + '/' + model.modelKey, 'PATCH', { submitPath: '/t2a_v2' }),
      400,
      'BODY_INVALID',
    );
    await f.request('/custom/' + card.id, 'PATCH', { expectedRevision: 1, enabled: false });
    await expectError(
      await f.request(models + '/' + model.modelKey, 'PATCH', { isDefault: true }),
      409,
      'MODEL_USAGE_UNSUPPORTED',
    );
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it('creates manual voices through the strict HTTP boundary and checks ownership, current model/card and policy', async () => {
  const upstream = vi.fn<typeof fetch>();
  const f = await fixture(upstream);
  try {
    await f.switchPolicy(true, 0);
    const card = await (await f.request('/custom', 'POST', cardInput)).json();
    const models = '/custom/' + card.id + '/models';
    const { model } = await (
      await f.request(models, 'POST', {
        usage: 'voice',
        rawModelId: 'speech',
        operation: 'audio.tts',
        driver: 'minimax-tts',
      })
    ).json();
    const input = { modelRef: model.modelRef, upstreamId: 'voice-id', name: 'Voice' };
    for (const change of [
      { extra: true },
      { providerId: card.id },
      { modelRef: 'invalid' },
      { upstreamId: '' },
      { upstreamId: 'x'.repeat(257) },
      { upstreamId: '😀'.repeat(65) },
      { upstreamId: 'line\nbreak' },
      { upstreamId: '\ud800' },
      { name: '' },
      { name: '😀'.repeat(101) },
      { name: 'bad\tname' },
      { name: '\ud800' },
      { name: 4 },
    ])
      await expectError(
        await f.request('/custom/voices', 'POST', { ...input, ...change }),
        400,
        'BODY_INVALID',
      );
    expect(
      (await f.pool.query('SELECT count(*)::integer AS count FROM mio_custom_provider_voices'))
        .rows[0].count,
    ).toBe(0);
    const response = await f.request('/custom/voices', 'POST', {
      ...input,
      upstreamId: '😀'.repeat(64),
      name: '😀'.repeat(100),
    });
    expect(response.status).toBe(201);
    const created = await response.json();
    expect(created).toMatchObject({
      providerId: card.id,
      source: 'system',
      manual: true,
      favorite: false,
      available: true,
      generationAvailable: true,
      name: '😀'.repeat(100),
    });
    expect(JSON.stringify(created)).not.toContain(cardInput.apiKey);
    expect(JSON.stringify(created)).not.toMatch(/credential|ciphertext|apiKey|baseUrl|authMode/i);
    await f.store.voices.favorite('alice', created.voiceRef, true);
    const renamed = await f.request('/custom/voices', 'POST', {
      ...input,
      upstreamId: '😀'.repeat(64),
      name: 'Renamed',
    });
    expect(renamed.status).toBe(201);
    expect(await renamed.json()).toMatchObject({
      voiceRef: created.voiceRef,
      providerId: card.id,
      createdAt: created.createdAt,
      name: 'Renamed',
      favorite: true,
      manual: true,
    });
    await expectError(
      await f.request('/custom/voices', 'POST', input, 'bob'),
      409,
      'MODEL_NOT_FOUND',
    );
    await expectError(
      await f.request('/custom/voices', 'POST', {
        ...input,
        modelRef: input.modelRef.replace('custom:', 'onelink:'),
      }),
      409,
      'MODEL_NOT_FOUND',
    );
    await f.request(models + '/' + model.modelKey, 'PATCH', { enabled: false });
    await expectError(await f.request('/custom/voices', 'POST', input), 409, 'MODEL_DISABLED');
    await f.request(models + '/' + model.modelKey, 'PATCH', { enabled: true });
    const off = await (
      await f.request('/custom/' + card.id, 'PATCH', { expectedRevision: 1, enabled: false })
    ).json();
    await expectError(await f.request('/custom/voices', 'POST', input), 409, 'PROVIDER_DISABLED');
    const on = await (
      await f.request('/custom/' + card.id, 'PATCH', {
        expectedRevision: off.revision,
        enabled: true,
      })
    ).json();
    await f.switchPolicy(true, 1, true);
    const relocated = await f.request('/custom/' + card.id + '/credential', 'PUT', {
      expectedRevision: on.revision,
      apiKey: 'loopback-voice-key',
      baseUrl: 'http://127.0.0.1:9/v1',
    });
    expect(relocated.status).toBe(200);
    await f.switchPolicy(true, 2, false);
    await expectError(
      await f.request('/custom/voices', 'POST', input),
      403,
      'CUSTOM_PROVIDER_LOOPBACK_DISABLED',
    );
    await f.switchPolicy(false, 3);
    await expectError(
      await f.request('/custom/voices', 'POST', input),
      403,
      'CUSTOM_PROVIDER_DISABLED',
    );
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
