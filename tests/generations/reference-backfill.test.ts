import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { authDatabase } from '../support/auth-database.ts';

it('reports an empty object key instead of binding an in-flight input', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  onTestFinished(async () => {
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  await pool.query(generationSchemaSQL);
  const asset = randomUUID();
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
     VALUES($1,'owner','x.png','image/png',1,$2,'','ready',now())`,
    [asset, `staging/${asset}`],
  );
  await pool.query(
    "INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state) VALUES($1,'owner',$2,'hash',$3,'accepted')",
    [randomUUID(), randomUUID(), JSON.stringify({ inputSnapshot: [{ assetId: asset }] })],
  );
  for (const apply of [false, true]) {
    const result = spawnSync(
      process.execPath,
      ['scripts/service/backfill-generation-references.ts', ...(apply ? ['--apply'] : [])],
      {
        encoding: 'utf8',
        env: { ...process.env, MIO_ASSETS_DATABASE_URL: database.url },
        timeout: 30000,
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      invalid_asset: 1,
      missing_reference: 1,
      bound: 0,
    });
  }
  expect((await pool.query('SELECT id FROM mio_library_references')).rowCount).toBe(0);
});

it('previews and idempotently backfills uncertain generation input positions and reports anomalies', async () => {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  onTestFinished(async () => {
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  await pool.query(generationSchemaSQL);
  const owner = 'generation-backfill';
  const asset = randomUUID();
  const foreign = randomUUID();
  for (const [id, assetOwner] of [
    [asset, owner],
    [foreign, 'other'],
  ])
    await pool.query(
      "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at) VALUES($1,$2,'x.png','image/png',3,$3,$4,'ready',now())",
      [id, assetOwner, `stage/${id}`, `raw/${id}`],
    );
  const image = randomUUID(),
    video = randomUUID(),
    malformed = randomUUID(),
    finished = randomUUID();
  const imageRef = { assetId: asset, key: `raw/${asset}`, sizeBytes: 3, contentType: 'image/png' };
  for (const [id, state, command] of [
    [image, 'unknown', { input: { images: [imageRef], mask: imageRef } }],
    [malformed, 'accepted', { input: { images: 'invalid' } }],
    [finished, 'completed', { input: { image: imageRef } }],
  ] as const)
    await pool.query(
      'INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,state) VALUES($1,$2,$3,$4,$5,$6)',
      [id, owner, randomUUID(), 'hash', JSON.stringify(command), state],
    );
  await pool.query(
    "INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state,error_code) VALUES($1,$2,$3,'hash',$4,'failed','VIDEO_QUERY_LIMIT')",
    [
      video,
      owner,
      randomUUID(),
      JSON.stringify({ inputSnapshot: [{ assetId: asset }, { assetId: foreign }] }),
    ],
  );
  await pool.query(
    "INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,$2,$3,'image-generation-task',$4,'image:0'),($5,$2,$3,'image-generation-task',$6,'image:0')",
    [randomUUID(), owner, foreign, image, randomUUID(), finished],
  );
  const run = (apply: boolean) => {
    const result = spawnSync(
      process.execPath,
      ['scripts/service/backfill-generation-references.ts', ...(apply ? ['--apply'] : [])],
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
    jobs: 3,
    inputs: 4,
    malformed: 1,
    invalid_asset: 1,
    missing_reference: 3,
    conflicting_reference: 1,
    stale_reference: 2,
    bound: 0,
  });
  expect(run(true)).toMatchObject({
    mode: 'apply',
    bound: 2,
    invalid_asset: 1,
    conflicting_reference: 1,
    stale_reference: 2,
  });
  expect(run(true)).toMatchObject({ bound: 0, missing_reference: 1, malformed: 1 });
  const refs = await pool.query(
    'SELECT consumer_kind,position_key FROM mio_library_references WHERE resource_id=$1 ORDER BY position_key',
    [video],
  );
  expect(refs.rows).toEqual([{ consumer_kind: 'video-generation-task', position_key: 'input:0' }]);
  const racing = randomUUID();
  await pool.query(
    "INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,state) VALUES($1,$2,$3,'hash',$4,'accepted')",
    [racing, owner, randomUUID(), JSON.stringify({ input: { image: imageRef } })],
  );
  const client = await pool.connect();
  await client.query('BEGIN');
  await client.query("UPDATE mio_image_jobs SET state='completed' WHERE id=$1", [racing]);
  const child = spawn(
    process.execPath,
    ['scripts/service/backfill-generation-references.ts', '--apply'],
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
          "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'SELECT id,owner_id,command FROM mio_image_jobs%'",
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
          "SELECT 1 FROM mio_library_references WHERE consumer_kind='image-generation-task' AND resource_id=$1",
          [racing],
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
