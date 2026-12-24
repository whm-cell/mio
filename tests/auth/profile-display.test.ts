import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { HttpError } from '@mio/foundation/errors';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { readAuthConfig } from '../../src/auth/config.ts';
import { createAuthentication } from '../../src/auth/service.ts';
import { createAuthHandler } from '../../src/auth/http.ts';
import { authDatabase } from '../support/auth-database.ts';

let database: Awaited<ReturnType<typeof authDatabase>>;
let pool: Pool;
let auth: Awaited<ReturnType<typeof createAuthentication>>;
const server = createServer();
let origin: string;
const secret = randomBytes(40).toString('hex');
const password = 'profile-regression-password-42';
const verify = vi.fn<NonNullable<Parameters<typeof createAuthHandler>[2]>>(async () => 'ok');
const sign = vi.fn<() => Promise<string | null>>();
const hasEnabledProvider = vi.fn<
  (identity: { userId: string; sessionId: string }) => Promise<boolean>
>(async () => true);
const normalize = vi.fn<
  (
    identity: { userId: string; sessionId: string },
    sourceAssetId: string,
  ) => Promise<{ avatarAssetId: string }>
>(async () => ({ avatarAssetId: randomUUID() }));
const callbacks: NonNullable<Parameters<typeof createAuthHandler>[4]> = {
  avatarUrl: sign,
  normalizeAvatar: normalize,
  hasEnabledProvider,
};
const cookie = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
const call = (
  path: string,
  session?: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'PATCH',
) =>
  fetch(`${origin}${path}`, {
    method,
    redirect: 'manual',
    headers: {
      origin,
      ...(session ? { cookie: session } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
async function signup() {
  const email = `${randomUUID()}@example.test`;
  const response = await call(
    '/api/auth/sign-up/email',
    undefined,
    { name: '原昵称', email, password },
    'POST',
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const session = cookie(response);
  const me = (await (await call('/api/v1/me', session)).json()) as {
    userId: string;
    sessionId: string;
  };
  return { ...me, cookie: session, email };
}
function migrate(url: string, apply: boolean) {
  return spawnSync(
    process.execPath,
    ['scripts/service/migrate-auth.ts', ...(apply ? ['--apply'] : [])],
    {
      encoding: 'utf8',
      timeout: 30_000,
      env: { MIO_AUTH_BASE_URL: origin, MIO_AUTH_DATABASE_URL: url, MIO_AUTH_SECRET: secret },
    },
  );
}
beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('address');
  origin = `http://127.0.0.1:${address.port}`;
  database = await authDatabase();
  pool = new Pool({ connectionString: database.url });
  const result = migrate(database.url, true);
  expect(result.status, result.stderr).toBe(0);
  auth = await createAuthentication(
    readAuthConfig({
      MIO_AUTH_BASE_URL: origin,
      MIO_AUTH_DATABASE_URL: database.url,
      MIO_AUTH_SECRET: secret,
    })!,
  );
  server.on(
    'request',
    createAuthHandler(
      readAuthConfig({
        MIO_AUTH_BASE_URL: origin,
        MIO_AUTH_DATABASE_URL: database.url,
        MIO_AUTH_SECRET: secret,
      })!,
      auth,
      verify,
      undefined,
      callbacks,
    ),
  );
}, 30_000);
beforeEach(async () => {
  await pool.query('TRUNCATE "account","session","user","verification","rateLimit" CASCADE');
  vi.clearAllMocks();
  verify.mockResolvedValue('ok');
  callbacks.avatarUrl = sign;
  sign.mockResolvedValue('https://avatar.invalid/private?expires=300');
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  await auth?.close();
  await pool?.end();
  await database?.close();
});

it('keeps the exact default contract and masks display profiles, including legacy fallbacks', async () => {
  const user = await signup();
  await pool.query(
    'UPDATE "user" SET "displayId"=NULL,"phoneNumber"=$2,"phoneNumberVerified"=true WHERE id=$1',
    [user.userId, '+8613800138000'],
  );
  await pool.query(
    `INSERT INTO "account"(id,"providerId","accountId","userId","createdAt","updatedAt") VALUES($1,'wechat','legacy-wechat',$2,now(),now())`,
    [randomUUID(), user.userId],
  );
  const legacy = await (await call('/api/v1/me/profile', user.cookie)).json();
  expect(Object.keys(legacy).sort()).toEqual(
    [
      'userId',
      'displayId',
      'name',
      'avatarAssetId',
      'phoneNumber',
      'phoneNumberVerified',
      'wechatBound',
      'onelinkBound',
    ].sort(),
  );
  expect(legacy.phoneNumber).toBe('+8613800138000');
  const display = await (await call('/api/v1/me/profile?view=display', user.cookie)).json();
  expect(display).toEqual({
    userId: user.userId,
    displayId: user.userId,
    name: '原昵称',
    avatarAssetId: null,
    avatarUrl: null,
    maskedPhoneNumber: '+86138****8000',
    phoneNumberVerified: true,
    wechatBound: true,
    wechatNickname: '已绑定',
    onelinkBound: false,
  });
  expect(JSON.stringify(display)).not.toContain('+8613800138000');
  const updated = await call('/api/v1/me/profile?view=display', user.cookie, {
    name: '🦊'.repeat(50),
  });
  expect(updated.status).toBe(200);
  expect(await updated.json()).toMatchObject({
    name: '🦊'.repeat(50),
    maskedPhoneNumber: '+86138****8000',
  });
  const avatar = randomUUID();
  expect((await call('/api/v1/me/profile', user.cookie, { avatarAssetId: avatar })).status).toBe(
    200,
  );
  expect(await (await call('/api/v1/me/profile', user.cookie)).json()).toMatchObject({
    name: '🦊'.repeat(50),
    avatarAssetId: avatar,
  });
  const login = await call(
    '/api/auth/sign-in/email',
    undefined,
    { email: user.email, password },
    'POST',
  );
  expect(login.status).toBe(200);
  expect(await (await call('/api/v1/me/profile?view=display', cookie(login))).json()).toMatchObject(
    { name: '🦊'.repeat(50), avatarAssetId: avatar },
  );
});

it('returns a same-origin path on display GET and PATCH without calling the signer', async () => {
  const user = await signup(),
    avatar = randomUUID();
  await pool.query('UPDATE "user" SET "avatarAssetId"=$2 WHERE id=$1', [user.userId, avatar]);
  sign.mockRejectedValue(new Error('asset database/signing down'));
  verify.mockRejectedValue(new Error('asset database down'));
  const get = await call('/api/v1/me/profile?view=display', user.cookie);
  expect(get.status).toBe(200);
  const avatarUrl = `/api/v1/me/avatar/${avatar}`;
  expect(await get.json()).toMatchObject({ avatarAssetId: avatar, avatarUrl });
  const rename = await call('/api/v1/me/profile?view=display', user.cookie, { name: '改名' });
  expect(rename.status).toBe(200);
  expect(await rename.json()).toMatchObject({
    name: '改名',
    avatarAssetId: avatar,
    avatarUrl,
  });
  expect(verify).not.toHaveBeenCalled();
  const denied = await call('/api/v1/me/profile?view=display', user.cookie, {
    avatarAssetId: randomUUID(),
  });
  expect(denied.status).toBe(503);
  expect((await denied.json()).error.code).toBe('ASSET_UNAVAILABLE');
  verify.mockResolvedValue('ok');
  const next = randomUUID();
  const saved = await call('/api/v1/me/profile?view=display', user.cookie, { avatarAssetId: next });
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({
    avatarAssetId: next,
    avatarUrl: `/api/v1/me/avatar/${next}`,
  });
  const cleared = await call('/api/v1/me/profile?view=display', user.cookie, {
    avatarAssetId: null,
  });
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toMatchObject({ avatarAssetId: null, avatarUrl: null });
  expect(sign).not.toHaveBeenCalled();
  expect(
    (await pool.query('SELECT "avatarAssetId",image FROM "user" WHERE id=$1', [user.userId]))
      .rows[0],
  ).toEqual({ avatarAssetId: null, image: null });
});

it('restricts the avatar route to a valid path, allowed origin and the current user binding', async () => {
  const user = await signup();
  const prefix = '/api/v1/me/avatar';
  const avatar = randomUUID();
  const path = `${prefix}/${avatar}`;
  for (const invalid of [prefix, `${prefix}/bad`, `${prefix}/${'0'.repeat(36)}`, `${path}/`]) {
    const response = await call(invalid, user.cookie);
    expect(response.status).toBe(404);
    expect((await response.json()).error.code).toBe('NOT_FOUND');
  }
  const denied = await fetch(origin + path, {
    headers: { origin: 'https://foreign.invalid', cookie: user.cookie },
    redirect: 'manual',
  });
  expect(denied.status).toBe(403);
  expect((await denied.json()).error.code).toBe('ORIGIN_DENIED');
  const preflight = await call(path, undefined, undefined, 'OPTIONS');
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');
  const post = await call(path, user.cookie, {}, 'POST');
  expect(post.status).toBe(405);
  expect(post.headers.get('allow')).toBe('GET, OPTIONS');
  const anonymous = await call(path);
  expect(anonymous.status).toBe(401);
  expect((await anonymous.json()).error.code).toBe('UNAUTHORIZED');
  expect((await call(path, user.cookie)).status).toBe(404);
  await pool.query('UPDATE "user" SET "avatarAssetId"=$2 WHERE id=$1', [user.userId, avatar]);
  const stale = await call(`${prefix}/${randomUUID()}`, user.cookie);
  expect(stale.status).toBe(404);
  expect((await stale.json()).error.code).toBe('ASSET_NOT_FOUND');
  expect(sign).not.toHaveBeenCalled();
});

it('redirects to a fresh private URL without taking a lock on a concurrent profile edit', async () => {
  const user = await signup();
  const avatar = randomUUID();
  const path = `/api/v1/me/avatar/${avatar}`;
  await pool.query('UPDATE "user" SET "avatarAssetId"=$2 WHERE id=$1', [user.userId, avatar]);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE "user" SET "avatarAssetId"=NULL WHERE id=$1', [user.userId]);
    const response = await call(path, user.cookie);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://avatar.invalid/private?expires=300');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('vary')).toBe('Origin, Cookie');
    expect(sign).toHaveBeenCalledExactlyOnceWith(
      { userId: user.userId, sessionId: user.sessionId },
      avatar,
    );
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
  sign.mockResolvedValueOnce('https://avatar.invalid/renewed');
  const again = await fetch(origin + path, {
    headers: { cookie: user.cookie },
    redirect: 'manual',
  });
  expect(again.status).toBe(302);
  expect(again.headers.get('location')).toBe('https://avatar.invalid/renewed');
  expect(again.headers.get('vary')).toBe('Cookie');
});

it('distinguishes missing avatars from unavailable signing and absent asset callbacks', async () => {
  const user = await signup();
  const avatar = randomUUID();
  const path = `/api/v1/me/avatar/${avatar}`;
  await pool.query('UPDATE "user" SET "avatarAssetId"=$2 WHERE id=$1', [user.userId, avatar]);
  sign.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('unavailable'));
  const missing = await call(path, user.cookie);
  expect(missing.status).toBe(404);
  expect((await missing.json()).error.code).toBe('ASSET_NOT_FOUND');
  const failure = await call(path, user.cookie);
  expect(failure.status).toBe(503);
  expect((await failure.json()).error.code).toBe('ASSET_UNAVAILABLE');
  delete callbacks.avatarUrl;
  const profile = await call('/api/v1/me/profile?view=display', user.cookie);
  expect(await profile.json()).toMatchObject({ avatarAssetId: avatar, avatarUrl: null });
  const unavailable = await call(path, user.cookie);
  expect(unavailable.status).toBe(503);
  expect((await unavailable.json()).error.code).toBe('ASSET_UNAVAILABLE');
});

it('protects normalize with cookie identity, Origin, bounded JSON and exact UUID input', async () => {
  const user = await signup(),
    id = randomUUID(),
    path = '/api/v1/me/profile/avatar/normalize';
  expect((await call(path, undefined, { sourceAssetId: id }, 'POST')).status).toBe(401);
  const token = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { origin, authorization: 'Bearer service-token', 'content-type': 'application/json' },
    body: JSON.stringify({ sourceAssetId: id }),
  });
  expect(token.status).toBe(401);
  for (const body of [
    {},
    { sourceAssetId: 'invalid' },
    { sourceAssetId: id, userId: user.userId },
    { sourceAssetId: null },
  ])
    expect((await call(path, user.cookie, body, 'POST')).status).toBe(400);
  for (const headers of [
    { cookie: user.cookie, 'content-type': 'application/json' },
    { cookie: user.cookie, origin: 'https://foreign.invalid', 'content-type': 'application/json' },
  ])
    expect(
      (
        await fetch(`${origin}${path}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ sourceAssetId: id }),
        })
      ).status,
    ).toBe(403);
  expect((await call(path, user.cookie)).status).toBe(405);
  expect(
    (
      await fetch(`${origin}${path}`, {
        method: 'POST',
        headers: { cookie: user.cookie, origin, 'content-type': 'text/plain' },
        body: '{}',
      })
    ).status,
  ).toBe(415);
  expect(
    (await call(path, user.cookie, { sourceAssetId: 'a'.repeat(17 * 1024) }, 'POST')).status,
  ).toBe(413);
  expect(normalize).not.toHaveBeenCalled();
  const response = await call(path, user.cookie, { sourceAssetId: id }, 'POST');
  expect(response.status).toBe(200);
  expect(normalize).toHaveBeenCalledWith({ userId: user.userId, sessionId: user.sessionId }, id);
  for (const status of [400, 404, 409, 503]) {
    normalize.mockRejectedValueOnce(new HttpError(status, 'ASSET_TEST_ERROR'));
    const failure = await call(path, user.cookie, { sourceAssetId: id }, 'POST');
    expect(failure.status).toBe(status);
    expect((await failure.json()).error.code).toBe('ASSET_TEST_ERROR');
  }
});

it('previews and applies nullable WeChat nickname incrementally without startup DDL or backfill', async () => {
  const fixture = await authDatabase(),
    observer = new Pool({ connectionString: fixture.url });
  try {
    expect(migrate(fixture.url, true).status).toBe(0);
    await observer.query(`INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES('legacy','旧昵称','legacy@example.test',false,now(),now());
      INSERT INTO "account"(id,"providerId","accountId","userId","createdAt","updatedAt") VALUES('legacy-wx','wechat','legacy-subject','legacy',now(),now());
      INSERT INTO "session"(id,"userId",token,"expiresAt","createdAt","updatedAt") VALUES('legacy-session','legacy','legacy-session-token',now()+interval '1 day',now(),now());
      ALTER TABLE "account" DROP COLUMN "wechatNickname"`);
    const config = readAuthConfig({
      MIO_AUTH_BASE_URL: origin,
      MIO_AUTH_DATABASE_URL: fixture.url,
      MIO_AUTH_SECRET: secret,
    })!;
    const savedRows = () =>
      Promise.all(
        ['user', 'account', 'session'].map(
          async (table) =>
            (
              await observer.query(
                `SELECT to_jsonb(t)-'wechatNickname' AS data FROM "${table}" t ORDER BY id`,
              )
            ).rows,
        ),
      );
    const before = await savedRows();
    expect(before.map((rows) => rows.length)).toEqual([1, 1, 1]);
    await expect(createAuthentication(config)).rejects.toThrow('AUTH_SCHEMA');
    expect(await savedRows()).toEqual(before);
    const preview = migrate(fixture.url, false);
    expect(preview.status, preview.stderr).toBe(0);
    expect(preview.stdout).toContain('wechatNickname');
    expect(await savedRows()).toEqual(before);
    expect(
      (
        await observer.query(
          `SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='account' AND column_name='wechatNickname'`,
        )
      ).rows,
    ).toEqual([]);
    expect(migrate(fixture.url, true).status).toBe(0);
    expect(migrate(fixture.url, true).status).toBe(0);
    expect(await savedRows()).toEqual(before);
    const runtime = await createAuthentication(config);
    try {
      expect(await runtime.profile('legacy')).toMatchObject({
        name: '旧昵称',
        wechatBound: true,
        wechatNickname: null,
      });
    } finally {
      await runtime.close();
    }
    expect(await savedRows()).toEqual(before);
    expect(
      (await observer.query('SELECT "wechatNickname","accountId" FROM "account"')).rows,
    ).toEqual([{ wechatNickname: null, accountId: 'legacy-subject' }]);
  } finally {
    await observer.end();
    await fixture.close();
  }
}, 30_000);

it('projects the authenticated profile into the old display fields without exposing login identifiers', async () => {
  const path = '/api/auth/me';
  expect((await call(path)).status).toBe(401);
  const user = await signup();
  expect((await call(path, user.cookie, {})).status).toBe(405);
  expect(
    (
      await fetch(origin + path, {
        headers: { authorization: 'Bearer other', cookie: user.cookie },
      })
    ).status,
  ).toBe(401);
  expect(hasEnabledProvider).not.toHaveBeenCalled();
  await pool.query('UPDATE "user" SET "phoneNumber"=$2,"phoneNumberVerified"=true WHERE id=$1', [
    user.userId,
    '+8613800138000',
  ]);
  const result = await call(path, user.cookie);
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({
    id: user.userId,
    display_id: expect.any(String),
    nickname: '原昵称',
    phone: '138****8000',
    phone_bound: true,
    avatar_url: null,
    wechat: null,
    wechat_nickname: null,
    wechat_bound: false,
    onelink_bound: false,
    has_api_configured: true,
    is_admin: false,
  });
  expect(hasEnabledProvider).toHaveBeenCalledWith({
    userId: user.userId,
    sessionId: user.sessionId,
  });
  await pool.query('UPDATE "user" SET "phoneNumberVerified"=false WHERE id=$1', [user.userId]);
  hasEnabledProvider.mockResolvedValueOnce(false);
  expect(await (await call(path, user.cookie)).json()).toMatchObject({
    phone: '',
    phone_bound: false,
    has_api_configured: false,
  });
  await pool.query('DELETE FROM "session" WHERE id=$1', [user.sessionId]);
  expect((await call(path, user.cookie)).status).toBe(401);
});
