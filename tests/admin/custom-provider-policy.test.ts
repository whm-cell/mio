import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { accountClosureSchemaSQL } from '../../src/account-deletion/domain-schema.ts';
import { createAdminHandler } from '../../src/admin/http.ts';
import { adminSchemaSQL } from '../../src/admin/schema.ts';
import { createAdminService } from '../../src/admin/service.ts';
import { createAdminStore } from '../../src/admin/store.ts';
import { hashAdminPassword } from '../../src/auth/admin-password.ts';
import {
  readCustomProviderPolicy,
  writeCustomProviderPolicy,
} from '../../src/custom-providers/storage/policy.ts';
import {
  checkCustomProviderSchema,
  customProviderSchemaSQL,
} from '../../src/custom-providers/storage/schema.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';

const origin = 'https://console.example.com';
const username = 'custom-policy-admin';
const password = 'custom-policy-test-password';
const defaults = {
  enabled: false,
  allowLoopback: false,
  revision: 0,
  updatedBy: null,
  updatedAt: null,
};

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
}

it('requires an admin and same-origin write, atomically updates the policy and lists its audit', async () => {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  const config = { databaseURL: db.url, masterKey: randomBytes(32), masterKeyId: 'fixture' };
  let providers: ReturnType<typeof createProviderService> | undefined;
  let service: ReturnType<typeof createAdminService> | undefined;
  let server: ReturnType<typeof createServer> | undefined;
  try {
    await pool.query(providerSchemaSQL);
    await pool.query(adminSchemaSQL);
    await pool.query(customProviderSchemaSQL);
    providers = createProviderService(await createProviderStore(config), config);
    const store = await createAdminStore({ databaseURL: db.url, allowedOrigins: [origin] });
    service = createAdminService(
      store,
      providers,
      config,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        read: readCustomProviderPolicy,
        write: writeCustomProviderPolicy,
      },
    );
    const { admin: actor } = await store.bootstrapSuperAdmin(
      username,
      await hashAdminPassword(password),
    );
    server = createServer(createAdminHandler(service, [origin]));
    const base = `http://127.0.0.1:${(await listenLoopback(server)).port}/api/v1/admin`;
    const url = `${base}/settings/custom-providers`;
    await expectError(await fetch(url), 401, 'ADMIN_UNAUTHORIZED');
    const login = await fetch(`${base}/auth/login`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
    const read = () => fetch(url, { headers: { Cookie: cookie } });
    const patch = (body: unknown, headers: Record<string, string> = { Origin: origin }) =>
      fetch(url, {
        method: 'PATCH',
        headers: { Cookie: cookie, 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });

    const initial = await read();
    expect(initial.headers.get('Cache-Control')).toBe('no-store');
    expect(await initial.json()).toEqual(defaults);
    expect((await pool.query('SELECT 1 FROM mio_custom_provider_policy')).rowCount).toBe(0);
    await expectError(
      await patch({ expectedRevision: 0, enabled: true }, {}),
      403,
      'ORIGIN_REQUIRED',
    );
    await expectError(
      await patch({ expectedRevision: 0, enabled: true }, { Origin: 'https://external.example' }),
      403,
      'ORIGIN_DENIED',
    );
    await expectError(
      await patch({ expectedRevision: 0, enabled: 'true' }),
      400,
      'ADMIN_INPUT_INVALID',
    );
    await expectError(
      await patch({ expectedRevision: 0, enabled: true, extra: 1 }),
      400,
      'ADMIN_INPUT_INVALID',
    );
    for (const body of [
      { expectedRevision: 0, allowLoopback: true },
      { expectedRevision: 0, enabled: true, allowLoopback: 'true' },
      { expectedRevision: 0, enabled: true, allowLoopback: null },
      { expectedRevision: 0, enabled: false, allowLoopback: true },
    ])
      await expectError(await patch(body), 400, 'ADMIN_INPUT_INVALID');

    const update = async (
      body: { expectedRevision: number; enabled: boolean; allowLoopback?: boolean },
      allowLoopback: boolean,
    ) => {
      const responses = await Promise.all([patch(body), patch(body)]);
      const saved = responses.find((response) => response.ok);
      expect(saved?.status).toBe(200);
      await expectError(
        responses.find((response) => response !== saved)!,
        409,
        'SETTINGS_CONFLICT',
      );
      expect(await saved!.json()).toEqual({
        enabled: body.enabled,
        allowLoopback,
        revision: body.expectedRevision + 1,
        updatedAt: expect.any(String),
        updatedBy: username,
      });
    };
    await update({ expectedRevision: 0, enabled: true }, false);
    await update({ expectedRevision: 1, enabled: true, allowLoopback: true }, true);
    await update({ expectedRevision: 2, enabled: true }, true);
    await update({ expectedRevision: 3, enabled: false }, false);
    await update({ expectedRevision: 4, enabled: true }, false);

    await pool.query(`ALTER TABLE mio_admin_audit_logs ADD CONSTRAINT custom_policy_audit_fixture
      CHECK (action <> 'custom_provider_policy.update') NOT VALID`);
    await expectError(
      await patch({ expectedRevision: 5, enabled: true, allowLoopback: true }),
      503,
      'ADMIN_UNAVAILABLE',
    );
    const latest = { enabled: true, allowLoopback: false, revision: 5 };
    expect(await (await read()).json()).toMatchObject(latest);
    expect(await readCustomProviderPolicy(pool)).toMatchObject(latest);

    const revisions = await fetch(`${base}/revisions?rawModelId=custom_provider_policy`, {
      headers: { Cookie: cookie },
    });
    expect(revisions.status).toBe(200);
    const states = [
      latest,
      { enabled: false, allowLoopback: false, revision: 4 },
      { enabled: true, allowLoopback: true, revision: 3 },
      { enabled: true, allowLoopback: true, revision: 2 },
      { enabled: true, allowLoopback: false, revision: 1 },
      { enabled: false, allowLoopback: false, revision: 0 },
    ];
    expect(await revisions.json()).toMatchObject({
      auditLogs: states.slice(0, -1).map((afterState, index) => ({
        action: 'custom_provider_policy.update',
        targetId: 'custom_provider_policy',
        actorId: actor.id,
        actorName: username,
        beforeState: states[index + 1]!,
        afterState,
      })),
    });
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await service?.close();
    await providers?.close();
    await pool.end();
    await db.close();
  }
});

it('requires and safely repeats a schema upgrade for a historical policy', async () => {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  try {
    await pool.query(accountClosureSchemaSQL([]));
    await pool.query(customProviderSchemaSQL);
    await checkCustomProviderSchema(pool);
    await pool.query('ALTER TABLE mio_custom_provider_policy DROP COLUMN allow_loopback');
    await pool.query(`INSERT INTO mio_custom_provider_policy(id,enabled,revision,updated_by,updated_at)
       VALUES (1,true,7,'existing-admin','2026-01-02T03:04:05Z')`);
    await pool.query(`INSERT INTO mio_custom_provider_active_defaults(owner_id,usage,provider_kind,provider_id)
       VALUES ('existing-owner','chat','custom','390bdbee-27de-442e-8d04-04540ebf417c')`);
    const readActiveDefaults = () =>
      pool.query('SELECT * FROM mio_custom_provider_active_defaults');
    const readTrigger = () =>
      pool.query(`SELECT oid FROM pg_trigger
      WHERE tgrelid='mio_custom_provider_active_defaults'::regclass
        AND tgname='mio_closed_account_write'`);
    const { rows: beforeDefaults } = await readActiveDefaults();
    const { rows: beforeTrigger } = await readTrigger();
    expect(beforeDefaults).toHaveLength(1);
    expect(beforeTrigger).toHaveLength(1);
    await expect(checkCustomProviderSchema(pool)).rejects.toThrow(
      'CUSTOM_PROVIDER_SCHEMA: run custom-providers:migrate --apply',
    );

    await pool.query(customProviderSchemaSQL);
    await checkCustomProviderSchema(pool);
    expect(await readCustomProviderPolicy(pool)).toEqual({
      enabled: true,
      allowLoopback: false,
      revision: 7,
      updatedBy: 'existing-admin',
      updatedAt: '2026-01-02T03:04:05.000Z',
    });
    await expect(
      pool.query('UPDATE mio_custom_provider_policy SET allow_loopback=NULL WHERE id=1'),
    ).rejects.toMatchObject({ code: '23502' });
    const saved = await writeCustomProviderPolicy(pool, {
      enabled: true,
      allowLoopback: true,
      expectedRevision: 7,
      updatedBy: username,
    });
    expect(saved).toMatchObject({ allowLoopback: true, revision: 8 });

    await pool.query(customProviderSchemaSQL);
    await checkCustomProviderSchema(pool);
    expect(await readCustomProviderPolicy(pool)).toEqual(saved);
    expect((await readActiveDefaults()).rows).toEqual(beforeDefaults);
    expect((await readTrigger()).rows).toEqual(beforeTrigger);
  } finally {
    await pool.end();
    await db.close();
  }
});
