import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { once } from 'node:events';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import { readAuthConfig } from '../../src/auth/config.ts';
import { createAuthentication } from '../../src/auth/service.ts';
import { createAuthHandler } from '../../src/auth/http.ts';
import { readProviderConfig } from '../../src/providers/config.ts';
import type { ProviderConfig } from '../../src/providers/config.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { checkProviderSchema, providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderHandler } from '../../src/providers/http.ts';
import { encryptCredential, decryptCredential } from '../../src/providers/credentials.ts';
import { discoverModels, ONELINK_ORIGIN } from '../../src/integrations/onelink/models.ts';
import type { ProviderView } from '../../src/providers/contracts.ts';
import { isolateProviderEnvironment, inheritedProviderVariableCount } from '../providers-setup.ts';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { findFixtureRoute, makeChatRouteFixture } from './fixtures/onelink-routes-fixture.ts';

let database: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
let store: Awaited<ReturnType<typeof createProviderStore>>;
let auth: Awaited<ReturnType<typeof createAuthentication>>;
let server: Server;
let origin = '';
let config: ProviderConfig;
const cookies: string[] = [];
const keys = ['owner-one-private-test-key-123', 'owner-two-private-test-key-789'];
const outbound: { url: string; authorization: string | null }[] = [];
let upstream: (options: RequestInit) => Promise<Response> = async () =>
  Response.json({ data: [{ id: 'deepseek-v4.1-flash' }, { id: 'unmapped-exact-Q' }] });
