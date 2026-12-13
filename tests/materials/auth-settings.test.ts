import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished } from 'vitest';
import { createAdminHandler } from '../../src/admin/http.ts';
import { adminSchemaSQL, checkAdminSchema } from '../../src/admin/schema.ts';
import { createAdminService } from '../../src/admin/service.ts';
import { createAdminStore } from '../../src/admin/store.ts';
import { hashAdminPassword } from '../../src/auth/admin-password.ts';
import { createMaterialAuthUpstream } from '../../src/integrations/onelink/materials.ts';
import { materialAuthSchemaSQL } from '../../src/materials/auth-schema.ts';
import { createMaterialAuthService } from '../../src/materials/auth-service.ts';
import { createMaterialHandler } from '../../src/materials/http.ts';
import { listenLoopback } from '../support/http-server.ts';
import { materialAuthFixture } from './auth-fixture.ts';
import type { MaterialAuthFixture } from './auth-fixture.ts';

const path = '/api/v1/admin/settings/material-auth';
const sessions = '/api/v1/materials/auth-sessions';
const origin = 'https://console.example.test';
const first = 'https://first.example.test:8443';
const next = 'https://second.example.test';
const username = 'material-settings-admin';
const password = 'test-only-material-settings';
let f: MaterialAuthFixture;
const adminStore = () =>
  createAdminStore({ databaseURL: f.database.url, allowedOrigins: [origin] });

beforeAll(async () => {
  f = await materialAuthFixture();
  await f.pool.query(adminSchemaSQL);
  const store = await adminStore();
  try {
    await store.bootstrapSuperAdmin(username, await hashAdminPassword(password));
  } finally {
    await store.close();
  }
});

beforeEach(async () => {
  await f.pool.query("DELETE FROM mio_admin_global_settings WHERE setting_key='material_auth'");
  await f.pool.query("DELETE FROM mio_admin_audit_logs WHERE target_id='material_auth'");
  f.tokens.clear();
  f.authTransport.mockClear();
});
afterAll(async () => f.close());

async function serve(environmentOrigin: string | null = null, available = true) {
  const admin = createAdminService(
    await adminStore(),
    f.provider,
    f.config,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { environmentOrigin, available },
  );
  const authentication = createMaterialAuthService(
    f.store.authentication,
    f.provider,
    createMaterialAuthUpstream(f.authTransport),
    environmentOrigin,
    admin.getMaterialAuthSettings,
  );
  const manage = createAdminHandler(admin, [origin]);
  const material = createMaterialHandler(
    f.service,
    async (headers) => (headers.get('cookie') === 'user=fixture' ? f.actor : null),
    [origin],
    authentication,
  );
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/api/v1/admin/')) void manage(req, res);
    else void material(req, res);
  });
  const base = 'http://127.0.0.1:' + (await listenLoopback(server)).port;
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await authentication.close();
    await admin.close();
  });

  const headers = { origin, 'content-type': 'application/json' };
  const login = await fetch(base + '/api/v1/admin/auth/login', {
    method: 'POST',
    headers,
    body: JSON.stringify({ username, password }),
  });
  expect(login.status).toBe(200);
  const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
  const url = base + path;
  return {
    base,
    url,
    cookie,
    get: () => fetch(url, { headers: { cookie } }),
    patch: (body: unknown, overrides: Record<string, string> = {}) =>
      fetch(url, {
        method: 'PATCH',
        headers: { ...headers, cookie, ...overrides },
        body: JSON.stringify(body),
      }),
    create: (requestId = randomUUID()) =>
      fetch(base + sessions, {
        method: 'POST',
        headers: { ...headers, cookie: 'user=fixture' },
        body: JSON.stringify({ requestId, source: 'materials', returnTarget: 'materials' }),
      }),
    read: (id: string) =>
      fetch(base + sessions + '/' + id, { headers: { cookie: 'user=fixture' } }),
  };
}

const enable = (expectedRevision: number, publicBaseUrl = first) => ({
  expectedRevision,
  enabled: true,
  publicBaseUrl,
});
async function error(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
}

