import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import { packedAuthRuntime } from '../support/auth-runtime.ts';

// Production entry, built package and real sessions. Only the deletion snapshots are synthetic:
// no deletion endpoint or physical object is created, and no COS/media request is performed.
let database: Awaited<ReturnType<typeof authDatabase>>;
let runtime: Awaited<ReturnType<typeof packedAuthRuntime>>;
let pool: Pool;
let owner = '',
  cookie = '',
  foreignCookie = '';
const email = 'packed-personal-recycle@example.test';
const password = 'packed-recycle-password-strong-2026';
const rootName = '恢复目录';
const root = randomUUID(),
  child = randomUUID(),
  early = randomUUID();
const retained = randomUUID(),
  standalone = randomUUID(),
  asset = randomUUID();
const output = randomUUID(),
  history = randomUUID();
const folderBatch = randomUUID(),
  fileBatch = randomUUID(),
  historyBatch = randomUUID();
const earlyBatch = randomUUID(),
  requestId = randomUUID();
const restoreInput = { requestId, batchIds: [historyBatch, folderBatch, fileBatch] };
let receipt: unknown;
let immutable: unknown;

function call(path: string, body?: unknown, session = cookie) {
  return fetch(runtime.origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      origin: runtime.origin,
      ...(session ? { cookie: session } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function read(pending: Promise<Response>, status = 200) {
  const response = await pending;
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json();
}
function cookies(response: Response) {
  const value = response.headers
    .getSetCookie()
    .map((item) => item.split(';')[0])
    .join('; ');
  expect(value).not.toBe('');
  return value;
}
async function login() {
  const response = await call('/api/auth/sign-in/email', { email, password }, '');
  expect(response.status, await response.clone().text()).toBe(200);
  return cookies(response);
}
async function logicalSnapshot() {
  const tables = [
    'mio_assets',
    'mio_library_outputs',
    'mio_library_references',
    'mio_library_history',
    'mio_personal_items',
    'mio_personal_folders',
    'mio_library_recycle_batches',
    'mio_personal_recycle_batches',
    'mio_personal_recycle_folders',
    'mio_personal_recycle_items',
    'mio_library_restore_requests',
  ];
  const snapshot: Record<string, unknown> = {};
  for (const table of tables)
    snapshot[table] = (
      await pool.query(
        `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS rows FROM ${table} t`,
      )
    ).rows[0]!.rows;
  return snapshot;
}
async function unchangedMedia() {
  return (
    await pool.query(`SELECT
    (SELECT jsonb_agg(a ORDER BY id) FROM mio_assets a) AS assets,
    (SELECT jsonb_agg(o ORDER BY id) FROM mio_library_outputs o) AS outputs,
    (SELECT jsonb_agg(r ORDER BY id) FROM mio_library_references r) AS holds,
    (SELECT jsonb_agg(f ORDER BY batch_id,folder_id) FROM mio_personal_recycle_folders f) AS folders,
    (SELECT jsonb_agg(i ORDER BY batch_id,item_id) FROM mio_personal_recycle_items i) AS items`)
  ).rows[0];
}
async function assertVisible() {
  expect(await read(call('/api/v1/personal-library/nodes'))).toMatchObject({
    items: expect.arrayContaining([
      expect.objectContaining({ kind: 'folder', folderId: root, name: rootName }),
      expect.objectContaining({ kind: 'file', libraryItemId: standalone }),
    ]),
  });
  const items = await read(call('/api/v1/personal-library/nodes?folderId=' + child));
  expect(items.items.map((i: { libraryItemId: string }) => i.libraryItemId)).toEqual([retained]);
  const visibleHistory = await read(call('/api/v1/asset-history'));
  expect(visibleHistory.items).toEqual(
    expect.arrayContaining([expect.objectContaining({ historyId: history })]),
  );
  expect(
    (await read(call('/api/v1/recycle-bin'))).items.map((i: { batchId: string }) => i.batchId),
  ).toEqual([earlyBatch]);
  expect(await unchangedMedia()).toEqual(immutable);
}

beforeAll(async () => {
  database = await authDatabase();
  pool = new Pool({ connectionString: database.observerURL });
  const env = {
    PATH: process.env.PATH ?? '',
    MIO_AUTH_DATABASE_URL: database.url,
    MIO_AUTH_BASE_URL: 'http://127.0.0.1',
    MIO_AUTH_SECRET: randomBytes(40).toString('hex'),
    MIO_AUTH_ALLOWED_ORIGINS: '[]',
    MIO_ASSETS_DATABASE_URL: database.url,
  };
  for (const file of [
    'scripts/service/migrate-auth.ts',
    'scripts/service/migrate-assets.ts',
    'scripts/service/migrate-asset-library.ts',
    'scripts/service/migrate-personal-library.ts',
  ]) {
    const result = spawnSync(process.execPath, [file, '--apply'], {
      env,
      encoding: 'utf8',
      timeout: 30000,
    });
    expect(result.status, `${file} must migrate the isolated fixture`).toBe(0);
  }
  runtime = await packedAuthRuntime(database.url, '', 'unused', { personalLibrary: true });
  await runtime.start('database');
  const account = await read(
    call('/api/auth/sign-up/email', { name: 'Packed recycle owner', email, password }, ''),
  );
  owner = account.user.id;
  cookie = await login();
  const other = await call(
    '/api/auth/sign-up/email',
    { name: 'Other', email: 'packed-recycle-other@example.test', password },
    '',
  );
  expect(other.status).toBe(200);
  foreignCookie = cookies(other);
  // Existing closed deletion ingress is represented only inside this isolated schema.
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,staging_deleted_at)
    VALUES($1,$2,'original.png','image/png',95,$3,$4,'ready',now(),now())`,
    [asset, owner, 'staging/' + asset, 'raw/' + asset],
  );
  await pool.query(
    `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id,completed_at)
    VALUES($1,$2,'profile-fixture',$3,0,$4,'2026-01-01T00:00:00.123456Z')`,
    [output, owner, randomUUID(), asset],
  );
  await pool.query(
    `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,completed_at,source_snapshot,deleted_at)
    VALUES($1,$2,$3,$4,'original.png','image','2026-01-01T00:00:00.123456Z','{}',clock_timestamp()-interval '1 day')`,
    [history, owner, output, asset],
  );
  await pool.query(
    `INSERT INTO mio_library_recycle_batches(id,owner_id,history_id,state,deleted_at,expires_at)
    SELECT $1,owner_id,id,'open',deleted_at,deleted_at+interval '30 days' FROM mio_library_history WHERE id=$2`,
    [historyBatch, history],
  );
  await pool.query(
    `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,name_key,display_depth,deleted_at)
    VALUES($1,$3,NULL,$4,$4,2,clock_timestamp()-interval '1 day'),($2,$3,$1,'子目录','子目录',3,clock_timestamp()-interval '1 day')`,
    [root, child, owner, rootName],
  );
  const stamp = (
    await pool.query<{ at: string }>(
      'SELECT deleted_at::text AS at FROM mio_personal_folders WHERE id=$1',
      [root],
    )
  ).rows[0]!.at;
  await pool.query('UPDATE mio_personal_folders SET deleted_at=$2 WHERE id=$1', [child, stamp]);
  await pool.query(
    `INSERT INTO mio_personal_items(id,owner_id,folder_id,asset_id,name,name_key,deleted_at)
    VALUES($1,$4,$5,$6,'早删.png','早删.png',$7::timestamptz-interval '1 day'),
    ($2,$4,$5,$6,'保留.png','保留.png',$7),($3,$4,NULL,$6,'根文件.png','根文件.png',$7)`,
    [early, retained, standalone, owner, child, asset, stamp],
  );
  await pool.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
    SELECT id,$1,$2,'personal-library-item',resource,'source' FROM unnest($3::uuid[],$4::text[]) r(id,resource)`,
    [owner, asset, [randomUUID(), randomUUID(), randomUUID()], [early, retained, standalone]],
  );
  await pool.query(
    `INSERT INTO mio_personal_recycle_batches(id,owner_id,kind,root_folder_id,root_item_id,original_parent_id,deleted_at,expires_at)
    VALUES($1,$4,'folder',$5,NULL,NULL,$8,$8::timestamptz+interval '30 days'),
    ($2,$4,'file',NULL,$6,NULL,$8,$8::timestamptz+interval '30 days'),
    ($3,$4,'file',NULL,$7,$9,$8::timestamptz-interval '1 day',$8::timestamptz+interval '29 days')`,
    [folderBatch, fileBatch, earlyBatch, owner, root, standalone, early, stamp, child],
  );
  await pool.query(
    `INSERT INTO mio_personal_recycle_folders(batch_id,owner_id,folder_id,parent_id,name,name_key,display_depth)
    SELECT $1,owner_id,id,parent_id,name,name_key,display_depth FROM mio_personal_folders`,
    [folderBatch],
  );
  for (const [id, batch] of [
    [retained, folderBatch],
    [standalone, fileBatch],
    [early, earlyBatch],
  ])
    await pool.query(
      `INSERT INTO mio_personal_recycle_items(batch_id,owner_id,item_id,folder_id,asset_id,name,name_key)
      SELECT $1,owner_id,id,folder_id,asset_id,name,name_key FROM mio_personal_items WHERE id=$2`,
      [batch, id],
    );
  immutable = await unchangedMedia();
}, 45000);

