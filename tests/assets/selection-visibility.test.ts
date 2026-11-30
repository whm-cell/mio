import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { createHistoryStore } from '../../src/asset-library/history.ts';
import { PersonalFolders } from '../../src/asset-library/personal-folders.ts';
import { authDatabase } from '../support/auth-database.ts';

async function fixture(personal = true) {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  const resources: { history?: Awaited<ReturnType<typeof createHistoryStore>> } = {};
  onTestFinished(async () => {
    await resources.history?.close();
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  if (personal) await pool.query(personalLibrarySchemaSQL);
  const url = new URL(database.url);
  url.searchParams.set(
    'options',
    (url.searchParams.get('options') ?? '') + ' -c default_transaction_read_only=on',
  );
  const objects = {
    downloadUrl: vi.fn((key: string) => 'https://signed.invalid/' + encodeURIComponent(key)),
  };
  const history = (resources.history = await createHistoryStore(url.href, 'secret', objects));
  const folders = new PersonalFolders(pool, 'secret');
  async function asset(owner = 'owner') {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      VALUES($1,$2,'file.mp4','video/mp4',123,$3,$4,'ready',now())`,
      [id, owner, 'stage/' + id, 'raw/' + id],
    );
    return id;
  }
  const id = await asset();
  async function file(parent: string | null, assetId = id, owner = 'owner') {
    const item = randomUUID();
    await pool.query(
      `INSERT INTO mio_personal_items(id,owner_id,folder_id,name,name_key,asset_id)
      VALUES($1,$2,$3,'file.mp4','file.mp4',$4)`,
      [item, owner, parent, assetId],
    );
    await pool.query(
      `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
      VALUES($1,$2,$3,'personal-library-item',$4,'source')`,
      [randomUUID(), owner, assetId, item],
    );
    return item;
  }
  const folder = async (name: string, parent: string | null = null) =>
    (await folders.create('owner', randomUUID(), parent, name)).folderId;
  async function output(assetId = id) {
    const outputId = randomUUID(),
      historyId = randomUUID();
    await pool.query(
      `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
      VALUES($1,'owner','test',$2,0,$3)`,
      [outputId, randomUUID(), assetId],
    );
    await pool.query(
      `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot)
      VALUES($1,'owner',$2,$3,'history.mp4','video','{}')`,
      [historyId, outputId, assetId],
    );
    return { outputId, historyId };
  }
  const snapshot = async () =>
    (
      await pool.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM mio_assets a) AS assets,
    (SELECT jsonb_agg(to_jsonb(h) ORDER BY h.id) FROM mio_library_history h) AS history,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM mio_library_references r) AS refs`)
    ).rows;
  return { pool, history, folders, objects, id, file, folder, asset, output, snapshot };
}

it.each(['deleted-ancestor', 'bad-depth', 'cycle', 'missing-parent', 'foreign-parent'] as const)(
  'does not grant new selection from an active personal item with %s',
  async (fault) => {
    const f = await fixture();
    const root = await f.folder('root'),
      child = await f.folder('child', root);
    await f.file(child);
    expect((await f.history.resolve('owner', [f.id])).items[0]).toMatchObject({ available: true });
    f.objects.downloadUrl.mockClear();
    if (fault === 'deleted-ancestor')
      await f.pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [root]);
    if (fault === 'bad-depth')
      await f.pool.query('UPDATE mio_personal_folders SET display_depth=4 WHERE id=$1', [child]);
    if (fault === 'cycle')
      await f.pool.query('UPDATE mio_personal_folders SET parent_id=$2 WHERE id=$1', [root, child]);
    if (fault === 'missing-parent' || fault === 'foreign-parent') {
      await f.pool.query(
        'ALTER TABLE mio_personal_folders DROP CONSTRAINT mio_personal_folders_parent_id_owner_id_fkey',
      );
      const parent = randomUUID();
      if (fault === 'foreign-parent')
        await f.pool.query(
          `INSERT INTO mio_personal_folders(id,owner_id,name,name_key,display_depth)
        VALUES($1,'other','foreign','foreign',2)`,
          [parent],
        );
      await f.pool.query('UPDATE mio_personal_folders SET parent_id=$2 WHERE id=$1', [
        child,
        parent,
      ]);
    }
    const before = await f.snapshot();
    expect(await f.history.resolve('owner', [f.id])).toEqual({
      items: [{ assetId: f.id, available: false }],
    });
    expect(f.objects.downloadUrl).not.toHaveBeenCalled();
    expect(await f.snapshot()).toEqual(before);
  },
);

it('authorizes root and deepest valid personal copies independently, with input order preserved', async () => {
  const f = await fixture();
  const missing = randomUUID();
  let parent: string | null = null;
  for (let depth = 2; depth <= 10; depth++) parent = await f.folder('depth' + depth, parent);
  await f.file(parent);
  expect((await f.history.resolve('owner', [missing, f.id])).items).toMatchObject([
    { assetId: missing, available: false },
    { assetId: f.id, available: true },
  ]);
  expect((await f.history.resolve('other', [f.id])).items).toEqual([
    { assetId: f.id, available: false },
  ]);
  await f.pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [parent]);
  await f.file(null);
  expect((await f.history.resolve('owner', [f.id])).items[0]).toMatchObject({ available: true });
});

it('allows another valid history or personal position without treating an invalid position as authority', async () => {
  const f = await fixture();
  const root = await f.folder('hidden');
  await f.file(root);
  await f.pool.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [root]);
  expect((await f.history.resolve('owner', [f.id])).items).toEqual([
    { assetId: f.id, available: false },
  ]);
  const h = await f.output();
  expect((await f.history.resolve('owner', [f.id])).items[0]).toMatchObject({ available: true });
  await f.pool.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [h.historyId]);
  expect((await f.history.resolve('owner', [f.id])).items).toEqual([
    { assetId: f.id, available: false },
  ]);
  await f.file(null);
  expect((await f.history.resolve('owner', [f.id])).items[0]).toMatchObject({ available: true });
});

it('never authorizes or lists a history whose output points at a different original', async () => {
  const f = await fixture(false);
  const h = await f.output(),
    other = await f.asset();
  expect((await f.history.resolve('owner', [f.id])).items[0]).toMatchObject({ available: true });
  expect(
    (await f.history.list('owner', { mediaType: null, limit: 30 })).items.map(
      (item) => item.historyId,
    ),
  ).toEqual([h.historyId]);
  await f.pool.query('UPDATE mio_library_outputs SET asset_id=$2 WHERE id=$1', [h.outputId, other]);
  f.objects.downloadUrl.mockClear();
  expect((await f.history.resolve('owner', [f.id, other])).items).toEqual([
    { assetId: f.id, available: false },
    { assetId: other, available: false },
  ]);
  expect(await f.history.list('owner', { mediaType: null, limit: 30 })).toEqual({
    items: [],
    nextCursor: null,
  });
  expect(f.objects.downloadUrl).not.toHaveBeenCalled();
});

it('works without personal tables and never substitutes a task/reference row for logical selection', async () => {
  const f = await fixture(false);
  await f.pool.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
    VALUES($1,'owner',$2,'canvas-node',$3,'source')`,
    [randomUUID(), f.id, randomUUID()],
  );
  expect((await f.history.resolve('owner', [f.id])).items).toEqual([
    { assetId: f.id, available: false },
  ]);
  await f.output();
  expect((await f.history.resolve('owner', [f.id])).items[0]).toMatchObject({ available: true });
});