const base = '/api/v1/providers/onelink';
function call(
  path: string,
  method = 'GET',
  value?: unknown,
  index = 0,
  headers: Record<string, string> = {},
) {
  return fetch(`${origin}${path}`, {
    method,
    headers: {
      origin,
      cookie: cookies[index] ?? '',
      ...(value === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });
}
async function current(index = 0): Promise<ProviderView> {
  return (await (await call(base, 'GET', undefined, index)).json()) as ProviderView;
}
async function save(apiKey: string, index = 0, expectedRevision?: number) {
  const old = await current(index);
  return call(
    `${base}/credential`,
    'PUT',
    { apiKey, expectedRevision: expectedRevision ?? old?.revision ?? 0 },
    index,
  );
}
async function declareModel(id: string) {
  await store.importRoutes([
    makeChatRouteFixture(id, 'openai', {
      source: 'deterministic protocol fixture',
      sourceVersion: 'v1',
    }),
  ]);
}

beforeAll(async () => {
  database = await authDatabase();
  pool = new Pool({ connectionString: database.observerURL });
  server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  origin = `http://127.0.0.1:${address.port}`;
  const authEnv = {
    PATH: process.env.PATH ?? '',
    MIO_AUTH_BASE_URL: origin,
    MIO_AUTH_SECRET: randomBytes(40).toString('hex'),
    MIO_AUTH_DATABASE_URL: database.url,
  };
  const migrated = spawnSync(process.execPath, ['scripts/service/migrate-auth.ts', '--apply'], {
    env: authEnv,
    encoding: 'utf8',
    timeout: 30000,
  });
  expect(migrated.status, migrated.stderr).toBe(0);
  await pool.query(providerSchemaSQL);
  await pool.query(providerSchemaSQL);
  config = {
    databaseURL: database.url,
    masterKey: randomBytes(32),
    masterKeyId: 'provider-test-v1',
  };
  store = await createProviderStore(config);
  auth = await createAuthentication(readAuthConfig(authEnv)!);
  const authHandler = createAuthHandler(readAuthConfig(authEnv)!, auth);
  const service = createProviderService(store, config, async (url, options) => {
    outbound.push({ url, authorization: new Headers(options.headers).get('authorization') });
    expect(options.redirect).toBe('error');
    return upstream(options);
  });
  const handler = createProviderHandler(service, auth.identity, [origin]);
  server.on('request', (request, response) => {
    void (request.url?.startsWith('/api/auth') ? authHandler : handler)(request, response);
  });
  for (let index = 0; index < 2; index++) {
    const response = await call('/api/auth/sign-up/email', 'POST', {
      name: `Owner ${index}`,
      email: `provider-${index}@example.test`,
      password: 'provider-test-password-3921',
    });
    expect(response.status).toBe(200);
    cookies.push(
      response.headers
        .getSetCookie()
        .map((v) => v.split(';')[0])
        .join('; '),
    );
  }
}, 45000);
afterAll(async () => {
  try {
    if (server)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
  } finally {
    await store?.close();
    await auth?.close();
    await pool?.end();
    await database?.close();
  }
}, 30000);

it('requires explicit independent master key configuration with no fallback', () => {
  for (const key of [
    'MIO_PROVIDERS_DATABASE_URL',
    'MIO_PROVIDERS_MASTER_KEY',
    'MIO_PROVIDERS_MASTER_KEY_ID',
  ])
    expect(process.env[key]).toBeUndefined();
  console.log(
    'PROVIDER_ENV_ISOLATION',
    JSON.stringify({ presentBeforeSetup: inheritedProviderVariableCount, presentAfterSetup: 0 }),
  );
  expect(readProviderConfig({})).toBeUndefined();
  for (const env of [
    { MIO_PROVIDERS_DATABASE_URL: 'postgres://localhost/test' },
    {
      MIO_PROVIDERS_DATABASE_URL: 'postgres://localhost/test',
      MIO_PROVIDERS_MASTER_KEY: 'bad',
      MIO_PROVIDERS_MASTER_KEY_ID: 'v1',
    },
    { MIO_AUTH_SECRET: 'x'.repeat(40), MIO_PROVIDERS_DATABASE_URL: 'postgres://localhost/test' },
  ])
    expect(() => readProviderConfig(env)).toThrow('PROVIDER_CONFIG');
  expect(
    readProviderConfig({
      MIO_PROVIDERS_DATABASE_URL: config.databaseURL,
      MIO_PROVIDERS_MASTER_KEY: config.masterKey.toString('base64'),
      MIO_PROVIDERS_MASTER_KEY_ID: 'v1',
    })?.masterKey.length,
  ).toBe(32);
});

it('removes and restores only provider host configuration before application fixtures can choose a database', () => {
  const polluted = {
    MIO_PROVIDERS_DATABASE_URL: 'invalid-database-connection-sentinel',
    MIO_PROVIDERS_MASTER_KEY: 'invalid-master-key-sentinel',
    MIO_PROVIDERS_MASTER_KEY_ID: 'sentinel',
    MIO_AUTH_SECRET: 'untouched-test-value',
  };
  const original = { ...polluted };
  const restore = isolateProviderEnvironment(polluted);
  expect(readProviderConfig(polluted)).toBeUndefined();
  expect(polluted.MIO_AUTH_SECRET).toBe(original.MIO_AUTH_SECRET);
  restore();
  expect(polluted).toEqual(original);
});

it('returns visible platform chat, image and video models to a logged-in user without a key in one SQL read', async () => {
  const routes = [
    makeChatRouteFixture('no-key-chat', 'openai'),
    makeChatRouteFixture('no-key-hidden', 'openai'),
    { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId: 'no-key-image' },
    { ...legacyVideoRouteEntries(['vega-1.5-pro'])[0]!, rawModelId: 'vega-1.5-pro' },
  ];
  await store.importRoutes(routes);
  await pool.query(
    "UPDATE mio_provider_catalog_models SET user_visible=false WHERE raw_model_id='no-key-hidden'",
  );
  const queries = vi.spyOn(Pool.prototype, 'query');
  const connections = vi.spyOn(Pool.prototype, 'connect');
  try {
    const response = await call(`${base}/models`);
    expect(response.status).toBe(200);
    const catalog = await response.json();
    expect(catalog.provider).toBeNull();
    expect(catalog.items).toEqual([
      expect.objectContaining({
        modelId: 'no-key-chat',
        runnable: false,
        unavailableReason: 'PROVIDER_NOT_CONFIGURED',
      }),
      expect.objectContaining({
        modelId: 'no-key-image',
        image: expect.objectContaining({
          runnable: false,
          unavailableReason: 'PROVIDER_NOT_CONFIGURED',
        }),
      }),
      expect.objectContaining({
        modelId: 'vega-1.5-pro',
        video: expect.objectContaining({
          runnable: false,
          unavailableReason: 'PROVIDER_NOT_CONFIGURED',
        }),
      }),
    ]);
    const catalogReadIndex = queries.mock.calls.findIndex(
      ([sql]) => typeof sql === 'string' && sql.includes('mio_provider_catalog_models'),
    );
    expect(catalogReadIndex).toBeGreaterThanOrEqual(0);
    const providerPool = queries.mock.contexts[catalogReadIndex];
    const providerStatements = queries.mock.calls.filter(
      (_call, index) => queries.mock.contexts[index] === providerPool,
    );
    expect(providerStatements).toHaveLength(1);
    expect(providerStatements[0]![0]).toMatch(/^SELECT /);
    const projection = (await queries.mock.results[catalogReadIndex]!.value).rows[0];
    for (const source of [projection.routes, projection.catalog_models])
      expect(source.map((item: { raw_model_id: string }) => item.raw_model_id)).toEqual([
        'no-key-chat',
        'no-key-image',
        'vega-1.5-pro',
      ]);
    expect(connections.mock.contexts.filter((client) => client === providerPool)).toHaveLength(1);
    expect(outbound).toHaveLength(0);
  } finally {
    connections.mockRestore();
    queries.mockRestore();
    await pool.query('DELETE FROM mio_provider_model_routes WHERE raw_model_id=ANY($1::text[])', [
      routes.map((route) => route.rawModelId),
    ]);
    await pool.query('DELETE FROM mio_provider_catalog_models WHERE raw_model_id=ANY($1::text[])', [
      routes.map((route) => route.rawModelId),
    ]);
  }
});

it('stores only ciphertext, keeps both real users isolated and rejects body identity/service tokens', async () => {
  expect(await (await call(base)).json()).toBeNull();
  const credential = `${base}/credential`;
  expect(await (await call(credential)).json()).toBeNull();
  expect((await call(credential, 'GET', undefined, 0, { cookie: '' })).status).toBe(401);
  expect((await call(`${credential}?ownerId=other`)).status).toBe(400);
  for (let index = 0; index < 2; index++) {
    const response = await save(keys[index]!, index);
    expect(response.status).toBe(200);
    const value = await response.text();
    expect(value).not.toContain(keys[index]!);
    const masked = index === 0 ? 'owne********-123' : 'owne********-789';
    expect(JSON.parse(value)).toMatchObject({
      credentialVersion: 1,
      masked,
      discovery: null,
    });
    const metadata = await current(index);
    expect(metadata.masked).toBe('********');
    const preview = await call(credential, 'GET', undefined, index);
    expect(preview.headers.get('cache-control')).toBe('no-store');
    expect(await preview.json()).toEqual({ ...metadata, masked });
  }
  expect((await current()).id).not.toBe((await current(1)).id);
  const rows = (await pool.query('SELECT * FROM mio_provider_configs')).rows;
  expect(JSON.stringify(rows)).not.toContain(keys[0]);
  expect(JSON.stringify(rows)).not.toContain(keys[1]);
  expect(
    (
      await call(base, 'GET', undefined, 0, {
        cookie: '',
        authorization: 'Bearer service-test-only',
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await call(`${base}/credential`, 'PUT', {
        apiKey: keys[0],
        expectedRevision: 1,
        ownerId: rows[1].owner_id,
      })
    ).status,
  ).toBe(400);
  expect((await call(`${base}/${rows[1].id}`)).status).toBe(404);
  expect((await save('********')).status).toBe(400);
  expect(
    (
      await call(`${base}/credential`, 'PUT', {
        apiKey: keys[0],
        expectedRevision: 1,
        url: 'http://attacker.test',
      })
    ).status,
  ).toBe(400);
  expect(outbound).toHaveLength(0);
});

it('encrypts with fresh nonce and rejects wrong key/ID, owner/provider/version and shortened tags', () => {
  const binding = { ownerId: 'one', providerId: 'provider-a', credentialVersion: 1 };
  const envelope = encryptCredential(keys[0]!, binding, config);
  expect(decryptCredential(envelope, binding, config)).toBe(keys[0]);
  expect(encryptCredential(keys[0]!, binding, config).nonce.equals(envelope.nonce)).toBe(false);
  for (const [changedBinding, changedConfig, changedEnvelope] of [
    [{ ...binding, ownerId: 'two' }, config, envelope],
    [{ ...binding, providerId: 'provider-b' }, config, envelope],
    [{ ...binding, credentialVersion: 2 }, config, envelope],
    [binding, { ...config, masterKey: randomBytes(32) }, envelope],
    [binding, { ...config, masterKeyId: 'other' }, envelope],
    [binding, config, { ...envelope, auth_tag: envelope.auth_tag.subarray(0, 12) }],
    [binding, config, { ...envelope, nonce: randomBytes(12) }],
  ] as const)
    expect(() => decryptCredential(changedEnvelope, changedBinding, changedConfig)).toThrow(
      'PROVIDER_CREDENTIAL_UNAVAILABLE',
    );
});

it('persists precise discovery separately from capability permission and never automatically discovers on read', async () => {
  for (let index = 0; index < 2; index++) {
    const response = await call(`${base}/test`, 'POST', {}, index);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'connected',
      scope: 'models-only',
      credentialVersion: 1,
      ids: ['deepseek-v4.1-flash', 'unmapped-exact-Q'],
    });
    expect(outbound[index]).toEqual({
      url: `${ONELINK_ORIGIN}/v1/models`,
      authorization: `Bearer ${keys[index]}`,
    });
  }
  const list = (await (await call(`${base}/models`)).json()) as {
    items: { modelId: string; discovered: boolean | null; runnable: boolean }[];
  };
  expect(list.items).toEqual([]);
  expect((await current()).discovery!.ids).toEqual(['deepseek-v4.1-flash', 'unmapped-exact-Q']);
  expect((await (await call(`${base}/models?category=chat`)).json()).items).toEqual([]);
  expect(outbound).toHaveLength(2);
});

it('serializes rotations and defaults, preserves disabled state and clears superseded discovery', async () => {
  const old = await current();
  const attempts = await Promise.all([
    save('rotated-key-one-private', 0, old.revision),
    save('rotated-key-two-private', 0, old.revision),
  ]);
  expect(attempts.map((r) => r.status).sort()).toEqual([200, 409]);
  const rotated = await current();
  expect(rotated.credentialVersion).toBe(2);
  expect(rotated.discovery).toBeNull();
  const selected = await call(`${base}/models`, 'PATCH', {
    modelRef: 'onelink:chat:deepseek-v4.1-flash',
    isDefault: true,
    expectedRevision: rotated.revision,
  });
  expect(selected.status).toBe(409);
  expect((await selected.json()).error.code).toBe('MODEL_HIDDEN');
  await call(`${base}/test`, 'POST', {});
  await declareModel('deepseek-v4.1-flash');
  await declareModel('unmapped-exact-Q');
  const rev = (await current()).revision;
  const defaults = await Promise.all(
    ['deepseek-v4.1-flash', 'unmapped-exact-Q'].map((id) =>
      call(`${base}/models`, 'PATCH', {
        modelRef: `onelink:chat:${id}`,
        isDefault: true,
        expectedRevision: rev,
      }),
    ),
  );
  expect(defaults.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(
    (await pool.query('SELECT * FROM mio_provider_model_preferences WHERE is_default')).rows,
  ).toHaveLength(1);
  const before = await current();
  expect(
    (
      await call(base, 'PATCH', {
        enabled: false,
        defaultImageWatermark: true,
        expectedRevision: before.revision,
      })
    ).status,
  ).toBe(200);
  expect((await save('rotated-while-disabled-private')).status).toBe(200);
  expect(await current()).toMatchObject({
    enabled: false,
    defaultImageWatermark: true,
    credentialVersion: 3,
  });
  const list = (await (await call(`${base}/models?category=chat`)).json()) as {
    items: { modelRef: string; isDefault: boolean }[];
  };
  const chosen = list.items.find((m) => m.isDefault)!;
  expect(
    (
      await call(`${base}/models`, 'PATCH', {
        modelRef: chosen.modelRef,
        usage: 'chat',
        enabled: false,
        expectedRevision: (await current()).revision,
      })
    ).status,
  ).toBe(409);
  expect(
    (await pool.query('SELECT * FROM mio_provider_model_preferences WHERE is_default')).rows,
  ).toHaveLength(1);
  expect(
    (
      await call(`${base}/models`, 'PATCH', {
        modelRef: 'onelink:chat:unmapped-exact-Q',
        isDefault: true,
        expectedRevision: (await current()).revision,
      })
    ).status,
  ).toBe(409);
  // Subsequent refresh tests explicitly re-enable; rotation itself did not change this preference.
  await call(base, 'PATCH', { enabled: true, expectedRevision: (await current()).revision });
});

it('does not let a late discovery for an old key overwrite a replacement', async () => {
  let release!: () => void;
  let started!: () => void;
  const arrived = new Promise<void>((resolve) => {
    started = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  upstream = async () => {
    started();
    await held;
    return Response.json({ data: [{ id: 'stale-model' }] });
  };
  const pending = call(`${base}/test`, 'POST', {});
  await arrived;
  const rotated = await save('replacement-after-discovery-start');
  expect(rotated.status).toBe(200);
  release();
  expect((await pending).status).toBe(409);
  expect((await current()).discovery).toBeNull();
  upstream = async () => Response.json({ data: [{ id: 'deepseek-v4.1-flash' }] });
});

it('reports failed upstream results without exposing upstream body, key or false connectivity', async () => {
  upstream = async () => new Response(`secret echo ${keys[1]}`, { status: 401 });
  const response = await call(`${base}/test`, 'POST', {}, 1);
  const value = await response.text();
  expect(value).not.toContain(keys[1]!);
  expect(JSON.parse(value)).toMatchObject({
    status: 'failed',
    ids: [],
    error: 'UPSTREAM_AUTH_REJECTED',
  });
  expect((await current(1)).discovery?.status).toBe('failed');
});

it('fails closed on database ciphertext tampering without decrypting metadata reads', async () => {
  const old = (
    await pool.query('SELECT owner_id,ciphertext FROM mio_provider_configs WHERE id=$1', [
      (await current(1)).id,
    ])
  ).rows[0];
  await pool.query('UPDATE mio_provider_configs SET ciphertext=$1 WHERE owner_id=$2', [
    randomBytes(24),
    old.owner_id,
  ]);
  expect((await call(base, 'GET', undefined, 1)).status).toBe(200);
  const preview = await call(`${base}/credential`, 'GET', undefined, 1);
  expect(await preview.json()).toEqual(await current(1));
  const response = await call(`${base}/test`, 'POST', {}, 1);
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: { code: 'PROVIDER_CREDENTIAL_UNAVAILABLE' },
  });
  await pool.query('UPDATE mio_provider_configs SET ciphertext=$1 WHERE owner_id=$2', [
    old.ciphertext,
    old.owner_id,
  ]);
});

it('rejects invalid/oversized/credential-echo discovery, classifies timeout and preserves fixed redirect policy', async () => {
  const key = 'test-transport-secret-key';
  for (const response of [
    Response.json({ data: [{ id: 12 }] }),
    Response.json({ data: [{ id: key }] }),
    new Response('{"data":[{"id":"\\u0074est-transport-secret-key"}]}'),
    new Response('{"data":[{"id":"normal","description":"\\u0074est-transport-secret-key"}]}'),
    new Response('{"data":[{"id":"normal","owned_by":"\\u0074est-transport-secret-key"}]}'),
    Response.json({ data: Array.from({ length: 5001 }, () => ({ id: 'x' })) }),
    new Response('x'.repeat(2 * 1024 * 1024 + 1)),
    new Response(null, { status: 302, headers: { location: 'https://attacker.test' } }),
  ]) {
    await expect(
      discoverModels(key, async (url, options) => {
        expect(url).toBe(`${ONELINK_ORIGIN}/v1/models`);
        expect(options.redirect).toBe('error');
        return response;
      }),
    ).rejects.toThrow('UPSTREAM_');
  }
  await expect(
    discoverModels(
      key,
      async (_url, options) =>
        new Promise((_resolve, reject) =>
          options.signal!.addEventListener('abort', () => reject(new Error('timeout')), {
            once: true,
          }),
        ),
      10,
    ),
  ).rejects.toThrow('UPSTREAM_TIMEOUT');
});

it('applies browser, bounded input, strict method and query rules at the provider HTTP entry', async () => {
  expect((await call(base, 'GET', undefined, 0, { origin: 'https://evil.test' })).status).toBe(403);
  expect(
    (await call(base, 'PATCH', { expectedRevision: 1, enabled: true }, 0, { origin: '' })).status,
  ).toBe(403);
  expect((await call(base, 'POST', {})).status).toBe(405);
  expect(
    (await call(`${base}/credential`, 'PUT', { apiKey: 'x'.repeat(9000), expectedRevision: 1 }))
      .status,
  ).toBe(413);
  expect((await call(`${base}/models?category=wrong`)).status).toBe(400);
  expect((await call(`${base}/models?category=chat&category=image`)).status).toBe(400);
  expect((await call(`${base}?ownerId=other`)).status).toBe(400);
  const response = await call(base);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-request-id')).toMatch(/^[a-f0-9-]{36}$/);
});

it('decrypts persisted current credentials in a fresh store and rejects a wrong injected master key', async () => {
  const reopened = await createProviderStore({
    ...config,
    masterKey: Buffer.from(config.masterKey.toString('base64'), 'base64'),
  });
  try {
    const row = await reopened.current(
      (
        await pool.query('SELECT owner_id FROM mio_provider_configs WHERE id=$1', [
          (await current()).id,
        ])
      ).rows[0].owner_id,
    );
    expect(row).not.toBeNull();
    expect(
      decryptCredential(
        row!,
        { ownerId: row!.owner_id, providerId: row!.id, credentialVersion: row!.credential_version },
        config,
      ),
    ).toBe('replacement-after-discovery-start');
    const wrong = createProviderService(reopened, { ...config, masterKey: randomBytes(32) });
    const actor = { userId: row!.owner_id, sessionId: 'local-restart-observation' };
    expect(await wrong.get(actor)).toMatchObject({ hasKey: true });
    await expect(wrong.discover(actor)).rejects.toThrow('PROVIDER_CREDENTIAL_UNAVAILABLE');
    await wrong.close();
  } finally {
    await reopened.close();
  }
});

it('aborts its in-flight discovery during shutdown, waits for settlement and releases its own pool', async () => {
  const isolated = await createProviderStore(config);
  let started!: () => void;
  const arrived = new Promise<void>((resolve) => {
    started = resolve;
  });
  const service = createProviderService(isolated, config, async (_url, options) => {
    started();
    return new Promise((_resolve, reject) =>
      options.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
    );
  });
  const row = (
    await pool.query('SELECT owner_id FROM mio_provider_configs WHERE id=$1', [
      (await current()).id,
    ])
  ).rows[0];
  const actor = { userId: row.owner_id, sessionId: 'shutdown-observation' };
  const pending = service.discover(actor);
  await arrived;
  await service.close();
  expect(await pending).toMatchObject({ status: 'failed', error: 'UPSTREAM_CANCELLED' });
  expect(() => service.get(actor)).toThrow('PROVIDER_UNAVAILABLE');
  await service.close();
});

it('rejects same-name malformed default indexes and missing schema without leaking startup pools', async () => {
  // Isolate the failed startup pools from the long-lived auth/provider pools in this fixture.
  const probeName = `${database.applicationName}_startup_probe`;
  const probeURL = new URL(config.databaseURL);
  probeURL.searchParams.set('application_name', probeName);
  const probeConfig = { ...config, databaseURL: probeURL.toString() };
  const connectionCount = async () =>
    (
      await pool.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM pg_stat_activity WHERE application_name=$1 AND datname=current_database()',
        [probeName],
      )
    ).rows[0]!.count;
  // pg-pool can resolve end() before the server removes its backend from pg_stat_activity.
  const expectClosed = () =>
    vi.waitFor(async () => expect(await connectionCount()).toBe(0), {
      timeout: 1000,
      interval: 10,
    });
  expect(await connectionCount()).toBe(0);
  // Prove the probe would see a leaked connection with this identity.
  const control = new Pool({ connectionString: probeConfig.databaseURL, max: 1 });
  try {
    await control.query('SELECT 1');
    expect(await connectionCount()).toBe(1);
  } finally {
    await control.end();
  }
  await expectClosed();
  for (const definition of [
    'CREATE UNIQUE INDEX mio_provider_usage_default ON mio_provider_model_preferences(provider_id,raw_model_id) WHERE is_default',
    'CREATE UNIQUE INDEX mio_provider_usage_default ON mio_provider_model_preferences(provider_id,usage) WHERE is_default AND false',
    'CREATE UNIQUE INDEX mio_provider_usage_default ON mio_provider_model_preferences(provider_id) INCLUDE(usage) WHERE is_default',
  ]) {
    await pool.query('DROP INDEX mio_provider_usage_default');
    await pool.query(definition);
    try {
      await expect(createProviderStore(probeConfig)).rejects.toThrow('PROVIDER_SCHEMA');
      await expectClosed();
    } finally {
      await pool.query('DROP INDEX mio_provider_usage_default');
      await pool.query(providerSchemaSQL);
    }
  }
  await pool.query('DROP INDEX mio_provider_usage_default');
  try {
    await pool.query(
      'CREATE UNIQUE INDEX mio_provider_usage_default ON mio_provider_model_preferences(provider_id,usage) INCLUDE(updated_at) WHERE is_default',
    );
    await expect(checkProviderSchema(pool)).resolves.toBeUndefined();
  } finally {
    await pool.query('DROP INDEX mio_provider_usage_default');
    await pool.query(providerSchemaSQL);
  }
  await pool.query('CREATE SCHEMA provider_missing');
  const missing = new URL(probeConfig.databaseURL);
  missing.searchParams.set('options', '-csearch_path=provider_missing');
  try {
    await expect(
      createProviderStore({ ...probeConfig, databaseURL: missing.toString() }),
    ).rejects.toThrow('PROVIDER_SCHEMA');
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS count FROM pg_tables WHERE schemaname='provider_missing'",
        )
      ).rows[0].count,
    ).toBe(0);
  } finally {
    await pool.query('DROP SCHEMA provider_missing');
  }
  await expectClosed();
});

