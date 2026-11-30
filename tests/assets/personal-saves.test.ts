import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import {
  personalLibrarySchemaSQL,
  checkPersonalLibrarySchema,
} from '../../src/asset-library/personal-schema.ts';
import { PersonalFolders } from '../../src/asset-library/personal-folders.ts';
import { authDatabase } from '../support/auth-database.ts';

async function fixture() {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.url });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  await pool.query(personalLibrarySchemaSQL);
  return {
    db,
    pool,
    store: new PersonalFolders(pool, 'test-secret'),
    async close() {
      await pool.end();
      await db.close();
    },
  };
}
async function source(pool: Pool, owner = 'owner', assetId?: string, name = 'history.mp4') {
  const asset = assetId ?? randomUUID();
  if (!assetId)
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      VALUES($1,$2,'raw.mp4','video/mp4',20971521,$3,$4,'ready',now())`,
      [asset, owner, `staging/${asset}`, `raw/${asset}`],
    );
  const output = randomUUID();
  const history = randomUUID();
  await pool.query(
    `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
    VALUES($1,$2,'test',$3,0,$4)`,
    [output, owner, randomUUID(), asset],
  );
  await pool.query(
    `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot)
    VALUES($1,$2,$3,$4,$5,'video','{}')`,
    [history, owner, output, asset, name],
  );
  return { asset, history };
}
async function counts(pool: Pool) {
  const { rows } = await pool.query(`SELECT
    (SELECT count(*)::integer FROM mio_personal_items) AS items,
    (SELECT count(*)::integer FROM mio_personal_save_requests) AS requests,
    (SELECT count(*)::integer FROM mio_library_references WHERE consumer_kind='personal-library-item') AS references`);
  return rows[0];
}

it('saves independent logical copies and references atomically with concurrent idempotent replay', async () => {
  const { pool, store, close } = await fixture();
  try {
    const first = await source(pool);
    const second = await source(pool, 'owner', first.asset);
    const folder = await store.create('owner', randomUUID(), null, 'saved');
    const requestId = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        store.save('owner', requestId, folder.folderId, [
          first.history,
          first.history,
          second.history,
        ]),
      ),
    );
    const saved = results[0]!;
    for (const result of results) expect(result).toEqual(saved);
    expect(saved.items).toHaveLength(2);
    expect(new Set(saved.items.map((item) => item.libraryItemId)).size).toBe(2);
    for (const item of saved.items)
      expect(item).toMatchObject({
        kind: 'file',
        folderId: folder.folderId,
        assetId: first.asset,
        name: 'history.mp4',
        contentType: 'video/mp4',
        size: 20971521,
        revision: '0',
      });
    expect(await counts(pool)).toEqual({ items: 2, requests: 1, references: 2 });
    const rows = (
      await pool.query(`SELECT i.id,i.source_kind,i.source_id,r.asset_id,r.resource_id,r.position_key FROM mio_personal_items i
      JOIN mio_library_references r ON r.owner_id=i.owner_id AND r.resource_id=i.id::text WHERE r.consumer_kind='personal-library-item'`)
    ).rows;
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        source_kind: 'generation_history',
        asset_id: first.asset,
        resource_id: row.id,
        position_key: 'source',
      });
      expect([first.history, second.history]).toContain(row.source_id);
    }
    await expect(
      store.save('owner', requestId, null, [first.history, second.history]),
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    await expect(
      store.save('owner', requestId, folder.folderId, [second.history, first.history]),
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
    expect(
      await store.save('owner', requestId, folder.folderId, [first.history, second.history]),
    ).toEqual(saved);
    const again = await store.save('owner', randomUUID(), folder.folderId, [first.history]);
    expect(again.items[0]!.libraryItemId).not.toBe(saved.items[0]!.libraryItemId);
    expect(await counts(pool)).toEqual({ items: 3, requests: 2, references: 3 });
    expect((await pool.query('SELECT id FROM mio_assets')).rowCount).toBe(1);
    expect((await pool.query('SELECT id FROM mio_library_history')).rowCount).toBe(2);
    await pool.query('DELETE FROM mio_library_history WHERE id=$1', [first.history]);
    expect((await store.listNodes('owner', folder.folderId, 50)).items).toHaveLength(3);
    await pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
      folder.folderId,
    ]);
    expect(
      await store.save('owner', requestId, folder.folderId, [first.history, second.history]),
    ).toEqual(saved);
    expect(await counts(pool)).toEqual({ items: 3, requests: 2, references: 3 });
  } finally {
    await close();
  }
});

it('accepts 100 distinct histories sharing one original without merging logical copies', async () => {
  const { pool, store, close } = await fixture();
  try {
    const first = await source(pool);
    const histories = [first.history];
    for (let i = 1; i < 100; i++)
      histories.push((await source(pool, 'owner', first.asset)).history);
    const saved = await store.save('owner', randomUUID(), null, histories);
    expect(saved.items).toHaveLength(100);
    expect(new Set(saved.items.map((item) => item.libraryItemId)).size).toBe(100);
    expect(saved.items.every((item) => item.assetId === first.asset)).toBe(true);
    expect(await counts(pool)).toEqual({ items: 100, requests: 1, references: 100 });
    expect((await pool.query('SELECT id FROM mio_assets')).rowCount).toBe(1);
    expect((await pool.query('SELECT id FROM mio_library_history')).rowCount).toBe(100);
  } finally {
    await close();
  }
});

it('rejects missing, foreign, deleted and unready sources or target directories without partial writes', async () => {
  const { pool, store, close } = await fixture();
  try {
    const valid = await source(pool);
    const foreign = await source(pool, 'other');
    const deleted = await source(pool);
    const unready = await source(pool);
    const missingRaw = await source(pool);
    const emptyRaw = await source(pool);
    const wrongAssetOwner = await source(pool, 'owner', foreign.asset);
    await pool.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [
      deleted.history,
    ]);
    await pool.query("UPDATE mio_assets SET state='pending' WHERE id=$1", [unready.asset]);
    await pool.query('UPDATE mio_assets SET raw_key=NULL WHERE id=$1', [missingRaw.asset]);
    await pool.query("UPDATE mio_assets SET raw_key='' WHERE id=$1", [emptyRaw.asset]);
    for (const id of [
      randomUUID(),
      foreign.history,
      deleted.history,
      unready.history,
      missingRaw.history,
      emptyRaw.history,
      wrongAssetOwner.history,
    ]) {
      await expect(
        store.save('owner', randomUUID(), null, [valid.history, id]),
      ).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
      expect(await counts(pool)).toEqual({ items: 0, requests: 0, references: 0 });
    }
    const target = await store.create('other', randomUUID(), null, 'foreign');
    await expect(
      store.save('owner', randomUUID(), target.folderId, [valid.history]),
    ).rejects.toMatchObject({ code: 'FOLDER_NOT_FOUND' });
    await expect(
      store.save('owner', randomUUID(), randomUUID(), [valid.history]),
    ).rejects.toMatchObject({ code: 'FOLDER_NOT_FOUND' });
    const parent = await store.create('owner', randomUUID(), null, 'parent');
    const child = await store.create('owner', randomUUID(), parent.folderId, 'child');
    await pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
      parent.folderId,
    ]);
    await expect(
      store.save('owner', randomUUID(), child.folderId, [valid.history]),
    ).rejects.toMatchObject({ code: 'FOLDER_NOT_FOUND' });
    await expect(store.save('owner', randomUUID(), null, [])).rejects.toMatchObject({
      code: 'BODY_INVALID',
    });
    await expect(
      store.save(
        'owner',
        randomUUID(),
        null,
        Array.from({ length: 101 }, () => valid.history),
      ),
    ).rejects.toMatchObject({ code: 'BODY_INVALID' });
    expect(await counts(pool)).toEqual({ items: 0, requests: 0, references: 0 });
    const requestId = randomUUID();
    await expect(store.save('owner', requestId, null, [deleted.history])).rejects.toMatchObject({
      code: 'SOURCE_NOT_FOUND',
    });
    expect(
      (
        await store.save(
          'owner',
          requestId,
          null,
          Array.from({ length: 100 }, () => valid.history),
        )
      ).items,
    ).toHaveLength(1);
    expect((await store.save('other', requestId, null, [foreign.history])).items).toHaveLength(1);
  } finally {
    await close();
  }
});

it('rolls back earlier items, holds and receipts when a later reference cannot commit', async () => {
  const { pool, store, close } = await fixture();
  try {
    const first = await source(pool);
    const second = await source(pool);
    await pool.query(`CREATE FUNCTION reject_save_reference() RETURNS trigger LANGUAGE plpgsql AS $fn$
      BEGIN IF NEW.asset_id='${second.asset}'::uuid THEN RAISE EXCEPTION 'injected-reference-failure'; END IF; RETURN NEW; END $fn$;
      CREATE TRIGGER reject_save_reference BEFORE INSERT ON mio_library_references FOR EACH ROW EXECUTE FUNCTION reject_save_reference()`);
    const requestId = randomUUID();
    await expect(
      store.save('owner', requestId, null, [first.history, second.history]),
    ).rejects.toThrow('injected-reference-failure');
    expect(await counts(pool)).toEqual({ items: 0, requests: 0, references: 0 });
    await pool.query('DROP TRIGGER reject_save_reference ON mio_library_references');
    expect(
      (await store.save('owner', requestId, null, [first.history, second.history])).items,
    ).toHaveLength(2);
    expect(await counts(pool)).toEqual({ items: 2, requests: 1, references: 2 });
  } finally {
    await close();
  }
});

it('rechecks history and asset availability after waiting for a concurrent asset transaction', async () => {
  const { pool, store, close } = await fixture();
  try {
    const current = await source(pool);
    for (const change of [
      ['UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', current.history],
      ["UPDATE mio_assets SET state='expired' WHERE id=$1", current.asset],
    ]) {
      await pool.query('UPDATE mio_library_history SET deleted_at=NULL WHERE id=$1', [
        current.history,
      ]);
      await pool.query("UPDATE mio_assets SET state='ready' WHERE id=$1", [current.asset]);
      const blocker = await pool.connect();
      let saving: Promise<void> | undefined;
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE', [current.asset]);
        saving = expect(
          store.save('owner', randomUUID(), null, [current.history]),
        ).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
        let waiting = false;
        for (let attempt = 0; attempt < 200; attempt++) {
          const result = await pool.query(`SELECT 1 FROM pg_stat_activity
            WHERE datname=current_database() AND usename=current_user AND wait_event_type='Lock'
              AND query LIKE 'SELECT id,content_type,size_bytes FROM mio_assets%'`);
          if (result.rowCount) {
            waiting = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(waiting).toBe(true);
        await blocker.query(change[0]!, [change[1]]);
        await blocker.query('COMMIT');
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
      await saving;
      expect(await counts(pool)).toEqual({ items: 0, requests: 0, references: 0 });
    }
  } finally {
    await close();
  }
});

it('migrates existing items additively, keeps provenance independent and bounds historical display names', async () => {
  const { pool, store, close } = await fixture();
  try {
    const current = await source(pool, 'owner', undefined, '景'.repeat(90) + '.mp4');
    const legacy = randomUUID();
    await pool.query(
      `INSERT INTO mio_personal_items(id,owner_id,asset_id,name,name_key) VALUES($1,'owner',$2,'legacy','legacy')`,
      [legacy, current.asset],
    );
    await pool.query(
      'ALTER TABLE mio_personal_items DROP COLUMN source_kind,DROP COLUMN source_id',
    );
    await pool.query('DROP TABLE mio_personal_save_requests');
    await expect(checkPersonalLibrarySchema(pool)).rejects.toThrow();
    await pool.query(personalLibrarySchemaSQL);
    await pool.query(personalLibrarySchemaSQL);
    await checkPersonalLibrarySchema(pool);
    expect(
      (
        await pool.query('SELECT source_kind,source_id FROM mio_personal_items WHERE id=$1', [
          legacy,
        ])
      ).rows,
    ).toEqual([{ source_kind: null, source_id: null }]);
    const saved = await store.save('owner', randomUUID(), null, [current.history]);
    expect(saved.items[0]!.name).toBe('景'.repeat(85));
    expect(Buffer.byteLength(saved.items[0]!.name)).toBe(255);
    const dirty = await source(pool, 'owner', current.asset, '  /a\\b\u0001.mp4  ');
    expect((await store.save('owner', randomUUID(), null, [dirty.history])).items[0]!.name).toBe(
      'ab.mp4',
    );
    const empty = await source(pool, 'owner', current.asset, '/\\');
    expect((await store.save('owner', randomUUID(), null, [empty.history])).items[0]!.name).toBe(
      '文件',
    );
  } finally {
    await close();
  }
});

it('replays the original save receipt after a Chinese rename without restoring metadata or creating hidden copies', async () => {
  const { pool, store, close } = await fixture();
  try {
    const original = await source(pool);
    const requestId = randomUUID();
    const first = await store.save('owner', requestId, null, [original.history]);
    const renamed = await store.renameItem(
      'owner',
      first.items[0]!.libraryItemId,
      '0',
      '大视频独立副本',
    );
    expect(renamed).toMatchObject({
      libraryItemId: first.items[0]!.libraryItemId,
      assetId: original.asset,
      name: '大视频独立副本',
      revision: '1',
      size: 20971521,
    });
    const before = (
      await pool.query(
        'SELECT id,folder_id,name,name_key,asset_id,revision,created_at,updated_at,deleted_at FROM mio_personal_items ORDER BY id',
      )
    ).rows;
    const replays = await Promise.all(
      Array.from({ length: 8 }, () => store.save('owner', requestId, null, [original.history])),
    );
    for (const replay of replays) expect(replay).toEqual(first);
    const reopened = new PersonalFolders(pool, 'test-secret');
    expect(await reopened.save('owner', requestId, null, [original.history])).toEqual(first);
    expect((await reopened.listNodes('owner', null, 50)).items).toEqual([renamed]);
    expect((await reopened.search('owner', '大视频独立副本', 50)).items).toHaveLength(1);
    expect(
      (
        await pool.query(
          'SELECT id,folder_id,name,name_key,asset_id,revision,created_at,updated_at,deleted_at FROM mio_personal_items ORDER BY id',
        )
      ).rows,
    ).toEqual(before);
    expect(await counts(pool)).toEqual({ items: 1, requests: 1, references: 1 });
    expect((await pool.query('SELECT id FROM mio_assets')).rowCount).toBe(1);
    expect((await pool.query('SELECT id FROM mio_library_history')).rowCount).toBe(1);
  } finally {
    await close();
  }
});
