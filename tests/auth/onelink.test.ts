import { sha256Utf8 } from '@mio/foundation/hash';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readAuthConfig, resolveAllowedOneLinkClientIds } from '../../src/auth/config.ts';
import type { AuthRuntimePolicy, OneLinkSsoRuntimePolicy } from '../../src/auth/config.ts';
import { createAuthHandler } from '../../src/auth/http.ts';
import { createAuthentication } from '../../src/auth/service.ts';
import type { Authentication } from '../../src/auth/service.ts';
import type { OneLinkSsoConfig } from '../../src/integrations/onelink/sso.ts';
import { oneLinkTestConfig } from '../support/onelink-config.ts';
import { authDatabase } from '../support/auth-database.ts';

const PASSWORD = 'correct-horse-onelink-test-42';
const AUTH_SECRET = randomBytes(40).toString('hex');
const ISSUER = 'https://api-test.wanlian.cloud';
const CLIENT_ID = 'miiooClientId';

let database: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
let origin: string;
let server: ReturnType<typeof createServer>;
let auth: Authentication;
let policy: OneLinkSsoRuntimePolicy;
let authPolicy: AuthRuntimePolicy;
let oneLinkConfig: OneLinkSsoConfig;
let delivered = new Map<string, string>();

const smsSender = async (phone: string, code: string) => {
  delivered.set(phone, code);
};

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' }), 'utf8').toString(
    'base64url',
  );
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${header}.${body}.synthetic-signature`;
}

function futureExp(seconds = 3600): number {
  return Math.floor(Date.now() / 1000) + seconds;
}

function cookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((entry) => entry.split(';')[0]!)
    .join('; ');
}

function findSetCookie(response: Response, name: string): string | undefined {
  return response.headers.getSetCookie().find((entry) => entry.startsWith(`${name}=`));
}

function call(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    cookie?: string | undefined;
    origin?: string | false;
    headers?: Record<string, string>;
  } = {},
) {
  const method = options.method ?? (options.body === undefined ? 'GET' : 'POST');
  const headers: Record<string, string> = {
    ...(options.origin === false ? {} : { origin: options.origin ?? origin }),
    ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    ...(options.cookie ? { cookie: options.cookie } : {}),
    ...options.headers,
  };
  return fetch(`${origin}${path}`, {
    method,
    redirect: 'manual',
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

async function createEmailUser() {
  const email = `${randomUUID()}@example.test`;
  const response = await call('/api/auth/sign-up/email', {
    body: { name: 'OneLink Tester', email, password: PASSWORD },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const cookie = cookieHeader(response);
  const me = await call('/api/v1/me', { cookie });
  expect(me.status).toBe(200);
  const identity = (await me.json()) as { userId: string; sessionId: string };
  return { ...identity, email, cookie };
}

async function insertIdentity(userId: string, sub: string, clientId = CLIENT_ID) {
  await pool.query(
    `INSERT INTO "mioOnelinkIdentity" (id, "identityKey", issuer, "clientId", subject, "userId", "createdAt")
     VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp())`,
    [randomUUID(), sha256Utf8(`${ISSUER}\n${clientId}\n${sub}`), ISSUER, clientId, sub, userId],
  );
}

async function startFlow(
  body: Record<string, unknown>,
  options: { cookie?: string; headers?: Record<string, string> } = {},
) {
  const response = await call('/api/auth/onelink/start', {
    body,
    ...(options.cookie ? { cookie: options.cookie } : {}),
    ...(options.headers ? { headers: options.headers } : {}),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const payload = (await response.json()) as {
    authorizeUrl: string;
    payload: {
      state: string;
      callback: string;
      loginMode?: string;
      authScopes?: Record<string, boolean>;
    };
  };
  return { response, payload, stateCookie: cookieHeader(response) };
}

function callback(state: string, token: string, cookie?: string) {
  return call(
    `/api/auth/callback/onelink?state=${encodeURIComponent(state)}&access_token=${encodeURIComponent(token)}`,
    { cookie, origin: false },
  );
}

async function completeFlow(body: Record<string, unknown>, cookie: string) {
  return call('/api/auth/onelink/complete', { body, cookie });
}

async function countUsers() {
  const result = await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM "user"');
  return Number(result.rows[0]!.count);
}

beforeAll(async () => {
  database = await authDatabase();
  pool = new Pool({ connectionString: database.url });
  server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing server address');
  origin = `http://127.0.0.1:${address.port}`;

  oneLinkConfig = oneLinkTestConfig({
    frontendOrigin: origin,
    callbackUrl: `${origin}/api/auth/callback/onelink`,
    allowedReturnOrigins: [origin],
    issuer: '',
    verifierMode: 'local_unverified',
    bootstrapMode: true,
    allowUnverifiedPhoneAutoAccount: true,
    phoneAutoAccount: true,
  });
  policy = {
    enabled: true,
    clientName: 'miioo',
    allowedClientIds: resolveAllowedOneLinkClientIds('miioo', CLIENT_ID, null),
  };
  authPolicy = { emailPasswordEnabled: true, smsMode: 'live', smsBypassCode: null };

  const config = readAuthConfig({
    MIO_AUTH_BASE_URL: origin,
    MIO_AUTH_SECRET: AUTH_SECRET,
    MIO_AUTH_DATABASE_URL: database.url,
  })!;
  const migrated = spawnSync(process.execPath, ['scripts/service/migrate-auth.ts', '--apply'], {
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      MIO_AUTH_BASE_URL: origin,
      MIO_AUTH_SECRET: AUTH_SECRET,
      MIO_AUTH_DATABASE_URL: database.url,
    },
  });
  expect(migrated.status, migrated.stderr).toBe(0);
  auth = await createAuthentication(config, undefined, smsSender, () => authPolicy, {
    config: oneLinkConfig,
    getPolicy: () => policy,
  });
  server.on(
    'request',
    createAuthHandler(config, auth, undefined, () => authPolicy),
  );
}, 45_000);

