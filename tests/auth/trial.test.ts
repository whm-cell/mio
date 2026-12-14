import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { readAuthConfig } from '../../src/auth/config.ts';
import { createAuthHandler } from '../../src/auth/http.ts';
import { createAuthentication } from '../../src/auth/service.ts';
import * as Mio from '../../src/plugin.ts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';

const trial = '/api/v1/me/trial';
const dismiss = trial + '/dismiss-reminder';
const password = 'trial-test-password-2026';
const secret = randomBytes(40).toString('hex');
const server = createServer();
const nativeFetch = globalThis.fetch;
let origin: string;
let db: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
let auth: Awaited<ReturnType<typeof createAuthentication>>;

const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((part) => part.split(';')[0])
    .join('; ');

function migrate(url: string, apply: boolean, expectedStatus = 0) {
  const result = spawnSync(
    process.execPath,
    ['scripts/service/migrate-auth.ts', ...(apply ? ['--apply'] : [])],
    {
      env: { MIO_AUTH_DATABASE_URL: url, MIO_AUTH_BASE_URL: origin, MIO_AUTH_SECRET: secret },
      encoding: 'utf8',
      timeout: 30000,
    },
  );
  expect(result.status, result.stderr).toBe(expectedStatus);
  return expectedStatus === 0 ? result.stdout : result.stderr;
}

function call(path: string, cookie = '', body?: unknown) {
  return nativeFetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'manual',
    headers: { origin, cookie, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function checked(request: Promise<Response>, status = 200) {
  const response = await request;
  expect(response.status, await response.clone().text()).toBe(status);
  return response;
}

async function signup() {
  const email = randomUUID() + '@example.test';
  const result = await checked(
    call('/api/auth/sign-up/email', '', {
      email,
      password,
      name: 'Trial owner',
      isNewUser: false,
      trialReminderDismissed: true,
    }),
  );
  const cookie = cookies(result);
  const { userId } = await (await checked(call('/api/v1/me', cookie))).json();
  return { email, cookie, userId };
}

beforeAll(async () => {
  db = await authDatabase();
  pool = new Pool({ connectionString: db.observerURL });
  const address = await listenLoopback(server);
  origin = 'http://127.0.0.1:' + address.port;
  migrate(db.url, true);
  const config = readAuthConfig({
    MIO_AUTH_BASE_URL: origin,
    MIO_AUTH_DATABASE_URL: db.url,
    MIO_AUTH_SECRET: secret,
    MIO_AUTH_WECHAT_ENABLED: 'true',
    MIO_AUTH_WECHAT_APP_ID: 'trial-app',
    MIO_AUTH_WECHAT_APP_SECRET: 'fixture-secret',
  })!;
  const policy = () => ({
    emailPasswordEnabled: true,
    smsMode: 'bypass' as const,
    smsBypassCode: '123456',
  });
  auth = await createAuthentication(config, undefined, undefined, policy, {
    config: {
      environment: 'test',
      verifierMode: 'local_unverified',
      issuer: null,
      introspectUrl: null,
      loginMode: 'legacy',
      phoneAutoAccount: true,
      encryptionKey: 'synthetic-test-only-enc-key-32ch',
      authorizeUrl: 'https://scenic.wanlian.cloud/authorize',
      registerUrl: 'https://api-test.wanlian.cloud/sso/client/register',
      clientName: 'fixture',
      appName: 'Mio',
    },
    getPolicy: () => ({ enabled: true, clientName: 'fixture', allowedClientIds: ['fixture'] }),
  });
  server.on('request', createAuthHandler(config, auth, undefined, policy));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== 'https://api.weixin.qq.com') throw new Error('Unexpected external request');
    if (url.pathname === '/sns/oauth2/access_token') {
      const openid = url.searchParams.get('code');
      return Response.json({
        openid,
        access_token: openid,
        refresh_token: 'fixture',
        expires_in: 7200,
        scope: 'snsapi_login',
      });
    }
    return Response.json({
      openid: url.searchParams.get('access_token'),
      nickname: '昵称',
      headimgurl: 'https://avatar.example.test/user',
    });
  });
}, 45000);