it('edits owner metadata independently and atomically, retaining overrides across refresh, rotation and reopening', async () => {
  const id = 'Metadata:Exact-Q';
  await declareModel(id);
  let description = 'supplier first';
  upstream = async () => Response.json({ data: [{ id, description }] });
  expect((await save('metadata-owner-one-key')).status).toBe(200);
  expect((await call(`${base}/test`, 'POST', {})).status).toBe(200);
  const catalog = async (index = 0) =>
    (await (await call(`${base}/models`, 'GET', undefined, index)).json()) as {
      items: {
        modelRef: string;
        modelId: string | null;
        name: string | null;
        description: string | null;
        nameOverride: string | null;
        descriptionOverride: string | null;
        category: string | null;
        adaptation: unknown;
        membership: string;
      }[];
    };
  const first = (await catalog()).items.find((item) => item.modelId === id)!;
  const patch = async (values: Record<string, unknown>, index = 0, revision?: number) =>
    call(
      `${base}/models`,
      'PATCH',
      {
        modelRef: first.modelRef,
        expectedRevision: revision ?? (await current(index)).revision,
        ...values,
      },
      index,
    );
  expect(first).toMatchObject({
    name: id,
    description: 'supplier first',
    nameOverride: null,
    descriptionOverride: null,
    category: 'chat',
    adaptation: expect.objectContaining({ profile: 'openai-chat' }),
  });
  expect((await patch({ name: '我的名称' })).status).toBe(200);
  expect((await patch({ description: '我的描述' })).status).toBe(200);
  let item = (await catalog()).items.find((entry) => entry.modelId === id)!;
  expect(item).toMatchObject({
    name: '我的名称',
    description: '我的描述',
    category: 'chat',
    adaptation: expect.objectContaining({ profile: 'openai-chat' }),
  });
  const revision = (await current()).revision;
  expect((await patch({ name: 'stale' }, 0, revision - 1)).status).toBe(409);
  expect(
    (await patch({ name: 'must roll back', usage: 'chat', enabled: false, isDefault: true }))
      .status,
  ).toBe(409);
  expect((await current()).revision).toBe(revision);
  expect((await catalog()).items.find((entry) => entry.modelId === id)!.name).toBe('我的名称');
  if (!(await current(1))) expect((await save('metadata-owner-two-key', 1)).status).toBe(200);
  const personalKey = (
    await pool.query(
      'SELECT model_key FROM mio_provider_models WHERE provider_id=$1 AND raw_model_id=$2',
      [(await current()).id, id],
    )
  ).rows[0].model_key;
  expect(
    (await patch({ modelRef: `onelink:model:${personalKey}`, name: 'cross-owner' }, 1)).status,
  ).toBe(409);
  expect((await patch({ name: 'owner two override' }, 1)).status).toBe(200);
  expect((await catalog(1)).items.find((entry) => entry.modelId === id)).toMatchObject({
    modelRef: first.modelRef,
    name: 'owner two override',
  });
  expect((await catalog()).items.find((entry) => entry.modelId === id)?.name).toBe('我的名称');
  expect(
    (
      await call(
        `${base}/models`,
        'PATCH',
        { modelRef: first.modelRef, name: 'anonymous', expectedRevision: revision },
        0,
        { cookie: '' },
      )
    ).status,
  ).toBe(401);
  for (const value of [
    { name: 42 },
    { description: [] },
    { name: 'x'.repeat(101) },
    { description: 'x'.repeat(501) },
    { name: '\0' },
    { name: '\ud800' },
    { usage: 'chat', name: 'unused usage' },
  ])
    expect((await patch(value)).status).toBe(400);
  expect((await patch({ name: '🦊'.repeat(100), description: '文'.repeat(500) })).status).toBe(200);
  expect((await patch({ name: '', description: '' })).status).toBe(200);
  expect((await catalog()).items.find((entry) => entry.modelId === id)).toMatchObject({
    name: '',
    description: '',
    nameOverride: '',
    descriptionOverride: '',
  });
  expect((await patch({ name: '我的名称', description: '我的描述' })).status).toBe(200);
  description = 'supplier updated';
  expect((await call(`${base}/test`, 'POST', {})).status).toBe(200);
  expect((await save('metadata-owner-one-rotated-key')).status).toBe(200);
  item = (await catalog()).items.find((entry) => entry.modelId === id)!;
  expect(item).toMatchObject({
    membership: 'historical',
    name: '我的名称',
    description: '我的描述',
  });
  expect((await patch({ name: 'historical edit' })).status).toBe(200);
  const reopened = await createProviderStore(config);
  const row = await reopened.state(
    (
      await pool.query('SELECT owner_id FROM mio_provider_configs WHERE id=$1', [
        (await current()).id,
      ])
    ).rows[0].owner_id,
  );
  try {
    expect(row!.models.find((entry) => entry.raw_model_id === id)).toMatchObject({
      display_name: 'historical edit',
      description_override: '我的描述',
    });
  } finally {
    await reopened.close();
  }
  expect((await call(`${base}/test`, 'POST', {})).status).toBe(200);
  expect((await patch({ name: null })).status).toBe(200);
  expect((await patch({ description: null })).status).toBe(200);
  item = (await catalog()).items.find((entry) => entry.modelId === id)!;
  expect(item).toMatchObject({
    name: id,
    description: 'supplier updated',
    nameOverride: null,
    descriptionOverride: null,
    category: 'chat',
    adaptation: expect.objectContaining({ profile: 'openai-chat' }),
  });
  await declareModel(id);
  await pool.query(
    "ALTER TABLE mio_provider_models ADD CONSTRAINT metadata_test_failure CHECK(display_name IS DISTINCT FROM 'force failure')",
  );
  try {
    const before = (await current()).revision;
    expect((await patch({ name: 'force failure', usage: 'chat', isDefault: true })).status).toBe(
      503,
    );
    expect((await current()).revision).toBe(before);
    expect(
      (
        await pool.query(
          'SELECT * FROM mio_provider_model_preferences WHERE raw_model_id=$1 AND provider_id=$2',
          [id, (await current()).id],
        )
      ).rows,
    ).toHaveLength(0);
    expect((await catalog()).items.find((entry) => entry.modelId === id)!.name).toBe(id);
  } finally {
    await pool.query('ALTER TABLE mio_provider_models DROP CONSTRAINT metadata_test_failure');
  }
  expect((await patch({ name: '组合成功', usage: 'chat', isDefault: true })).status).toBe(200);
  expect((await catalog()).items.find((entry) => entry.modelId === id)).toMatchObject({
    name: '组合成功',
  });
  expect(
    (
      await pool.query(
        'SELECT is_default FROM mio_provider_model_preferences WHERE raw_model_id=$1 AND usage=$2 AND provider_id=$3',
        [id, 'chat', (await current()).id],
      )
    ).rows[0].is_default,
  ).toBe(true);
  await call(base, 'PATCH', { enabled: false, expectedRevision: (await current()).revision });
  expect((await patch({ description: '禁用时仍可编辑' })).status).toBe(200);
  expect((await catalog()).items.find((entry) => entry.modelId === id)!.description).toBe(
    '禁用时仍可编辑',
  );
});

