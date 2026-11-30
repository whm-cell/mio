import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { mediaObjectPrefix } from '@mio/compute-contracts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { authDatabase } from '../support/auth-database.ts';

const script = 'scripts/service/backfill-media-dependencies.ts';
const privateBody = 'private-key-and-SQL-must-never-appear';
const firstId = '00000000-0000-4000-8000-000000000001';
const laterId = '00000000-0000-4000-8000-000000000002';
function readOnly(url: string) {
  const target = new URL(url);
  target.searchParams.set(
    'options',
    (target.searchParams.get('options') ?? '') + ' -cdefault_transaction_read_only=on',
  );
  return target.toString();
}
type Report = {
  status: string;
  phase: string;
  bound_refs: number;
  bound_deps: number;
  details: { source: string; id: string; code: string }[];
  [key: string]: unknown;
};
async function fixture() {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.observerURL, connectionTimeoutMillis: 5000 });
  let connectionFailed = false;
  const disconnected = () => {
    connectionFailed = true;
  };
  pool.on('error', disconnected);
  pool.on('connect', (client) => client.on('error', disconnected));
  const children: { stop: () => void; exited: Promise<number | null> }[] = [];
  onTestFinished(async () => {
    for (const child of children) child.stop();
    await Promise.all(children.map((child) => child.exited));
    await pool.end();
    await database.close();
    expect(connectionFailed).toBe(false);
  });
  await pool.query(assetSchemaSQL);
  await pool.query(computeSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  const env = { ...process.env, MIO_ASSETS_DATABASE_URL: database.url };
  const decode = (code: number | null, output: string, error: string) => {
    expect(output + error).not.toContain(privateBody);
    return { code, error, report: JSON.parse(output) as Report };
  };
  const run = (apply = false, overrides: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(process.execPath, [script, ...(apply ? ['--apply'] : [])], {
      env: { ...env, ...overrides },
      encoding: 'utf8',
      timeout: 30000,
      killSignal: 'SIGKILL',
    });
    expect(result.error).toBeUndefined();
    return decode(result.status, result.stdout, result.stderr);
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
    const watchdog = setTimeout(() => child.kill('SIGKILL'), 30000);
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
      get errors() {
        return errors;
      },
      async result() {
        return decode(await exited, output, errors);
      },
    };
  };
  const asset = async (
    owner = 'owner',
    id = randomUUID(),
    options: {
      kind?: string;
      name?: string;
      key?: string;
      type?: string;
      state?: string;
      etag?: string;
    } = {},
  ) => {
    const key = options.key ?? `mio/raw/${id}/${id}`;
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at,asset_kind)
       VALUES($1,$2,$3,$4,3,NULL,$5,$6,$7,now(),$8)`,
      [
        id,
        owner,
        options.name ?? 'source.mp4',
        options.type ?? 'video/mp4',
        key,
        options.state ?? 'ready',
        options.etag ?? 'source-etag',
        options.kind ?? 'original',
      ],
    );
    return { assetId: id, key, sizeBytes: 3, etag: options.etag ?? 'source-etag' };
  };
  const intent = async (
    id: string,
    owner = 'owner',
    state: 'pending' | 'linked' | 'rejected' = 'pending',
  ) => {
    await pool.query(
      `INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile,job_id,error_code)
       VALUES($1,$2,'ordinary',$3,$4)`,
      [
        id,
        owner,
        state === 'linked' ? randomUUID() : null,
        state === 'rejected' ? 'INPUT_INVALID' : null,
      ],
    );
  };
  const job = async (
    source: Awaited<ReturnType<typeof asset>>,
    options: {
      owner?: string;
      id?: string;
      profile?: 'ordinary' | 'canvas';
      operation?: string;
      state?: string;
    } = {},
  ) => {
    const id = options.id ?? randomUUID(),
      attemptId = randomUUID();
    const owner = options.owner ?? 'owner',
      profile = options.profile ?? 'ordinary';
    await pool.query(
      `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,profile,state,attempt,attempt_id,command_id)
       VALUES($1,$2,$3,'hash',$4,$5,$6,'standard-media',$7,1,$8,$9)`,
      [
        id,
        owner,
        randomUUID(),
        options.operation ?? 'video.derivatives',
        JSON.stringify({ profile }),
        JSON.stringify([source]),
        options.state ?? 'succeeded',
        attemptId,
        randomUUID(),
      ],
    );
    const plans: [string, string, string][] = [
      ['preview.mp4', 'preview', 'video/mp4'],
      ['poster.jpg', 'poster', 'image/jpeg'],
      ['master.m3u8', 'hls', 'application/vnd.apple.mpegurl'],
      [
        profile === 'ordinary' ? 'sub-ordinary.m3u8' : 'sub-720.m3u8',
        'hls',
        'application/vnd.apple.mpegurl',
      ],
      [profile === 'ordinary' ? 'sub-ordinary0.ts' : 'seg-720-000.ts', 'segment', 'video/mp2t'],
    ];
    const files: { assetId: string; name: string; key: string }[] = [];
    for (const [ordinal, [name, role, type]] of plans.entries()) {
      const key = mediaObjectPrefix(id, attemptId) + name;
      const child = await asset(owner, randomUUID(), {
        kind: 'derived',
        name,
        key,
        type,
        etag: 'file-etag',
      });
      await pool.query(
        `INSERT INTO mio_media_files(asset_id,job_id,name,role,object_key,size_bytes,etag,sha256,content_type,ordinal)
         VALUES($1,$2,$3,$4,$5,3,'file-etag',$6,$7,$8)`,
        [child.assetId, id, name, role, key, 'a'.repeat(64), type, ordinal],
      );
      files.push({ assetId: child.assetId, name, key });
    }
    return { id, source, owner, files };
  };
  const reference = async (id: string, owner = 'owner', resource = id, position = 'ordinary') => {
    await pool.query(
      `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
       VALUES($1,$2,$3,'asset-derivative-intent',$4,$5)`,
      [randomUUID(), owner, id, resource, position],
    );
  };
  const dependency = async (
    j: Awaited<ReturnType<typeof job>>,
    options: {
      source?: string;
      asset?: string;
      jobId?: string;
      position?: string;
      owner?: string;
    } = {},
  ) => {
    await pool.query(
      `INSERT INTO mio_library_media_dependencies(id,owner_id,source_asset_id,asset_id,media_job_id,position_key)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [
        randomUUID(),
        options.owner ?? j.owner,
        options.source ?? j.source.assetId,
        options.asset ?? j.files[0]!.assetId,
        options.jobId ?? j.id,
        options.position ?? j.files[0]!.name,
      ],
    );
  };
  const references = async () =>
    (await pool.query('SELECT * FROM mio_library_references ORDER BY id')).rows;
  const dependencies = async () =>
    (await pool.query('SELECT * FROM mio_library_media_dependencies ORDER BY id')).rows;
  const blocked = async (blocker: PoolClient, query: string) => {
    const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
      .pid;
    let childPid: number | undefined;
    await vi.waitFor(
      async () => {
        const rows = (
          await pool.query<{ pid: number }>(
            `SELECT pid FROM pg_stat_activity WHERE application_name=$1
         AND $2=ANY(pg_blocking_pids(pid)) AND query LIKE $3`,
            [database.applicationName, pid, query],
          )
        ).rows;
        expect(rows).toHaveLength(1);
        childPid = rows[0]!.pid;
      },
      { timeout: 4000 },
    );
    return childPid!;
  };
  return {
    database,
    pool,
    run,
    start,
    asset,
    intent,
    job,
    reference,
    dependency,
    references,
    dependencies,
    blocked,
  };
}