beforeEach(async () => {
  await pool.query(
    'TRUNCATE "user","mioNewUserTrialClaim","rateLimit","mioPhoneChallenge","mioWechatPending","mioOneLinkPending" CASCADE',
  );
});

afterAll(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  server.close();
  await auth?.close();
  await pool?.end();
  await db?.close();
});

it('uses only the signed-in account, ignores forged flags at signup, and persists dismissal across sessions', async () => {
  const owner = await signup();
  const other = await signup();
  for (const response of [await call(trial), await call(dismiss, '', {})]) {
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  }
  const first = await checked(call(trial, owner.cookie));
  expect(first.headers.get('cache-control')).toBe('no-store');
  expect(await first.json()).toEqual({ status: 'eligible' });
  for (const body of [JSON.stringify({ userId: other.userId }), '[]', 'null', '{', '']) {
    const invalid = await checked(
      nativeFetch(origin + dismiss, {
        method: 'POST',
        headers: { cookie: owner.cookie, origin, 'content-type': 'application/json' },
        body,
      }),
      400,
    );
    expect(await invalid.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } });
  }
  for (const [headers, expected] of [
    [{ 'content-type': 'application/json' }, 403],
    [{ origin: origin + '.evil', 'content-type': 'application/json' }, 403],
    [{ origin, 'content-type': 'text/plain' }, 415],
  ] as const)
    await checked(
      nativeFetch(origin + dismiss, {
        method: 'POST',
        headers: { ...headers, cookie: owner.cookie },
        body: '{}',
      }),
      expected,
    );
  await checked(call(trial, owner.cookie, {}), 405);
  await checked(call(dismiss, owner.cookie), 405);
  expect(await (await checked(call(trial, owner.cookie))).json()).toEqual({ status: 'eligible' });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await checked(call(dismiss, owner.cookie, {}));
    expect(result.headers.get('cache-control')).toBe('no-store');
    expect(await result.json()).toEqual({ status: 'dismissed' });
  }
  const login = await checked(
    call('/api/auth/sign-in/email', '', { email: owner.email, password }),
  );
  expect(await (await checked(call(trial, cookies(login)))).json()).toEqual({
    status: 'dismissed',
  });
  expect(await (await checked(call(trial, other.cookie))).json()).toEqual({ status: 'eligible' });
  expect(await (await checked(call(trial, owner.cookie))).json()).toEqual({ status: 'dismissed' });
});

it('rechecks the user after waiting behind a concurrent disable and never persists a stale dismissal', async () => {
  const owner = await signup();
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN');
    const { rows } = await blocker.query(
      'UPDATE "user" SET disabled=true WHERE id=$1 RETURNING pg_backend_pid() AS pid',
      [owner.userId],
    );
    const pending = call(dismiss, owner.cookie, {});
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              `SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
               AND wait_event_type='Lock' AND $1::int=ANY(pg_blocking_pids(pid))`,
              [rows[0].pid],
            )
          ).rowCount,
      )
      .toBe(1);
    await blocker.query('COMMIT');
    for (const response of [
      await pending,
      await call(trial, owner.cookie),
      await call(dismiss, owner.cookie, {}),
    ]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
    }
    expect(
      (await pool.query('SELECT "trialReminderDismissed" FROM "user" WHERE id=$1', [owner.userId]))
        .rows,
    ).toEqual([{ trialReminderDismissed: false }]);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});

it('reports read and dismissal failures without fabricating a status or changing the preference', async () => {
  const { cookie } = await signup();
  await pool.query('ALTER TABLE "mioNewUserTrialClaim" RENAME TO unavailable_claim');
  try {
    for (const response of [await call(trial, cookie), await call(dismiss, cookie, {})]) {
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: 'AUTH_UNAVAILABLE' } });
    }
  } finally {
    await pool.query('ALTER TABLE unavailable_claim RENAME TO "mioNewUserTrialClaim"');
  }
  expect(await (await checked(call(trial, cookie))).json()).toEqual({ status: 'eligible' });
});