it('authenticates administrators and accepts only explicit public HTTPS origins', async () => {
  const app = await serve();
  await error(await fetch(app.url), 401, 'ADMIN_UNAUTHORIZED');
  await error(await app.patch(enable(0), { cookie: 'user=fixture' }), 401, 'ADMIN_UNAUTHORIZED');
  expect((await app.patch(enable(0), { origin: 'https://other.example.test' })).status).toBe(403);
  expect((await fetch(app.url + '?x=1', { headers: { cookie: app.cookie } })).status).toBe(400);
  for (const publicBaseUrl of [
    null,
    '',
    'http://demo.example',
    'https://127.0.0.1',
    'https://8.8.8.8',
    'https://[::1]',
    'https://localhost',
    'https://demo.local',
    'https://test.internal',
    'https://demo.localhost',
    'https://host',
    'https://demo.example:0',
    'https://demo.example.',
    'https://name@demo.example',
    first + '/path',
    first + '/',
    first + '?query',
    first + '#fragment',
  ])
    await error(await app.patch({ ...enable(0), publicBaseUrl }), 400, 'ADMIN_INPUT_INVALID');
  for (const body of [
    { ...enable(0), unexpected: true },
    { ...enable(0), enabled: 'false' },
    enable(-1),
    { enabled: false, expectedRevision: 0 },
  ])
    await error(await app.patch(body), 400, 'ADMIN_INPUT_INVALID');
  expect(await (await app.get()).json()).toEqual({
    source: 'unset',
    enabled: false,
    publicBaseUrl: null,
    revision: 0,
    available: true,
    updatedAt: null,
    updatedBy: null,
  });
  await error(await app.create(), 409, 'MATERIAL_AUTH_DISABLED');
  expect(f.authTransport).not.toHaveBeenCalled();
  const missing = await serve(null, false);
  await error(await missing.patch(enable(0)), 409, 'MATERIAL_AUTH_UNAVAILABLE');
});

it('applies committed changes to new sessions across instances without moving callbacks or retrying Create', async () => {
  const consoleApp = await serve();
  const app = await serve();
  await error(await app.create(), 409, 'MATERIAL_AUTH_DISABLED');
  const saved = await consoleApp.patch(enable(0));
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({
    enabled: true,
    publicBaseUrl: first,
    source: 'admin',
    available: true,
    revision: 1,
    updatedBy: username,
    updatedAt: expect.any(String),
  });
  const requestId = randomUUID();
  const created = await app.create(requestId);
  expect(created.status).toBe(201);
  const original = await created.json();
  const id = original.sessionId;
  expect(original.launchUrl).toBe(first + sessions + '/' + id + '/launch');
  expect(original).not.toHaveProperty('originChanged');
  const [token, upstream] = [...f.tokens][0]!;
  expect(upstream.callback).toBe(first + sessions + '/' + id + '/complete');
  expect((await consoleApp.patch(enable(1, next))).status).toBe(200);
  const changed = { ...original, originChanged: true };
  expect(await (await app.read(id)).json()).toEqual(changed);
  expect(await (await app.create(requestId)).json()).toEqual(changed);
  expect(f.authTransport).toHaveBeenCalledTimes(1);
  const newer = await (await app.create()).json();
  expect(newer.launchUrl).toBe(next + sessions + '/' + newer.sessionId + '/launch');
  expect([...f.tokens.values()][1]!.callback).toBe(
    next + sessions + '/' + newer.sessionId + '/complete',
  );
  expect(
    (await consoleApp.patch({ expectedRevision: 2, enabled: false, publicBaseUrl: next })).status,
  ).toBe(200);
  await error(await app.create(), 409, 'MATERIAL_AUTH_DISABLED');
  expect(await (await app.create(requestId)).json()).toEqual(original);
  expect(f.authTransport).toHaveBeenCalledTimes(2);
  const launch = await fetch(app.base + sessions + '/' + id + '/launch', { redirect: 'manual' });
  expect(launch.headers.get('location')).toBe(upstream.launchUrl);
  const complete = await fetch(
    app.base + sessions + '/' + id + '/complete?bytedToken=' + token + '&resultCode=10000',
  );
  expect(complete.status).toBe(200);
  expect(await (await app.read(id)).json()).toMatchObject({
    state: 'completed',
    groupId: expect.any(String),
  });
});

it('uses a deployment origin only until the first write and never silently enables on bad data', async () => {
  const app = await serve(first);
  expect(await (await app.get()).json()).toMatchObject({
    source: 'environment',
    publicBaseUrl: first,
    enabled: true,
    revision: 0,
  });
  expect((await app.create()).status).toBe(201);
  expect(
    (await app.patch({ enabled: false, publicBaseUrl: null, expectedRevision: 0 })).status,
  ).toBe(200);
  const restarted = await serve(first);
  await error(await restarted.create(), 409, 'MATERIAL_AUTH_DISABLED');
  await f.pool.query(
    "UPDATE mio_admin_global_settings SET value='{}' WHERE setting_key='material_auth'",
  );
  await error(await restarted.get(), 503, 'ADMIN_UNAVAILABLE');
  await error(await restarted.create(), 503, 'MATERIAL_UNAVAILABLE');
  expect(f.authTransport).toHaveBeenCalledTimes(1);
});