it('edits Unicode separator IDs through legacy references without changing stable identity or classification', async () => {
  const ids = ['Exact\u2028Route', 'Exact\u2029Route'];
  upstream = async () => Response.json({ data: ids.map((id) => ({ id })) });
  expect((await save('unicode-separator-owner-key')).status).toBe(200);
  expect((await call(`${base}/test`, 'POST', {})).status).toBe(200);
  const list = async () =>
    (await (await call(`${base}/models`)).json()) as {
      items: {
        modelId: string;
        modelRef: string;
        name: string;
        category: string | null;
        adaptation: unknown;
      }[];
    };
  for (const id of ids) await declareModel(id);
  const before = (await list()).items.filter((entry) => ids.includes(entry.modelId));
  expect(before).toHaveLength(2);
  for (const [index, id] of ids.entries()) {
    const updated = await call(`${base}/models`, 'PATCH', {
      modelRef: `onelink:chat:${id}`,
      expectedRevision: (await current()).revision,
      name: `Unicode ${index}`,
    });
    expect(updated.status).toBe(200);
  }
  expect((await call(`${base}/test`, 'POST', {})).status).toBe(200);
  const after = (await list()).items.filter((entry) => ids.includes(entry.modelId));
  for (const [index, id] of ids.entries())
    expect(after.find((entry) => entry.modelId === id)).toMatchObject({
      modelRef: before.find((entry) => entry.modelId === id)!.modelRef,
      name: `Unicode ${index}`,
      category: 'chat',
      adaptation: expect.objectContaining({ profile: 'openai-chat' }),
    });
});