async function providerLogin(provider: 'wechat' | 'onelink', phoneNumber?: string) {
  const wechat = provider === 'wechat';
  const root = wechat ? '/api/auth/wechat/pending' : '/api/auth/onelink';
  const subject = randomUUID();
  let pendingCookie: string;
  if (wechat) {
    const start = await checked(
      call('/api/auth/sign-in/social', '', { provider, callbackURL: '/done' }),
    );
    const state = new URL((await start.json()).url).searchParams.get('state')!;
    const callback = '/api/auth/callback/wechat?' + new URLSearchParams({ state, code: subject });
    pendingCookie = cookies(await checked(call(callback, cookies(start)), 302));
  } else {
    const start = await checked(call('/api/auth/onelink/start', '', { intent: 'login' }));
    pendingCookie = cookies(start);
    const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url');
    const token =
      encode({ alg: 'RS256', typ: 'JWT' }) +
      '.' +
      encode({
        sub: subject,
        client_id: 'fixture',
        exp: Math.floor(Date.now() / 1000) + 3600,
      }) +
      '.fixture';
    await checked(call('/api/auth/callback/onelink?access_token=' + token, pendingCookie), 303);
  }
  const pending = await checked(call(wechat ? root : root + '/pending', pendingCookie));
  const { candidateToken } = await pending.json();
  if (phoneNumber)
    await checked(
      call(root + (wechat ? '/send-otp' : '/existing/send-otp'), pendingCookie, { phoneNumber }),
    );
  return cookies(
    await checked(
      call(
        root + (wechat ? '/confirm' : '/complete'),
        pendingCookie,
        phoneNumber
          ? { action: 'link_existing', candidateToken, phoneNumber, code: '123456' }
          : { action: 'create', candidateToken },
      ),
    ),
  );
}

it.each(['wechat', 'onelink'] as const)(
  'enables actual %s signup but preserves an existing phone account on link and re-login',
  async (provider) => {
    const created = await providerLogin(provider);
    expect(await (await checked(call(trial, created))).json()).toEqual({ status: 'eligible' });
    const phoneNumber = '13800138112';
    const phoneLogin = async () => {
      await checked(call('/api/auth/phone-number/send-otp', '', { phoneNumber }));
      return cookies(
        await checked(call('/api/auth/phone-number/verify', '', { phoneNumber, code: '123456' })),
      );
    };
    const original = await phoneLogin();
    expect(await (await checked(call(trial, original))).json()).toEqual({ status: 'eligible' });
    const { userId } = await (await checked(call('/api/v1/me', original))).json();
    await pool.query(
      'UPDATE "user" SET "isNewUser"=false, "trialReminderDismissed"=true WHERE id=$1',
      [userId],
    );
    await pool.query(
      `INSERT INTO "mioNewUserTrialClaim" ("userId","claimedAt","claimedPhoneNumber","claimedByAdminId","claimedByAdminName")
    VALUES($1, now(), '+8613800138112', 'operator', 'support')`,
      [userId],
    );
    const before = (await auth.readAdminUser(userId))!.trial;
    expect(before).toMatchObject({ status: 'claimed', isNewUser: false, reminderDismissed: true });
    for (const login of [() => providerLogin(provider, phoneNumber), phoneLogin]) {
      const session = await login();
      expect(await (await checked(call('/api/v1/me', session))).json()).toMatchObject({ userId });
      expect(await (await checked(call(trial, session))).json()).toEqual({ status: 'claimed' });
      expect((await auth.readAdminUser(userId))!.trial).toEqual(before);
    }
  },
);

it('does not accept a claim table from a later schema in the search path', async () => {
  const fallback = db.applicationName + '_fallback';
  const combined = new URL(db.url);
  combined.searchParams.set('options', `-csearch_path=${db.applicationName},${fallback}`);
  const config = readAuthConfig({
    MIO_AUTH_BASE_URL: origin,
    MIO_AUTH_SECRET: secret,
    MIO_AUTH_DATABASE_URL: combined.href,
  })!;
  await pool.query(`CREATE SCHEMA "${fallback}";
    ALTER TABLE "mioNewUserTrialClaim" SET SCHEMA "${fallback}"`);
  try {
    await expect(createAuthentication(config).then((service) => service.close())).rejects.toThrow(
      'AUTH_SCHEMA',
    );
    expect(migrate(combined.href, false)).not.toContain('Authentication schema is current');
  } finally {
    await pool.query(`ALTER TABLE "${fallback}"."mioNewUserTrialClaim" SET SCHEMA "${db.applicationName}";
      DROP SCHEMA "${fallback}"`);
  }
});