it('previews with enforced read-only transactions and applies both profiles idempotently without history or permanent job roots', async () => {
  const f = await fixture();
  const source = await f.asset();
  await f.intent(source.assetId);
  await f.job(source);
  await f.job(source, { profile: 'canvas' });
  await f.job(source, { operation: 'video.trim' });
  const preview = f.run(false, { MIO_ASSETS_DATABASE_URL: readOnly(f.database.url) });
  expect(preview.code, preview.error).toBe(2);
  expect(preview.report).toMatchObject({
    mode: 'preview',
    pending_intents: 1,
    derivative_jobs: 2,
    files: 10,
    missing_reference: 1,
    missing_dependency: 10,
    bound_refs: 0,
    bound_deps: 0,
    invalid_source: 0,
    invalid_file: 0,
    conflict: 0,
  });
  expect(await f.references()).toEqual([]);
  expect(await f.dependencies()).toEqual([]);
  const denied = f.run(true, { MIO_ASSETS_DATABASE_URL: readOnly(f.database.url) });
  expect(denied.code).toBe(2);
  expect(denied.report).toMatchObject({ errorCode: '25006', bound_refs: 0, bound_deps: 0 });
  const applied = f.run(true);
  expect(applied.code, applied.error).toBe(0);
  expect(applied.report).toMatchObject({
    status: 'observed',
    bound_refs: 1,
    bound_deps: 10,
    covered_deps: 10,
  });
  const refs = await f.references(),
    deps = await f.dependencies();
  expect(refs).toEqual([
    expect.objectContaining({
      consumer_kind: 'asset-derivative-intent',
      resource_id: source.assetId,
      position_key: 'ordinary',
    }),
  ]);
  expect(deps).toHaveLength(10);
  const versions = () =>
    f.pool.query(
      'SELECT id,xmin::text AS revision FROM mio_library_media_dependencies ORDER BY id',
    );
  const beforeVersions = (await versions()).rows;
  await f.pool
    .query(`CREATE FUNCTION reject_existing_dependency_update() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'replay must not update existing rows'; END $$;
    CREATE TRIGGER reject_existing_dependency_update BEFORE UPDATE ON mio_library_media_dependencies
    FOR EACH ROW EXECUTE FUNCTION reject_existing_dependency_update()`);
  const replay = f.run(true);
  expect(replay.code, replay.error).toBe(0);
  expect(replay.report).toMatchObject({
    status: 'observed',
    bound_refs: 0,
    bound_deps: 0,
    missing_reference: 0,
    missing_dependency: 0,
  });
  expect(await f.references()).toEqual(refs);
  expect(await f.dependencies()).toEqual(deps);
  expect((await versions()).rows).toEqual(beforeVersions);
  await f.pool.query('DELETE FROM mio_library_media_dependencies WHERE id=$1', [deps[0]!.id]);
  const retainedVersions = (await versions()).rows;
  const partial = f.run(true);
  expect(partial.code, partial.error).toBe(0);
  expect(partial.report).toMatchObject({ status: 'observed', bound_deps: 1, bound_refs: 0 });
  expect(await f.dependencies()).toHaveLength(10);
  const afterPartial = (await versions()).rows;
  expect(afterPartial).toEqual(expect.arrayContaining(retainedVersions));
  expect((await f.pool.query('SELECT * FROM mio_library_history')).rows).toEqual([]);
  expect((await f.pool.query('SELECT * FROM mio_library_outputs')).rows).toEqual([]);
  expect(f.run().code).toBe(0);
});

