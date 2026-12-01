import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { libraryFixture } from './fixture.ts';
import { assetSchemaSQL, checkAssetSchema } from '../../src/assets/schema.ts';
import { checkAssetLibrarySchema, assetLibraryTables } from '../../src/asset-library/schema.ts';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { releaseDeletedAccountHolds } from '../../src/assets/account-deletion.ts';
import { registerAssetHistory } from '../../src/asset-library/history.ts';
import { replaceBusinessAssetReference } from '../../src/asset-library/references.ts';

it('migrates additively and repeatedly without changing mio_assets, its 1GiB boundary, or released bootstrap holds', async () => {
  const f = await libraryFixture();
  const history = await f.history();
  await f.pool.query("DELETE FROM mio_asset_holders WHERE holder_type='asset'");
  const before = (await f.pool.query('SELECT * FROM mio_assets')).rows;
  const columns = async () =>
    (
      await f.pool.query(`SELECT attname,atttypid,attnotnull FROM pg_attribute
    WHERE attrelid='mio_assets'::regclass AND attnum>0 AND NOT attisdropped ORDER BY attnum`)
    ).rows;
  const originalColumns = await columns();
  await f.pool.query(assetSchemaSQL);
  await f.pool.query(assetSchemaSQL);
  await checkAssetSchema(f.pool);
  expect(await columns()).toEqual(originalColumns);
  expect((await f.pool.query('SELECT * FROM mio_assets')).rows).toEqual(before);
  expect(
    (await f.pool.query("SELECT * FROM mio_asset_holders WHERE holder_type='asset'")).rows,
  ).toEqual([]);
  expect((await f.pool.query('SELECT id FROM mio_asset_history')).rows).toEqual([
    { id: history.historyId },
  ]);
  const checks = (
    await f.pool.query(`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
    WHERE conrelid='mio_assets'::regclass AND contype='c'`)
  ).rows;
  expect(checks.some((row) => row.definition.includes('1073741824'))).toBe(true);
  expect(
    (
      await f.pool
        .query(`SELECT attnotnull FROM pg_attribute WHERE attrelid='mio_asset_history'::regclass
    AND attname='completed_at'`)
    ).rows[0].attnotnull,
  ).toBe(false);
  expect(
    (
      await f.pool
        .query(`SELECT attname FROM pg_attribute WHERE attrelid='mio_asset_history'::regclass
    AND attname='revision'`)
    ).rows,
  ).toEqual([]);
});

it('startup checks are read-only and reject missing fences/open-root uniqueness rather than repair them', async () => {
  const f = await libraryFixture();
  await f.pool.query('BEGIN READ ONLY');
  try {
    await checkAssetSchema(f.pool);
  } finally {
    await f.pool.query('ROLLBACK');
  }
  await f.pool.query('DROP TRIGGER mio_closed_account_write ON mio_asset_history');
  await expect(checkAssetLibrarySchema(f.pool)).rejects.toThrow('account closure fences');
  expect(
    (
      await f.pool.query(`SELECT 1 FROM pg_trigger WHERE tgrelid='mio_asset_history'::regclass
    AND tgname='mio_closed_account_write'`)
    ).rows,
  ).toEqual([]);
  await f.pool.query(assetSchemaSQL);
  await f.pool.query('DROP INDEX mio_recycle_open_root');
  await expect(checkAssetLibrarySchema(f.pool)).rejects.toThrow('open-root unique index');
  expect(
    (await f.pool.query("SELECT to_regclass('mio_recycle_open_root') AS present")).rows[0].present,
  ).toBe(null);
});

it('requires the exact active workbench pagination index and adds it without changing history', async () => {
  const f = await libraryFixture();
  const { historyId } = await f.history({ context: { contextType: 'workbench' } });
  await f.pool.query('DROP INDEX mio_history_workbench_page');
  await expect(checkAssetLibrarySchema(f.pool)).rejects.toThrow('workbench history index');
  await f.pool.query(`CREATE INDEX mio_history_workbench_page
    ON mio_asset_history(owner_id,media_type,completed_at DESC,history_seq DESC)
    WHERE state='active' AND context_type='workbench'`);
  await expect(checkAssetLibrarySchema(f.pool)).rejects.toThrow('workbench history index');
  await f.pool.query('DROP INDEX mio_history_workbench_page');
  await f.pool.query(assetSchemaSQL);
  await f.pool.query(assetSchemaSQL);
  await checkAssetLibrarySchema(f.pool);
  expect((await f.pool.query('SELECT id,context_type FROM mio_asset_history')).rows).toEqual([
    { id: historyId, context_type: 'workbench' },
  ]);
});