it('mounts both exact routes in the Mio plugin and upgrades a populated schema only on explicit apply', async () => {
  const legacy = await authDatabase();
  const observer = new Pool({ connectionString: legacy.observerURL });
  const ctx = new Context();
  try {
    migrate(legacy.url, true);
    const config = readAuthConfig({
      MIO_AUTH_BASE_URL: origin,
      MIO_AUTH_SECRET: secret,
      MIO_AUTH_DATABASE_URL: legacy.url,
    })!;
    const flags = async () =>
      (
        await observer.query(
          `SELECT "isNewUser","trialReminderDismissed" FROM "user" WHERE id='old'`,
        )
      ).rows;
    await observer.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt")
      VALUES('old','Owner','old@example.test',false,now(),now())`);
    expect(await flags()).toEqual([{ isNewUser: false, trialReminderDismissed: false }]);
    await observer.query(`ALTER TABLE "user" DROP COLUMN "isNewUser", DROP COLUMN "trialReminderDismissed";
      DROP TABLE "mioNewUserTrialClaim"`);
    expect(migrate(legacy.url, false)).toContain('mioNewUserTrialClaim');
    await expect(createAuthentication(config)).rejects.toThrow('AUTH_SCHEMA');
    expect(
      (await observer.query(`SELECT to_regclass('"mioNewUserTrialClaim"') AS table_name`)).rows[0],
    ).toEqual({ table_name: null });
    migrate(legacy.url, true);
    expect(await flags()).toEqual([{ isNewUser: false, trialReminderDismissed: false }]);
    for (const name of ['isNewUser', 'trialReminderDismissed'])
      await expect(
        observer.query(`UPDATE "user" SET "${name}"=NULL WHERE id='old'`),
      ).rejects.toMatchObject({ code: '23502' });
    await observer.query(
      'ALTER TABLE "mioNewUserTrialClaim" DROP CONSTRAINT "mioNewUserTrialClaim_pkey"',
    );
    await expect(createAuthentication(config)).rejects.toThrow('AUTH_SCHEMA');
    for (const apply of [false, true])
      expect(migrate(legacy.url, apply, 1)).toContain('AUTH_SCHEMA: manual schema repair required');
    await observer.query('ALTER TABLE "mioNewUserTrialClaim" ADD PRIMARY KEY ("userId")');
    await observer.query('ALTER TABLE "user" ALTER COLUMN "isNewUser" DROP DEFAULT');
    await expect(createAuthentication(config)).rejects.toThrow('AUTH_SCHEMA');
    migrate(legacy.url, true);

    await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
    await ctx.plugin(Tools);
    await ctx.plugin(SystemPrompt);
    const base = ctx.webServer.getOrigin();
    vi.stubEnv('MIO_AUTH_TEST_TOKEN', randomBytes(24).toString('hex'));
    vi.stubEnv('MIO_AUTH_BASE_URL', base);
    vi.stubEnv('MIO_AUTH_SECRET', secret);
    vi.stubEnv('MIO_AUTH_DATABASE_URL', legacy.url);
    vi.stubEnv('MIO_AUTH_RATE_LIMIT_BACKEND', 'database');
    vi.stubEnv('MIO_AUTH_ALLOWED_ORIGINS', '[]');
    await ctx.plugin(Mio, { tokenEnv: 'MIO_AUTH_TEST_TOKEN', allowedOrigins: [] });
    const headers = { origin: base, 'content-type': 'application/json' };
    const result = await checked(
      nativeFetch(base + '/api/auth/sign-up/email', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Plugin', email: 'plugin@example.test', password }),
      }),
    );
    const session = { ...headers, cookie: cookies(result) };
    expect(await (await checked(nativeFetch(base + trial, { headers: session }))).json()).toEqual({
      status: 'eligible',
    });
    expect(
      await (
        await checked(nativeFetch(base + dismiss, { method: 'POST', headers: session, body: '{}' }))
      ).json(),
    ).toEqual({ status: 'dismissed' });
  } finally {
    await ctx.fiber.dispose();
    vi.unstubAllEnvs();
    await observer.end();
    await legacy.close();
  }
}, 45000);
