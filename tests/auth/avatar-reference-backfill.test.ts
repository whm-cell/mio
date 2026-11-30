import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { authDatabase } from '../support/auth-database.ts';

const script = 'scripts/service/backfill-avatar-references.ts';
const privateBody = 'synthetic private SQL body must not appear';
function readOnly(url: string) {
  const target = new URL(url);
  target.searchParams.set(
    'options',
    (target.searchParams.get('options') ?? '') + ' -cdefault_transaction_read_only=on',
  );
  return target.toString();
}

async function fixture() {
  const auth = await authDatabase();
  let assetDatabase: Awaited<ReturnType<typeof authDatabase>>;
  try {
    assetDatabase = await authDatabase();
  } catch (error) {
    await auth.close();
    throw error;
  }
  const authentication = new Pool({ connectionString: auth.url });
  const assets = new Pool({ connectionString: assetDatabase.url });
  const children: { stop: () => void; exited: Promise<number | null> }[] = [];
  onTestFinished(async () => {
    for (const child of children) child.stop();
    await Promise.all(children.map((child) => child.exited));
    await Promise.all([authentication.end(), assets.end()]);
    await Promise.all([auth.close(), assetDatabase.close()]);
  });
  // Only the authoritative columns used by this slice. The script must never migrate auth.
  await authentication.query(
    `CREATE TABLE "user" (id text PRIMARY KEY, "avatarAssetId" text,
       disabled boolean NOT NULL DEFAULT false, name text NOT NULL DEFAULT 'private name')`,
  );
  await assets.query(assetSchemaSQL);
  await assets.query(assetLibrarySchemaSQL);
  const user = async (id: string, avatarAssetId: string | null = null, disabled = false) => {
    await authentication.query('INSERT INTO "user"(id,"avatarAssetId",disabled) VALUES($1,$2,$3)', [
      id,
      avatarAssetId,
      disabled,
    ]);
  };
  const asset = async (
    owner: string,
    options: { state?: string; raw?: boolean; contentType?: string } = {},
  ) => {
    const id = randomUUID();
    await assets.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
       VALUES($1,$2,'private.png',$3,3,$4,$5,$6,now())`,
      [
        id,
        owner,
        options.contentType ?? 'image/png',
        'stage/' + id,
        options.raw === false ? null : 'private/raw/' + id,
        options.state ?? 'ready',
      ],
    );
    return id;
  };
  const hold = async (
    owner: string,
    assetId: string,
    resourceId = owner,
    positionKey = assetId,
    consumerKind = 'profile-avatar',
  ) => {
    await assets.query(
      'INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,$2,$3,$4,$5,$6)',
      [randomUUID(), owner, assetId, consumerKind, resourceId, positionKey],
    );
  };
  const references = async () =>
    (await assets.query('SELECT * FROM mio_library_references ORDER BY id')).rows;
  const env = {
    ...process.env,
    MIO_AUTH_DATABASE_URL: auth.url,
    MIO_ASSETS_DATABASE_URL: assetDatabase.url,
    MIO_AUTH_SECRET: 'synthetic-unused-auth-secret',
    MIO_COS_SECRET_KEY: 'synthetic-unused-cos-secret',
  };
  const run = (apply: boolean, overrides: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(process.execPath, [script, ...(apply ? ['--apply'] : [])], {
      env: { ...env, ...overrides },
      encoding: 'utf8',
      timeout: 30000,
      killSignal: 'SIGKILL',
    });
    expect(result.error).toBeUndefined();
    expect(result.stdout + result.stderr).not.toContain(privateBody);
    expect(result.stdout + result.stderr).not.toContain(env.MIO_AUTH_SECRET);
    expect(result.stdout + result.stderr).not.toContain(env.MIO_COS_SECRET_KEY);
    return { code: result.status, error: result.stderr, report: JSON.parse(result.stdout) };
  };
  const start = () => {
    const child = spawn(process.execPath, [script, '--apply'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '',
      errors = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errors += chunk.toString();
    });
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 25000);
    const exited = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => {
        clearTimeout(watchdog);
        resolve(code);
      });
    });
    children.push({
      stop() {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      },
      exited,
    });
    return {
      child,
      exited,
      get errors() {
        return errors;
      },
      async result() {
        const code = await exited;
        expect(output + errors).not.toContain(privateBody);
        return { code, report: JSON.parse(output), error: errors };
      },
    };
  };
  return {
    auth,
    assetDatabase,
    authentication,
    assets,
    user,
    asset,
    hold,
    references,
    run,
    start,
    env,
  };
}

it('previews both databases read-only, includes disabled avatars and conservatively holds only valid current originals', async () => {
  const f = await fixture();
  const ready = await f.asset('!disabled', { contentType: 'IMAGE/JPEG' });
  const existing = await f.asset('existing', { contentType: 'image/webp' });
  const old = await f.asset('existing');
  const cleared = await f.asset('cleared');
  const deleted = await f.asset('deleted');
  await f.user('!disabled', ready, true);
  await f.user('existing', existing);
  await f.user('cleared');
  await f.user('non-uuid', 'legacy/raw/not-an-asset');
  await f.user('missing', randomUUID());
  await f.user('foreign', await f.asset('other-owner'));
  await f.user('pending', await f.asset('pending', { state: 'pending' }));
  await f.user('no-raw', await f.asset('no-raw', { raw: false }));
  await f.user('wrong-type', await f.asset('wrong-type', { contentType: 'image/gif' }));
  await f.hold('existing', existing);
  await f.hold('existing', old);
  await f.hold('cleared', cleared);
  await f.hold('deleted', deleted);
  await f.hold('unrelated', deleted, 'unrelated', 'input', 'compute-task');
  const before = await f.references();
  const users = (await f.authentication.query('SELECT * FROM "user" ORDER BY id')).rows;
  const originals = (await f.assets.query('SELECT * FROM mio_assets ORDER BY id')).rows;
  const preview = f.run(false, {
    MIO_AUTH_DATABASE_URL: readOnly(f.auth.url),
    MIO_ASSETS_DATABASE_URL: readOnly(f.assetDatabase.url),
  });
  expect(preview.code, preview.error).toBe(2);
  expect(preview.report).toMatchObject({
    mode: 'preview',
    status: 'incomplete',
    scanned: 9,
    current: 8,
    missing: 6,
    bound: 0,
    covered: 1,
    invalid: 6,
    conflict: 0,
    references_scanned: 4,
    retained_noncurrent: 3,
    invalid_reference: 0,
  });
  expect(await f.references()).toEqual(before);
  const first = f.run(true);
  expect(first.code, first.error).toBe(2);
  expect(first.report).toMatchObject({
    mode: 'apply',
    scanned: 9,
    current: 8,
    missing: 6,
    bound: 1,
    covered: 2,
    invalid: 6,
    conflict: 0,
    retained_noncurrent: 3,
  });
  expect(first.report.details).toEqual(
    expect.arrayContaining([
      { source: 'user', id: 'non-uuid', code: 'AVATAR_ID_INVALID' },
      expect.objectContaining({ id: 'foreign', code: 'ASSET_NOT_FOUND' }),
      expect.objectContaining({ id: 'pending', code: 'ASSET_NOT_READY' }),
      expect.objectContaining({ id: 'no-raw', code: 'ASSET_NOT_READY' }),
      expect.objectContaining({ id: 'wrong-type', code: 'ASSET_INVALID_TYPE' }),
    ]),
  );
  expect(JSON.stringify(preview.report)).not.toContain('legacy/raw/not-an-asset');
  expect(JSON.stringify(first.report)).not.toContain('legacy/raw/not-an-asset');
  const after = await f.references();
  expect(after).toHaveLength(before.length + 1);
  expect(after).toEqual(expect.arrayContaining(before));
  expect(after).toContainEqual(
    expect.objectContaining({
      owner_id: '!disabled',
      consumer_kind: 'profile-avatar',
      resource_id: '!disabled',
      asset_id: ready,
      position_key: ready,
    }),
  );
  expect(f.run(true).report).toMatchObject({ bound: 0, missing: 5, covered: 2, invalid: 6 });
  expect(await f.references()).toEqual(after);
  expect((await f.authentication.query('SELECT * FROM "user" ORDER BY id')).rows).toEqual(users);
  expect((await f.assets.query('SELECT * FROM mio_assets ORDER BY id')).rows).toEqual(originals);
  for (const table of [
    'mio_library_history',
    'mio_library_outputs',
    'mio_library_deletion_requests',
    'mio_library_recycle_batches',
  ])
    expect((await f.assets.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
});

it('uses explicit READ ONLY transactions even on writable connections, including the reverse reference scan', async () => {
  const f = await fixture();
  const asset = await f.asset('owner');
  await f.user('owner', asset);
  await f.hold('owner', asset);
  const requireReadOnly = `CREATE FUNCTION require_read_only() RETURNS boolean LANGUAGE plpgsql AS $$
    BEGIN IF current_setting('transaction_read_only') <> 'on' THEN RAISE EXCEPTION 'not read only'; END IF; RETURN true; END $$`;
  await f.authentication.query(requireReadOnly);
  await f.assets.query(requireReadOnly);
  await f.authentication.query(`ALTER TABLE "user" RENAME TO preview_user;
    CREATE VIEW "user" AS SELECT * FROM preview_user WHERE require_read_only()`);
  await f.assets.query(`ALTER TABLE mio_assets RENAME TO preview_assets;
    CREATE VIEW mio_assets AS SELECT * FROM preview_assets WHERE require_read_only();
    ALTER TABLE mio_library_references RENAME TO preview_references;
    CREATE VIEW mio_library_references AS SELECT * FROM preview_references WHERE require_read_only()`);
  const preview = f.run(false);
  expect(preview.code, preview.error).toBe(0);
  expect(preview.report).toMatchObject({
    status: 'observed',
    scanned: 1,
    current: 1,
    covered: 1,
    missing: 0,
    bound: 0,
    references_scanned: 1,
    cleanup_failures: 0,
  });
});

it('pages auth text keys and held reference UUIDs beyond 100 with a constant-size diagnostic sample', async () => {
  const f = await fixture();
  await f.user('', await f.asset(''), true);
  const badAvatar = 'bad-avatar-' + 'x'.repeat(10000);
  await f.authentication.query(
    `INSERT INTO "user"(id,"avatarAssetId",disabled)
     SELECT '!user-'||lpad(n::text,3,'0'),$1,true FROM generate_series(1,205) n`,
    [badAvatar],
  );
  const retained = await f.asset('gone');
  await f.assets.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
     SELECT gen_random_uuid(),'gone-'||n,$1::text::uuid,'profile-avatar','gone-'||n,$1::text FROM generate_series(1,205) n`,
    [retained],
  );
  const result = f.run(true);
  expect(result.code, result.error).toBe(2);
  expect(result.report).toMatchObject({
    scanned: 206,
    current: 206,
    missing: 1,
    bound: 1,
    covered: 1,
    invalid: 205,
    references_scanned: 206,
    retained_noncurrent: 205,
    invalid_reference: 0,
    omitted_details: 310,
  });
  expect(result.report.details).toHaveLength(100);
  expect(JSON.stringify(result.report)).not.toContain(badAvatar);
  expect(JSON.stringify(result.report)).not.toContain('bad-avatar-');
  expect(
    result.report.details.every((detail: { assetId?: string }) => detail.assetId === undefined),
  ).toBe(true);
  expect(
    result.report.details.every(
      (detail: { id: string; assetId?: string }) =>
        detail.id.length <= 128 && (detail.assetId?.length ?? 0) <= 128,
    ),
  ).toBe(true);
  expect(JSON.stringify(result.report).length).toBeLessThan(30000);
  expect(
    (await f.assets.query("SELECT * FROM mio_library_references WHERE owner_id=''")).rowCount,
  ).toBe(1);
  expect(f.run(true).report).toMatchObject({ bound: 0, missing: 0, scanned: 206, invalid: 205 });
});