it('holds only current pending intents and retains cross-owner, snapshot, dependency and stale-hold anomalies', async () => {
  const f = await fixture();
  const source = await f.asset();
  await f.intent(source.assetId);
  for (const state of ['linked', 'rejected'] as const) {
    const asset = await f.asset();
    await f.intent(asset.assetId, 'owner', state);
    await f.reference(asset.assetId);
  }
  const foreign = await f.asset('foreign');
  await f.intent(foreign.assetId);
  const occupied = await f.asset();
  await f.intent(occupied.assetId);
  await f.reference(source.assetId, 'owner', occupied.assetId);
  const wrongSource = await f.job(foreign);
  const badSnapshot = await f.job(source);
  await f.pool.query(
    `UPDATE mio_media_jobs SET inputs=jsonb_set(inputs,'{0,assetId}',to_jsonb($2::text)) WHERE id=$1`,
    [badSnapshot.id, privateBody],
  );
  const conflicted = await f.job(source);
  await f.dependency(conflicted, { asset: wrongSource.files[0]!.assetId });
  await f.dependency(conflicted, { jobId: randomUUID() });
  const unfinished = await f.job(source, { state: 'queued' });
  await f.dependency(unfinished);
  await f.reference(source.assetId, 'owner', privateBody, privateBody);
  await f.reference((await f.asset()).assetId);
  const before = await f.dependencies();
  const result = f.run(true);
  expect(result.code, result.error).toBe(2);
  expect(result.report).toMatchObject({
    pending_intents: 3,
    bound_refs: 1,
    bound_deps: 0,
    invalid_source: 3,
    conflict: 2,
    retained_noncurrent_reference: 2,
    retained_unknown_reference: 1,
    invalid_reference: 2,
    retained_unknown_dependency: 1,
    retained_noncurrent_dependency: 1,
    mismatched_dependency: 1,
  });
  expect(await f.dependencies()).toEqual(before);
  expect(await f.references()).toHaveLength(6);
  expect(await f.references()).not.toContainEqual(
    expect.objectContaining({ asset_id: foreign.assetId }),
  );
});

