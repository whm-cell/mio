import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { readAdminConfig } from '../../src/admin/config.ts';
import { createAdminHandler } from '../../src/admin/http.ts';
import { adminSchemaSQL } from '../../src/admin/schema.ts';
import { createAdminService } from '../../src/admin/service.ts';
import { createAdminStore } from '../../src/admin/store.ts';
import { hashAdminPassword } from '../../src/auth/admin-password.ts';
import { readAuthConfig } from '../../src/auth/config.ts';
import { createAuthHandler } from '../../src/auth/http.ts';
import { createAuthentication } from '../../src/auth/service.ts';
import { readProviderConfig } from '../../src/providers/config.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { authDatabase } from '../support/auth-database.ts';

const server = createServer();
const adminOrigin = 'https://admin.example.test';
const users = '/api/v1/admin/users';
const password = 'ordinary-user-password';
const cookie = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((part) => part.split(';')[0])
    .join('; ');
let origin: string;
let adminCookie: string;
let secondAdminCookie: string;
let authDb: Awaited<ReturnType<typeof authDatabase>>;
let adminDb: Awaited<ReturnType<typeof authDatabase>>;
let authPool: Pool;
let adminPool: Pool;
let auth: Awaited<ReturnType<typeof createAuthentication>>;
let providers: ReturnType<typeof createProviderService>;
let admin: ReturnType<typeof createAdminService>;