it('preserves conflicting positions and malformed references without counting them as coverage', async () => {
  const f = await fixture();
  const avatar = await f.asset('owner'),
    wrong = await f.asset('owner');
  await f.user('owner', avatar);
  await f.hold('owner', wrong, 'owner', avatar);
  await f.hold('owner', avatar, 'wrong-resource', 'not-an-asset-id');
  const before = await f.references();
  for (const apply of [false, true]) {
    const result = f.run(apply);
    expect(result.code, result.error).toBe(2);
    expect(result.report).toMatchObject({
      current: 1,
      covered: 0,
      missing: 0,
      bound: 0,
      invalid: 0,
      conflict: 1,
      references_scanned: 2,
      invalid_reference: 2,
      retained_noncurrent: 0,
    });
    expect(await f.references()).toEqual(before);
  }
});

it('rereads a concurrently updated auth source after its FOR SHARE wait', async () => {
  const f = await fixture();
  const original = await f.asset('owner'),
    replacement = await f.asset('owner');
  await f.user('owner', original);
  const writer = await f.authentication.connect();
  await writer.query('BEGIN');
  const pid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await writer.query('UPDATE "user" SET "avatarAssetId"=$1 WHERE id=$2', [replacement, 'owner']);
  const child = f.start();
  try {
    await vi.waitFor(
      async () => {
        expect(
          (
            await f.authentication.query(
              `SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))
         AND query LIKE 'SELECT id,"avatarAssetId" FROM "user"%'`,
              [pid],
            )
          ).rowCount,
        ).toBeGreaterThan(0);
      },
      { timeout: 4000 },
    );
    await writer.query('COMMIT');
    const result = await child.result();
    expect(result.code, result.error).toBe(0);
    expect(result.report).toMatchObject({ current: 1, covered: 1, bound: 1, invalid: 0 });
    expect(await f.references()).toEqual([
      expect.objectContaining({ asset_id: replacement, position_key: replacement }),
    ]);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
});

it('keeps the auth source locked through asset commit, then retains the old hold after clearing', async () => {
  const f = await fixture();
  const avatar = await f.asset('owner');
  await f.user('owner', avatar);
  const blocker = await f.assets.connect();
  const writer = await f.authentication.connect();
  await blocker.query('BEGIN');
  const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
    .rows[0]!.pid;
  await blocker.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE', [avatar]);
  const writerPid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
    .pid;
  const child = f.start();
  let update: Promise<unknown> | undefined;
  try {
    await vi.waitFor(
      async () => {
        expect(
          (
            await f.assets.query(
              "SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query LIKE 'SELECT * FROM mio_assets%'",
              [blockerPid],
            )
          ).rowCount,
        ).toBeGreaterThan(0);
      },
      { timeout: 4000 },
    );
    update = writer.query('UPDATE "user" SET "avatarAssetId"=NULL WHERE id=$1', ['owner']);
    await vi.waitFor(
      async () => {
        expect(
          (
            await f.authentication.query(
              `SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND cardinality(pg_blocking_pids(pid))>0`,
              [writerPid],
            )
          ).rowCount,
        ).toBe(1);
      },
      { timeout: 2000 },
    );
    expect(await f.references()).toEqual([]);
    await blocker.query('COMMIT');
    await update;
    expect((await child.result()).code).toBe(0);
    expect(await f.references()).toEqual([
      expect.objectContaining({ asset_id: avatar, position_key: avatar }),
    ]);
    const again = f.run(true);
    expect(again.code, again.error).toBe(0);
    expect(again.report).toMatchObject({ current: 0, bound: 0, retained_noncurrent: 1 });
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await update;
    writer.release();
  }
});

it('locks only the current user and uses fresh replacements, additions and deletions within the same page', async () => {
  const f = await fixture();
  const first = await f.asset('a');
  const old = await f.asset('b'),
    replacement = await f.asset('b');
  const removed = await f.asset('c'),
    added = await f.asset('d');
  await f.user('a', first);
  await f.user('b', old);
  await f.user('c', removed);
  await f.user('d');
  const blocker = await f.assets.connect();
  const writer = await f.authentication.connect();
  await blocker.query('BEGIN');
  const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await blocker.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE', [first]);
  await writer.query('SET statement_timeout=2000');
  const child = f.start();
  try {
    await vi.waitFor(
      async () => {
        expect(
          (
            await f.assets.query(
              "SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query LIKE 'SELECT * FROM mio_assets%'",
              [pid],
            )
          ).rowCount,
        ).toBeGreaterThan(0);
      },
      { timeout: 4000 },
    );
    // These peers were in the initial page but must not be locked with user a.
    await writer.query('UPDATE "user" SET "avatarAssetId"=$1 WHERE id=$2', [replacement, 'b']);
    await writer.query('DELETE FROM "user" WHERE id=$1', ['c']);
    await writer.query('UPDATE "user" SET "avatarAssetId"=$1 WHERE id=$2', [added, 'd']);
    await blocker.query('COMMIT');
    const result = await child.result();
    expect(result.code, result.error).toBe(0);
    expect(result.report).toMatchObject({
      scanned: 4,
      current: 3,
      covered: 3,
      missing: 3,
      bound: 3,
      invalid: 0,
    });
    const held = (await f.references()).map((row: { asset_id: string }) => row.asset_id);
    expect(held.sort()).toEqual([first, replacement, added].sort());
    expect(held).not.toContain(old);
    expect(held).not.toContain(removed);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    writer.release();
  }
});

it('retains confirmed holds after a later SQL failure and resumes idempotently without leaking the error body', async () => {
  const f = await fixture();
  const first = await f.asset('a'),
    later = await f.asset('b');
  await f.user('a', first);
  await f.user('b', later);
  await f.assets.query(`CREATE FUNCTION fail_avatar_hold() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION '${privateBody}'; END $$;
    CREATE TRIGGER fail_avatar_hold BEFORE INSERT ON mio_library_references
    FOR EACH ROW WHEN (NEW.owner_id='b') EXECUTE FUNCTION fail_avatar_hold()`);
  const failed = f.run(true);
  expect(failed.code).toBe(2);
  expect(failed.report).toMatchObject({
    status: 'incomplete',
    phase: 'users',
    errorCode: 'P0001',
    current: 2,
    missing: 2,
    bound: 1,
    covered: 1,
    cleanup_failures: 0,
  });
  expect(await f.references()).toEqual([
    expect.objectContaining({ owner_id: 'a', asset_id: first }),
  ]);
  await f.assets.query(
    'DROP TRIGGER fail_avatar_hold ON mio_library_references; DROP FUNCTION fail_avatar_hold()',
  );
  const resumed = f.run(true);
  expect(resumed.code, resumed.error).toBe(0);
  expect(resumed.report).toMatchObject({
    status: 'observed',
    current: 2,
    covered: 2,
    missing: 1,
    bound: 1,
  });
  const holds = await f.references();
  expect(f.run(true).report).toMatchObject({ bound: 0, missing: 0, covered: 2 });
  expect(await f.references()).toEqual(holds);
});

it('reports an externally committed bind conflict and retains previous holds without overwriting the conflict', async () => {
  const f = await fixture();
  const first = await f.asset('a'),
    later = await f.asset('b'),
    wrong = await f.asset('b');
  await f.user('a', first);
  await f.user('b', later);
  const blocker = await f.assets.connect();
  await blocker.query('BEGIN');
  const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await blocker.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE', [later]);
  const child = f.start();
  try {
    // The observational read has seen no hold, and the real hold now waits on its asset lock.
    await vi.waitFor(
      async () => {
        expect(
          (
            await f.assets.query(
              "SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query LIKE 'SELECT * FROM mio_assets%'",
              [pid],
            )
          ).rowCount,
        ).toBe(1);
      },
      { timeout: 4000 },
    );
    await f.hold('b', wrong, 'b', later);
    await blocker.query('COMMIT');
    const result = await child.result();
    expect(result.code, result.error).toBe(2);
    expect(result.report).toMatchObject({
      current: 2,
      missing: 2,
      bound: 1,
      covered: 1,
      conflict: 1,
      invalid: 0,
    });
    expect(await f.references()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ owner_id: 'a', asset_id: first }),
        expect.objectContaining({ owner_id: 'b', asset_id: wrong, position_key: later }),
      ]),
    );
    expect(await f.references()).toHaveLength(2);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});