it('rejects empty or incomplete packages, bad attempt prefixes, file metadata and mutable source snapshots', async () => {
  const f = await fixture();
  const source = await f.asset();
  const empty = await f.job(source),
    incomplete = await f.job(source),
    prefix = await f.job(source);
  const metadata = await f.job(source),
    snapshot = await f.job(source),
    parameters = await f.job(source);
  await f.pool.query('DELETE FROM mio_media_files WHERE job_id=$1', [empty.id]);
  await f.pool.query("DELETE FROM mio_media_files WHERE job_id=$1 AND name='poster.jpg'", [
    incomplete.id,
  ]);
  await f.pool.query('UPDATE mio_media_files SET object_key=$2 WHERE asset_id=$1', [
    prefix.files[0]!.assetId,
    mediaObjectPrefix(prefix.id, randomUUID()) + 'preview.mp4',
  ]);
  await f.pool.query("UPDATE mio_assets SET source_etag='changed' WHERE id=$1", [
    metadata.files[0]!.assetId,
  ]);
  await f.pool.query(
    `UPDATE mio_media_jobs SET inputs=jsonb_set(inputs,'{0,sizeBytes}','4') WHERE id=$1`,
    [snapshot.id],
  );
  await f.pool.query(`UPDATE mio_media_jobs SET parameters='{"profile":"bad"}' WHERE id=$1`, [
    parameters.id,
  ]);
  const result = f.run(true);
  expect(result.code, result.error).toBe(2);
  expect(result.report).toMatchObject({
    derivative_jobs: 6,
    invalid_file: 4,
    invalid_source: 2,
    bound_deps: 0,
  });
  expect(await f.dependencies()).toEqual([]);
});

it('paginates intents and reverse holds in hundreds and bounds diagnostics to IDs and fixed codes', async () => {
  const f = await fixture();
  const source = await f.asset();
  await f.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,raw_key,state,expires_at)
     SELECT gen_random_uuid(),'owner','bad.bin','application/octet-stream',3,'mio/raw/'||n,'ready',now()
     FROM generate_series(1,205) n`,
  );
  await f.pool.query(
    `INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile)
     SELECT id,owner_id,'ordinary' FROM mio_assets WHERE id<>$1`,
    [source.assetId],
  );
  await f.pool.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
     SELECT gen_random_uuid(),'owner',$1,'asset-derivative-intent',$2||n,'ordinary'
     FROM generate_series(1,205) n`,
    [source.assetId, privateBody],
  );
  const child = await f.asset('owner', randomUUID(), { kind: 'derived' });
  await f.pool.query(
    `INSERT INTO mio_library_media_dependencies(id,owner_id,source_asset_id,asset_id,media_job_id,position_key)
     SELECT gen_random_uuid(),'owner',$1,$2,gen_random_uuid(),'preview.mp4'
     FROM generate_series(1,205) n`,
    [source.assetId, child.assetId],
  );
  const result = f.run(true);
  expect(result.code).toBe(2);
  expect(result.report).toMatchObject({
    pending_intents: 205,
    missing_reference: 205,
    invalid_source: 205,
    references_scanned: 205,
    invalid_reference: 205,
    dependencies_scanned: 205,
    retained_unknown_dependency: 205,
    omitted_details: 515,
  });
  expect(result.report.details).toHaveLength(100);
  expect(
    result.report.details.every(
      (detail) =>
        /^[0-9a-f-]{36}$/.test(detail.id) &&
        Object.keys(detail).sort().join(',') === 'code,id,source',
    ),
  ).toBe(true);
  expect(JSON.stringify(result.report).length).toBeLessThan(20000);
  expect(await f.references()).toHaveLength(205);
});