it('rejects a missing route primary key during startup check until providerSchemaSQL upgrades it cleanly', async () => {
  await pool.query(
    'ALTER TABLE mio_provider_model_routes DROP CONSTRAINT mio_provider_model_routes_pkey',
  );
  try {
    await expect(checkProviderSchema(pool)).rejects.toThrow('PROVIDER_SCHEMA');
    await expect(createProviderStore(config)).rejects.toThrow(
      'PROVIDER_SCHEMA: run providers:migrate; database unavailable or incompatible',
    );
  } finally {
    await pool.query(providerSchemaSQL);
  }
  await expect(checkProviderSchema(pool)).resolves.toBeUndefined();
  const upgradedStore = await createProviderStore(config);
  const isolatedService = createProviderService(upgradedStore, config, async () =>
    Response.json({ data: [{ id: 'image-kling-v3' }, { id: 'image-kling-v3-omni' }] }),
  );
  try {
    const actor = {
      userId: `kling-upgrade-owner-${randomBytes(8).toString('hex')}`,
      sessionId: 'kling-upgrade-session',
    };
    await isolatedService.save(actor, 0, 'synthetic-kling-upgrade-key');
    await isolatedService.discover(actor);
    const view = await isolatedService.catalog(actor);
    expect(view.items.find((entry) => entry.modelId === 'image-kling-v3')).toBeUndefined();
    await upgradedStore.importRoutes([findFixtureRoute('image-kling-v3', 'image.generate')]);
    const resolved = await isolatedService.snapshotImage(actor, 'onelink:image:image-kling-v3');
    expect(resolved).toMatchObject({
      modelId: 'image-kling-v3',
      vendor: 'kling',
      profile: 'kling-images',
      capabilityMetadata: {
        image: {
          modes: ['generate'],
          references: { maxImages: 1 },
          async: { operations: ['generate'], maxQueries: 16, maxAgeSeconds: 3600 },
        },
      },
    });
  } finally {
    await isolatedService.close();
  }
});