function request(path: string, method = 'GET', body?: unknown, session = adminCookie) {
  return fetch(origin + path, {
    method,
    headers: {
      origin: path.startsWith('/api/v1/admin') ? adminOrigin : origin,
      ...(session ? { cookie: session } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function ok(path: string, method = 'GET', body?: unknown) {
  const response = await request(path, method, body);
  const result: unknown = await response.json();
  expect(response.status, JSON.stringify(result)).toBe(200);
  return result;
}

async function error(call: Promise<Response>, status: number, code: string) {
  const response = await call;
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
  return response;
}

async function signUp() {
  const email = `${randomUUID()}@example.test`;
  const result = await request(
    '/api/auth/sign-up/email',
    'POST',
    { name: '小米', email, password },
    '',
  );
  expect(result.status).toBe(200);
  const session = cookie(result);
  const me = await request('/api/v1/me', 'GET', undefined, session);
  expect(me.status).toBe(200);
  const { userId } = (await me.json()) as { userId: string };
  return { email, session, userId, path: `${users}/${userId}` };
}

async function auditLogs(userId: string) {
  const result = (await ok(`/api/v1/admin/revisions?rawModelId=${userId}`)) as {
    auditLogs: unknown[];
  };
  return result.auditLogs;
}

beforeAll(async () => {
  // Independent search paths make a cross-domain query on the wrong pool fail.
  authDb = await authDatabase();
  adminDb = await authDatabase();
  authPool = new Pool({ connectionString: authDb.observerURL });
  adminPool = new Pool({ connectionString: adminDb.observerURL });
  await adminPool.query(providerSchemaSQL);
  await adminPool.query(adminSchemaSQL);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  origin = `http://127.0.0.1:${address.port}`;
  const env = {
    MIO_AUTH_BASE_URL: origin,
    MIO_AUTH_SECRET: randomBytes(32).toString('hex'),
    MIO_AUTH_DATABASE_URL: authDb.url,
    MIO_PROVIDERS_DATABASE_URL: adminDb.url,
    MIO_PROVIDERS_MASTER_KEY: randomBytes(32).toString('base64'),
    MIO_PROVIDERS_MASTER_KEY_ID: 'users-test',
    MIO_ADMIN_ENABLED: 'true',
    MIO_ADMIN_ALLOWED_ORIGINS: JSON.stringify([adminOrigin]),
  };
  const migrated = spawnSync(process.execPath, ['scripts/service/migrate-auth.ts', '--apply'], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  expect(migrated.status, migrated.stderr).toBe(0);
  const authConfig = readAuthConfig(env)!;
  const providerConfig = readProviderConfig(env)!;
  const adminConfig = readAdminConfig(env, authConfig.origins)!;
  auth = await createAuthentication(authConfig, undefined, undefined, () => ({
    emailPasswordEnabled: true,
    smsMode: 'bypass',
    smsBypassCode: '123456',
  }));
  providers = createProviderService(await createProviderStore(providerConfig), providerConfig);
  const store = await createAdminStore(adminConfig);
  admin = createAdminService(store, providers, providerConfig);
  const credentials = { username: 'users_admin', password: 'admin-users-test-password' };
  await store.bootstrapSuperAdmin(
    credentials.username,
    await hashAdminPassword(credentials.password),
  );
  const authHttp = createAuthHandler(authConfig, auth);
  const adminHttp = createAdminHandler(
    admin,
    adminConfig.allowedOrigins,
    undefined,
    undefined,
    auth,
  );
  server.on('request', (req, res) => {
    if (req.url?.startsWith('/api/v1/admin')) void adminHttp(req, res);
    else void authHttp(req, res);
  });
  const login = await request('/api/v1/admin/auth/login', 'POST', credentials, '');
  expect(login.status).toBe(200);
  adminCookie = cookie(login);
  const other = { username: 'second_admin', password: 'second-admin-test-password' };
  await store.bootstrapSuperAdmin(other.username, await hashAdminPassword(other.password));
  const otherLogin = await request('/api/v1/admin/auth/login', 'POST', other, '');
  expect(otherLogin.status).toBe(200);
  secondAdminCookie = cookie(otherLogin);
}, 30_000);

beforeEach(async () => {
  await authPool.query('TRUNCATE "user", "rateLimit", "mioNewUserTrialClaim" CASCADE');
  await adminPool.query('TRUNCATE mio_admin_audit_logs');
});

afterAll(async () => {
  server.closeAllConnections();
  server.close();
  await admin?.close();
  await providers?.close();
  await auth?.close();
  await authPool?.end();
  await adminPool?.end();
  await adminDb?.close();
  await authDb?.close();
});

it('authenticates before parsing paths, queries or bodies and enforces admin Origin and JSON', async () => {
  const { session, path } = await signUp();
  const anonymous = await error(
    request(users + '?unknown=1', 'GET', undefined, ''),
    401,
    'ADMIN_UNAUTHORIZED',
  );
  expect(anonymous.headers.get('access-control-allow-origin')).toBe(adminOrigin);
  expect(anonymous.headers.get('access-control-allow-credentials')).toBe('true');
  await error(request(users + '/bad.id', 'GET', undefined, session), 401, 'ADMIN_UNAUTHORIZED');
  await error(request(path, 'PATCH', { other: 1 }, session), 401, 'ADMIN_UNAUTHORIZED');
  await error(request(path + '/disable?q=x', 'POST', {}, ''), 401, 'ADMIN_UNAUTHORIZED');
  await error(request(path + '/enable', 'POST', {}, ''), 401, 'ADMIN_UNAUTHORIZED');
  const options = await request(path, 'OPTIONS', undefined, '');
  expect(options.status).toBe(204);
  expect(options.headers.get('access-control-allow-methods')).toBe('GET, PATCH, OPTIONS');
  expect(options.headers.get('access-control-allow-origin')).toBe(adminOrigin);
  for (const [source, code] of [
    ['', 'ORIGIN_REQUIRED'],
    [adminOrigin + '.evil', 'ORIGIN_DENIED'],
  ] as const) {
    await error(
      fetch(origin + path + '/disable', {
        method: 'POST',
        body: '{}',
        headers: {
          cookie: adminCookie,
          'content-type': 'application/json',
          ...(source ? { origin: source } : {}),
        },
      }),
      403,
      code,
    );
  }
  await error(
    fetch(origin + path + '/enable', {
      method: 'POST',
      body: '{}',
      headers: { cookie: adminCookie, origin: adminOrigin },
    }),
    415,
    'JSON_REQUIRED',
  );
  await error(
    fetch(origin + path, {
      method: 'PATCH',
      body: '{',
      headers: { cookie: adminCookie, origin: adminOrigin, 'content-type': 'application/json' },
    }),
    400,
    'BODY_INVALID',
  );
  await error(request(users, 'POST', {}), 405, 'METHOD_NOT_ALLOWED');
  await error(request(path + '/disable'), 405, 'METHOD_NOT_ALLOWED');
  for (const id of ['bad.id', 'x'.repeat(129), 'bad%2Fid', 'user/status'])
    await error(request(`${users}/${id}`), 404, 'NOT_FOUND');
  expect(await ok(path)).toMatchObject({ user: { status: 'active' } });
});

it('rejects invalid queries, bodies and names, and distinguishes absent users', async () => {
  const path = users + '/no_such-id';
  for (const query of [
    'x=1',
    'q=',
    'q=%20',
    `q=${'a'.repeat(101)}`,
    'status=pending',
    'q=a&q=b',
    'page=1&page=1',
    'pageSize=2&pageSize=2',
    'status=active&status=active',
    'page=0',
    'page=1e2',
    'page=1000001',
    'pageSize=101',
    'pageSize=1.1',
    'pageSize=-1',
  ])
    await error(request(`${users}?${query}`), 400, 'QUERY_INVALID');
  await error(request(path + '?q=1'), 400, 'QUERY_INVALID');
  await error(request(path + '?q=1', 'PATCH', { name: 'ok' }), 400, 'QUERY_INVALID');
  for (const body of [
    {},
    { name: 1 },
    { name: '   ' },
    { name: 'x\n' },
    { name: '\u007f' },
    { name: '😀'.repeat(51) },
    { name: 'x', extra: true },
    { name: 'x', avatarAssetId: null },
    { avatarAssetId: null },
  ])
    await error(request(path, 'PATCH', body), 400, 'ADMIN_INPUT_INVALID');
  await error(request(path), 404, 'USER_NOT_FOUND');
  await error(request(path, 'PATCH', { name: 'ok' }), 404, 'USER_NOT_FOUND');
  for (const action of ['enable', 'disable']) {
    const url = `${path}/${action}`;
    await error(request(url + '?page=1', 'POST', {}), 400, 'QUERY_INVALID');
    for (const body of [null, []]) await error(request(url, 'POST', body), 400, 'BODY_INVALID');
    for (const body of [{ name: 'x' }, { disabled: true }])
      await error(request(url, 'POST', body), 400, 'ADMIN_INPUT_INVALID');
    await error(request(url, 'POST', {}), 404, 'USER_NOT_FOUND');
  }
});

it('pages by createdAt then id and searches only visible fields with literal LIKE metacharacters', async () => {
  await authPool.query(`
    INSERT INTO "user"(id,name,"displayId","phoneNumber",email,"emailVerified",disabled,"disabledAt","deletedAt","createdAt","updatedAt")
    VALUES
      ('BA-x_3', 'Ops_50%\\A', 'miioo_900003', '+8613800138099', 'Real@Example.test', true, false, null, null, now(), now()),
      ('BA-x_2', 'OpsX50AA', null, null, 'secret-slot@AUTH.MIO.INVALID', false, true, now(), null, now(), now()),
      ('BA-x_4', '注销', null, null, 'deleted-fixture@auth.mio.invalid', false, true, now(), now(), now()-interval '1 day', now()),
      ('BA-x_1', '无密码', null, null, 'no-login@example.test', false, false, null, null, now(), now());
    INSERT INTO "account"(id,"userId","providerId","accountId","wechatNickname","createdAt","updatedAt")
    VALUES
      ('acct1','BA-x_3','onelink','one',null,now(),now()),
      ('acct2','BA-x_3','wechat','wx','微信昵称',now(),now()),
      ('acct3','BA-x_3','credential','mail',null,now(),now()),
      ('acct4','BA-x_2','credential','placeholder',null,now(),now()),
      ('acct5','BA-x_3','other','ignored',null,now(),now())`);
  const active = {
    userId: 'BA-x_3',
    name: 'Ops_50%\\A',
    displayId: 'miioo_900003',
    phoneNumber: '+8613800138099',
    email: 'Real@Example.test',
    loginMethods: ['phone', 'email', 'wechat', 'onelink'],
    status: 'active',
    createdAt: expect.any(String),
  };
  const legacy = {
    userId: 'BA-x_2',
    name: 'OpsX50AA',
    displayId: null,
    phoneNumber: null,
    email: null,
    loginMethods: [],
    status: 'disabled',
    createdAt: expect.any(String),
  };
  const noPassword = {
    ...legacy,
    userId: 'BA-x_1',
    name: '无密码',
    email: 'no-login@example.test',
    status: 'active',
  };
  const deleted = { ...legacy, userId: 'BA-x_4', name: '注销', status: 'deleted' };
  expect(await ok(users)).toEqual({
    items: [active, legacy, noPassword, deleted],
    total: 4,
    page: 1,
    pageSize: 20,
    hasMore: false,
  });
  expect(await ok(users + '?pageSize=2')).toEqual({
    items: [active, legacy],
    total: 4,
    page: 1,
    pageSize: 2,
    hasMore: true,
  });
  expect(await ok(users + '?page=2&pageSize=2')).toEqual({
    items: [noPassword, deleted],
    total: 4,
    page: 2,
    pageSize: 2,
    hasMore: false,
  });
  expect(await ok(users + '?page=1000000&pageSize=100')).toEqual({
    items: [],
    total: 4,
    page: 1_000_000,
    pageSize: 100,
    hasMore: false,
  });
  for (const q of ['  opS_  ', '%', '\\', '50%\\a', '138099', 'MiiOO_900', 'REAL@ex']) {
    expect(await ok(`${users}?q=${encodeURIComponent(q)}`)).toEqual({
      items: [active],
      total: 1,
      page: 1,
      pageSize: 20,
      hasMore: false,
    });
  }
  for (const q of ['@auth.mio.invalid', 'secret-slot', 'BA-x_3', '微信昵称']) {
    expect(await ok(`${users}?q=${encodeURIComponent(q)}`)).toMatchObject({ items: [], total: 0 });
  }
  expect(await ok(users + '?q=ops&status=disabled')).toMatchObject({ items: [legacy], total: 1 });
  expect(await ok(users + '?status=active')).toMatchObject({
    items: [active, noPassword],
    total: 2,
  });
  expect(await ok(users + '?status=deleted')).toMatchObject({ items: [deleted], total: 1 });
  expect(await ok(users + '/BA-x_2')).toEqual({
    user: {
      ...legacy,
      phoneNumberVerified: false,
      trial: { status: 'ineligible', isNewUser: false, reminderDismissed: false, claim: null },
      wechatNickname: null,
      disabledAt: expect.any(String),
      deletedAt: null,
      updatedAt: expect.any(String),
      activeSessionCount: 0,
      lastSessionAt: null,
    },
  });
  expect(await ok(users + '/BA-x_3')).toMatchObject({
    user: { ...active, wechatNickname: '微信昵称' },
  });
});

it('returns only live session statistics and revokes every session, even expired rows', async () => {
  const { path, userId, session, email } = await signUp();
  const signIn = () => request('/api/auth/sign-in/email', 'POST', { email, password }, '');
  const second = await signIn();
  expect(second.status).toBe(200);
  const live = await authPool.query<{ updatedAt: Date }>(
    `UPDATE "session" SET "updatedAt"=now()-interval '1 hour' WHERE "userId"=$1 RETURNING "updatedAt"`,
    [userId],
  );
  expect(live.rowCount).toBe(2);
  await authPool.query(
    `INSERT INTO "session"(id,"userId",token,"expiresAt","createdAt","updatedAt")
    VALUES('expired',$1,'expired-private-token',now()-interval '1 minute',now()-interval '1 day',now()),
          ('older',$1,'older-private-token',now()+interval '1 hour',now()-interval '1 day',now()-interval '3 hours')`,
    [userId],
  );
  const item = {
    userId,
    name: '小米',
    email,
    displayId: expect.stringMatching(/^miioo_\d{6}$/),
    phoneNumber: null,
    loginMethods: ['email'],
    status: 'active',
    createdAt: expect.any(String),
  };
  expect(await ok(path)).toEqual({
    user: {
      ...item,
      phoneNumberVerified: false,
      trial: { status: 'eligible', isNewUser: true, reminderDismissed: false, claim: null },
      wechatNickname: null,
      updatedAt: expect.any(String),
      disabledAt: null,
      deletedAt: null,
      activeSessionCount: 3,
      lastSessionAt: live.rows[0]!.updatedAt.toISOString(),
    },
  });
  const disabled = { ...item, status: 'disabled' };
  expect(await ok(path + '/disable', 'POST', {})).toEqual({ user: disabled, revokedSessions: 4 });
  expect(
    (await authPool.query('SELECT id FROM "session" WHERE "userId"=$1', [userId])).rowCount,
  ).toBe(0);
  const detail = await ok(path);
  expect(detail).toMatchObject({
    user: {
      ...disabled,
      disabledAt: expect.any(String),
      activeSessionCount: 0,
      lastSessionAt: null,
    },
  });
  for (const stale of [session, cookie(second)]) {
    expect((await request('/api/v1/me', 'GET', undefined, stale)).status).toBe(401);
    expect(
      await (await request('/api/auth/get-session', 'GET', undefined, stale)).json(),
    ).toBeNull();
  }
  const blocked = await signIn();
  expect(blocked.status).toBe(403);
  expect(await blocked.json()).toMatchObject({ code: 'ACCOUNT_DISABLED' });
  expect(blocked.headers.getSetCookie()).toEqual([]);
  expect(await ok(path + '/disable', 'POST', {})).toEqual({ user: disabled, revokedSessions: 0 });
  expect(await ok(path)).toEqual(detail);
  expect(await ok(path + '/enable', 'POST', {})).toEqual({ user: item, revokedSessions: 0 });
  const enabledDetail = await ok(path);
  expect(enabledDetail).toMatchObject({ user: { disabledAt: null, activeSessionCount: 0 } });
  expect(await ok(path + '/enable', 'POST', {})).toEqual({ user: item, revokedSessions: 0 });
  expect(await ok(path)).toEqual(enabledDetail);
  expect((await request('/api/v1/me', 'GET', undefined, session)).status).toBe(401);
  const restored = await signIn();
  expect(restored.status).toBe(200);
  expect((await request('/api/v1/me', 'GET', undefined, cookie(restored))).status).toBe(200);
  expect(await auditLogs(userId)).toEqual([
    expect.objectContaining({
      actorName: 'users_admin',
      targetId: userId,
      action: 'user.enable',
      summary: 'Enabled user',
      beforeState: { status: 'disabled' },
      afterState: { status: 'active' },
    }),
    expect.objectContaining({
      actorName: 'users_admin',
      targetId: userId,
      action: 'user.disable',
      summary: 'Disabled user',
      beforeState: { status: 'active' },
      afterState: { status: 'disabled', revokedSessions: 4 },
    }),
  ]);
});

it('renames active and disabled users, trims Unicode and audits each effective change once', async () => {
  const { userId, path, email } = await signUp();
  const name = '🐈'.repeat(50);
  const item = {
    userId,
    name,
    email,
    displayId: expect.any(String),
    phoneNumber: null,
    loginMethods: ['email'],
    status: 'active',
    createdAt: expect.any(String),
  };
  const rename = () => ok(path, 'PATCH', { name: `  ${name}  ` });
  expect(await Promise.all([rename(), rename()])).toEqual([{ user: item }, { user: item }]);
  const saved = await ok(path);
  expect(await rename()).toEqual({ user: item });
  expect(await ok(path)).toEqual(saved);
  await ok(path + '/disable', 'POST', {});
  await signUp();
  expect(await ok(path, 'PATCH', { name: '  小米  ' })).toEqual({
    user: { ...item, name: '小米', status: 'disabled' },
  });
  expect(await ok(path)).toMatchObject({ user: { name: '小米', status: 'disabled' } });
  const logs = await auditLogs(userId);
  expect(logs).toEqual([
    expect.objectContaining({
      action: 'user.rename',
      targetId: userId,
      summary: 'Renamed user',
      beforeState: { name },
      afterState: { name: '小米' },
    }),
    expect.objectContaining({ action: 'user.disable' }),
    expect.objectContaining({
      action: 'user.rename',
      actorName: 'users_admin',
      targetId: userId,
      beforeState: { name: '小米' },
      afterState: { name },
    }),
  ]);
});

it('audits cleanup of residual sessions on a previously disabled user', async () => {
  const { path, userId } = await signUp();
  await authPool.query('UPDATE "user" SET disabled=true, "disabledAt"=now() WHERE id=$1', [userId]);
  expect(await ok(path + '/disable', 'POST', {})).toMatchObject({
    user: { status: 'disabled' },
    revokedSessions: 1,
  });
  expect(await auditLogs(userId)).toEqual([
    expect.objectContaining({
      action: 'user.disable',
      beforeState: { status: 'disabled' },
      afterState: { status: 'disabled', revokedSessions: 1 },
    }),
  ]);
});

it('keeps deleted identities readable but rejects every mutation even on a no-op', async () => {
  const userId = 'deleted_fixture';
  const path = `${users}/${userId}`;
  await authPool.query(
    `INSERT INTO "user"(id,name,email,"emailVerified",disabled,"disabledAt","deletedAt","createdAt","updatedAt")
    VALUES($1,'已注销','gone@auth.mio.invalid',false,true,now(),now(),now(),now())`,
    [userId],
  );
  const before = await ok(path);
  expect(before).toMatchObject({
    user: { status: 'deleted', email: null, deletedAt: expect.any(String) },
  });
  await error(request(path, 'PATCH', { name: '已注销' }), 409, 'ACCOUNT_DELETED');
  for (const action of ['disable', 'enable'])
    await error(request(`${path}/${action}`, 'POST', {}), 409, 'ACCOUNT_DELETED');
  await error(request(path + '/trial-flag', 'PATCH', { isNewUser: false }), 409, 'ACCOUNT_DELETED');
  await error(
    request(path + '/trial-claim', 'POST', { phoneNumber: '13800138111' }),
    409,
    'ACCOUNT_DELETED',
  );
  expect(await ok(path)).toEqual(before);
  expect(await auditLogs(userId)).toEqual([]);
});

it('rolls back both name and session changes when the separate audit insert times out', async () => {
  const first = await signUp();
  const second = await signUp();
  const before = await Promise.all([ok(first.path), ok(second.path)]);
  const blocker = await adminPool.connect();
  try {
    await blocker.query('BEGIN');
    // Block INSERT only on this fixture's audit table. Admin session reads still succeed.
    await blocker.query('LOCK TABLE mio_admin_audit_logs IN SHARE MODE');
    await Promise.all([
      error(request(first.path, 'PATCH', { name: '不能提交' }), 503, 'ADMIN_UNAVAILABLE'),
      error(request(second.path + '/disable', 'POST', {}), 503, 'ADMIN_UNAVAILABLE'),
    ]);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  expect(await Promise.all([ok(first.path), ok(second.path)])).toEqual(before);
  expect((await request('/api/v1/me', 'GET', undefined, second.session)).status).toBe(200);
  expect(await auditLogs(first.userId)).toEqual([]);
  expect(await auditLogs(second.userId)).toEqual([]);
});

async function verifyPhone(session: string, phoneNumber: string, kind: 'binding' | 'rebind') {
  const root = '/api/auth/phone-' + kind;
  const sent = await request(root + '/send-otp', 'POST', { phoneNumber }, session);
  expect(sent.status, await sent.text()).toBe(200);
  const confirmed = await request(
    root + '/confirm',
    'POST',
    { phoneNumber, code: '123456' },
    session,
  );
  expect(confirmed.status, await confirmed.text()).toBe(200);
}

it('requires admin cookies, exact Origin, JSON, the correct method and a single typed trial field', async () => {
  const { session, path } = await signUp();
  const phoneNumber = '13800138101';
  for (const [action, method, body, invalid] of [
    [
      'trial-flag',
      'PATCH',
      { isNewUser: true },
      [{ isNewUser: 1 }, { isNewUser: 'false' }, { isNewUser: null }],
    ],
    [
      'trial-claim',
      'POST',
      { phoneNumber },
      [{ phoneNumber: 13800138101 }, { phoneNumber: '123' }, { phoneNumber: '12800138101' }],
    ],
  ] as const) {
    const url = path + '/' + action;
    await error(request(url, method, body, session), 401, 'ADMIN_UNAUTHORIZED');
    await error(request(url, method, body, ''), 401, 'ADMIN_UNAUTHORIZED');
    await error(
      request(url, method === 'PATCH' ? 'POST' : 'PATCH', body),
      405,
      'METHOD_NOT_ALLOWED',
    );
    await error(request(url + '?userId=other', method, body), 400, 'QUERY_INVALID');
    await error(request(url, method), 415, 'JSON_REQUIRED');
    await error(
      fetch(origin + url, {
        method,
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      403,
      'ORIGIN_REQUIRED',
    );
    await error(
      fetch(origin + url, {
        method,
        headers: {
          cookie: adminCookie,
          'content-type': 'application/json',
          origin: adminOrigin + '.evil',
        },
        body: JSON.stringify(body),
      }),
      403,
      'ORIGIN_DENIED',
    );
    for (const input of [{}, { ...body, userId: 'other' }, ...invalid])
      await error(request(url, method, input), 400, 'ADMIN_INPUT_INVALID');
    await error(request(users + '/missing/' + action, method, body), 404, 'USER_NOT_FOUND');
  }
  await ok(path + '/disable', 'POST', {});
  await error(request(path + '/trial-flag', 'PATCH', { isNewUser: true }), 409, 'ACCOUNT_DISABLED');
  await error(request(path + '/trial-claim', 'POST', { phoneNumber }), 409, 'ACCOUNT_DISABLED');
  expect(await ok(path)).toMatchObject({ user: { status: 'disabled', trial: { claim: null } } });
});

it('preserves the owner preference across marking, including a dismissal while the flag is off', async () => {
  const { path, userId, session } = await signUp();
  const mark = (isNewUser: boolean) => ok(path + '/trial-flag', 'PATCH', { isNewUser });
  const claim = () => request(path + '/trial-claim', 'POST', { phoneNumber: '13800138101' });
  const dismissed = () => request('/api/v1/me/trial/dismiss-reminder', 'POST', {}, session);
  expect(await mark(true)).toEqual(await ok(path));
  expect(await auditLogs(userId)).toEqual([]);
  await error(claim(), 409, 'TRIAL_PHONE_MISMATCH');
  expect(await mark(false)).toMatchObject({
    user: {
      trial: { status: 'ineligible', isNewUser: false, reminderDismissed: false, claim: null },
    },
  });
  await error(claim(), 409, 'TRIAL_NOT_ELIGIBLE');
  expect(await (await dismissed()).json()).toEqual({ status: 'ineligible' });
  expect(await mark(false)).toEqual(await ok(path));
  const enabled = await mark(true);
  expect(enabled).toEqual(await ok(path));
  expect(enabled).toMatchObject({
    user: {
      phoneNumberVerified: false,
      trial: { status: 'eligible', isNewUser: true, reminderDismissed: true, claim: null },
    },
  });
  expect(await (await request('/api/v1/me/trial', 'GET', undefined, session)).json()).toEqual({
    status: 'dismissed',
  });
  expect(await auditLogs(userId)).toEqual([
    expect.objectContaining({
      action: 'user.trial.set_flag',
      beforeState: { isNewUser: false },
      afterState: { isNewUser: true },
    }),
    expect.objectContaining({
      action: 'user.trial.set_flag',
      beforeState: { isNewUser: true },
      afterState: { isNewUser: false },
    }),
  ]);
});

it('locks a single first claim across two admins, retains the verified number through rebinds and audits only its suffix', async () => {
  const { path, userId, session } = await signUp();
  const first = '13800138102',
    current = '13800138103',
    later = '13800138104';
  const claim = (phoneNumber: string, who = adminCookie) =>
    request(path + '/trial-claim', 'POST', { phoneNumber }, who);
  expect((await request('/api/v1/me/trial/dismiss-reminder', 'POST', {}, session)).status).toBe(
    200,
  );
  await ok(path + '/trial-flag', 'PATCH', { isNewUser: false });
  await ok(path + '/trial-flag', 'PATCH', { isNewUser: true });
  await verifyPhone(session, first, 'binding');
  expect(await ok(path)).toMatchObject({
    user: { phoneNumber: '+86' + first, phoneNumberVerified: true },
  });
  await verifyPhone(session, current, 'rebind');
  await error(claim(first), 409, 'TRIAL_PHONE_MISMATCH');
  expect(await ok(path)).toMatchObject({
    user: { phoneNumber: '+86' + current, trial: { status: 'eligible', reminderDismissed: true } },
  });

  const blocker = await authPool.connect();
  let attempts: Promise<Response[]>;
  try {
    await blocker.query('BEGIN');
    const { rows } = await blocker.query(
      'SELECT pg_backend_pid() AS pid FROM "user" WHERE id=$1 FOR UPDATE',
      [userId],
    );
    attempts = Promise.all([claim(current), claim(current, secondAdminCookie)]);
    // Both HTTP requests must be inside the user-lock statement before either can claim.
    await expect
      .poll(
        async () =>
          (
            await authPool.query(
              `SELECT 1 FROM pg_locks WHERE relation='"user"'::regclass AND mode='RowShareLock'
               AND granted AND pid <> $1`,
              [rows[0].pid],
            )
          ).rowCount,
      )
      .toBe(2);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  const responses = await attempts;
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  const winner = responses.findIndex((r) => r.status === 200);
  const accepted = await responses[winner]!.json();
  expect(accepted).toEqual(await ok(path));
  const record = accepted.user.trial.claim;
  const admin = (
    await adminPool.query('SELECT id, username FROM mio_admin_accounts WHERE username=$1', [
      winner === 0 ? 'users_admin' : 'second_admin',
    ])
  ).rows[0];
  expect(accepted.user.trial).toEqual({
    status: 'claimed',
    isNewUser: true,
    reminderDismissed: true,
    claim: {
      claimedAt: expect.any(String),
      claimedByAdminId: admin.id,
      claimedByAdminName: admin.username,
      claimedPhoneNumber: '+86' + current,
    },
  });
  expect(new Date(record.claimedAt).toISOString()).toBe(record.claimedAt);
  await verifyPhone(session, later, 'rebind');
  for (const conflict of [responses[1 - winner]!, await claim(current), await claim(later)]) {
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({
      error: {
        code: 'TRIAL_ALREADY_CLAIMED',
        message: expect.any(String),
        requestId: conflict.headers.get('x-request-id'),
      },
      claim: record,
    });
  }
  for (const isNewUser of [false, true])
    await error(
      request(path + '/trial-flag', 'PATCH', { isNewUser }),
      409,
      'TRIAL_ALREADY_CLAIMED',
    );
  expect(await ok(path)).toMatchObject({
    user: { phoneNumber: '+86' + later, trial: accepted.user.trial },
  });
  expect(
    (await authPool.query('SELECT * FROM "mioNewUserTrialClaim" WHERE "userId"=$1', [userId])).rows,
  ).toEqual([{ userId, ...record, claimedAt: new Date(record.claimedAt) }]);
  expect(await (await request('/api/v1/me/trial', 'GET', undefined, session)).json()).toEqual({
    status: 'claimed',
  });
  expect(
    await (await request('/api/v1/me/trial/dismiss-reminder', 'POST', {}, session)).json(),
  ).toEqual({ status: 'claimed' });
  const logs = await auditLogs(userId);
  expect(logs).toHaveLength(3);
  expect(logs[0]).toEqual({
    id: expect.any(String),
    createdAt: expect.any(String),
    summary: 'Registered trial claim',
    actorId: admin.id,
    actorName: admin.username,
    targetId: userId,
    action: 'user.trial.claim',
    beforeState: null,
    afterState: { claimedAt: record.claimedAt, phoneLast4: '8103' },
  });
  expect(JSON.stringify(logs)).not.toContain(current);
});

it('does not report a missing claim store as an unclaimed account', async () => {
  const { path, userId } = await signUp();
  await authPool.query('ALTER TABLE "mioNewUserTrialClaim" RENAME TO unavailable_claim');
  try {
    await error(request(path), 503, 'ADMIN_UNAVAILABLE');
    await error(
      request(path + '/trial-flag', 'PATCH', { isNewUser: false }),
      503,
      'ADMIN_UNAVAILABLE',
    );
  } finally {
    await authPool.query('ALTER TABLE unavailable_claim RENAME TO "mioNewUserTrialClaim"');
  }
  expect(await ok(path)).toMatchObject({ user: { trial: { status: 'eligible' } } });
  expect(await auditLogs(userId)).toEqual([]);
});

it('rejects an unverified matching phone and rolls back both trial writes when auditing fails', async () => {
  const { path, userId, session } = await signUp();
  const phoneNumber = '13800138107';
  const submit = () => request(path + '/trial-claim', 'POST', { phoneNumber });
  await authPool.query(
    'UPDATE "user" SET "phoneNumber"=$2,"phoneNumberVerified"=false WHERE id=$1',
    [userId, '+86' + phoneNumber],
  );
  await error(submit(), 409, 'TRIAL_PHONE_MISMATCH');
  await authPool.query('UPDATE "user" SET "phoneNumberVerified"=true WHERE id=$1', [userId]);
  const before = await ok(path);
  await adminPool.query(
    `ALTER TABLE mio_admin_audit_logs ADD CONSTRAINT refuse_trial CHECK (action NOT LIKE 'user.trial.%')`,
  );
  try {
    await error(
      request(path + '/trial-flag', 'PATCH', { isNewUser: false }),
      503,
      'ADMIN_UNAVAILABLE',
    );
    await error(submit(), 503, 'ADMIN_UNAVAILABLE');
  } finally {
    await adminPool.query('ALTER TABLE mio_admin_audit_logs DROP CONSTRAINT refuse_trial');
  }
  expect(await ok(path)).toEqual(before);
  expect(await auditLogs(userId)).toEqual([]);
  const accepted = await ok(path + '/trial-claim', 'POST', { phoneNumber });
  expect(accepted).toMatchObject({
    user: { trial: { status: 'claimed', reminderDismissed: false } },
  });
  const result = await request('/api/v1/me/trial/dismiss-reminder', 'POST', {}, session);
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ status: 'claimed' });
  expect(await ok(path)).toEqual(accepted);
});
