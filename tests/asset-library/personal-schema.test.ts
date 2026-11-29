import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished } from 'vitest';
import { libraryFixture } from './fixture.ts';
import { authDatabase } from '../support/auth-database.ts';
import { assetSchemaSQL, checkAssetSchema } from '../../src/assets/schema.ts';
import {
  checkPersonalLibrarySchema,
  personalLibraryTables,
} from '../../src/personal-library/schema.ts';
import {
  accountClosureTables,
  checkAccountClosureSchema,
} from '../../src/account-deletion/domain-schema.ts';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { releaseDeletedAccountHolds } from '../../src/assets/account-deletion.ts';

it('enforces active sibling trim/case uniqueness including the virtual root, but permits repeated file names and source traces', async () => {
  const f = await libraryFixture();
  const folder = async (name: string, parent: string | null = null, owner = f.ownerId) =>
    (
      await f.pool.query<{ id: string; revision: number; state: string }>(
        `INSERT INTO mio_personal_folders(owner_id,parent_id,name,display_depth)
          VALUES($1,$2,$3,$4) RETURNING id,revision,state`,
        [owner, parent, name, parent === null ? 2 : 3],
      )
    ).rows[0]!;
  const root = await folder('  Collection  ');
  expect(root).toMatchObject({ revision: 1, state: 'active' });
  expect(root.id).toMatch(/^[\da-f-]{36}$/);
  await expect(folder('collection')).rejects.toMatchObject({
    code: '23505',
    constraint: 'mio_personal_folder_sibling_name',
  });
  await expect(folder('COLLECTION', null, f.otherId)).resolves.toBeDefined();
  await folder('资料', root.id);
  await expect(folder(' 资料 ', root.id)).rejects.toMatchObject({ code: '23505' });
  const other = await folder('Other');
  const child = await folder('资料', other.id);
  await expect(
    f.pool.query('UPDATE mio_personal_folders SET parent_id=$1 WHERE id=$2', [root.id, child.id]),
  ).rejects.toMatchObject({ code: '23505' });
  await expect(
    f.pool.query("UPDATE mio_personal_folders SET name=' collection ' WHERE id=$1", [other.id]),
  ).rejects.toMatchObject({ code: '23505' });
  await f.pool.query("UPDATE mio_personal_folders SET state='recycled' WHERE id=$1", [root.id]);
  const replacement = await folder('collection');
  await expect(
    f.pool.query("UPDATE mio_personal_folders SET state='active' WHERE id=$1", [root.id]),
  ).rejects.toMatchObject({ code: '23505' });
  await f.pool.query("UPDATE mio_personal_folders SET state='purged' WHERE id=$1", [
    replacement.id,
  ]);
  await expect(folder(' COLLECTION ')).resolves.toBeDefined();

  const assetId = await f.asset();
  const source = { type: 'generation_history', historyId: randomUUID(), assetId };
  const items = (
    await f.pool.query(
      `INSERT INTO mio_personal_items(owner_id,folder_id,name,asset_id,media_type,source)
        SELECT $1,$2,'同名图片.png',$3,'image',$4::jsonb FROM generate_series(1,3)
        RETURNING id,source,revision,state,width,height,duration_seconds,transcript`,
      [f.ownerId, other.id, assetId, JSON.stringify(source)],
    )
  ).rows;
  expect(new Set(items.map((item) => item.id)).size).toBe(3);
  for (const item of items)
    expect(item).toMatchObject({
      source,
      revision: 1,
      state: 'active',
      width: null,
      height: null,
      duration_seconds: null,
      transcript: null,
    });
  const sourceIndexes = (
    await f.pool.query(`SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_index
      WHERE indrelid='mio_personal_items'::regclass AND indisunique`)
  ).rows;
  expect(sourceIndexes.every((index) => !index.definition.includes('source'))).toBe(true);
});

