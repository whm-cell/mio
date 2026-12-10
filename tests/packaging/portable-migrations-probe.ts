import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Pool } from 'pg';
import { authDatabase } from '../support/auth-database.ts';
import { portableComponent, portableRoot } from './portable-root.ts';

const root = portableRoot(process.argv[2]);
const a = portableComponent(root, 'a');
const tools = join(a, 'node_modules/@mio/plugin/dist/tools/scripts/service');
const database = await authDatabase();
const pool = new Pool({ connectionString: database.observerURL });
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  TMPDIR: process.env.TMPDIR ?? '/tmp',
  MIO_AUTH_DATABASE_URL: database.url,
  MIO_AUTH_BASE_URL: 'http://127.0.0.1:4174',
  MIO_AUTH_SECRET: randomBytes(40).toString('hex'),
  MIO_AUTH_RATE_LIMIT_BACKEND: 'database',
  MIO_ASSETS_DATABASE_URL: database.url,
  MIO_CONVERSATIONS_DATABASE_URL: database.url,
};
const migrate = (name: string) => {
  const result = spawnSync(process.execPath, [join(tools, `migrate-${name}.js`), '--apply'], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 30000,
  });
  if (result.status !== 0) throw new Error(`PORTABLE_MIGRATION_FAILED:${name}`);
};
try {
  for (const name of ['auth', 'assets', 'conversations']) migrate(name);
  // The asset migration now creates asset_kind. Model the pre-compute table in this test schema.
  await pool.query('ALTER TABLE mio_assets DROP COLUMN asset_kind');
  const id = randomUUID();
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at)
     VALUES($1,'probe','x.mp4','video/mp4',1,$2,$3,'ready','"source"',now()+interval '1 day')`,
    [id, `mio/staging/${id}`, `mio/raw/${id}/${randomUUID()}`],
  );
  const readOriginal = () => pool.query('SELECT * FROM mio_assets WHERE id=$1', [id]);
  const {
    rows: [original],
  } = await readOriginal();
  assert.ok(original);
  assert.equal(Object.hasOwn(original, 'asset_kind'), false);
  const expected = [{ ...original, asset_kind: 'original' }];

  migrate('compute');
  assert.deepEqual(
    (await readOriginal()).rows,
    expected,
    'first compute migration changed the asset',
  );
  console.log('PORTABLE_COMPUTE_MIGRATION_EXISTING_ASSET_OK');

  for (const name of ['auth', 'assets', 'compute', 'conversations', 'generations', 'materials'])
    migrate(name);
  assert.deepEqual((await readOriginal()).rows, expected, 'repeated migration changed the asset');
  await pool.query('SELECT id FROM mio_compute_jobs LIMIT 0');
  await pool.query('SELECT id FROM mio_compute_outbox LIMIT 0');
  await pool.query('SELECT id FROM mio_compute_inbox LIMIT 0');
  await pool.query('SELECT id FROM mio_image_jobs LIMIT 0');
  await pool.query(
    'SELECT job_id,phase,claim_id,snapshot,checkpoint FROM mio_image_executions LIMIT 0',
  );
  migrate('generations');
  assert.deepEqual(
    (await readOriginal()).rows,
    expected,
    'generation migration changed the existing asset',
  );
  console.log('PORTABLE_AUTH_ASSET_COMPUTE_MIGRATIONS_OK');
  console.log('PORTABLE_GENERATIONS_MIGRATION_EXISTING_ASSET_OK');
  await pool.query('SELECT id FROM mio_conversations LIMIT 0');
  await pool.query('SELECT conversation_id,request_id FROM mio_conversation_requests LIMIT 0');
  console.log('PORTABLE_CONVERSATIONS_MIGRATION_OK');
  await pool.query('SELECT id FROM mio_material_groups LIMIT 0');
  await pool.query('SELECT id FROM mio_materials LIMIT 0');
  await pool.query('SELECT id FROM mio_material_operations LIMIT 0');
  console.log('PORTABLE_MATERIALS_MIGRATION_EXISTING_ASSET_OK');
} finally {
  try {
    await pool.end();
  } finally {
    await database.close();
  }
}