it('rereads a locked intent after scheduling and validates other source changes before binding', async () => {
  const f = await fixture();
  const first = await f.asset('owner', firstId),
    later = await f.asset('owner', laterId);
  await f.intent(first.assetId);
  await f.intent(later.assetId);
  const writer = await f.pool.connect();
  await writer.query('BEGIN');
  await writer.query('UPDATE mio_asset_derivative_intents SET job_id=$2 WHERE asset_id=$1', [
    first.assetId,
    randomUUID(),
  ]);
  const child = f.start();
  try {
    await f.blocked(
      writer,
      'SELECT asset_id,owner_id,profile,job_id,error_code FROM mio_asset_derivative_intents%',
    );
    await f.pool.query("UPDATE mio_assets SET content_type='image/png' WHERE id=$1", [
      later.assetId,
    ]);
    await writer.query('COMMIT');
    const result = await child.result();
    expect(result.code, result.error).toBe(2);
    expect(result.report).toMatchObject({ pending_intents: 1, invalid_source: 1, bound_refs: 0 });
    expect(await f.references()).toEqual([]);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
});

it('locks and rereads a succeeded job before accepting a concurrent snapshot change', async () => {
  const f = await fixture();
  const source = await f.asset(),
    j = await f.job(source);
  const writer = await f.pool.connect();
  await writer.query('BEGIN');
  await writer.query(
    `UPDATE mio_media_jobs SET inputs=jsonb_set(inputs,'{0,key}',to_jsonb($2::text)) WHERE id=$1`,
    [j.id, privateBody],
  );
  const child = f.start();
  try {
    await f.blocked(
      writer,
      'SELECT id,owner_id,attempt_id,command_id,attempt,operation,state,profile,inputs,parameters FROM mio_media_jobs%',
    );
    await writer.query('COMMIT');
    const result = await child.result();
    expect(result.code, result.error).toBe(2);
    expect(result.report).toMatchObject({ derivative_jobs: 1, invalid_source: 1, bound_deps: 0 });
    expect(await f.dependencies()).toEqual([]);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
});

it('retains acknowledged dependencies and reports only committed counts after a later SQL failure', async () => {
  const f = await fixture();
  const source = await f.asset();
  const first = await f.job(source, { id: firstId }),
    later = await f.job(source, { id: laterId });
  await f.pool.query(`CREATE FUNCTION fail_later_dependency() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION '${privateBody}'; END $$;
    CREATE TRIGGER fail_later_dependency BEFORE INSERT ON mio_library_media_dependencies
    FOR EACH ROW WHEN (NEW.media_job_id='${later.id}') EXECUTE FUNCTION fail_later_dependency()`);
  const result = f.run(true);
  expect(result.code).toBe(2);
  expect(result.report).toMatchObject({
    status: 'incomplete',
    phase: 'derivative-jobs',
    errorCode: 'P0001',
    bound_deps: 5,
    covered_deps: 5,
    missing_dependency: 10,
  });
  expect(await f.dependencies()).toHaveLength(5);
  expect(
    (await f.dependencies()).every(
      (dep: { media_job_id: string }) => dep.media_job_id === first.id,
    ),
  ).toBe(true);
  await f.pool.query(
    'DROP TRIGGER fail_later_dependency ON mio_library_media_dependencies; DROP FUNCTION fail_later_dependency()',
  );
  const resumed = f.run(true);
  expect(resumed.code, resumed.error).toBe(0);
  expect(resumed.report).toMatchObject({ bound_deps: 5, covered_deps: 10 });
  expect(f.run(true).report).toMatchObject({ bound_deps: 0, missing_dependency: 0 });
});

it.each(['SIGTERM', 'disconnect'] as const)(
  'preserves earlier commits and bounds shutdown on %s',
  async (failure) => {
    const f = await fixture();
    const first = await f.asset('owner', firstId),
      later = await f.asset('owner', laterId);
    await f.intent(first.assetId);
    await f.intent(later.assetId);
    const blocker = await f.pool.connect();
    await blocker.query('BEGIN');
    await blocker.query(
      'SELECT asset_id FROM mio_asset_derivative_intents WHERE asset_id=$1 FOR UPDATE',
      [later.assetId],
    );
    const child = f.start();
    try {
      const backend = await f.blocked(
        blocker,
        'SELECT asset_id,owner_id,profile,job_id,error_code FROM mio_asset_derivative_intents%',
      );
      expect(await f.references()).toEqual([expect.objectContaining({ asset_id: first.assetId })]);
      if (failure === 'SIGTERM') {
        expect(child.child.kill('SIGTERM')).toBe(true);
        await vi.waitFor(() =>
          expect(child.errors).toContain('MEDIA_DEPENDENCY_BACKFILL_INTERRUPTING'),
        );
        // Leave the lock held: the script's five-second lock timeout bounds shutdown.
      } else {
        // This backend was proven blocked by our own client and carries this schema's
        // unique application_name. Never terminate an unproven regression connection.
        expect(
          (await f.pool.query('SELECT pg_terminate_backend($1) AS terminated', [backend])).rows,
        ).toEqual([{ terminated: true }]);
      }
      const result = await child.result();
      expect(result.code, result.error).toBe(2);
      expect(result.report).toMatchObject({
        status: 'incomplete',
        bound_refs: 1,
        covered_refs: 1,
        cleanup_failures: 0,
      });
      expect(await f.references()).toEqual([expect.objectContaining({ asset_id: first.assetId })]);
      await blocker.query('COMMIT');
      expect(f.run(true).report).toMatchObject({ bound_refs: 1, covered_refs: 2 });
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  },
);

it('fails before writes on missing migrations and emits sanitized JSON for invalid arguments or absent explicit URLs', async () => {
  const f = await fixture();
  const source = await f.asset();
  await f.intent(source.assetId);
  await f.pool.query('DROP TABLE mio_library_media_dependencies');
  const missing = f.run(true);
  expect(missing.code).toBe(2);
  expect(missing.report).toMatchObject({
    phase: 'schema',
    errorCode: '42P01',
    bound_refs: 0,
    bound_deps: 0,
  });
  expect(await f.references()).toEqual([]);
  expect(
    (await f.pool.query("SELECT to_regclass('mio_library_media_dependencies') AS table_name")).rows,
  ).toEqual([{ table_name: null }]);
  for (const args of [[privateBody], ['--apply', '--apply'], []]) {
    const result = spawnSync(process.execPath, [script, ...args], {
      env: {
        ...process.env,
        MIO_ASSETS_DATABASE_URL: undefined,
        DATABASE_URL: `postgresql://user:${privateBody}@invalid.example/unused`,
      },
      encoding: 'utf8',
      timeout: 5000,
      killSignal: 'SIGKILL',
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'incomplete',
      phase: args.length ? 'arguments' : 'config',
      bound_refs: 0,
      bound_deps: 0,
    });
    expect(result.stdout + result.stderr).not.toContain(privateBody);
    expect(result.stdout + result.stderr).not.toContain('invalid.example');
  }
});

it('rejects a canvas inventory with four-digit fragment numbers and a hidden missing fragment', async () => {
  const f = await fixture();
  const job = await f.job(await f.asset(), { profile: 'canvas' });
  const prefix = job.files[0]!.key.slice(0, -job.files[0]!.name.length);
  await f.pool.query(
    `WITH added AS (
       INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,raw_key,state,source_etag,expires_at,asset_kind)
       SELECT gen_random_uuid(),'owner','seg-720-'||lpad(n::text,GREATEST(3,length(n::text)),'0')||'.ts',
         'video/mp2t',3,$1||'seg-720-'||lpad(n::text,GREATEST(3,length(n::text)),'0')||'.ts',
         'ready','file-etag',now(),'derived' FROM generate_series(1,1001) n WHERE n<>1000
       RETURNING id,filename,raw_key
     ) INSERT INTO mio_media_files(asset_id,job_id,name,role,object_key,size_bytes,etag,sha256,content_type,ordinal)
       SELECT id,$2,filename,'segment',raw_key,3,'file-etag',$3,'video/mp2t',row_number() OVER (ORDER BY filename)+4 FROM added`,
    [prefix, job.id, 'a'.repeat(64)],
  );
  for (const apply of [false, true]) {
    const result = f.run(apply);
    expect(result.code, result.error).toBe(2);
    expect(result.report).toMatchObject({
      status: 'incomplete',
      derivative_jobs: 1,
      invalid_file: 1,
      bound_deps: 0,
    });
    expect(await f.dependencies()).toEqual([]);
  }
});
