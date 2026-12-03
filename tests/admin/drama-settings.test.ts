import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { DramaSettings } from '../../src/admin/contracts.ts';
import { createAdminHandler } from '../../src/admin/http.ts';
import { adminSchemaSQL, checkAdminSchema } from '../../src/admin/schema.ts';
import { createAdminService } from '../../src/admin/service.ts';
import { createAdminStore } from '../../src/admin/store.ts';
import { hashAdminPassword } from '../../src/auth/admin-password.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';

const settingsPath = '/api/v1/admin/settings/drama';
const origin = 'https://console.example.com';
const username = 'drama-settings-admin';
const password = 'drama-settings-fixture';
const defaults = {
  revision: 0,
  subjectImageConcurrency: 4,
  bounds: { min: 1, max: 16, default: 4 },
  updatedBy: null,
  updatedAt: null,
};
let db: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
let providers: ReturnType<typeof createProviderService>;
let config: { databaseURL: string; masterKey: Buffer; masterKeyId: string };

const adminStore = () => createAdminStore({ databaseURL: db.url, allowedOrigins: [origin] });

beforeAll(async () => {
  db = await authDatabase();
  pool = new Pool({ connectionString: db.url });
  await pool.query(providerSchemaSQL);
  await pool.query(adminSchemaSQL);
  config = { databaseURL: db.url, masterKey: randomBytes(32), masterKeyId: 'drama-test' };
  providers = createProviderService(await createProviderStore(config), config);
  const store = await adminStore();
  try {
    await store.bootstrapSuperAdmin(username, await hashAdminPassword(password));
  } finally {
    await store.close();
  }
});

beforeEach(async () => {
  await pool.query("DELETE FROM mio_admin_global_settings WHERE setting_key='drama'");
  await pool.query("DELETE FROM mio_admin_audit_logs WHERE target_id='drama'");
});

afterAll(async () => {
  await providers?.close();
  await pool?.end();
  await db?.close();
});