afterAll(async () => {
  try {
    await runtime?.close();
  } finally {
    try {
      await pool?.end();
    } finally {
      await database?.close();
    }
  }
}, 30000);

it('restores all three kinds with real Cookie authentication and keeps earlier single deletions hidden', async () => {
  const before = await logicalSnapshot();
  await read(call('/api/v1/recycle-bin', undefined, ''), 401);
  expect((await read(call('/api/v1/recycle-bin', undefined, foreignCookie))).items).toEqual([]);
  await read(call('/api/v1/recycle-bin/restores', restoreInput, foreignCookie), 404);
  expect(await logicalSnapshot()).toEqual(before);
  const page = await read(call('/api/v1/recycle-bin'));
  expect(page.items.map((i: { kind: string }) => i.kind).sort()).toEqual([
    'file',
    'file',
    'folder',
    'history',
  ]);
  expect(JSON.stringify(page)).not.toContain('raw/');
  expect((await read(call('/api/v1/personal-library/nodes'))).items).toEqual([]);
  receipt = await read(call('/api/v1/recycle-bin/restores', restoreInput));
  expect(receipt).toMatchObject({
    items: [
      { kind: 'history', historyIds: [history] },
      { kind: 'folder', folderId: root, actualPath: [rootName] },
      { kind: 'file', libraryItemId: standalone, actualPath: [] },
    ],
  });
  await assertVisible();
});

