import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { AdminService } from '../../src/admin/service.ts';
import { createAdminHandler } from '../../src/admin/http.ts';
import { readAuthConfig } from '../../src/auth/config.ts';
import { createAuthHandler } from '../../src/auth/http.ts';
import { createAuthentication } from '../../src/auth/service.ts';
import { trialSchemaSQL } from '../../src/auth/trial-schema.ts';
import { authDatabase } from '../support/auth-database.ts';

let database: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
let auth: Awaited<ReturnType<typeof createAuthentication>>;
const server = createServer();
let origin: string;
const secret = randomBytes(40).toString('hex');
const password = 'trial-eligibility-password';
const adminCookie = 'mio.admin_session=admin-token';
const cookie = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
const call = (
  path: string,
  init: {
    method?: string;
    session?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
) =>
  fetch(`${origin}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers: {
      origin,
      ...(init.session ? { cookie: init.session } : {}),
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });

function migrate(url: string) {
  return spawnSync(process.execPath, ['scripts/service/migrate-auth.ts', '--apply'], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { MIO_AUTH_BASE_URL: origin, MIO_AUTH_DATABASE_URL: url, MIO_AUTH_SECRET: secret },
  });
}

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('address');
  origin = `http://127.0.0.1:${address.port}`;
  database = await authDatabase();
  pool = new Pool({ connectionString: database.url });
  const migrated = migrate(database.url);
  expect(migrated.status, migrated.stderr).toBe(0);
  const config = readAuthConfig({
    MIO_AUTH_BASE_URL: origin,
    MIO_AUTH_DATABASE_URL: database.url,
    MIO_AUTH_SECRET: secret,
  })!;
  auth = await createAuthentication(config);
  const admin = {
    async authenticate(token: string | null) {
      if (token !== 'admin-token') return null;
      return {
        admin: {
          id: 'admin-1',
          username: 'benefit-admin',
          isSuperAdmin: false,
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
        },
        sessionId: 'admin-session',
        tokenDigest: 'digest',
      };
    },
  } as AdminService;
  const userHandler = createAuthHandler(config, auth);
  const adminHandler = createAdminHandler(admin, [origin], undefined, undefined, auth, auth);
  server.on('request', (request, response) => {
    const path = request.url?.split('?')[0] ?? '';
    if (path.startsWith('/api/v1/admin/')) void adminHandler(request, response);
    else void userHandler(request, response);
  });
}, 30_000);

beforeEach(async () => {
  await pool.query('TRUNCATE "account","session","user","verification","rateLimit" CASCADE');
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await auth?.close();
  await pool?.end();
  await database?.close();
});

async function signup(name = '试用用户') {
  const email = `${randomUUID()}@example.test`;
  const response = await call('/api/auth/sign-up/email', {
    body: { name, email, password },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const session = cookie(response);
  const me = (await (await call('/api/v1/me', { session })).json()) as { userId: string };
  return { userId: me.userId, session, email };
}

async function bindPhone(userId: string, national: string) {
  await pool.query(`UPDATE "user" SET "phoneNumber"=$2, "phoneNumberVerified"=true WHERE id=$1`, [
    userId,
    `+86${national}`,
  ]);
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toMatchObject({ error: { code } });
}

it('defaults new accounts to true and does not reset an existing false flag on login', async () => {
  const user = await signup();
  const first = await call('/api/v1/me/trial-eligibility', { session: user.session });
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ isNewUser: true });
  await pool.query(`UPDATE "user" SET "isNewUser"=false WHERE id=$1`, [user.userId]);
  const signedIn = await call('/api/auth/sign-in/email', {
    body: { email: user.email, password },
  });
  expect(signedIn.status).toBe(200);
  const again = await call('/api/v1/me/trial-eligibility', { session: cookie(signedIn) });
  expect(await again.json()).toEqual({ isNewUser: false });
});

it('rejects anonymous, parameterized and unreadable eligibility reads', async () => {
  await expectError(await call('/api/v1/me/trial-eligibility'), 401, 'UNAUTHORIZED');
  const user = await signup();
  await expectError(
    await call(`/api/v1/me/trial-eligibility?userId=${user.userId}`, { session: user.session }),
    400,
    'INVALID_INPUT',
  );
  await pool.query(`ALTER TABLE "user" ALTER COLUMN "isNewUser" DROP NOT NULL`);
  try {
    await pool.query(`UPDATE "user" SET "isNewUser"=NULL WHERE id=$1`, [user.userId]);
    const unreadable = await call('/api/v1/me/trial-eligibility', { session: user.session });
    const text = await unreadable.text();
    expect(unreadable.status).toBe(503);
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'AUTH_UNAVAILABLE' } });
    expect(text).not.toContain('"isNewUser":true');
  } finally {
    await pool.query(trialSchemaSQL);
  }
});

