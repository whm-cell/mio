import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { authDatabase } from '../support/auth-database.ts';

async function fixture() {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.observerURL, statement_timeout: 5000 });
  const children: ReturnType<typeof cli>[] = [];
  onTestFinished(async () => {
    for (const child of children) await child.stop();
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL + assetLibrarySchemaSQL);
  const applicationName = 'audit_cli_' + randomUUID().replaceAll('-', '');
  const url = new URL(database.url);
  url.searchParams.set('application_name', applicationName);
  return { pool, applicationName, url: url.href, children };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

function cli(url: string, args: string[] = []) {
  const child = spawn(process.execPath, ['scripts/service/audit-asset-references.ts', ...args], {
    env: { PATH: process.env.PATH, NODE_ENV: 'test', MIO_ASSETS_DATABASE_URL: url },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (part: Buffer) => (stderr += part.toString()));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    },
  );
  const stop = async () => {
    // Only this exact child is killed on failure; never terminate shared PostgreSQL sessions.
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child.stdout.destroy();
    await exit;
  };
  onTestFinished(stop);
  return { child, exit, stop, stderr: () => stderr };
}

async function metadata(f: Fixture) {
  const tables = (
    await f.pool.query<{ name: string }>(
      `SELECT tablename AS name FROM pg_tables WHERE schemaname=current_schema() ORDER BY tablename`,
    )
  ).rows;
  const snapshot = [];
  for (const { name } of tables) {
    const result = await f.pool.query<{ count: string; digest: string | null }>(
      `SELECT count(*)::text AS count,md5(string_agg(row_to_json(t)::text,E'\\n' ORDER BY row_to_json(t)::text)) AS digest FROM "${name}" t`,
    );
    snapshot.push({ name, ...result.rows[0]! });
  }
  return snapshot;
}

async function sessions(f: Fixture) {
  return (
    await f.pool.query<{ pid: number; state: string; query: string; started: string }>(
      `SELECT pid,state,query,query_start::text AS started FROM pg_stat_activity
       WHERE datname=current_database() AND application_name=$1`,
      [f.applicationName],
    )
  ).rows;
}

it('SIGTERM exits a real CLI blocked on an unconsumed stdout pipe and closes its exact audit session', async () => {
  const f = await fixture();
  const ids = Array.from({ length: 4096 }, () => randomUUID());
  await f.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
     SELECT id,'cli-owner','fixture.png','image/png',3,'staging/'||id::text,'mio/raw/'||id::text,'ready',now()
     FROM unnest($1::uuid[]) AS a(id)`,
    [ids],
  );
  const before = await metadata(f);
  const run = cli(f.url);
  f.children.push(run);
  // A readable listener starts filling the pipe buffer without consuming a single byte.
  run.child.stdout.on('readable', () => {});
  let previous: string | undefined;
  let stableSince = 0;
  let backendPid: number | undefined;
  await expect
    .poll(
      async () => {
        const rows = await sessions(f);
        expect(rows.length).toBeLessThanOrEqual(1);
        const row = rows[0];
        if (
          row?.state !== 'idle in transaction' ||
          row.query !== 'FETCH FORWARD 100 FROM mio_reference_audit'
        ) {
          previous = undefined;
          return false;
        }
        const key = `${row.pid}:${row.started}`;
        if (key !== previous) {
          previous = key;
          stableSince = Date.now();
        }
        backendPid = row.pid;
        return Date.now() - stableSince >= 250 && run.child.stdout.readableLength > 0;
      },
      { timeout: 5000, interval: 25 },
    )
    .toBe(true);
  expect(run.child.exitCode).toBeNull();
  expect(run.child.signalCode).toBeNull();
  expect(run.child.stdout.readableFlowing).not.toBe(true);
  expect(backendPid).toBeTypeOf('number');
  expect(run.child.kill('SIGTERM')).toBe(true);
  const outcome = await Promise.race([run.exit, delay(2000).then(() => 'exit-timeout' as const)]);
  await expect.poll(() => sessions(f), { timeout: 1000, interval: 25 }).toEqual([]);
  expect(
    (
      await f.pool.query('SELECT pid FROM pg_stat_activity WHERE pid=$1 AND application_name=$2', [
        backendPid,
        f.applicationName,
      ])
    ).rows,
  ).toEqual([]);
  expect(await metadata(f)).toEqual(before);
  expect(outcome, run.stderr()).toEqual({ code: 1, signal: null });
});

it('closes the audit connection after the actual CLI stdout reader disappears', async () => {
  const f = await fixture();
  const id = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
     VALUES($1::uuid,'cli-owner','fixture.png','image/png',3,'staging/'||$1::text,'mio/raw/'||$1::text,'ready',now())`,
    [id],
  );
  const before = await metadata(f);
  const run = cli(f.url);
  f.children.push(run);
  run.child.stdout.destroy();
  const outcome = await Promise.race([run.exit, delay(2000).then(() => 'exit-timeout' as const)]);
  await expect.poll(() => sessions(f), { timeout: 1000, interval: 25 }).toEqual([]);
  expect(await metadata(f)).toEqual(before);
  expect(outcome, run.stderr()).toEqual({ code: 1, signal: null });
  expect(run.stderr()).not.toContain('Unhandled');
});