it('enforces depth/revision/lifecycle/media constraints and same-owner folder, asset and recycle foreign keys', async () => {
  const f = await libraryFixture();
  const assetId = await f.asset();
  const otherAsset = await f.asset(f.otherId);
  const folder = (
    await f.pool.query<{ id: string }>(
      `INSERT INTO mio_personal_folders(owner_id,name,display_depth)
        VALUES($1,'深度十',10) RETURNING id`,
      [f.ownerId],
    )
  ).rows[0]!.id;
  const otherFolder = (
    await f.pool.query<{ id: string }>(
      `INSERT INTO mio_personal_folders(owner_id,name,display_depth)
        VALUES($1,'他人目录',2) RETURNING id`,
      [f.otherId],
    )
  ).rows[0]!.id;
  const item = (
    await f.pool.query<{ id: string }>(
      `INSERT INTO mio_personal_items(owner_id,folder_id,name,asset_id,media_type,source)
        VALUES($1,$2,'media.mp4',$3,'video','{}') RETURNING id`,
      [f.ownerId, folder, assetId],
    )
  ).rows[0]!.id;
  for (const depth of [1, 11])
    await expect(
      f.pool.query('UPDATE mio_personal_folders SET display_depth=$1 WHERE id=$2', [depth, folder]),
    ).rejects.toMatchObject({ code: '23514' });
  await f.pool.query('UPDATE mio_personal_folders SET display_depth=2 WHERE id=$1', [folder]);
  for (const table of ['mio_personal_folders', 'mio_personal_items']) {
    await expect(
      f.pool.query(`UPDATE ${table} SET revision=0 WHERE owner_id=$1`, [f.ownerId]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      f.pool.query(`UPDATE ${table} SET state='deleted' WHERE owner_id=$1`, [f.ownerId]),
    ).rejects.toMatchObject({ code: '23514' });
    for (const state of ['recycled', 'purged', 'active'])
      await f.pool.query(`UPDATE ${table} SET state=$2 WHERE owner_id=$1`, [f.ownerId, state]);
  }
  await expect(
    f.pool.query("UPDATE mio_personal_items SET media_type='text' WHERE id=$1", [item]),
  ).rejects.toMatchObject({ code: '23514' });
  await expect(
    f.pool.query('UPDATE mio_personal_items SET source=NULL WHERE id=$1', [item]),
  ).rejects.toMatchObject({ code: '23502' });
  await expect(
    f.pool.query('UPDATE mio_personal_items SET asset_id=NULL WHERE id=$1', [item]),
  ).rejects.toMatchObject({ code: '23502' });
  for (const [table, column, id, target] of [
    ['mio_personal_folders', 'parent_id', folder, otherFolder],
    ['mio_personal_items', 'folder_id', item, otherFolder],
    ['mio_personal_items', 'asset_id', item, otherAsset],
    ['mio_personal_items', 'folder_id', item, randomUUID()],
  ])
    await expect(
      f.pool.query(`UPDATE ${table} SET ${column}=$1 WHERE id=$2`, [target, id]),
    ).rejects.toMatchObject({ code: '23503' });
  const batches = [];
  for (const owner of [f.ownerId, f.otherId]) {
    const id = randomUUID();
    await f.pool.query(
      `INSERT INTO mio_recycle_batches(id,owner_id,root_kind,root_id,state,deleted_at,expires_at,original_snapshot)
        VALUES($1,$2,'folder',$3,'open',now(),now()+interval '30 days','{}')`,
      [id, owner, randomUUID()],
    );
    batches.push(id);
  }
  for (const table of ['mio_personal_folders', 'mio_personal_items']) {
    await expect(
      f.pool.query(`UPDATE ${table} SET recycle_batch_id=$2 WHERE owner_id=$1`, [
        f.ownerId,
        batches[1],
      ]),
    ).rejects.toMatchObject({ code: '23503' });
    await f.pool.query(`UPDATE ${table} SET recycle_batch_id=$2 WHERE owner_id=$1`, [
      f.ownerId,
      batches[0],
    ]);
  }
  await expect(
    f.pool.query('DELETE FROM mio_recycle_batches WHERE id=$1', [batches[0]]),
  ).rejects.toMatchObject({ code: '23503' });
  await expect(
    f.pool.query('DELETE FROM mio_personal_folders WHERE id=$1', [folder]),
  ).rejects.toMatchObject({ code: '23503' });
});

it('checks exact columns, active indexes, C collation, real pg_trgm and owner fences without startup repair', async () => {
  const f = await libraryFixture();
  const client = await f.pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await checkAssetSchema(client);
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
  await f.pool.query(
    'ALTER TABLE mio_personal_items ALTER COLUMN source TYPE json USING source::json',
  );
  await expect(checkAssetSchema(f.pool)).rejects.toThrow('incompatible columns');
  await f.pool.query(
    'ALTER TABLE mio_personal_items ALTER COLUMN source TYPE jsonb USING source::jsonb',
  );
  await f.pool.query('ALTER TABLE mio_personal_folders ALTER COLUMN name DROP NOT NULL');
  await expect(checkAssetSchema(f.pool)).rejects.toThrow('incompatible columns');
  await f.pool.query('ALTER TABLE mio_personal_folders ALTER COLUMN name SET NOT NULL');
  await f.pool.query('DROP TRIGGER mio_closed_account_write ON mio_personal_items');
  await expect(checkPersonalLibrarySchema(f.pool)).rejects.toThrow('account closure fences');
  await expect(checkAccountClosureSchema(f.pool)).rejects.toThrow('ACCOUNT_CLOSURE_SCHEMA');
  await f.pool.query(`CREATE TRIGGER mio_closed_account_write BEFORE INSERT ON mio_personal_items
    FOR EACH ROW EXECUTE FUNCTION mio_guard_closed_account('owner_id')`);
  await expect(checkPersonalLibrarySchema(f.pool)).rejects.toThrow('account closure fences');
  await f.pool.query('DROP TRIGGER mio_closed_account_write ON mio_personal_items');
  await f.pool
    .query(`CREATE TRIGGER mio_closed_account_write BEFORE INSERT OR UPDATE ON mio_personal_items
    FOR EACH ROW WHEN (false) EXECUTE FUNCTION mio_guard_closed_account('owner_id')`);
  await expect(checkPersonalLibrarySchema(f.pool)).rejects.toThrow('account closure fences');
  await f.pool.query('DROP TRIGGER mio_closed_account_write ON mio_personal_items');
  await f.pool.query(assetSchemaSQL);
  for (const name of [
    'mio_personal_folder_sibling_name',
    'mio_personal_folder_page',
    'mio_personal_item_page',
    'mio_personal_item_name_search',
  ]) {
    await f.pool.query(`DROP INDEX ${name}`);
    await expect(checkAssetSchema(f.pool)).rejects.toThrow(`exact active index required: ${name}`);
    expect((await f.pool.query('SELECT to_regclass($1) AS present', [name])).rows[0].present).toBe(
      null,
    );
    await f.pool.query(assetSchemaSQL);
  }
  await f.pool.query(`DROP INDEX mio_personal_folder_sibling_name;
    CREATE UNIQUE INDEX mio_personal_folder_sibling_name
      ON mio_personal_folders(owner_id,parent_id,lower(btrim(name))) WHERE state='active'`);
  await expect(checkAssetSchema(f.pool)).rejects.toThrow('mio_personal_folder_sibling_name');
  await f.pool.query('DROP INDEX mio_personal_folder_sibling_name');
  await f.pool.query(assetSchemaSQL);
  await f.pool.query(`DROP INDEX mio_personal_item_page;
    CREATE INDEX mio_personal_item_page ON mio_personal_items(owner_id,folder_id,name COLLATE "POSIX",id)
      WHERE state='active'`);
  await expect(checkAssetSchema(f.pool)).rejects.toThrow('mio_personal_item_page');
  await f.pool.query('DROP INDEX mio_personal_item_page');
  await f.pool.query(assetSchemaSQL);
  await f.pool.query(`DROP INDEX mio_personal_item_page;
    CREATE INDEX mio_personal_item_page ON mio_personal_items(owner_id,folder_id,name COLLATE "C" DESC,id)
      WHERE state='active'`);
  await expect(checkAssetSchema(f.pool)).rejects.toThrow('mio_personal_item_page');
  await f.pool.query('DROP INDEX mio_personal_item_page');
  await f.pool.query(assetSchemaSQL);
  await f.pool.query(`DROP INDEX mio_personal_item_name_search;
    CREATE INDEX mio_personal_item_name_search ON mio_personal_items USING gin(source) WHERE state='active'`);
  await expect(checkAssetSchema(f.pool)).rejects.toThrow('mio_personal_item_name_search');
  await f.pool.query('DROP INDEX mio_personal_item_name_search');
  await f.pool.query(assetSchemaSQL);
  await checkAssetSchema(f.pool);
});

it('keeps pg_trgm available while disposable fixture schemas migrate concurrently and one schema is dropped', async () => {
  const databases = await Promise.all([authDatabase(), authDatabase()]);
  const pools = databases.map((database) => new Pool({ connectionString: database.url }));
  onTestFinished(async () => {
    await pools[1]!.end();
    await databases[1]!.close();
  });
  try {
    await Promise.all(pools.map((pool) => pool.query(assetSchemaSQL)));
    await Promise.all(pools.map((pool) => checkAssetSchema(pool)));
    const extension = (
      await pools[0]!.query(`SELECT n.nspname AS schema FROM pg_extension e
        JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='pg_trgm'`)
    ).rows;
    expect(extension).toEqual([{ schema: 'public' }]);
  } finally {
    await pools[0]!.end();
    await databases[0]!.close();
  }
  await checkAssetSchema(pools[1]!);
  await pools[1]!.query(assetSchemaSQL);
  await checkAssetSchema(pools[1]!);
});

it('fences inserts and updates and removes closed owners in bounded FK-safe passes, including independently recycled descendants', async () => {
  const f = await libraryFixture();
  const assetId = await f.asset();
  const otherAsset = await f.asset(f.otherId);
  const root = randomUUID();
  const child = randomUUID();
  const rootBatch = randomUUID();
  const childBatch = randomUUID();
  const survivorFolder = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_recycle_batches(id,owner_id,root_kind,root_id,state,deleted_at,expires_at,original_snapshot)
      VALUES($1,$5,'folder',$3,'open',now(),now()+interval '30 days','{}'),
            ($2,$5,'folder',$4,'open',now(),now()+interval '30 days','{}')`,
    [rootBatch, childBatch, root, child, f.ownerId],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,display_depth,state,recycle_batch_id)
      VALUES($1,$3,NULL,'父目录',2,'recycled',$4),($2,$3,$1,'更早删除的子目录',3,'recycled',$5)`,
    [root, child, f.ownerId, rootBatch, childBatch],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_folders(owner_id,parent_id,name,display_depth,state,recycle_batch_id)
      SELECT $1,$2,'子目录'||n,4,'recycled',$3 FROM generate_series(1,205) n`,
    [f.ownerId, child, childBatch],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_items(owner_id,folder_id,name,asset_id,media_type,source,state,recycle_batch_id)
      SELECT $1,$2,'副本.png',$3,'image','{}','recycled',$4 FROM generate_series(1,205)`,
    [f.ownerId, child, assetId, childBatch],
  );
  await f.pool.query(
    `INSERT INTO mio_recycle_members(owner_id,batch_id,member_kind,member_id,asset_id,original_snapshot)
      SELECT owner_id,recycle_batch_id,'folder',id,NULL,'{}'::jsonb FROM mio_personal_folders WHERE owner_id=$1
      UNION ALL
      SELECT owner_id,recycle_batch_id,'library_item',id,asset_id,'{}'::jsonb FROM mio_personal_items WHERE owner_id=$1`,
    [f.ownerId],
  );
  await f.pool.query(
    `INSERT INTO mio_personal_folders(id,owner_id,name,display_depth) VALUES($1,$2,'保留目录',2);
    `,
    [survivorFolder, f.otherId],
  );
  const survivorItem = (
    await f.pool.query<{ id: string }>(
      `INSERT INTO mio_personal_items(owner_id,folder_id,name,asset_id,media_type,source)
        VALUES($1,$2,'保留图片',$3,'image','{}') RETURNING id`,
      [f.otherId, survivorFolder, otherAsset],
    )
  ).rows[0]!.id;
  const domain = new AccountDomainStore(f.pool);
  await domain.closeAccount(f.ownerId, new Date('2026-11-29T12:00:00Z'));
  for (const table of ['mio_personal_folders', 'mio_personal_items']) {
    expect(accountClosureTables.some(([registered]) => registered === table)).toBe(true);
    await expect(
      f.pool.query(`UPDATE ${table} SET revision=revision+1 WHERE owner_id=$1`, [f.ownerId]),
    ).rejects.toThrow('ACCOUNT_DELETED');
  }
  await expect(
    f.pool.query(
      `INSERT INTO mio_personal_folders(owner_id,name,display_depth) VALUES($1,'关闭后新建',2)`,
      [f.ownerId],
    ),
  ).rejects.toThrow('ACCOUNT_DELETED');
  await expect(
    f.pool.query(
      `INSERT INTO mio_personal_items(owner_id,name,asset_id,media_type,source)
      VALUES($1,'关闭后保存',$2,'image','{}')`,
      [f.ownerId, assetId],
    ),
  ).rejects.toThrow('ACCOUNT_DELETED');
  const tables = [
    ...personalLibraryTables,
    'mio_recycle_members',
    'mio_recycle_batches',
    'mio_asset_holders',
  ];
  const counts = async () =>
    Promise.all(
      tables.map(async (table) =>
        Number(
          (await f.pool.query(`SELECT count(*) AS n FROM ${table} WHERE owner_id=$1`, [f.ownerId]))
            .rows[0].n,
        ),
      ),
    );
  let previous = await counts();
  let passes = 0;
  let done = false;
  while (!done && passes < 10) {
    const slice = await releaseDeletedAccountHolds(domain, f.ownerId);
    const current = await counts();
    current.forEach((count, index) => {
      expect(previous[index]! - count).toBeGreaterThanOrEqual(0);
      expect(previous[index]! - count).toBeLessThanOrEqual(100);
    });
    if (passes === 0) {
      expect(current.slice(0, 5)).toEqual([107, 105, 0, 312, 2]);
      expect(slice.done).toBe(false);
    }
    if (current.some((count) => count !== 0)) expect(slice.done).toBe(false);
    previous = current;
    done = slice.done;
    passes++;
  }
  expect(done).toBe(true);
  expect(passes).toBeGreaterThan(3);
  expect(previous).toEqual(tables.map(() => 0));
  expect(
    (await f.pool.query('SELECT id FROM mio_personal_folders WHERE owner_id=$1', [f.otherId])).rows,
  ).toEqual([{ id: survivorFolder }]);
  expect(
    (await f.pool.query('SELECT id FROM mio_personal_items WHERE owner_id=$1', [f.otherId])).rows,
  ).toEqual([{ id: survivorItem }]);
  expect((await f.pool.query('SELECT id FROM mio_assets WHERE id=$1', [assetId])).rows).toEqual([
    { id: assetId },
  ]);
});