it('reports a disconnected borrowed hold client without an unhandled error or losing earlier protection', async () => {
  const f = await fixture();
  const first = await f.asset('a'),
    later = await f.asset('b');
  await f.user('a', first);
  await f.user('b', later);
  const blocker = await f.assets.connect();
  await blocker.query('BEGIN');
  const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
  await blocker.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE', [later]);
  const child = f.start();
  try {
    let holdPid: number | undefined;
    await vi.waitFor(
      async () => {
        const blocked = await f.assets.query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))
         AND application_name=$2 AND query LIKE 'SELECT * FROM mio_assets%'`,
          [pid, f.assetDatabase.applicationName],
        );
        expect(blocked.rows).toHaveLength(1);
        holdPid = blocked.rows[0]!.pid;
      },
      { timeout: 4000 },
    );
    expect(await f.references()).toEqual([expect.objectContaining({ asset_id: first })]);
    // Terminate only the borrowed backend proven to belong to this isolated test schema.
    expect(
      (await f.assets.query('SELECT pg_terminate_backend($1) AS terminated', [holdPid])).rows,
    ).toEqual([{ terminated: true }]);
    const result = await child.result();
    expect(result.code).toBe(2);
    expect(result.error).toBe('AVATAR_REFERENCE_BACKFILL_FAILED\n');
    expect(result.report).toMatchObject({
      status: 'incomplete',
      phase: 'users',
      bound: 1,
      covered: 1,
      cleanup_failures: 0,
    });
    expect(await f.references()).toEqual([expect.objectContaining({ asset_id: first })]);
    await blocker.query('COMMIT');
    expect(f.run(true).report).toMatchObject({ bound: 1, covered: 2, missing: 1 });
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});

it.each(['SIGINT', 'SIGTERM'] as const)(
  'stops safely on %s after a blocked source read without starting a hold',
  async (signal) => {
    const f = await fixture();
    const avatar = await f.asset('owner');
    await f.user('owner', avatar);
    const blocker = await f.authentication.connect();
    await blocker.query('BEGIN');
    const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
      .pid;
    await blocker.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', ['owner']);
    const child = f.start();
    try {
      await vi.waitFor(
        async () => {
          expect(
            (
              await f.authentication.query(
                `SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))
         AND query LIKE 'SELECT id,"avatarAssetId" FROM "user"%'`,
                [pid],
              )
            ).rowCount,
          ).toBeGreaterThan(0);
        },
        { timeout: 4000 },
      );
      expect(child.child.kill(signal)).toBe(true);
      await vi.waitFor(() =>
        expect(child.errors).toContain('AVATAR_REFERENCE_BACKFILL_INTERRUPTING'),
      );
      await blocker.query('COMMIT');
      const result = await child.result();
      expect(result.code, result.error).toBe(2);
      expect(result.report).toMatchObject({
        status: 'incomplete',
        phase: 'users',
        signal,
        bound: 0,
        covered: 0,
        cleanup_failures: 0,
      });
      expect(await f.references()).toEqual([]);
      expect((await f.authentication.query('SELECT "avatarAssetId" FROM "user"')).rows).toEqual([
        { avatarAssetId: avatar },
      ]);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  },
);

it.each(['commit', 'timeout'] as const)(
  'retains committed holds and bounds SIGTERM during an in-flight hold ending in %s',
  async (outcome) => {
    const f = await fixture();
    const first = await f.asset('a'),
      blocked = await f.asset('b');
    await f.user('a', first);
    await f.user('b', blocked);
    const blocker = await f.assets.connect();
    await blocker.query('BEGIN');
    const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
      .pid;
    await blocker.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE', [blocked]);
    const child = f.start();
    try {
      await vi.waitFor(
        async () => {
          expect(
            (
              await f.assets.query(
                "SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query LIKE 'SELECT * FROM mio_assets%'",
                [pid],
              )
            ).rowCount,
          ).toBeGreaterThan(0);
        },
        { timeout: 4000 },
      );
      expect(await f.references()).toEqual([expect.objectContaining({ asset_id: first })]);
      expect(child.child.kill('SIGTERM')).toBe(true);
      await vi.waitFor(() =>
        expect(child.errors).toContain('AVATAR_REFERENCE_BACKFILL_INTERRUPTING'),
      );
      if (outcome === 'commit') await blocker.query('COMMIT');
      // In the timeout case the blocker stays open: termination must still be bounded.
      const result = await child.result();
      expect(result.code, result.error).toBe(2);
      expect(result.report).toMatchObject({
        status: 'incomplete',
        phase: 'users',
        signal: 'SIGTERM',
        errorCode: outcome === 'timeout' ? '55P03' : null,
        bound: outcome === 'timeout' ? 1 : 2,
        covered: outcome === 'timeout' ? 1 : 2,
        cleanup_failures: 0,
      });
      const committed = await f.references();
      expect(committed).toContainEqual(expect.objectContaining({ asset_id: first }));
      expect(committed).toHaveLength(outcome === 'timeout' ? 1 : 2);
      if (outcome === 'commit')
        expect(committed).toContainEqual(expect.objectContaining({ asset_id: blocked }));
      await blocker.query('COMMIT');
      const retry = f.run(true);
      expect(retry.code, retry.error).toBe(0);
      expect(retry.report).toMatchObject({
        bound: outcome === 'timeout' ? 1 : 0,
        covered: 2,
        missing: outcome === 'timeout' ? 1 : 0,
      });
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  },
);

it('rejects missing source schema before holding anything and does not create or migrate tables', async () => {
  const f = await fixture();
  await f.user('owner', await f.asset('owner'));
  await f.authentication.query('ALTER TABLE "user" DROP COLUMN "avatarAssetId"');
  const result = f.run(true);
  expect(result.code).toBe(2);
  expect(result.report).toMatchObject({
    status: 'incomplete',
    phase: 'auth-schema',
    errorCode: '42703',
    bound: 0,
  });
  expect(await f.references()).toEqual([]);
});

it.each(['MIO_AUTH_DATABASE_URL', 'MIO_ASSETS_DATABASE_URL'])(
  'requires explicit %s without fallback or exposing URL credentials',
  (missing) => {
    const secret = 'synthetic-password-must-not-appear';
    const target = 'postgresql://synthetic:' + secret + '@invalid.example/unused';
    const result = spawnSync(process.execPath, [script], {
      env: {
        ...process.env,
        MIO_AUTH_DATABASE_URL: target,
        MIO_ASSETS_DATABASE_URL: target,
        DATABASE_URL: target,
        [missing]: undefined,
      },
      encoding: 'utf8',
      timeout: 5000,
      killSignal: 'SIGKILL',
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'incomplete',
      phase: 'config',
      bound: 0,
    });
    expect(result.stderr + result.stdout).not.toContain(secret);
    expect(result.stderr + result.stdout).not.toContain('invalid.example');
  },
);

it.each([['--unknown'], ['--apply', '--apply'], ['--apply', '--unknown']])(
  'rejects unsupported or duplicate write flags: %j',
  (...args) => {
    const result = spawnSync(process.execPath, [script, ...args], {
      env: { ...process.env, MIO_AUTH_DATABASE_URL: undefined, MIO_ASSETS_DATABASE_URL: undefined },
      encoding: 'utf8',
      timeout: 5000,
      killSignal: 'SIGKILL',
    });
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'incomplete',
      phase: 'arguments',
      bound: 0,
    });
  },
);