it('persists exact receipts and restored visibility across a whole-process restart and real relogin', async () => {
  const before = await logicalSnapshot();
  await runtime.stop();
  await expect(
    fetch(runtime.origin + '/readyz', { signal: AbortSignal.timeout(300) }),
  ).rejects.toThrow();
  await runtime.start('database');
  expect(await read(call('/api/v1/recycle-bin/restores', restoreInput))).toEqual(receipt);
  await assertVisible();
  const old = cookie;
  await read(call('/api/auth/sign-out', {}));
  await read(call('/api/v1/recycle-bin', undefined, old), 401);
  cookie = await login();
  expect(cookie).not.toBe(old);
  expect(await read(call('/api/v1/recycle-bin/restores', restoreInput))).toEqual(receipt);
  await read(
    call('/api/v1/recycle-bin/restores', { ...restoreInput, requestId: randomUUID() }),
    409,
  );
  await read(call('/api/v1/recycle-bin/restores', { requestId, batchIds: [fileBatch] }), 409);
  expect(await logicalSnapshot()).toEqual(before);
  await assertVisible();
});

it('retains committed restoration after SIGKILL and keeps deletion and purge ingress closed', async () => {
  const before = await logicalSnapshot();
  await runtime.crash();
  await expect(
    fetch(runtime.origin + '/readyz', { signal: AbortSignal.timeout(300) }),
  ).rejects.toThrow();
  await runtime.start('database');
  cookie = await login();
  expect(await read(call('/api/v1/recycle-bin/restores', restoreInput))).toEqual(receipt);
  await assertVisible();
  for (const path of [
    '/api/v1/personal-library/deletions',
    '/api/v1/asset-history/deletions',
    '/api/v1/recycle-bin/purges',
    '/api/v1/recycle-bin/empty',
  ]) {
    const lifecycle = path.startsWith('/api/v1/recycle-bin/');
    const response = await fetch(runtime.origin + path, {
      method: 'POST',
      headers: {
        cookie,
        ...(lifecycle ? {} : { origin: runtime.origin }),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ requestId: randomUUID(), batchIds: [earlyBatch] }),
    });
    expect(response.status, path + ': ' + (await response.clone().text())).toBe(
      lifecycle ? 404 : 409,
    );
    expect(await response.json()).toMatchObject({
      error: { code: lifecycle ? 'NOT_FOUND' : 'DELETION_DISABLED' },
    });
  }
  expect(await logicalSnapshot()).toEqual(before);
  expect(
    (await pool.query('SELECT revision FROM mio_personal_items WHERE id=$1', [retained])).rows[0]!
      .revision,
  ).toBe('1');
});