it('lets the user dismiss without creating a claim and keeps the claim on a later dismiss', async () => {
  const user = await signup();
  await bindPhone(user.userId, '13800000001');
  const dismissed = await call('/api/v1/me/trial-reminder/dismiss', {
    session: user.session,
    body: {},
  });
  expect(await dismissed.json()).toEqual({ isNewUser: false });
  expect(
    (await pool.query('SELECT * FROM mio_user_trial_claims WHERE user_id=$1', [user.userId]))
      .rowCount,
  ).toBe(0);
  const repeat = await call('/api/v1/me/trial-reminder/dismiss', {
    session: user.session,
    body: {},
  });
  expect(repeat.status).toBe(200);
  expect(
    (
      await pool.query(
        `SELECT count(*) FROM mio_user_trial_flag_events WHERE user_id=$1 AND actor_kind='user'`,
        [user.userId],
      )
    ).rows[0].count,
  ).toBe('1');
  await expectError(
    await call('/api/v1/me/trial-reminder/dismiss', {
      session: user.session,
      body: { userId: user.userId },
    }),
    400,
    'INVALID_INPUT',
  );
  await expectError(
    await call('/api/v1/me/trial-reminder/dismiss', { body: {} }),
    401,
    'UNAUTHORIZED',
  );
});

it('looks up by verified phone, claims once, and preserves the first record', async () => {
  const user = await signup('核对昵称');
  const other = await signup('另一用户');
  await bindPhone(user.userId, '13800000000');
  await bindPhone(other.userId, '13900000000');
  await expectError(
    await call('/api/v1/admin/new-user-benefits/lookup?phone=13800000000'),
    401,
    'ADMIN_UNAUTHORIZED',
  );
  await expectError(
    await call('/api/v1/admin/new-user-benefits/lookup?phone=13800000000', {
      session: user.session,
    }),
    401,
    'ADMIN_UNAUTHORIZED',
  );
  const missing = await call('/api/v1/admin/new-user-benefits/lookup?phone=13700000000', {
    session: adminCookie,
  });
  await expectError(missing, 404, 'NOT_FOUND');
  await pool.query(`UPDATE "user" SET "phoneNumberVerified"=false WHERE id=$1`, [other.userId]);
  await expectError(
    await call('/api/v1/admin/new-user-benefits/lookup?phone=13900000000', {
      session: adminCookie,
    }),
    409,
    'TRIAL_PHONE_UNBOUND',
  );
  await pool.query(`UPDATE "user" SET "phoneNumberVerified"=true WHERE id=$1`, [other.userId]);
  const found = await call('/api/v1/admin/new-user-benefits/lookup?phone=13800000000', {
    session: adminCookie,
  });
  expect(found.headers.get('cache-control')).toBe('no-store');
  expect(await found.json()).toEqual({
    userId: user.userId,
    nickname: '核对昵称',
    phone: '13800000000',
    isNewUser: true,
    claimedAt: null,
    claimedBy: null,
  });
  const claim = (key: string, userId = user.userId, phone = '13800000000') =>
    call(`/api/v1/admin/new-user-benefits/${userId}/claim`, {
      session: adminCookie,
      body: { expectedPhone: phone },
      headers: { 'idempotency-key': key },
    });
  const [first, second] = await Promise.all([claim('concurrent-key-a'), claim('concurrent-key-b')]);
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  const claimed = (await first.json()) as {
    isNewUser: boolean;
    claimedAt: string;
    claimedBy: { userId: string; nickname: string };
  };
  expect(claimed.isNewUser).toBe(false);
  expect(claimed.claimedBy).toEqual({ userId: 'admin-1', nickname: 'benefit-admin' });
  expect(await second.json()).toMatchObject({
    claimedAt: claimed.claimedAt,
    claimedBy: claimed.claimedBy,
  });
  expect(
    (await pool.query('SELECT * FROM mio_user_trial_claims WHERE user_id=$1', [user.userId]))
      .rowCount,
  ).toBe(1);
  const replay = await claim('concurrent-key-a');
  expect(await replay.json()).toMatchObject({ claimedAt: claimed.claimedAt, isNewUser: false });
  await expectError(
    await claim('concurrent-key-a', other.userId, '13900000000'),
    409,
    'IDEMPOTENCY_CONFLICT',
  );
  await pool.query(`UPDATE "user" SET "phoneNumber"=$2 WHERE id=$1`, [
    user.userId,
    '+8613800000099',
  ]);
  await expectError(
    await claim('phone-changed', user.userId, '13800000000'),
    409,
    'TRIAL_PHONE_MISMATCH',
  );
});