it('honors the shared setting on a replica with no admin HTTP routes', async () => {
  const app = await serve();
  const readSettings = await f.providerStore.materialAuthSettingsReader(first);
  expect(readSettings).toBeDefined();
  const replica = createMaterialAuthService(
    f.store.authentication,
    f.provider,
    createMaterialAuthUpstream(f.authTransport),
    first,
    readSettings,
  );
  onTestFinished(() => replica.close());
  const create = () => replica.create(f.actor, randomUUID(), 'materials', 'materials');
  expect((await create()).launchUrl).toContain(first + '/');
  expect((await app.patch(enable(0, next))).status).toBe(200);
  expect((await create()).launchUrl).toContain(next + '/');
  expect(
    (await app.patch({ enabled: false, publicBaseUrl: null, expectedRevision: 1 })).status,
  ).toBe(200);
  await expect(create()).rejects.toMatchObject({ status: 409, code: 'MATERIAL_AUTH_DISABLED' });
  expect(f.authTransport).toHaveBeenCalledTimes(2);
});

it('uses compare-and-swap on first write and update, rolling back on audit failure', async () => {
  const app = await serve();
  for (const revision of [0, 1]) {
    const responses = await Promise.all([
      app.patch(enable(revision)),
      app.patch(enable(revision, next)),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    await error(
      responses.find((r) => r.status === 409)!,
      409,
      'SETTINGS_CONFLICT',
    );
  }
  const before = await (await app.get()).json();
  const audits = await f.pool.query(
    "SELECT actor_name,before_state,after_state FROM mio_admin_audit_logs WHERE action='settings.material_auth.update' ORDER BY (after_state->>'revision')::int",
  );
  expect(audits.rows).toHaveLength(2);
  expect(audits.rows[0]).toMatchObject({
    actor_name: username,
    before_state: { source: 'unset', revision: 0 },
  });
  expect(audits.rows[1].before_state).toEqual(audits.rows[0].after_state);
  expect(audits.rows[1].after_state).toEqual(before);
  await f.pool.query(
    "ALTER TABLE mio_admin_audit_logs ADD CONSTRAINT deny_update CHECK (target_id <> 'material_auth') NOT VALID",
  );
  try {
    await error(await app.patch(enable(2)), 503, 'ADMIN_UNAVAILABLE');
    expect(await (await app.get()).json()).toEqual(before);
  } finally {
    await f.pool.query('ALTER TABLE mio_admin_audit_logs DROP CONSTRAINT deny_update');
  }
});

it('upgrades existing settings and sessions twice without reassigning legacy callbacks', async () => {
  const app = await serve(first);
  const original = await (await app.create()).json();
  await f.pool
    .query(`ALTER TABLE mio_material_auth_sessions DROP COLUMN public_origin, DROP COLUMN error_message;
    ALTER TABLE mio_admin_global_settings DROP CONSTRAINT mio_admin_global_settings_setting_key_check;
    ALTER TABLE mio_admin_global_settings ADD CONSTRAINT mio_admin_global_settings_setting_key_check
      CHECK (setting_key IN ('auth','creation_logs','storage','site_display','drama'))`);
  await expect(checkAdminSchema(f.pool)).rejects.toThrow('ADMIN_SCHEMA');
  for (let i = 0; i < 2; i++) {
    await f.pool.query(adminSchemaSQL);
    await f.pool.query(materialAuthSchemaSQL);
  }
  await checkAdminSchema(f.pool);
  expect((await app.patch(enable(0, next))).status).toBe(200);
  const swapped = await serve(next);
  const legacy = await (await swapped.read(original.sessionId)).json();
  expect(legacy).toMatchObject({ originChanged: true, state: 'pending', errorMessage: null });
  expect(legacy).not.toHaveProperty('launchUrl');
  const originalPath = new URL(original.launchUrl).pathname;
  expect((await fetch(app.base + originalPath, { redirect: 'manual' })).status).toBe(302);
  expect(f.authTransport).toHaveBeenCalledTimes(1);
});