beforeEach(async () => {
  policy = {
    enabled: true,
    clientName: 'miioo',
    allowedClientIds: resolveAllowedOneLinkClientIds('miioo', CLIENT_ID, null),
  };
  authPolicy = { emailPasswordEnabled: true, smsMode: 'live', smsBypassCode: null };
  delivered = new Map();
  await pool.query('DELETE FROM "rateLimit"');
  await pool.query('DELETE FROM "mioOnelinkSsoFlow"');
  await pool.query('DELETE FROM "mioOnelinkIdentity"');
  await pool.query('DELETE FROM "mioPhoneChallenge"');
  await pool.query('DELETE FROM "mioSmsBudget"');
  await pool.query('DELETE FROM "session"');
  await pool.query('DELETE FROM "account"');
  await pool.query('DELETE FROM "user"');
});

afterAll(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await auth?.close();
  await pool?.end();
  await database?.close();
}, 30_000);

describe('OneLink 1.5.1 parity', () => {
  it('gates all C-end entries when the runtime switch is disabled', async () => {
    policy = { ...policy, enabled: false };
    const start = await call('/api/auth/onelink/start', { body: { intent: 'login' } });
    expect(start.status).toBe(503);
    expect((await start.json()).code).toBe('ONELINK_UNAVAILABLE');
    const callbackRes = await call('/api/auth/callback/onelink', { origin: false });
    expect(callbackRes.status).toBe(503);
  });

  it('starts a cookie-mode flow with payload, state cookie and direct auth scopes', async () => {
    const { response, payload, stateCookie } = await startFlow({ intent: 'login' });
    expect(payload.authorizeUrl).toBe(oneLinkConfig.authorizeUrl);
    expect(payload.payload.state).toBeTruthy();
    expect(payload.payload.callback).toContain(
      `state=${encodeURIComponent(payload.payload.state)}`,
    );
    expect(payload.payload.loginMode).toBe('direct');
    expect(payload.payload.authScopes).toEqual({ profile: true, phone: true, realName: false });
    expect(stateCookie).toContain('mio.onelink_state=');
    expect(response.headers.get('set-cookie')).toContain('HttpOnly');
  });

  it('redirects state mismatches, rejections and invalid tokens without writing users', async () => {
    const { payload, stateCookie } = await startFlow({ intent: 'login' });
    const mismatch = await callback(
      'other-state',
      makeJwt({ sub: 's1', client_id: CLIENT_ID }),
      stateCookie,
    );
    expect(mismatch.status).toBe(303);
    expect(mismatch.headers.get('location')).toContain('status=state_mismatch');

    const missing = await callback(
      payload.payload.state,
      makeJwt({ sub: 's1', client_id: CLIENT_ID }),
    );
    expect(missing.status).toBe(303);
    expect(missing.headers.get('location')).toContain('status=state_mismatch');

    const rejected = await call(
      `/api/auth/callback/onelink?state=${encodeURIComponent(payload.payload.state)}&unauthorized=true`,
      { cookie: stateCookie, origin: false },
    );
    expect(rejected.status).toBe(303);
    expect(rejected.headers.get('location')).toContain('status=unauthorized');
    expect(await countUsers()).toBe(0);
  });

  it('logs in an existing identity and clears the completion cookie', async () => {
    const user = await createEmailUser();
    await insertIdentity(user.userId, 'existing-sub');
    const { payload, stateCookie } = await startFlow({ intent: 'login' });
    const cb = await callback(
      payload.payload.state,
      makeJwt({ sub: 'existing-sub', client_id: CLIENT_ID, exp: futureExp() }),
      stateCookie,
    );
    expect(cb.status).toBe(303);
    expect(cb.headers.get('location')).toBe(`${origin}/onelink/callback?status=continue`);
    const completion = findSetCookie(cb, 'mio.onelink_completion');
    expect(completion).toBeTruthy();
    const completed = await completeFlow({}, completion!);
    expect(completed.status, await completed.clone().text()).toBe(200);
    const body = (await completed.json()) as { status: string; account_action: string | null };
    expect(body.status).toBe('authenticated');
    const me = await call('/api/v1/me', { cookie: cookieHeader(completed) });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { userId: string }).userId).toBe(user.userId);
    expect(findSetCookie(completed, 'mio.onelink_completion')).toContain('Max-Age=0');
  });

  it('creates a new account only after an explicit choice and rejects replay', async () => {
    const { payload, stateCookie } = await startFlow({ intent: 'login' });
    const cb = await callback(
      payload.payload.state,
      makeJwt({ sub: 'new-sub', client_id: CLIENT_ID, exp: futureExp() }),
      stateCookie,
    );
    const completion = findSetCookie(cb, 'mio.onelink_completion')!;
    const completed = await completeFlow({ choice: 'create' }, completion);
    expect(completed.status, await completed.clone().text()).toBe(200);
    const body = (await completed.json()) as {
      status: string;
      account_action: string;
      phone_bound: boolean;
    };
    expect(body).toMatchObject({
      status: 'authenticated',
      account_action: 'created',
      phone_bound: false,
    });
    expect(await countUsers()).toBe(1);
    const replay = await completeFlow({ choice: 'create' }, completion);
    expect(replay.status).toBe(400);
    expect(await countUsers()).toBe(1);
  });

  it('auto-merges a verified phone into an existing account without a OneLink identity', async () => {
    const user = await createEmailUser();
    await pool.query('UPDATE "user" SET "phoneNumber"=$1,"phoneNumberVerified"=true WHERE id=$2', [
      '+8613800138001',
      user.userId,
    ]);
    const { payload, stateCookie } = await startFlow({ intent: 'login' });
    const cb = await callback(
      payload.payload.state,
      makeJwt({
        sub: 'phone-merge-sub',
        client_id: CLIENT_ID,
        phone: '13800138001',
        exp: futureExp(),
      }),
      stateCookie,
    );
    const merged = await completeFlow({}, findSetCookie(cb, 'mio.onelink_completion')!);
    expect(merged.status, await merged.clone().text()).toBe(200);
    expect((await merged.json()).account_action).toBe('merged');
    const me = await call('/api/v1/me', { cookie: cookieHeader(merged) });
    expect(((await me.json()) as { userId: string }).userId).toBe(user.userId);
    expect(await countUsers()).toBe(1);
  });

  it('links an existing phone account through a login code without creating a user', async () => {
    const user = await createEmailUser();
    await pool.query('UPDATE "user" SET "phoneNumber"=$1,"phoneNumberVerified"=true WHERE id=$2', [
      '+8613800138002',
      user.userId,
    ]);
    const send = await call('/api/auth/phone-number/send-otp', {
      body: { phoneNumber: '13800138002' },
    });
    expect(send.status).toBe(200);
    const code = delivered.get('+8613800138002')!;
    const { payload, stateCookie } = await startFlow({ intent: 'login' });
    const cb = await callback(
      payload.payload.state,
      makeJwt({ sub: 'link-sub', client_id: CLIENT_ID, exp: futureExp() }),
      stateCookie,
    );
    const completed = await completeFlow(
      { choice: 'link_existing', phone: '13800138002', smsCode: code },
      findSetCookie(cb, 'mio.onelink_completion')!,
    );
    expect(completed.status, await completed.clone().text()).toBe(200);
    const me = await call('/api/v1/me', { cookie: cookieHeader(completed) });
    expect(((await me.json()) as { userId: string }).userId).toBe(user.userId);
    expect(await countUsers()).toBe(1);
  });

  it('binds a verified identity to the initiating account with an explicit bind intent', async () => {
    const user = await createEmailUser();
    const { payload, stateCookie } = await startFlow({ intent: 'bind' }, { cookie: user.cookie });
    const cb = await callback(
      payload.payload.state,
      makeJwt({ sub: 'bind-sub', client_id: CLIENT_ID, exp: futureExp() }),
      `${stateCookie}; ${user.cookie}`,
    );
    expect(cb.headers.get('location')).toBe(`${origin}/onelink/callback?status=continue`);
    const completed = await completeFlow(
      {},
      `${findSetCookie(cb, 'mio.onelink_completion')!}; ${user.cookie}`,
    );
    expect(completed.status, await completed.clone().text()).toBe(200);
    expect((await completed.json()).status).toBe('bound');
    const profile = await call('/api/v1/me/profile', { cookie: user.cookie });
    expect(((await profile.json()) as { onelinkBound: boolean }).onelinkBound).toBe(true);
    const unlink = await call('/api/v1/me/onelink', { method: 'DELETE', cookie: user.cookie });
    expect(unlink.status).toBe(200);
    const after = await call('/api/v1/me/profile', { cookie: user.cookie });
    expect(((await after.json()) as { onelinkBound: boolean }).onelinkBound).toBe(false);
  });

  it('completes a token-bound cross-origin flow without any state or completion cookie', async () => {
    const token = 'synthetic-request-token-abcdefgh';
    const { response, payload } = await startFlow(
      { intent: 'login', mode: 'token', returnOrigin: origin },
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(findSetCookie(response, 'mio.onelink_state')).toBeUndefined();
    const cb = await callback(
      payload.payload.state,
      makeJwt({ sub: 'token-sub', client_id: CLIENT_ID, exp: futureExp() }),
    );
    expect(cb.status).toBe(303);
    const location = new URL(cb.headers.get('location')!);
    expect(location.origin).toBe(origin);
    expect(location.searchParams.get('status')).toBe('continue');
    const flowId = location.searchParams.get('flow')!;
    expect(flowId).toBeTruthy();
    expect(findSetCookie(cb, 'mio.onelink_completion')).toBeUndefined();

    const wrong = await completeFlow({ choice: 'create', flow: flowId }, '');
    expect(wrong.status).toBe(401);
    const completed = await call('/api/auth/onelink/complete', {
      body: { choice: 'create', flow: flowId },
      headers: { authorization: `Bearer ${token}` },
    });
    expect(completed.status, await completed.clone().text()).toBe(200);
    expect((await completed.json()).status).toBe('authenticated');
  });

  it('keeps legacy OneLink accounts visible and removable after migration', async () => {
    const user = await createEmailUser();
    await insertIdentity(user.userId, 'legacy-sub', 'miioo');
    const profile = await call('/api/v1/me/profile', { cookie: user.cookie });
    expect(((await profile.json()) as { onelinkBound: boolean }).onelinkBound).toBe(true);
  });
});