it('rejects a false flag without a claim, and reopening does not rewrite the claim', async () => {
  const user = await signup();
  await bindPhone(user.userId, '13600000000');
  await pool.query(`UPDATE "user" SET "isNewUser"=false WHERE id=$1`, [user.userId]);
  const claim = (key: string) =>
    call(`/api/v1/admin/new-user-benefits/${user.userId}/claim`, {
      session: adminCookie,
      body: { expectedPhone: '13600000000' },
      headers: { 'idempotency-key': key },
    });
  await expectError(await claim('not-claimable-key'), 409, 'TRIAL_NOT_CLAIMABLE');
  expect(
    (await pool.query('SELECT * FROM mio_user_trial_claims WHERE user_id=$1', [user.userId]))
      .rowCount,
  ).toBe(0);
  const opened = await call(`/api/v1/admin/new-user-benefits/${user.userId}`, {
    method: 'PATCH',
    session: adminCookie,
    body: { isNewUser: true },
  });
  expect(await opened.json()).toMatchObject({ isNewUser: true, claimedAt: null, claimedBy: null });
  expect(
    await (await call('/api/v1/me/trial-eligibility', { session: user.session })).json(),
  ).toEqual({
    isNewUser: true,
  });
  const claimed = await claim('first-claim');
  expect(claimed.status).toBe(200);
  const first = (await claimed.json()) as { isNewUser: boolean; claimedAt: string };
  expect(first.isNewUser).toBe(false);
  const reopened = await call(`/api/v1/admin/new-user-benefits/${user.userId}`, {
    method: 'PATCH',
    session: adminCookie,
    body: { isNewUser: true },
  });
  expect(await reopened.json()).toMatchObject({ isNewUser: true, claimedAt: first.claimedAt });
  expect(
    await (await call('/api/v1/me/trial-eligibility', { session: user.session })).json(),
  ).toEqual({
    isNewUser: true,
  });
  const again = await claim('second-claim');
  expect(again.status).toBe(200);
  expect(await again.json()).toMatchObject({ isNewUser: true, claimedAt: first.claimedAt });
  const closed = await call(`/api/v1/admin/new-user-benefits/${user.userId}`, {
    method: 'PATCH',
    session: adminCookie,
    body: { isNewUser: false },
  });
  expect(await closed.json()).toMatchObject({ isNewUser: false, claimedAt: first.claimedAt });
  expect(
    (await pool.query('SELECT count(*) FROM mio_user_trial_claims WHERE user_id=$1', [user.userId]))
      .rows[0].count,
  ).toBe('1');
});

it('backfills empty flags to false and removes trial rows during account cleanup', async () => {
  await pool.query(`ALTER TABLE "user" ALTER COLUMN "isNewUser" DROP NOT NULL`);
  await pool.query(`ALTER TABLE "user" ALTER COLUMN "isNewUser" DROP DEFAULT`);
  try {
    await pool.query(
      `INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt","isNewUser")
       VALUES ('legacy-trial','Legacy','legacy-trial@example.test',false,clock_timestamp(),clock_timestamp(),NULL)`,
    );
    await pool.query(trialSchemaSQL);
    expect(
      (await pool.query(`SELECT "isNewUser" FROM "user" WHERE id='legacy-trial'`)).rows[0]
        .isNewUser,
    ).toBe(false);
    await pool.query(
      `INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt")
       VALUES ('later-trial','Later','later-trial@example.test',false,clock_timestamp(),clock_timestamp())`,
    );
    expect(
      (await pool.query(`SELECT "isNewUser" FROM "user" WHERE id='later-trial'`)).rows[0].isNewUser,
    ).toBe(true);
  } finally {
    await pool.query(trialSchemaSQL);
  }
  const user = await signup();
  await bindPhone(user.userId, '13500000000');
  expect(
    (
      await call(`/api/v1/admin/new-user-benefits/${user.userId}/claim`, {
        session: adminCookie,
        body: { expectedPhone: '13500000000' },
        headers: { 'idempotency-key': 'cleanup-claim' },
      })
    ).status,
  ).toBe(200);
  await pool.query(
    `UPDATE "user" SET disabled=true, "deletedAt"=clock_timestamp(), "disabledAt"=clock_timestamp() WHERE id=$1`,
    [user.userId],
  );
  await auth.cleanupDeletedAccount(user.userId);
  for (const table of [
    'mio_user_trial_claims',
    'mio_user_trial_idempotency',
    'mio_user_trial_flag_events',
  ]) {
    expect(
      (await pool.query(`SELECT 1 FROM ${table} WHERE user_id=$1`, [user.userId])).rowCount,
    ).toBe(0);
  }
});