it('uses database media/state enums and enforces exactly one open batch per root', async () => {
  const f = await libraryFixture();
  const history = await f.history();
  await expect(
    f.pool.query("UPDATE mio_asset_history SET media_type='unknown' WHERE id=$1", [
      history.historyId,
    ]),
  ).rejects.toMatchObject({ code: '23514' });
  await expect(
    f.pool.query("UPDATE mio_asset_history SET state='deleted' WHERE id=$1", [history.historyId]),
  ).rejects.toMatchObject({ code: '23514' });
  const deleted = await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [history.historyId],
  });
  const batchId = deleted.items[0]!.recycleBatchId;
  await expect(
    f.pool.query(
      `INSERT INTO mio_recycle_batches(id,owner_id,root_kind,root_id,state,deleted_at,expires_at,original_snapshot)
    SELECT $2,owner_id,root_kind,root_id,state,deleted_at,expires_at,original_snapshot FROM mio_recycle_batches WHERE id=$1`,
      [batchId, randomUUID()],
    ),
  ).rejects.toMatchObject({ code: '23505' });
  await expect(
    f.pool.query(
      "UPDATE mio_recycle_batches SET expires_at=deleted_at+interval '31 days' WHERE id=$1",
      [batchId],
    ),
  ).rejects.toMatchObject({ code: '23514' });
});

it('fences every new owned table and cleans history/member children in bounded passes before GC can advance', async () => {
  const f = await libraryFixture();
  const survivor = await f.history({ ownerId: f.otherId });
  const assetId = await f.asset();
  // A whole shared-output family exercises history bounds independently of the asset count.
  const records = [];
  for (let index = 0; index < 205; index++)
    records.push(await f.history({ assetId, outputIndex: index }));
  await f.pool.query(
    `INSERT INTO mio_audio_asset_receipts(owner_id,event_id)
     SELECT $1,gen_random_uuid() FROM generate_series(1,205)`,
    [f.ownerId],
  );
  await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: records.slice(0, 200).map((row) => row.historyId),
  });
  const domain = new AccountDomainStore(f.pool);
  await domain.closeAccount(f.ownerId, new Date('2026-11-28T12:00:00Z'));
  const fences = (
    await f.pool.query(
      `SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
    WHERE t.tgname='mio_closed_account_write' AND t.tgenabled='O' AND t.tgrelid=ANY($1::regclass[])`,
      [assetLibraryTables],
    )
  ).rows;
  expect(fences).toHaveLength(assetLibraryTables.length);
  const first = records[0]!;
  await expect(
    f.transaction((client) =>
      registerAssetHistory(client, { ...first.input, businessTaskId: randomUUID() }),
    ),
  ).rejects.toThrow('ACCOUNT_DELETED');
  await expect(
    f.transaction((client) =>
      replaceBusinessAssetReference(client, f.ownerId, {
        context: { type: 'canvas', id: randomUUID() },
        positionId: 'closed-node',
        assetIds: [assetId],
      }),
    ),
  ).rejects.toThrow('ACCOUNT_DELETED');
  for (const table of assetLibraryTables) {
    await expect(
      f.pool.query(`UPDATE ${table} SET owner_id=owner_id WHERE owner_id=$1`, [f.ownerId]),
    ).rejects.toThrow('ACCOUNT_DELETED');
  }
  const counts = async () =>
    Promise.all(
      assetLibraryTables.map(async (table) =>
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
    current.forEach((count, index) => expect(previous[index]! - count).toBeLessThanOrEqual(100));
    if (current.some((count) => count !== 0)) expect(slice.done).toBe(false);
    previous = current;
    done = slice.done;
    passes++;
  }
  expect(done).toBe(true);
  expect(passes).toBeGreaterThan(1);
  expect(previous).toEqual(assetLibraryTables.map(() => 0));
  expect(
    (await f.pool.query('SELECT * FROM mio_asset_holders WHERE owner_id=$1', [f.ownerId])).rows,
  ).toEqual([]);
  expect(
    (await f.pool.query('SELECT id FROM mio_asset_history WHERE owner_id=$1', [f.otherId])).rows,
  ).toEqual([{ id: survivor.historyId }]);
  expect(
    (await f.pool.query('SELECT used_bytes FROM mio_storage_usage WHERE owner_id=$1', [f.otherId]))
      .rows[0].used_bytes,
  ).toBe('42');
});
