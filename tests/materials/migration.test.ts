import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { checkMaterialAuthSchema } from '../../src/materials/auth-schema.ts';
import { materialSchemaSQL, checkMaterialSchema } from '../../src/materials/schema.ts';
import { createMaterialStore } from '../../src/materials/store.ts';
import { readMaterialConfig } from '../../src/materials/config.ts';

async function fixture() {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  onTestFinished(async () => {
    await pool.end();
    await db.close();
  });
  return { db, pool };
}
const migrate = (url: string, apply: boolean) =>
  spawnSync(
    process.execPath,
    ['scripts/service/migrate-materials.ts', ...(apply ? ['--apply'] : [])],
    {
      env: { PATH: process.env.PATH, MIO_ASSETS_DATABASE_URL: url },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );

it('opts in explicitly and fails invalid settings without an auth/provider/database fallback', () => {
  expect(readMaterialConfig({})).toBeUndefined();
  expect(() => readMaterialConfig({ MIO_MATERIALS_ENABLED: 'false' })).toThrow('MATERIAL_CONFIG');
  expect(() => readMaterialConfig({ MIO_MATERIALS_ENABLED: 'true' })).toThrow('MATERIAL_CONFIG');
  expect(
    readMaterialConfig({
      MIO_MATERIALS_ENABLED: 'true',
      MIO_ASSETS_DATABASE_URL: 'postgresql://fixture/materials',
    }),
  ).toEqual({ databaseURL: 'postgresql://fixture/materials' });
});
it('previews without writes, migrates explicitly and idempotently without modifying existing assets', async () => {
  const { db, pool } = await fixture();
  await pool.query(assetSchemaSQL);
  const id = randomUUID();
  await pool.query(
    "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,state,expires_at) VALUES($1,'owner','x.png','image/png',1,$2,'pending',now()+interval '1 day')",
    [id, `mio/staging/${id}`],
  );
  const before = (await pool.query('SELECT * FROM mio_assets WHERE id=$1', [id])).rows;
  const preview = migrate(db.url, false);
  expect(preview.status, preview.stderr).toBe(0);
  expect(preview.stdout).toContain('CREATE TABLE IF NOT EXISTS mio_material_groups');
  expect(preview.stdout).toContain('ADD COLUMN IF NOT EXISTS error_message text');
  expect(
    (await pool.query("SELECT to_regclass('mio_material_groups') AS value")).rows[0].value,
  ).toBeNull();
  await pool.query(materialSchemaSQL);
  const legacyStore = await createMaterialStore(db.url);
  await legacyStore.close();
  expect(
    (await pool.query("SELECT to_regclass('mio_material_auth_sessions') AS value")).rows[0].value,
  ).toBeNull();
  await pool.query('DROP TABLE mio_material_references');
  await expect(createMaterialStore(db.url)).rejects.toThrow('MATERIAL_SCHEMA');
  for (let i = 0; i < 2; i++) {
    const result = migrate(db.url, true);
    expect(result.status, result.stderr).toBe(0);
    await checkMaterialAuthSchema(pool);
  }
  await checkMaterialSchema(pool);
  expect((await pool.query('SELECT * FROM mio_assets WHERE id=$1', [id])).rows).toEqual(before);
  const tables = (
    await pool.query(
      "SELECT tablename FROM pg_tables WHERE schemaname=current_schema() AND tablename LIKE 'mio_material%' ORDER BY tablename",
    )
  ).rows;
  expect(tables.map((row) => row.tablename)).toEqual([
    'mio_material_asset_bindings',
    'mio_material_auth_sessions',
    'mio_material_group_bindings',
    'mio_material_groups',
    'mio_material_operations',
    'mio_material_references',
    'mio_materials',
  ]);
  for (const table of ['mio_material_operations', 'mio_materials']) {
    await pool.query(`ALTER TABLE ${table} DROP COLUMN error_message`);
    await expect(checkMaterialSchema(pool)).rejects.toMatchObject({ code: '42703' });
    await pool.query(materialSchemaSQL);
    await checkMaterialSchema(pool);
  }
  await pool.query('ALTER TABLE mio_material_auth_sessions DROP COLUMN error_message');
  await expect(checkMaterialAuthSchema(pool)).rejects.toMatchObject({ code: '42703' });
  const upgraded = migrate(db.url, true);
  expect(upgraded.status, upgraded.stderr).toBe(0);
  await checkMaterialAuthSchema(pool);
});
it.each([
  {
    kind: 'group',
    indexName: 'mio_material_group_bindings_group_supplier',
    columns: 'group_id,supplier_id',
  },
  {
    kind: 'group-upstream',
    indexName: 'mio_material_group_bindings_supplier_upstream',
    columns: 'provider_type,supplier_id,upstream_group_id',
  },
  {
    kind: 'asset',
    indexName: 'mio_material_asset_bindings_material_supplier',
    columns: 'material_id,supplier_id',
  },
  {
    kind: 'asset-upstream',
    indexName: 'mio_material_asset_bindings_supplier_upstream',
    columns: 'provider_type,supplier_id,upstream_asset_id',
  },
] as const)(
  'rejects a weakened supplier binding index without repairing startup schema: %s',
  async ({ kind, indexName, columns }) => {
    const { db, pool } = await fixture();
    await pool.query(assetSchemaSQL);
    await pool.query(materialSchemaSQL);
    const predicate = kind.endsWith('upstream')
      ? kind.startsWith('group')
        ? 'upstream_group_id IS NOT NULL'
        : 'upstream_asset_id IS NOT NULL'
      : "state <> 'deleted'";
    await pool.query(`DROP INDEX ${indexName}`);
    await pool.query(
      `CREATE INDEX ${indexName} ON ${kind.startsWith('group') ? 'mio_material_group_bindings' : 'mio_material_asset_bindings'}(${columns}) WHERE ${predicate}`,
    );
    await expect(checkMaterialSchema(pool)).rejects.toThrow(
      'exact supplier binding indexes required',
    );
    await expect(createMaterialStore(db.url)).rejects.toThrow('MATERIAL_SCHEMA');
    const before = (
      await pool.query(
        'SELECT indexdef FROM pg_indexes WHERE schemaname=current_schema() AND indexname=$1',
        [indexName],
      )
    ).rows;
    await pool.query(materialSchemaSQL);
    await expect(checkMaterialSchema(pool)).rejects.toThrow(
      'exact supplier binding indexes required',
    );
    expect(
      (
        await pool.query(
          'SELECT indexdef FROM pg_indexes WHERE schemaname=current_schema() AND indexname=$1',
          [indexName],
        )
      ).rows,
    ).toEqual(before);
  },
);
it('requires the material owner/id uniqueness constraint', async () => {
  const { pool } = await fixture();
  await pool.query(assetSchemaSQL);
  await pool.query(materialSchemaSQL);
  await pool.query(
    'ALTER TABLE mio_material_asset_bindings DROP CONSTRAINT mio_material_asset_bindings_owner_id_material_id_fkey',
  );
  await pool.query(
    'ALTER TABLE mio_materials DROP CONSTRAINT mio_materials_owner_id_id_key CASCADE',
  );
  await expect(checkMaterialSchema(pool)).rejects.toThrow('material owner/id uniqueness required');
});

it('upgrades the legacy image restriction without rewriting material identities or existing reference holds', async () => {
  const { db, pool } = await fixture();
  await pool.query(assetSchemaSQL);
  const legacy = materialSchemaSQL
    .replace("CHECK(asset_type IN ('image','video'))", "CHECK(asset_type='image')")
    .replace(
      " asset_type text NOT NULL DEFAULT 'image' CHECK(asset_type IN ('image','video')),\n",
      '',
    );
  await pool.query(legacy);
  const group = randomUUID();
  const config = randomUUID();
  const image = randomUUID();
  const ref = randomUUID();
  const groupBinding = randomUUID();
  const insert = (id: string, type: string) =>
    pool.query(
      `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,asset_type,name,state,registration_credential_version)
     VALUES($1,'owner','onelink',$2,$3,'original','active',1)`,
      [id, group, type],
    );
  await pool.query(
    `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,
      group_type,name,auth_status,state)
     VALUES($1,'owner','onelink',$2,'aigc','group','not_applicable','ready')`,
    [group, config],
  );
  await pool.query(
    `INSERT INTO mio_material_group_bindings(id,owner_id,provider_type,group_id,supplier_id,upstream_group_id,state)
     VALUES($1,'owner','onelink',$2,'33','group-20261120000000-abcde','ready')`,
    [groupBinding, group],
  );
  await insert(image, 'image');
  await pool.query(
    `INSERT INTO mio_material_references(owner_id,request_id,input_index,material_id,group_id,
      provider_config_id,supplier_id,upstream_asset_id,upstream_group_id)
     VALUES('owner',$1,0,$2,$3,$4,'33','asset-20261120000000-abcde','group-20261120000000-abcde')`,
    [ref, image, group, config],
  );
  await expect(insert(randomUUID(), 'video')).rejects.toMatchObject({ code: '23514' });
  await expect(createMaterialStore(db.url)).rejects.toThrow('MATERIAL_SCHEMA');
  const imageBefore = (await pool.query('SELECT * FROM mio_materials WHERE id=$1', [image])).rows;
  const refBefore = (
    await pool.query('SELECT * FROM mio_material_references WHERE request_id=$1', [ref])
  ).rows[0];
  for (let i = 0; i < 2; i++) {
    const applied = migrate(db.url, true);
    expect(applied.status, applied.stderr).toBe(0);
    await checkMaterialSchema(pool);
  }
  const video = randomUUID();
  await insert(video, 'video');
  await expect(insert(randomUUID(), 'audio')).rejects.toMatchObject({ code: '23514' });
  expect((await pool.query('SELECT * FROM mio_materials WHERE id=$1', [image])).rows).toEqual(
    imageBefore,
  );
  expect(
    (await pool.query('SELECT * FROM mio_material_references WHERE request_id=$1', [ref])).rows,
  ).toEqual([{ ...refBefore, asset_type: 'image' }]);
  await pool.query('ALTER TABLE mio_materials DROP CONSTRAINT mio_materials_asset_type_check');
  await pool.query(
    "ALTER TABLE mio_materials ADD CONSTRAINT mio_materials_asset_type_check CHECK(asset_type='image') NOT VALID",
  );
  await expect(checkMaterialSchema(pool)).rejects.toThrow(
    'image/video asset type constraints required',
  );
  await expect(insert(randomUUID(), 'video')).rejects.toMatchObject({ code: '23514' });
});
