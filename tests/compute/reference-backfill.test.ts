import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { ComputeStore } from '../../src/compute/store.ts';
import { MediaStore } from '../../src/compute/media-store.ts';
import { authDatabase } from '../support/auth-database.ts';

it('previews and idempotently backfills active compute inputs while retaining anomalies', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  onTestFinished(async () => {
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  await pool.query(computeSchemaSQL);
  const owner = 'backfill-owner';
  const ids = [randomUUID(), randomUUID()];
  for (const id of ids)
    await pool.query(
      "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at) VALUES($1,$2,'x.mp4','video/mp4',3,$3,$4,'ready',now())",
      [id, owner, `staging/${id}`, `mio/raw/${id}/${id}`],
    );
  const compute = new ComputeStore(pool);
  const media = new MediaStore(pool);
  const single = (
    await compute.create(owner, randomUUID(), ids[0]!, `mio/raw/${ids[0]}/${ids[0]}`, 3, 'etag')
  ).job;
  const snapshots = ids.map((assetId) => ({
    assetId,
    key: `mio/raw/${assetId}/${assetId}`,
    sizeBytes: 3,
    etag: 'etag',
  }));
  const job = (
    await media.create(
      owner,
      {
        requestId: randomUUID(),
        operation: 'audio.concat',
        inputs: ids.map((assetId) => ({ assetId })),
        parameters: {},
      },
      snapshots,
    )
  ).job;
  await pool.query('DELETE FROM mio_library_references');
  await pool.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
    VALUES($1,$2,$3,'media-task',$4,'input:1'),($5,$2,$3,'compute-task',$6,'input')`,
    [randomUUID(), owner, ids[0], job.id, randomUUID(), randomUUID()],
  );
  const run = (apply: boolean) => {
    const result = spawnSync(
      process.execPath,
      ['scripts/service/backfill-compute-references.ts', ...(apply ? ['--apply'] : [])],
      {
        encoding: 'utf8',
        env: { ...process.env, MIO_ASSETS_DATABASE_URL: database.url },
        timeout: 30000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };
  expect(run(false)).toMatchObject({
    mode: 'preview',
    jobs: 2,
    inputs: 3,
    missing_reference: 2,
    conflicting_reference: 1,
    stale_reference: 2,
    bound: 0,
  });
  expect(run(true)).toMatchObject({
    mode: 'apply',
    missing_reference: 2,
    conflicting_reference: 1,
    stale_reference: 2,
    bound: 2,
  });
  expect(run(true)).toMatchObject({ missing_reference: 0, conflicting_reference: 1, bound: 0 });
  await pool.query("UPDATE mio_compute_jobs SET state='succeeded' WHERE id=$1", [single.id]);
  expect(run(false)).toMatchObject({ jobs: 1, stale_reference: 3 });
  await pool.query("UPDATE mio_assets SET state='pending' WHERE id=$1", [ids[0]]);
  await pool.query("UPDATE mio_media_jobs SET inputs=inputs || '[{}]'::jsonb WHERE id=$1", [
    job.id,
  ]);
  expect(run(true)).toMatchObject({ invalid_asset: 1, malformed: 1, bound: 0 });

  await pool.query("UPDATE mio_assets SET state='ready' WHERE id=$1", [ids[0]]);
  const racing = (
    await compute.create(owner, randomUUID(), ids[0]!, `mio/raw/${ids[0]}/${ids[0]}`, 3, 'etag')
  ).job;
  await pool.query(
    "DELETE FROM mio_library_references WHERE consumer_kind='compute-task' AND resource_id=$1",
    [racing.id],
  );
  const client = await pool.connect();
  await client.query('BEGIN');
  await client.query("UPDATE mio_compute_jobs SET state='succeeded' WHERE id=$1", [racing.id]);
  const child = spawn(
    process.execPath,
    ['scripts/service/backfill-compute-references.ts', '--apply'],
    {
      env: { ...process.env, MIO_ASSETS_DATABASE_URL: database.url },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let errors = '';
  child.stderr.on('data', (chunk: Buffer) => {
    errors += chunk.toString();
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
  try {
    await vi.waitFor(
      async () => {
        const waiting = await pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT id,owner_id,jsonb_build_array%'",
        );
        expect(waiting.rowCount).toBeGreaterThan(0);
      },
      { timeout: 5000 },
    );
    await client.query('COMMIT');
    expect(await exited, errors).toBe(0);
    expect(
      (
        await pool.query(
          "SELECT 1 FROM mio_library_references WHERE consumer_kind='compute-task' AND resource_id=$1",
          [racing.id],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await client.query('ROLLBACK');
    client.release();
    if (child.exitCode === null) child.kill();
    await exited;
  }
});