it('rejects --apply before parsing the database URL or opening a connection', async () => {
  const run = cli('invalid-database-url-must-not-be-parsed', ['--apply']);
  let stdout = '';
  run.child.stdout.on('data', (part: Buffer) => (stdout += part.toString()));
  expect(await Promise.race([run.exit, delay(2000).then(() => 'exit-timeout' as const)])).toEqual({
    code: 1,
    signal: null,
  });
  // exit can precede the final pipe delivery; close confirms all output has arrived.
  if (!run.child.stdout.readableEnded)
    await new Promise<void>((resolve) => run.child.stdout.once('end', resolve));
  expect(JSON.parse(stdout)).toMatchObject({
    type: 'summary',
    status: 'failed',
    gcEnabled: false,
    deletionEligible: false,
    errorCode: 'REFERENCE_AUDIT_INPUT_INVALID',
  });
  expect(stdout + run.stderr()).not.toContain('invalid-database-url');
  expect(run.stderr()).toBe('');
});

it('streams all successful CLI pages before its complete read-only summary', async () => {
  const f = await fixture();
  const ids = Array.from({ length: 101 }, () => randomUUID());
  await f.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
    SELECT id,'cli-owner','fixture.png','image/png',3,'staging/'||id::text,'mio/raw/'||id::text,'ready',now()
    FROM unnest($1::uuid[]) a(id)`,
    [ids],
  );
  const before = await metadata(f),
    run = cli(f.url);
  f.children.push(run);
  let stdout = '';
  run.child.stdout.on('data', (part: Buffer) => {
    stdout += part.toString();
  });
  expect(await Promise.race([run.exit, delay(3000).then(() => 'exit-timeout' as const)])).toEqual({
    code: 0,
    signal: null,
  });
  if (!run.child.stdout.readableEnded)
    await new Promise<void>((resolve) => run.child.stdout.once('end', resolve));
  const values = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(values.map((value) => value.type)).toEqual(['assets', 'assets', 'summary']);
  expect(values[0].items).toHaveLength(100);
  expect(values[1].items).toHaveLength(1);
  expect(
    values
      .slice(0, 2)
      .flatMap((page) => page.items.map((item: { assetId: string }) => item.assetId)),
  ).toEqual([...ids].sort());
  expect(values[2]).toMatchObject({
    status: 'complete',
    mode: 'read-only',
    assets: 101,
    pages: 2,
    poolClosed: true,
    gcEnabled: false,
    deletionEligible: false,
  });
  expect(values[0].snapshotAt).toBe(values[2].snapshotAt);
  expect(values[1].snapshotAt).toBe(values[2].snapshotAt);
  await expect.poll(() => sessions(f), { timeout: 1000 }).toEqual([]);
  expect(await metadata(f)).toEqual(before);
  expect(run.stderr()).toBe('');
});