it('updates the hint on rotation without revealing a complete short key or contacting OneLink', async () => {
  const requestCount = outbound.length;
  for (const [key, masked] of [
    ['abcd-hidden-wxyz', 'abcd********wxyz'],
    ['1234X6789', '1234********6789'],
    ['12345678', '********'],
    ['short', '********'],
  ] as const) {
    const saved = await save(key, 1);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ masked });
    const preview = await call(`${base}/credential`, 'GET', undefined, 1);
    expect(await preview.json()).toEqual({ ...(await current(1)), masked });
  }
  expect(outbound).toHaveLength(requestCount);
});

it('rejects keys that cannot form Node Headers before replacing the working credential', async () => {
  const owner = 1;
  const oldKey = 'synthetic-retained-credential';
  expect((await save(oldKey, owner)).status).toBe(200);
  const before = await current(owner);
  const requestCount = outbound.length;
  for (const key of ['synthetic-key-\u0100', 'synthetic-key-🧪', 'synthetic-key-\uD800']) {
    expect(() => new Headers({ authorization: 'Bearer ' + key })).toThrow(TypeError);
    const invalid = await save(key, owner);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: 'PROVIDER_KEY_INVALID' } });
  }
  expect(await current(owner)).toEqual(before);
  expect(outbound).toHaveLength(requestCount);

  upstream = async () => Response.json({ data: [{ id: 'retained-key-model' }] });
  const retained = await call(base + '/test', 'POST', {}, owner);
  expect(retained.status).toBe(200);
  expect(await retained.json()).toMatchObject({
    status: 'connected',
    credentialVersion: before.credentialVersion,
  });
  expect(outbound.at(-1)?.authorization).toBe('Bearer ' + oldKey);

  const previous = await current(owner);
  const newKey = 'synthetic-rotated-clé';
  const rotated = await save(newKey, owner);
  expect(rotated.status).toBe(200);
  expect(await rotated.json()).toMatchObject({
    credentialVersion: previous.credentialVersion + 1,
    revision: previous.revision + 1,
  });
  expect(outbound).toHaveLength(requestCount + 1);
  const tested = await call(base + '/test', 'POST', {}, owner);
  expect(tested.status).toBe(200);
  expect(await tested.json()).toMatchObject({ status: 'connected' });
  expect(outbound.at(-1)?.authorization).toBe('Bearer ' + newKey);
});

