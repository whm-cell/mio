import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { getMigrations } from 'better-auth/db/migration';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { createAssetStore } from '../../src/assets/store.ts';
import type { AssetStore } from '../../src/assets/store.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { createHistoryStore } from '../../src/asset-library/history.ts';
import { authOptions, readAuthConfig } from '../../src/auth/config.ts';
import { createAuthHandler } from '../../src/auth/http.ts';
import { createAuthentication } from '../../src/auth/service.ts';
import { authDatabase } from '../support/auth-database.ts';

let authDb: Awaited<ReturnType<typeof authDatabase>>;
let assetDb: Awaited<ReturnType<typeof authDatabase>>;
let authPool: Pool;
let assetPool: Pool;
let auth: Awaited<ReturnType<typeof createAuthentication>>;
let assets: AssetStore;
let history: Awaited<ReturnType<typeof createHistoryStore>>;
const server = createServer();
let origin: string;

beforeAll(async () => {
  authDb = await authDatabase();
  assetDb = await authDatabase();
  authPool = new Pool({ connectionString: authDb.url });
  assetPool = new Pool({ connectionString: assetDb.url });
  await assetPool.query(assetSchemaSQL);
  await assetPool.query(assetLibrarySchemaSQL);
  assets = await createAssetStore(assetDb.url);
  history = await createHistoryStore(assetDb.url, 'fixture-secret', {
    downloadUrl: () => 'https://fixture.invalid/signed',
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing address');
  origin = `http://127.0.0.1:${address.port}`;
  const config = readAuthConfig({
    MIO_AUTH_BASE_URL: origin,
    MIO_AUTH_SECRET: randomBytes(40).toString('hex'),
    MIO_AUTH_DATABASE_URL: authDb.url,
  })!;
  await (await getMigrations(authOptions(config, authPool))).runMigrations();
  auth = await createAuthentication(config);
  server.on(
    'request',
    createAuthHandler(config, auth, (identity, id) => assets.holdAvatarAsset(identity.userId, id)),
  );
});

beforeEach(async () => {
  await authPool.query('TRUNCATE "rateLimit"');
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await auth?.close();
  await history?.close();
  await assets?.close();
  await authPool?.end();
  await assetPool?.end();
  await authDb?.close();
  await assetDb?.close();
});

async function account() {
  const signed = await fetch(`${origin}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '头像用户',
      email: `${randomUUID()}@example.test`,
      password: 'avatar-fixture-password-42',
    }),
  });
  expect(signed.status).toBe(200);
  const cookie = signed.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const identity = await auth.identity(new Headers({ cookie }));
  expect(identity).not.toBeNull();
  return {
    owner: identity!.userId,
    patch: (avatarAssetId: string | null) =>
      fetch(`${origin}/api/v1/me/profile`, {
        method: 'PATCH',
        headers: { origin, cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ avatarAssetId }),
      }),
  };
}

async function image(owner: string, contentType = 'image/png', state = 'ready', raw = true) {
  const id = randomUUID();
  await assetPool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,state,staging_key,raw_key,expires_at)
     VALUES($1,$2,'avatar.png',$3,10,$4,$5,$6,now())`,
    [id, owner, contentType, state, `stage/${id}`, raw ? `raw/${id}` : null],
  );
  return id;
}

async function held(owner: string) {
  return (
    await assetPool.query(
      `SELECT asset_id,resource_id,position_key FROM mio_library_references
     WHERE owner_id=$1 AND consumer_kind='profile-avatar' ORDER BY asset_id`,
      [owner],
    )
  ).rows;
}
const expectedHolds = (owner: string, ids: string[]) =>
  ids.toSorted().map((id) => ({ asset_id: id, resource_id: owner, position_key: id }));

it('protects concurrent replacements and retains independent holds after clearing or recreating the asset store', async () => {
  const a = await account();
  const ids = await Promise.all(
    ['image/png', 'image/jpeg', 'IMAGE/WEBP'].map((type) => image(a.owner, type)),
  );
  const results = await Promise.all([...ids, ids[0]!].map((id) => a.patch(id)));
  expect(results.map((result) => result.status)).toEqual([200, 200, 200, 200]);
  expect(ids).toContain((await auth.profile(a.owner))!.avatarAssetId);
  expect(await held(a.owner)).toEqual(expectedHolds(a.owner, ids));
  expect((await a.patch(null)).status).toBe(200);
  expect((await auth.profile(a.owner))!.avatarAssetId).toBeNull();
  await assets.close();
  assets = await createAssetStore(assetDb.url);
  expect(await held(a.owner)).toEqual(expectedHolds(a.owner, ids));
  // Retention alone never authorizes a new selection through the general library resolver.
  expect(await history.resolve(a.owner, ids)).toEqual({
    items: ids.map((assetId) => ({ assetId, available: false })),
  });
});

it('rejects foreign, missing, pending, raw-less, and unsupported assets without writing a profile or hold', async () => {
  const a = await account();
  const inputs: [string, number][] = [
    [await image('someone-else'), 404],
    [randomUUID(), 404],
    [await image(a.owner, 'image/png', 'pending', false), 409],
    [await image(a.owner, 'image/png', 'ready', false), 409],
    [await image(a.owner, 'video/mp4'), 400],
    [await image(a.owner, 'image/gif'), 400],
  ];
  for (const [id, status] of inputs) expect((await a.patch(id)).status).toBe(status);
  expect(await held(a.owner)).toEqual([]);
  expect((await auth.profile(a.owner))!.avatarAssetId).toBeNull();
});

it('commits the hold before profile mutation and preserves it when the authentication write fails', async () => {
  const a = await account();
  const id = await image(a.owner);
  vi.spyOn(auth, 'updateProfile').mockImplementationOnce(async () => {
    expect(await held(a.owner)).toEqual(expectedHolds(a.owner, [id]));
    throw new Error('fixture-auth-write-failed');
  });
  expect((await a.patch(id)).status).toBe(503);
  expect((await auth.profile(a.owner))!.avatarAssetId).toBeNull();
  expect(await held(a.owner)).toEqual(expectedHolds(a.owner, [id]));
  expect((await a.patch(id)).status).toBe(200);
  expect(await held(a.owner)).toEqual(expectedHolds(a.owner, [id]));
});

it('keeps protection when the profile commits but its acknowledgement fails', async () => {
  const a = await account();
  const id = await image(a.owner);
  const update = auth.updateProfile;
  vi.spyOn(auth, 'updateProfile').mockImplementationOnce(async (owner, patch) => {
    await update(owner, patch);
    throw new Error('fixture-commit-ack-lost');
  });
  expect((await a.patch(id)).status).toBe(503);
  expect((await auth.profile(a.owner))!.avatarAssetId).toBe(id);
  expect(await held(a.owner)).toEqual(expectedHolds(a.owner, [id]));
});

it('retains the hold if the account is disabled between verification and profile update', async () => {
  const a = await account();
  const id = await image(a.owner);
  const update = auth.updateProfile;
  vi.spyOn(auth, 'updateProfile').mockImplementationOnce(async (owner, patch) => {
    expect(await held(owner)).toEqual(expectedHolds(owner, [id]));
    await auth.setUserDisabled(owner, true);
    return update(owner, patch);
  });
  expect((await a.patch(id)).status).toBe(401);
  expect(await auth.profile(a.owner)).toBeNull();
  expect(
    (await authPool.query('SELECT "avatarAssetId" FROM "user" WHERE id=$1', [a.owner])).rows,
  ).toEqual([{ avatarAssetId: null }]);
  expect(await held(a.owner)).toEqual(expectedHolds(a.owner, [id]));
});

it('rolls back a conflicting hold and never updates the authentication database', async () => {
  const a = await account();
  const id = await image(a.owner);
  const other = await image(a.owner);
  await assetPool.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
     VALUES($1,$2,$3,'profile-avatar',$2,$4)`,
    [randomUUID(), a.owner, other, id],
  );
  const update = vi.spyOn(auth, 'updateProfile');
  expect((await a.patch(id)).status).toBe(503);
  expect(update).not.toHaveBeenCalled();
  expect(await held(a.owner)).toEqual([
    { asset_id: other, resource_id: a.owner, position_key: id },
  ]);
  expect((await auth.profile(a.owner))!.avatarAssetId).toBeNull();
});

it('returns unavailable when a borrowed asset connection is lost and succeeds on an explicit retry', async () => {
  const a = await account();
  const id = await image(a.owner);
  const blocker = await assetPool.connect();
  await blocker.query('BEGIN');
  const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
    .rows[0]!.pid;
  await blocker.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE', [id]);
  const update = vi.spyOn(auth, 'updateProfile');
  const pending = a.patch(id);
  try {
    let holdPid: number | undefined;
    await vi.waitFor(
      async () => {
        const blocked = await assetPool.query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))
           AND application_name=$2 AND query LIKE 'SELECT * FROM mio_assets%'`,
          [blockerPid, assetDb.applicationName],
        );
        expect(blocked.rows).toHaveLength(1);
        holdPid = blocked.rows[0]!.pid;
      },
      { timeout: 4000 },
    );
    expect(
      (await assetPool.query('SELECT pg_terminate_backend($1) AS terminated', [holdPid])).rows,
    ).toEqual([{ terminated: true }]);
    expect((await pending).status).toBe(503);
    expect(update).not.toHaveBeenCalled();
    expect(await held(a.owner)).toEqual([]);
    expect((await auth.profile(a.owner))!.avatarAssetId).toBeNull();
    await blocker.query('COMMIT');
    expect((await a.patch(id)).status).toBe(200);
    expect(await held(a.owner)).toEqual(expectedHolds(a.owner, [id]));
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await pending;
  }
});
