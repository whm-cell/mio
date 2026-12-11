import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { Context } from '@deepseek-ai/cordis';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { Authentication } from '../../src/auth/service.ts';
import * as Auth from '../../src/auth/service.ts';
import { hashAdminPassword } from '../../src/auth/admin-password.ts';
import type { SiteDisplaySettings } from '../../src/admin/contracts.ts';
import { createAdminHandler } from '../../src/admin/http.ts';
import { adminSchemaSQL, checkAdminSchema } from '../../src/admin/schema.ts';
import { createAdminService } from '../../src/admin/service.ts';
import { createSiteDisplaySnapshot } from '../../src/admin/site-display.ts';
import { AdminStore, createAdminStore } from '../../src/admin/store.ts';
import * as Mio from '../../src/plugin.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';

const settingsPath = '/api/v1/admin/settings/site-display';
const publicPath = '/api/v1/site-display';
const adminOrigin = 'https://console.example.com';
const siteOrigin = 'https://app.example.com';
const username = 'site-display-admin';
const password = 'site-display-fixture-123';
const hidden = { imageUrl: null, isEnabled: false };
const hiddenDisplay = { banner: hidden, communityQr: hidden };
const defaults = { revision: 0, ...hiddenDisplay, updatedBy: null, updatedAt: null };
const banner = { imageUrl: 'https://cdn.example.com/header.png?size=large', isEnabled: true };
const draftQr = { imageUrl: 'https://cdn.example.com/draft-qr.png', isEnabled: false };

let db: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
let providers: ReturnType<typeof createProviderService>;
let config: { databaseURL: string; masterKey: Buffer; masterKeyId: string };

beforeAll(async () => {
  db = await authDatabase();
  pool = new Pool({ connectionString: db.url });
  await pool.query(providerSchemaSQL);
  await pool.query(adminSchemaSQL);
  config = { databaseURL: db.url, masterKey: randomBytes(32), masterKeyId: 'site-display-fixture' };
  providers = createProviderService(await createProviderStore(config), config);
  const store = await createAdminStore({ databaseURL: db.url, allowedOrigins: [] });
  try {
    await store.bootstrapSuperAdmin(username, await hashAdminPassword(password));
  } finally {
    await store.close();
  }
});

beforeEach(async () => {
  await pool.query("DELETE FROM mio_admin_global_settings WHERE setting_key='site_display'");
  await pool.query("DELETE FROM mio_admin_audit_logs WHERE action='settings.site-display.update'");
});

afterAll(async () => {
  await providers?.close();
  await pool?.end();
  await db?.close();
});

async function serve() {
  const store = await createAdminStore({
    databaseURL: db.url,
    allowedOrigins: [adminOrigin, siteOrigin],
  });
  const service = createAdminService(store, providers, config);
  const manage = createAdminHandler(service, [adminOrigin, siteOrigin]);
  const display = service.createPublicSiteDisplayHandler([siteOrigin]);
  const server = createServer((request, response) => {
    if (request.url?.startsWith('/api/v1/admin/')) void manage(request, response);
    else display(request, response);
  });
  const base = `http://127.0.0.1:${(await listenLoopback(server)).port}`;
  return {
    base,
    service,
    store,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await service.close();
    },
  };
}