async function serve() {
  const store = await adminStore();
  const service = createAdminService(store, providers, config);
  const server = createServer(createAdminHandler(service, [origin]));
  const base = `http://127.0.0.1:${(await listenLoopback(server)).port}`;
  return {
    store,
    service,
    url: base + settingsPath,
    async login() {
      const response = await fetch(base + '/api/v1/admin/auth/login', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      expect(response.status).toBe(200);
      return response.headers.getSetCookie()[0]!.split(';')[0]!;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await service.close();
    },
  };
}

function patch(url: string, cookie: string, body: unknown, requestOrigin = origin) {
  return fetch(url, {
    method: 'PATCH',
    headers: { Origin: requestOrigin, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
}

async function rows() {
  return (
    await pool.query(
      "SELECT value,revision,updated_by FROM mio_admin_global_settings WHERE setting_key='drama'",
    )
  ).rows;
}

async function audits() {
  return (
    await pool.query(
      "SELECT * FROM mio_admin_audit_logs WHERE target_id='drama' ORDER BY created_at,id",
    )
  ).rows;
}

it('serves the default only to administrators and rejects invalid query and body fields', async () => {
  const app = await serve();
  try {
    await expectError(
      await fetch(app.url, { headers: { Authorization: 'Bearer fixture' } }),
      401,
      'ADMIN_UNAUTHORIZED',
    );
    await expectError(await patch(app.url, '', {}), 401, 'ADMIN_UNAUTHORIZED');
    const cookie = await app.login();
    const headers = { Cookie: cookie };
    const response = await fetch(app.url, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual(defaults);
    expect(app.service.getSubjectImageConcurrency()).toBe(4);
    await expectError(await fetch(app.url + '?extra=1', { headers }), 400, 'QUERY_INVALID');
    const body = { expectedRevision: 0, subjectImageConcurrency: 4 };
    await expectError(await patch(app.url + '?extra=1', cookie, body), 400, 'QUERY_INVALID');
    await expectError(
      await patch(app.url, cookie, body, 'https://other.example.com'),
      403,
      'ORIGIN_DENIED',
    );
    for (const subjectImageConcurrency of [0, 17, 1.5, '4', Number.MAX_SAFE_INTEGER + 1])
      await expectError(
        await patch(app.url, cookie, { ...body, subjectImageConcurrency }),
        400,
        'ADMIN_INPUT_INVALID',
      );
    for (const invalid of [
      { ...body, unexpected: true },
      { expectedRevision: 0 },
      { subjectImageConcurrency: 4 },
      { ...body, expectedRevision: -1 },
      { ...body, expectedRevision: '0' },
      { ...body, expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
    ])
      await expectError(await patch(app.url, cookie, invalid), 400, 'ADMIN_INPUT_INVALID');
    expect(await rows()).toEqual([]);
    expect(await audits()).toEqual([]);
  } finally {
    await app.close();
  }
});

it('serializes first and subsequent writes, audits them, and publishes only committed settings', async () => {
  const app = await serve();
  try {
    const cookie = await app.login();
    const save = async (expectedRevision: number, subjectImageConcurrency: number) => {
      const body = { expectedRevision, subjectImageConcurrency };
      const responses = await Promise.all([
        patch(app.url, cookie, body),
        patch(app.url, cookie, body),
      ]);
      const saved = responses.find(({ status }) => status === 200);
      expect(saved).toBeDefined();
      await expectError(
        responses.find((response) => response !== saved)!,
        409,
        'SETTINGS_CONFLICT',
      );
      const settings = (await saved!.json()) as DramaSettings;
      expect(settings).toEqual({
        ...defaults,
        revision: expectedRevision + 1,
        subjectImageConcurrency,
        updatedBy: username,
        updatedAt: expect.any(String),
      });
      expect(new Date(settings.updatedAt!).toISOString()).toBe(settings.updatedAt);
      expect(app.service.getSubjectImageConcurrency()).toBe(subjectImageConcurrency);
      return settings;
    };
    const inserted = await save(0, 1);
    const updated = await save(1, 16);

    // Reject a new audit row while keeping the successful audit records in place.
    await pool.query(`ALTER TABLE mio_admin_audit_logs ADD CONSTRAINT drama_audit_fixture
      CHECK (action <> 'settings.drama.update') NOT VALID`);
    try {
      await expectError(
        await patch(app.url, cookie, { expectedRevision: 2, subjectImageConcurrency: 2 }),
        503,
        'ADMIN_UNAVAILABLE',
      );
    } finally {
      await pool.query('ALTER TABLE mio_admin_audit_logs DROP CONSTRAINT drama_audit_fixture');
    }

    expect(app.service.getSubjectImageConcurrency()).toBe(16);
    expect(await (await fetch(app.url, { headers: { Cookie: cookie } })).json()).toEqual(updated);
    const restarted = await adminStore();
    try {
      expect(restarted.initialDramaSettings).toEqual(updated);
    } finally {
      await restarted.close();
    }
    expect(await rows()).toEqual([
      { revision: 2, value: { subjectImageConcurrency: 16 }, updated_by: username },
    ]);
    const first = {
      action: 'settings.drama.update',
      target_id: 'drama',
      actor_name: username,
      actor_id: expect.any(String),
    };
    expect(await audits()).toMatchObject([
      { ...first, before_state: defaults, after_state: inserted },
      { ...first, before_state: inserted, after_state: updated },
    ]);
  } finally {
    await app.close();
  }
});

it('publishes a recreated row immediately while the prior higher revision is still cached', async () => {
  await pool.query(`INSERT INTO mio_admin_global_settings(setting_key,value,revision,updated_by,updated_at)
    VALUES ('drama','{"subjectImageConcurrency":6}',7,'previous-admin','2026-01-01T00:00:00Z')`);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const app = await serve();
  try {
    const cookie = await app.login();
    await pool.query("DELETE FROM mio_admin_global_settings WHERE setting_key='drama'");
    expect(await (await fetch(app.url, { headers: { Cookie: cookie } })).json()).toEqual(defaults);
    expect(app.service.getSubjectImageConcurrency()).toBe(6);
    const response = await patch(app.url, cookie, {
      expectedRevision: 0,
      subjectImageConcurrency: 2,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ revision: 1, subjectImageConcurrency: 2 });
    expect(app.service.getSubjectImageConcurrency()).toBe(2);
  } finally {
    await app.close();
    vi.useRealTimers();
  }
});

it('extends the old global settings constraint without rewriting saved rows and verifies it twice', async () => {
  await pool.query(`INSERT INTO mio_admin_global_settings(setting_key,value,revision,updated_by)
    VALUES ('storage','{"quotaBytes":2048,"warningAvailableBytes":1024}',3,'existing-admin')`);
  try {
    await pool.query(`
      ALTER TABLE mio_admin_global_settings DROP CONSTRAINT mio_admin_global_settings_setting_key_check;
      ALTER TABLE mio_admin_global_settings ADD CONSTRAINT mio_admin_global_settings_setting_key_check
        CHECK (setting_key IN ('auth','creation_logs','storage','site_display'))`);
    await expect(checkAdminSchema(pool)).rejects.toThrow('ADMIN_SCHEMA');
    const previous = (await pool.query('SELECT * FROM mio_admin_global_settings')).rows;
    for (let application = 0; application < 2; application++) {
      await pool.query(adminSchemaSQL);
      await expect(checkAdminSchema(pool)).resolves.toBeUndefined();
      expect((await pool.query('SELECT * FROM mio_admin_global_settings')).rows).toEqual(previous);
    }
  } finally {
    await pool.query("DELETE FROM mio_admin_global_settings WHERE setting_key='storage'");
  }
});

it('surfaces a damaged persisted setting and leaves its value and audit untouched', async () => {
  const app = await serve();
  try {
    const cookie = await app.login();
    for (const value of [
      {},
      { subjectImageConcurrency: 0 },
      { subjectImageConcurrency: 17 },
      { subjectImageConcurrency: 1.5 },
      { subjectImageConcurrency: '4' },
      { subjectImageConcurrency: Number.MAX_SAFE_INTEGER + 1 },
      { subjectImageConcurrency: 4, extra: true },
    ]) {
      await pool.query(
        `INSERT INTO mio_admin_global_settings(setting_key,value) VALUES ('drama',$1::jsonb)
         ON CONFLICT(setting_key) DO UPDATE SET value=EXCLUDED.value`,
        [JSON.stringify(value)],
      );
      await expect(app.store.readDramaSettings()).rejects.toThrow('ADMIN_SCHEMA');
    }
    await expect(adminStore()).rejects.toThrow('ADMIN_SCHEMA');
    await expectError(
      await fetch(app.url, { headers: { Cookie: cookie } }),
      503,
      'ADMIN_UNAVAILABLE',
    );
    await expectError(
      await patch(app.url, cookie, { expectedRevision: 1, subjectImageConcurrency: 2 }),
      503,
      'ADMIN_UNAVAILABLE',
    );
    expect(app.service.getSubjectImageConcurrency()).toBe(4);
    expect(await rows()).toMatchObject([
      { revision: 1, value: { subjectImageConcurrency: 4, extra: true } },
    ]);
    expect(await audits()).toEqual([]);
  } finally {
    await app.close();
  }
});