it('parses hide once at HTTP, rejects mixed/invalid input and preserves the pure-clear escape', async () => {
  await call(base, 'PATCH', { expectedRevision: (await current()).revision, enabled: true });
  const id = 'http-hide-model';
  await declareModel(id);
  const modelRef = (await (await call(base + '/models')).json()).items.find(
    (m: { modelId: string }) => m.modelId === id,
  ).modelRef;
  const patch = async (value: Record<string, unknown>) =>
    call(base + '/models', 'PATCH', {
      modelRef,
      expectedRevision: (await current()).revision,
      ...value,
    });
  for (const value of [
    { hidden: false },
    { hidden: 'true' },
    { hidden: true, modelRef: null },
    { hidden: true, modelRef: ' ' },
    ...['enabled', 'isDefault', 'name', 'description'].map((key) => ({
      hidden: true,
      [key]: key === 'name' || key === 'description' ? 'x' : false,
    })),
  ]) {
    const response = await patch({ usage: 'chat', ...value });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  }
  const missing = await patch({ hidden: true });
  expect(missing.status).toBe(400);
  expect(await missing.json()).toMatchObject({ error: { code: 'MODEL_USAGE_REQUIRED' } });
  const enabled = await patch({ usage: 'chat', hidden: true });
  expect(enabled.status).toBe(409);
  expect(await enabled.json()).toMatchObject({ error: { code: 'MODEL_MUST_BE_DISABLED' } });
  expect((await patch({ usage: 'chat', enabled: false })).status).toBe(200);
  expect((await patch({ usage: 'chat', hidden: true })).status).toBe(200);
  const again = await patch({ usage: 'chat', enabled: true });
  expect(again.status).toBe(409);
  expect(await again.json()).toMatchObject({ error: { code: 'MODEL_HIDDEN' } });
  expect((await patch({ usage: 'chat', isDefault: false })).status).toBe(200);
});