async function login(base: string) {
  const result = await fetch(`${base}/api/v1/admin/auth/login`, {
    method: 'POST',
    headers: { Origin: adminOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  expect(result.status).toBe(200);
  const cookie = result.headers.getSetCookie()[0]!.split(';')[0]!;
  expect(cookie).toMatch(/^mio\.admin_session=/);
  return cookie;
}

function patch(base: string, cookie: string, body: unknown, suffix = '', origin = adminOrigin) {
  return fetch(`${base}${settingsPath}${suffix}`, {
    method: 'PATCH',
    headers: { Origin: origin, cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toMatchObject({ error: { code } });
}

async function displayRow() {
  return (
    await pool.query("SELECT * FROM mio_admin_global_settings WHERE setting_key='site_display'")
  ).rows;
}

async function displayAudits() {
  return (
    await pool.query(
      "SELECT * FROM mio_admin_audit_logs WHERE action='settings.site-display.update' ORDER BY (after_state->>'revision')::int",
    )
  ).rows;
}

function auditState({ banner, communityQr, ...metadata }: SiteDisplaySettings) {
  const expectedMedia = ({ imageUrl, isEnabled }: typeof banner) => ({
    imageUrlSha256:
      imageUrl === null ? null : createHash('sha256').update(imageUrl, 'utf8').digest('hex'),
    isEnabled,
  });
  return { ...metadata, banner: expectedMedia(banner), communityQr: expectedMedia(communityQr) };
}

it('requires explicit upgrade of the historical key check, preserves old rows and hydrates a genuinely missing setting', async () => {
  await pool.query(`INSERT INTO mio_admin_global_settings(setting_key,value,revision,updated_by) VALUES
    ('auth','{"emailPasswordEnabled":false,"smsMode":"disabled","smsBypassCode":null}',5,'existing-admin'),
    ('creation_logs','{"retentionDays":14}',4,'existing-admin'),
    ('storage','{"quotaBytes":2048,"warningAvailableBytes":1024}',3,'existing-admin')`);
  const previous = (
    await pool.query('SELECT * FROM mio_admin_global_settings ORDER BY setting_key')
  ).rows;
  await pool.query(`ALTER TABLE mio_admin_global_settings DROP CONSTRAINT mio_admin_global_settings_setting_key_check;
    ALTER TABLE mio_admin_global_settings ADD CONSTRAINT mio_admin_global_settings_setting_key_check
    CHECK (setting_key IN ('auth','creation_logs','storage'))`);
  const readonly = new URL(db.url);
  readonly.searchParams.set(
    'options',
    `${readonly.searchParams.get('options')} -cdefault_transaction_read_only=on`,
  );
  try {
    for (let i = 0; i < 2; i++)
      await expect(
        createAdminStore({ databaseURL: readonly.toString(), allowedOrigins: [] }),
      ).rejects.toThrow('ADMIN_SCHEMA: global settings migration required');
    expect(
      (await pool.query('SELECT * FROM mio_admin_global_settings ORDER BY setting_key')).rows,
    ).toEqual(previous);
    await pool.query(adminSchemaSQL);
    await pool.query(adminSchemaSQL);
    await checkAdminSchema(pool);
    const store = await createAdminStore({ databaseURL: readonly.toString(), allowedOrigins: [] });
    try {
      expect(store.initialSiteDisplay.settings).toEqual(defaults);
      expect(store.initialAuthSettings).toMatchObject({
        revision: 5,
        auth: { smsMode: 'disabled' },
      });
      expect(store.initialCreationLogSettings).toEqual({ revision: 4, retentionDays: 14 });
      expect(store.initialStorageSettings).toEqual({
        revision: 3,
        quotaBytes: 2048,
        warningAvailableBytes: 1024,
      });
      expect(await store.readSiteDisplaySettings()).toEqual(defaults);
      expect(
        (await pool.query('SELECT * FROM mio_admin_global_settings ORDER BY setting_key')).rows,
      ).toEqual(previous);
    } finally {
      await store.close();
    }
  } finally {
    await pool.query(adminSchemaSQL);
    await pool.query(
      "DELETE FROM mio_admin_global_settings WHERE setting_key IN ('auth','creation_logs','storage')",
    );
  }
});

it('keeps an unobserved site setting unavailable for existing AdminStore constructor callers until a successful read', async () => {
  const store = new AdminStore(
    new Pool({ connectionString: db.url }),
    null,
    false,
    null,
    { revision: 0, retentionDays: null },
    { revision: 0, quotaBytes: 2048, warningAvailableBytes: 1024 },
  );
  const snapshot = createSiteDisplaySnapshot(store);
  try {
    expect(snapshot.get()).toBeNull();
    expect(await snapshot.refresh()).toEqual(defaults);
    expect(snapshot.get()).toEqual(defaults);
    expect(await displayRow()).toEqual([]);
  } finally {
    await snapshot.close();
    await store.close();
  }
});

it('returns admin defaults, preserves disabled drafts for admins and updates the anonymous projection immediately', async () => {
  const app = await serve();
  try {
    const cookie = await login(app.base);
    const url = `${app.base}${publicPath}`;
    expect(await (await fetch(url)).json()).toEqual(hiddenDisplay);
    expect(
      await (await fetch(`${app.base}${settingsPath}`, { headers: { cookie } })).json(),
    ).toEqual(defaults);
    expect(await displayRow()).toEqual([]);
    expect(await displayAudits()).toEqual([]);

    const result = await patch(app.base, cookie, {
      expectedRevision: 0,
      banner,
      communityQr: draftQr,
    });
    expect(result.status).toBe(200);
    const settings = (await result.json()) as SiteDisplaySettings;
    expect(settings).toEqual({
      revision: 1,
      banner,
      communityQr: draftQr,
      updatedBy: username,
      updatedAt: expect.any(String),
    });
    expect(Number.isFinite(Date.parse(settings.updatedAt!))).toBe(true);
    const read = await fetch(url, {
      headers: { origin: siteOrigin, Authorization: 'Bearer ignored' },
    });
    expect(read.status).toBe(200);
    expect(read.headers.get('Cache-Control')).toBe('no-store');
    expect(read.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(read.headers.get('X-Request-Id')).toBeTruthy();
    expect(read.headers.get('Set-Cookie')).toBeNull();
    expect(read.headers.get('Access-Control-Allow-Origin')).toBe(siteOrigin);
    expect(read.headers.get('Access-Control-Allow-Credentials')).toBe('true');
    expect(read.headers.get('Vary')).toBe('Origin');
    expect(await read.json()).toEqual({ banner, communityQr: hidden });
    expect(
      await (await fetch(`${app.base}${settingsPath}`, { headers: { cookie } })).json(),
    ).toEqual(settings);

    await expectError(
      await patch(app.base, cookie, {
        expectedRevision: Number.MAX_SAFE_INTEGER,
        banner,
        communityQr: draftQr,
      }),
      409,
      'SETTINGS_CONFLICT',
    );
    const enabledQr = { ...draftQr, isEnabled: true };
    const disabledBanner = { ...banner, isEnabled: false };
    const switched = await patch(app.base, cookie, {
      expectedRevision: 1,
      banner: disabledBanner,
      communityQr: enabledQr,
    });
    expect(switched.status).toBe(200);
    expect(await switched.json()).toMatchObject({
      revision: 2,
      banner: disabledBanner,
      communityQr: enabledQr,
    });
    expect(await (await fetch(url)).json()).toEqual({ banner: hidden, communityQr: enabledQr });
    const beforeMigration = await displayRow();
    await pool.query(adminSchemaSQL);
    expect(await displayRow()).toEqual(beforeMigration);
    const cleared = await patch(app.base, cookie, { expectedRevision: 2, ...hiddenDisplay });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ revision: 3, ...hiddenDisplay });
    expect(await (await fetch(url)).json()).toEqual(hiddenDisplay);

    const readSetting = vi
      .spyOn(app.store, 'readSiteDisplaySettings')
      .mockRejectedValue(new Error('fixture unavailable'));
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5000);
    try {
      await expectError(await fetch(url), 503, 'SITE_DISPLAY_UNAVAILABLE');
    } finally {
      now.mockRestore();
      readSetting.mockRestore();
    }
    await app.service.close();
    await expectError(await fetch(url), 503, 'SITE_DISPLAY_UNAVAILABLE');
  } finally {
    await app.close();
  }
});

it('validates the admin payload and strict request parameters without letting anonymous callers mutate', async () => {
  const app = await serve();
  try {
    const cookie = await login(app.base);
    const valid = { expectedRevision: 0, banner, communityQr: draftQr };
    const url = `${app.base}${settingsPath}`;
    await expectError(await fetch(url), 401, 'ADMIN_UNAUTHORIZED');
    await expectError(
      await fetch(url, {
        method: 'PATCH',
        headers: {
          Origin: adminOrigin,
          'Content-Type': 'application/json',
          Authorization: 'Bearer ignored',
        },
        body: JSON.stringify(valid),
      }),
      401,
      'ADMIN_UNAUTHORIZED',
    );
    await expectError(
      await patch(app.base, cookie, valid, '', `${adminOrigin}/`),
      403,
      'ORIGIN_DENIED',
    );
    await expectError(
      await fetch(url, {
        method: 'PATCH',
        headers: { cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(valid),
      }),
      403,
      'ORIGIN_REQUIRED',
    );
    await expectError(
      await fetch(url, {
        method: 'PATCH',
        headers: { cookie, Origin: adminOrigin },
        body: JSON.stringify(valid),
      }),
      415,
      'JSON_REQUIRED',
    );
    await expectError(await fetch(`${url}?z=1`, { headers: { cookie } }), 400, 'QUERY_INVALID');
    await expectError(await patch(app.base, cookie, valid, '?x=1'), 400, 'QUERY_INVALID');
    const opt = await fetch(url, { method: 'OPTIONS', headers: { Origin: adminOrigin } });
    expect(opt.status).toBe(204);
    expect(opt.headers.get('Access-Control-Allow-Methods')).toBe('GET, PATCH, OPTIONS');

    for (const input of [
      { banner, communityQr: draftQr },
      { expectedRevision: 0, banner },
      { ...valid, updatedBy: 'forged' },
      { ...valid, expectedRevision: -1 },
      { ...valid, expectedRevision: 1.5 },
      { ...valid, expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
      { ...valid, expectedRevision: '0' },
      { ...valid, communityQr: [] },
      { ...valid, banner: { imageUrl: banner.imageUrl } },
      { ...valid, banner: { isEnabled: false } },
      { ...valid, banner: { ...banner, extra: true } },
      { ...valid, banner: { ...banner, isEnabled: 'true' } },
      { ...valid, banner: { imageUrl: null, isEnabled: true } },
      { ...valid, banner: { imageUrl: 'http://cdn.example.com/img.png', isEnabled: true } },
      { ...valid, banner: { imageUrl: 'https://2130706433/img.png', isEnabled: true } },
      { ...valid, banner: { imageUrl: 'https://[::ffff:c0a8:103]/img.png', isEnabled: false } },
      { ...valid, banner: { imageUrl: 'https://a.localhost./img.png', isEnabled: false } },
    ])
      await expectError(await patch(app.base, cookie, input), 400, 'ADMIN_INPUT_INVALID');
    await expectError(
      await patch(app.base, cookie, { ...valid, expectedRevision: Number.MAX_SAFE_INTEGER }),
      409,
      'SETTINGS_CONFLICT',
    );
    expect(await displayRow()).toEqual([]);
    expect(await displayAudits()).toEqual([]);
  } finally {
    await app.close();
  }
});

it('checks the administrator session once before reading a streamed site display PATCH', async () => {
  const app = await serve();
  try {
    const cookie = await login(app.base);
    const checked = Promise.withResolvers<void>();
    const authenticate = app.service.authenticate;
    const spy = vi.spyOn(app.service, 'authenticate').mockImplementation(async (token) => {
      const principal = await authenticate(token);
      if (principal) checked.resolve();
      return principal;
    });
    const request = httpRequest(`${app.base}${settingsPath}`, {
      method: 'PATCH',
      headers: { Origin: adminOrigin, cookie, 'Content-Type': 'application/json' },
    });
    const gotResponse = once(request, 'response');
    try {
      request.write('{');
      await checked.promise;
      await pool.query('DELETE FROM mio_admin_sessions');
      request.end(JSON.stringify({ expectedRevision: 0, banner, communityQr: draftQr }).slice(1));
      const [response] = await gotResponse;
      expect(response.statusCode).toBe(200);
      const chunks: Buffer[] = [];
      for await (const chunk of response) chunks.push(chunk);
      expect(JSON.parse(Buffer.concat(chunks).toString())).toMatchObject({
        revision: 1,
        banner,
        communityQr: draftQr,
      });
      expect(spy).toHaveBeenCalledOnce();
      expect(await displayRow()).toHaveLength(1);
      expect(await displayAudits()).toHaveLength(1);

      spy.mockClear();
      await expectError(
        await patch(app.base, cookie, { expectedRevision: 1, banner, communityQr: draftQr }),
        401,
        'ADMIN_UNAUTHORIZED',
      );
      expect(spy).toHaveBeenCalledOnce();
      expect(await displayRow()).toHaveLength(1);
      expect(await displayAudits()).toHaveLength(1);
    } finally {
      request.destroy();
      spy.mockRestore();
    }
  } finally {
    await app.close();
  }
});

it('accepts one concurrent first writer and one writer per revision, and rolls back the update if audit fails', async () => {
  const app = await serve();
  try {
    const cookie = await login(app.base);
    const write = (expectedRevision: number, path: string) =>
      patch(app.base, cookie, {
        expectedRevision,
        banner: { imageUrl: `https://cdn.example.com/${path}.png`, isEnabled: true },
        communityQr: draftQr,
      });
    const accepted: SiteDisplaySettings[] = [];
    for (const revision of [0, 1]) {
      const results = await Promise.all([write(revision, 'left'), write(revision, 'right')]);
      expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
      for (const result of results) {
        if (result.status === 200) accepted.push((await result.json()) as SiteDisplaySettings);
        else await expectError(result, 409, 'SETTINGS_CONFLICT');
      }
    }
    expect(accepted.map(({ revision }) => revision)).toEqual([1, 2]);
    expect(await displayAudits()).toMatchObject([
      {
        actor_name: username,
        actor_id: expect.any(String),
        target_id: 'site_display',
        before_state: auditState(defaults),
        after_state: auditState(accepted[0]!),
      },
      {
        actor_name: username,
        actor_id: expect.any(String),
        target_id: 'site_display',
        before_state: auditState(accepted[0]!),
        after_state: auditState(accepted[1]!),
      },
    ]);
    const before = await displayRow();
    await pool.query(`CREATE FUNCTION reject_site_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture audit failure'; END $$;
      CREATE TRIGGER reject_site_audit BEFORE INSERT ON mio_admin_audit_logs FOR EACH ROW
      WHEN (NEW.action='settings.site-display.update') EXECUTE FUNCTION reject_site_audit()`);
    try {
      await expectError(await write(2, 'failed'), 503, 'ADMIN_UNAVAILABLE');
      expect(await displayRow()).toEqual(before);
      expect(await displayAudits()).toHaveLength(2);
      expect(await (await fetch(`${app.base}${publicPath}`)).json()).toEqual({
        banner: accepted[1]!.banner,
        communityQr: hidden,
      });
    } finally {
      await pool.query(
        'DROP TRIGGER reject_site_audit ON mio_admin_audit_logs; DROP FUNCTION reject_site_audit()',
      );
    }
  } finally {
    await app.close();
  }
});

it('audits signed enabled and disabled URLs only as stable fingerprints across saves', async () => {
  const bannerToken = 'synthetic-cos-banner-signature';
  const qrToken = 'synthetic-s3-qr-signature';
  const pathToken = 'synthetic-object-path-token';
  const signedBanner = {
    imageUrl: `https://cdn.example.com/${pathToken}/banner.png?q-signature=${bannerToken}`,
    isEnabled: true,
  };
  const signedQr = {
    imageUrl: `https://cdn.example.com/qr.png?X-Amz-Signature=${qrToken}`,
    isEnabled: false,
  };
  const app = await serve();
  try {
    const cookie = await login(app.base);
    const firstWrite = await patch(app.base, cookie, {
      expectedRevision: 0,
      banner: signedBanner,
      communityQr: signedQr,
    });
    expect(firstWrite.status).toBe(200);
    const first = (await firstWrite.json()) as SiteDisplaySettings;
    expect(first).toMatchObject({ revision: 1, banner: signedBanner, communityQr: signedQr });
    expect(
      await (await fetch(`${app.base}${settingsPath}`, { headers: { cookie } })).json(),
    ).toEqual(first);
    expect(await (await fetch(`${app.base}${publicPath}`)).json()).toEqual({
      banner: signedBanner,
      communityQr: hidden,
    });
    const enabledQr = { ...signedQr, isEnabled: true };
    const secondWrite = await patch(app.base, cookie, {
      expectedRevision: 1,
      banner: hidden,
      communityQr: enabledQr,
    });
    expect(secondWrite.status).toBe(200);
    const second = (await secondWrite.json()) as SiteDisplaySettings;
    expect(second).toMatchObject({ revision: 2, banner: hidden, communityQr: enabledQr });
    expect(await displayRow()).toMatchObject([
      { value: { banner: hidden, communityQr: enabledQr } },
    ]);
    expect(await (await fetch(`${app.base}${publicPath}`)).json()).toEqual({
      banner: hidden,
      communityQr: enabledQr,
    });
    const rows = await displayAudits();
    expect(rows).toHaveLength(2);
    expect(rows.map(({ before_state, after_state }) => [before_state, after_state])).toEqual([
      [auditState(defaults), auditState(first)],
      [auditState(first), auditState(second)],
    ]);
    const serialized = JSON.stringify(rows);
    for (const raw of [
      signedBanner.imageUrl,
      signedQr.imageUrl,
      bannerToken,
      qrToken,
      pathToken,
      'q-signature',
      'X-Amz-Signature',
    ])
      expect(serialized).not.toContain(raw);
    expect(serialized).not.toMatch(/"imageUrl":/);
  } finally {
    await app.close();
  }
});

it('uses the real exact plugin route with the auth Origin list and no user identity lookup', async () => {
  const ctx = new Context();
  const identity = vi.fn(async () => null);
  const auth = vi.spyOn(Auth, 'createAuthentication').mockResolvedValue({
    setDeletionDomains: () => {},
    cleanupDeletedAccount: async () => ({ done: true, remaining: 0 }),
    identity,
    close: async () => {},
  } as unknown as Authentication);
  let plugin: Awaited<ReturnType<typeof ctx.plugin>> | undefined;
  try {
    await ctx.plugin(SystemPrompt);
    await ctx.plugin(Tools);
    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
    const base = ctx.webServer.getOrigin();
    const serviceToken = randomBytes(32).toString('hex');
    const env = {
      MIO_API_TOKEN: serviceToken,
      MIO_AUTH_DATABASE_URL: db.url,
      MIO_AUTH_BASE_URL: base,
      MIO_AUTH_SECRET: randomBytes(40).toString('hex'),
      MIO_AUTH_RATE_LIMIT_BACKEND: 'database',
      MIO_AUTH_ALLOWED_ORIGINS: JSON.stringify([siteOrigin]),
      MIO_PROVIDERS_DATABASE_URL: db.url,
      MIO_PROVIDERS_MASTER_KEY: randomBytes(32).toString('base64'),
      MIO_PROVIDERS_MASTER_KEY_ID: 'site-display-plugin',
      MIO_ADMIN_ENABLED: 'true',
      MIO_ADMIN_ALLOWED_ORIGINS: JSON.stringify([adminOrigin]),
    };
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    await pool.query(customProviderSchemaSQL);
    plugin = await ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [siteOrigin] });

    const url = `${base}${publicPath}`;
    expect(await (await fetch(url)).json()).toEqual(hiddenDisplay);
    const cookie = await login(base);
    const customPolicy = await fetch(`${base}/api/v1/admin/settings/custom-providers`, {
      method: 'PATCH',
      headers: { Origin: adminOrigin, cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 0, enabled: true, allowLoopback: true }),
    });
    expect(customPolicy.status).toBe(200);
    expect(await customPolicy.json()).toMatchObject({ enabled: true, allowLoopback: true });
    for (const imageUrl of ['http://cdn.example.com/header.png', 'https://127.0.0.1/header.png'])
      await expectError(
        await patch(base, cookie, {
          expectedRevision: 0,
          banner: { imageUrl, isEnabled: true },
          communityQr: draftQr,
        }),
        400,
        'ADMIN_INPUT_INVALID',
      );
    expect(
      (await patch(base, cookie, { expectedRevision: 0, banner, communityQr: draftQr })).status,
    ).toBe(200);
    const actual = await fetch(url, {
      headers: { Origin: siteOrigin, Authorization: 'Bearer ignored' },
    });
    expect(actual.status).toBe(200);
    expect(await actual.json()).toEqual({ banner, communityQr: hidden });
    await expectError(await fetch(url, { headers: { Origin: adminOrigin } }), 403, 'ORIGIN_DENIED');
    await expectError(
      await fetch(url, { headers: { Origin: `${siteOrigin}/` } }),
      403,
      'ORIGIN_DENIED',
    );
    await expectError(await fetch(`${url}?x=1`), 400, 'QUERY_INVALID');
    await expectError(await fetch(url, { method: 'OPTIONS' }), 403, 'ORIGIN_REQUIRED');
    const opt = await fetch(url, { method: 'OPTIONS', headers: { Origin: siteOrigin } });
    expect(opt.status).toBe(204);
    expect(opt.headers.get('Access-Control-Allow-Methods')).toBe('GET, OPTIONS');
    expect(opt.headers.get('Access-Control-Allow-Origin')).toBe(siteOrigin);
    expect(await opt.text()).toBe('');
    const post = await fetch(url, { method: 'POST', headers: { Origin: siteOrigin } });
    expect(post.headers.get('Allow')).toBe('GET, OPTIONS');
    await expectError(post, 405, 'METHOD_NOT_ALLOWED');
    expect(
      (await fetch(`${url}/extra`, { headers: { Authorization: `Bearer ${serviceToken}` } }))
        .status,
    ).toBe(404);
    expect(identity).not.toHaveBeenCalled();

    await plugin.dispose();
    plugin = undefined;
    expect((await fetch(url)).status).toBe(404);
  } finally {
    await plugin?.dispose();
    await ctx.fiber.dispose();
    auth.mockRestore();
    vi.unstubAllEnvs();
  }
});
