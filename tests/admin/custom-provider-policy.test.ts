import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { createAdminHandler } from '../../src/admin/http.ts';
import { adminSchemaSQL } from '../../src/admin/schema.ts';
import { createAdminService } from '../../src/admin/service.ts';
import { createAdminStore } from '../../src/admin/store.ts';
import { hashAdminPassword } from '../../src/auth/admin-password.ts';
import {
  readCustomProviderPolicy,
  writeCustomProviderPolicy,
} from '../../src/custom-providers/storage/policy.ts';
import { customProviderSchemaSQL } from '../../src/custom-providers/storage/schema.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';

const origin = 'https://console.example.com';
const username = 'custom-policy-admin';
const password = 'custom-policy-test-password';
const defaults = { enabled: false, revision: 0, updatedBy: null, updatedAt: null };

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
}

it('requires an admin and same-origin write, atomically updates the switch and lists its audit', async () => {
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

    const update = async (expectedRevision: number, enabled: boolean) => {
      const body = { expectedRevision, enabled };
      const responses = await Promise.all([patch(body), patch(body)]);
      const saved = responses.find((response) => response.ok);
      expect(saved?.status).toBe(200);
      await expectError(
        responses.find((response) => response !== saved)!,
        409,
        'SETTINGS_CONFLICT',
      );
      expect(await saved!.json()).toEqual({
        enabled,
        revision: expectedRevision + 1,
        updatedAt: expect.any(String),
        updatedBy: username,
      });
    };
    await update(0, true);
    await update(1, false);

    await pool.query(`ALTER TABLE mio_admin_audit_logs ADD CONSTRAINT custom_policy_audit_fixture
      CHECK (action <> 'custom_provider_policy.update') NOT VALID`);
    await expectError(
      await patch({ expectedRevision: 2, enabled: true }),
      503,
      'ADMIN_UNAVAILABLE',
    );
    expect(await (await read()).json()).toMatchObject({ enabled: false, revision: 2 });
    expect(await readCustomProviderPolicy(pool)).toMatchObject({ enabled: false, revision: 2 });

    const revisions = await fetch(`${base}/revisions?rawModelId=custom_provider_policy`, {
      headers: { Cookie: cookie },
    });
    expect(revisions.status).toBe(200);
    expect(await revisions.json()).toMatchObject({
      auditLogs: [
        {
          action: 'custom_provider_policy.update',
          targetId: 'custom_provider_policy',
          actorId: actor.id,
          actorName: username,
          beforeState: { enabled: true, revision: 1 },
          afterState: { enabled: false, revision: 2 },
        },
        {
          action: 'custom_provider_policy.update',
          targetId: 'custom_provider_policy',
          actorId: actor.id,
          actorName: username,
          beforeState: { enabled: false, revision: 0 },
          afterState: { enabled: true, revision: 1 },
        },
      ],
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