it('rolls back a real in-flight restoration on process death and safely retries the same request after restart', async () => {
  const before = await logicalSnapshot();
  const input = { requestId: randomUUID(), batchIds: [earlyBatch] };
  const blocker = await pool.connect();
  let pending: Promise<unknown> | undefined;
  try {
    await blocker.query('BEGIN');
    // A SHARE table lock allows the initial receipt lookup and blocks only the final INSERT,
    // after the service has changed logical rows inside its still-uncommitted transaction.
    await blocker.query('LOCK TABLE mio_library_restore_requests IN SHARE MODE');
    const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
      .pid;
    pending = call('/api/v1/recycle-bin/restores', input).then(
      (response) => ({ status: response.status }),
      (error) => ({ error }),
    );
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              `SELECT 1 FROM pg_stat_activity
      WHERE application_name=$1 AND $2=ANY(pg_blocking_pids(pid))
      AND position('INSERT INTO mio_library_restore_requests' in query)>0`,
              [database.applicationName, pid],
            )
          ).rowCount,
        { timeout: 2000, interval: 15 },
      )
      .toBe(1);
    expect(await logicalSnapshot()).toEqual(before);
    await runtime.crash();
    expect(await pending).toHaveProperty('error');
    await blocker.query('ROLLBACK');
    await expect
      .poll(async () => logicalSnapshot(), { timeout: 2000, interval: 20 })
      .toEqual(before);
    await runtime.start('database');
    cookie = await login();
    const recovered = await read(call('/api/v1/recycle-bin/restores', input));
    expect(recovered).toMatchObject({
      items: [
        {
          kind: 'file',
          libraryItemId: early,
          actualParentId: child,
          actualPath: [rootName, '子目录'],
          fallbackToRoot: false,
        },
      ],
    });
    expect(await read(call('/api/v1/recycle-bin/restores', input))).toEqual(recovered);
    expect(await read(call('/api/v1/recycle-bin/restores', restoreInput))).toEqual(receipt);
    expect(
      (await pool.query('SELECT revision FROM mio_personal_items WHERE id=$1', [early])).rows[0]!
        .revision,
    ).toBe('1');
    expect(
      (await pool.query('SELECT count(*)::integer AS n FROM mio_library_restore_requests')).rows[0]!
        .n,
    ).toBe(2);
    expect(await unchangedMedia()).toEqual(immutable);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await pending;
  }
});
