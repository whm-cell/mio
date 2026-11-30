import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import {
  createPersonalFolders,
  PersonalFolders,
} from '../../src/asset-library/personal-folders.ts';
import { createHistoryStore } from '../../src/asset-library/history.ts';
import { createRecycleHandler } from '../../src/asset-library/recycle-http.ts';
import { authDatabase } from '../support/auth-database.ts';

const owner = 'personal-recycle-owner';
async function fixture() {
  const db = await authDatabase();
  const pool = new Pool({ connectionString: db.observerURL });
  const resources: {
    history?: Awaited<ReturnType<typeof createHistoryStore>>;
    historyClosed: boolean;
  } = { historyClosed: false };
  onTestFinished(async () => {
    if (!resources.historyClosed) await resources.history?.close();
    await pool.end();
    await db.close();
  });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  await pool.query(personalLibrarySchemaSQL);
  const objects = { downloadUrl: vi.fn(() => 'https://isolated.invalid/private') };
  const history = await createHistoryStore(db.url, 'personal-recycle-secret', objects);
  resources.history = history;
  const store = new PersonalFolders(pool, 'personal-recycle-secret');
  const assetId = randomUUID();
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
    VALUES($1,$2,'file.png','image/png',123,$3,$4,'ready',clock_timestamp())`,
    [assetId, owner, 'staging/' + assetId, 'raw/' + assetId],
  );
  async function folder(name: string, parent: string | null = null) {
    return (await store.create(owner, randomUUID(), parent, name)).folderId;
  }
  async function file(parent: string | null = null, name = 'file.png') {
    const id = randomUUID();
    await pool.query(
      'INSERT INTO mio_personal_items(id,owner_id,folder_id,asset_id,name,name_key) VALUES($1,$2,$3,$4,$5,$6)',
      [id, owner, parent, assetId, name, name.toLowerCase()],
    );
    await pool.query(
      `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
      VALUES($1,$2,$3,'personal-library-item',$4,'source')`,
      [randomUUID(), owner, assetId, id],
    );
    return id;
  }
  async function freeze(
    kind: 'file' | 'folder',
    root: string,
    folders: string[],
    items: string[],
    stamp?: string,
  ) {
    const id = randomUUID();
    const at = (
      await pool.query<{ at: string }>(
        "SELECT coalesce($1::timestamptz,clock_timestamp()-interval '1 day')::text AS at",
        [stamp ?? null],
      )
    ).rows[0]!.at;
    await pool.query('UPDATE mio_personal_folders SET deleted_at=$2 WHERE id=ANY($1::uuid[])', [
      folders,
      at,
    ]);
    await pool.query('UPDATE mio_personal_items SET deleted_at=$2 WHERE id=ANY($1::uuid[])', [
      items,
      at,
    ]);
    const parent =
      kind === 'folder'
        ? (await pool.query('SELECT parent_id AS id FROM mio_personal_folders WHERE id=$1', [root]))
            .rows[0]!.id
        : (await pool.query('SELECT folder_id AS id FROM mio_personal_items WHERE id=$1', [root]))
            .rows[0]!.id;
    await pool.query(
      `INSERT INTO mio_personal_recycle_batches(id,owner_id,kind,root_item_id,root_folder_id,original_parent_id,deleted_at,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$7::timestamptz+interval '30 days')`,
      [id, owner, kind, kind === 'file' ? root : null, kind === 'folder' ? root : null, parent, at],
    );
    await pool.query(
      `INSERT INTO mio_personal_recycle_folders(batch_id,owner_id,folder_id,parent_id,name,name_key,display_depth)
      SELECT $1,owner_id,id,parent_id,name,name_key,display_depth FROM mio_personal_folders WHERE id=ANY($2::uuid[])`,
      [id, folders],
    );
    await pool.query(
      `INSERT INTO mio_personal_recycle_items(batch_id,owner_id,item_id,folder_id,asset_id,name,name_key)
      SELECT $1,owner_id,id,folder_id,asset_id,name,name_key FROM mio_personal_items WHERE id=ANY($2::uuid[])`,
      [id, items],
    );
    return id;
  }
  async function historyBatch(stamp?: string) {
    const output = randomUUID(),
      id = randomUUID(),
      batchId = randomUUID();
    await pool.query(
      `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
      VALUES($1,$2,'image',$3,0,$4)`,
      [output, owner, randomUUID(), assetId],
    );
    await pool.query(
      `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot,deleted_at)
      VALUES($1,$2,$3,$4,'history.png','image','{}'::jsonb,coalesce($5::timestamptz,clock_timestamp()-interval '1 day'))`,
      [id, owner, output, assetId, stamp ?? null],
    );
    await pool.query(
      `INSERT INTO mio_library_recycle_batches(id,owner_id,history_id,state,deleted_at,expires_at)
      SELECT $1,owner_id,id,'open',deleted_at,deleted_at+interval '30 days' FROM mio_library_history WHERE id=$2`,
      [batchId, id],
    );
    return batchId;
  }
  async function snapshot() {
    const tables = [
      'mio_assets',
      'mio_library_references',
      'mio_personal_folders',
      'mio_personal_items',
      'mio_personal_recycle_batches',
      'mio_personal_recycle_folders',
      'mio_personal_recycle_items',
      'mio_library_history',
      'mio_library_recycle_batches',
      'mio_library_restore_requests',
    ];
    const result: Record<string, unknown> = {};
    for (const table of tables)
      result[table] = (
        await pool.query(
          `SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS rows FROM ${table} t`,
        )
      ).rows[0]!.rows;
    return result;
  }
  async function closeHistory() {
    if (resources.historyClosed) return;
    resources.historyClosed = true;
    await resources.history?.close();
  }
  return {
    db,
    pool,
    history,
    store,
    objects,
    assetId,
    folder,
    file,
    freeze,
    historyBatch,
    snapshot,
    closeHistory,
  };
}

it('restores mixed history/file/folder batches atomically and preserves earlier independent deletions and holds', async () => {
  const f = await fixture();
  const root = await f.folder('root'),
    child = await f.folder('child', root);
  const earlier = await f.file(child, 'earlier.png'),
    current = await f.file(child);
  const earlyBatch = await f.freeze(
    'file',
    earlier,
    [],
    [earlier],
    new Date(Date.now() - 2 * 86400000).toISOString(),
  );
  const treeBatch = await f.freeze('folder', root, [root, child], [current]);
  const standalone = await f.file(null, 'duplicate.png');
  const fileBatch = await f.freeze('file', standalone, [], [standalone]);
  const history = await f.historyBatch();
  const before = await f.snapshot();
  const request = randomUUID();
  const response = await f.history.restoreHistory(owner, request, [history, treeBatch, fileBatch]);
  expect(response.items.map((i) => i.kind)).toEqual(['history', 'folder', 'file']);
  expect(response.items[1]).toMatchObject({
    folderId: root,
    actualParentId: null,
    actualPath: ['root'],
    actualName: 'root',
    renamed: false,
    fallbackToRoot: false,
  });
  expect(response.items[2]).toMatchObject({
    libraryItemId: standalone,
    actualParentId: null,
    actualPath: [],
    actualName: 'duplicate.png',
  });
  expect(
    (
      await f.pool.query('SELECT id FROM mio_personal_items WHERE deleted_at IS NULL ORDER BY id')
    ).rows
      .map((r) => r.id)
      .sort(),
  ).toEqual([current, standalone].sort());
  expect(
    (await f.pool.query('SELECT state FROM mio_personal_recycle_batches WHERE id=$1', [earlyBatch]))
      .rows[0]!.state,
  ).toBe('open');
  const after = await f.snapshot();
  expect(after.mio_assets).toEqual(before.mio_assets);
  expect(after.mio_library_references).toEqual(before.mio_library_references);
  expect(after.mio_personal_recycle_folders).toEqual(before.mio_personal_recycle_folders);
  expect(after.mio_personal_recycle_items).toEqual(before.mio_personal_recycle_items);
  expect(
    (await f.pool.query('SELECT revision FROM mio_personal_folders WHERE id=$1', [child])).rows[0]!
      .revision,
  ).toBe('1');
  expect(await f.history.restoreHistory(owner, request, [history, treeBatch, fileBatch])).toEqual(
    response,
  );
  await expect(
    f.history.restoreHistory(owner, request, [fileBatch, treeBatch, history]),
  ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
  expect(f.objects.downloadUrl).not.toHaveBeenCalled();
});

it('unifies database-precision pagination, owner scope and restored personal cursor anchors', async () => {
  const f = await fixture();
  const stamp = (
    await f.pool.query<{ at: string }>("SELECT (clock_timestamp()-interval '1 day')::text AS at")
  ).rows[0]!.at;
  const firstFile = await f.file(),
    secondFile = await f.file();
  const fileBatch = await f.freeze('file', firstFile, [], [firstFile], stamp);
  const folder = await f.folder('empty');
  const treeBatch = await f.freeze('folder', folder, [folder], [], stamp);
  const second = await f.freeze('file', secondFile, [], [secondFile], stamp);
  const history = await f.historyBatch(stamp);
  const expected = [fileBatch, treeBatch, second, history].sort().reverse();
  const all: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await f.history.listRecycle(owner, { limit: 1, ...(cursor ? { cursor } : {}) });
    all.push(...page.items.map((i) => i.batchId));
    if (!cursor) {
      expect(page.nextCursor).not.toBeNull();
      if (page.items[0]!.kind !== 'history')
        await f.history.restoreHistory(owner, randomUUID(), [page.items[0]!.batchId]);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(all).toEqual(expected);
  expect((await f.history.listRecycle('foreign', { limit: 100 })).items).toEqual([]);
  const page = await f.history.listRecycle(owner, { limit: 1 });
  await expect(
    f.history.listRecycle('foreign', { limit: 1, cursor: page.nextCursor! }),
  ).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
});

it.each([
  'item-omitted',
  'folder-omitted',
  'later-deletion-omitted',
  'item-name',
  'folder-name',
  'deletion-time',
  'hold-missing',
  'hold-wrong-position',
  'frozen-root-depth',
  'overlap',
])('rolls back the whole mixed request for %s', async (fault) => {
  const f = await fixture();
  const root = await f.folder('root'),
    child = await f.folder('child', root),
    item = await f.file(root);
  const batch = await f.freeze('folder', root, [root, child], [item]);
  const history = await f.historyBatch();
  if (fault === 'item-omitted')
    await f.pool.query('DELETE FROM mio_personal_recycle_items WHERE batch_id=$1', [batch]);
  if (fault === 'folder-omitted')
    await f.pool.query(
      'DELETE FROM mio_personal_recycle_folders WHERE batch_id=$1 AND folder_id=$2',
      [batch, child],
    );
  if (fault === 'later-deletion-omitted') {
    await f.pool.query('DELETE FROM mio_personal_recycle_items WHERE batch_id=$1', [batch]);
    await f.pool.query(
      "UPDATE mio_personal_items SET deleted_at=deleted_at+interval '1 second' WHERE id=$1",
      [item],
    );
  }
  if (fault === 'item-name')
    await f.pool.query("UPDATE mio_personal_items SET name='changed' WHERE id=$1", [item]);
  if (fault === 'folder-name')
    await f.pool.query("UPDATE mio_personal_folders SET name='changed' WHERE id=$1", [child]);
  if (fault === 'deletion-time')
    await f.pool.query(
      "UPDATE mio_personal_items SET deleted_at=deleted_at+interval '1 microsecond' WHERE id=$1",
      [item],
    );
  if (fault === 'hold-missing')
    await f.pool.query('DELETE FROM mio_library_references WHERE resource_id=$1', [item]);
  if (fault === 'hold-wrong-position')
    await f.pool.query(
      "UPDATE mio_library_references SET position_key='other' WHERE resource_id=$1",
      [item],
    );
  if (fault === 'frozen-root-depth') {
    await f.pool.query('UPDATE mio_personal_folders SET display_depth=3 WHERE id=$1', [root]);
    await f.pool.query(
      'UPDATE mio_personal_recycle_folders SET display_depth=3 WHERE folder_id=$1',
      [root],
    );
  }
  if (fault === 'overlap') {
    const stamp = (
      await f.pool.query<{ at: string }>(
        'SELECT deleted_at::text AS at FROM mio_personal_recycle_batches WHERE id=$1',
        [batch],
      )
    ).rows[0]!.at;
    await f.freeze('file', item, [], [item], stamp);
  }
  const before = await f.snapshot();
  await expect(
    f.history.restoreHistory(owner, randomUUID(), [history, batch]),
  ).rejects.toMatchObject({ code: 'RECYCLE_CONFLICT' });
  expect(await f.snapshot()).toEqual(before);
});

it.each(['folder', 'file'] as const)(
  'fails closed without a write when a frozen %s member has a foreign owner',
  async (kind) => {
    const f = await fixture(),
      root = await f.folder('root'),
      child = await f.folder('child', root),
      item = await f.file(root);
    const batch =
      kind === 'folder'
        ? await f.freeze('folder', root, [root, child], [item])
        : await f.freeze('file', item, [], [item]);
    if (kind === 'folder') {
      await f.pool.query(
        `ALTER TABLE mio_personal_recycle_folders
        DROP CONSTRAINT mio_personal_recycle_folders_batch_id_owner_id_fkey,
        DROP CONSTRAINT mio_personal_recycle_folders_folder_id_owner_id_fkey`,
      );
      await f.pool.query(
        "UPDATE mio_personal_recycle_folders SET owner_id='foreign' WHERE batch_id=$1",
        [batch],
      );
    } else {
      await f.pool.query(
        `ALTER TABLE mio_personal_recycle_items
        DROP CONSTRAINT mio_personal_recycle_items_batch_id_owner_id_fkey,
        DROP CONSTRAINT mio_personal_recycle_items_item_id_owner_id_fkey`,
      );
      await f.pool.query(
        "UPDATE mio_personal_recycle_items SET owner_id='foreign' WHERE batch_id=$1",
        [batch],
      );
    }
    const before = await f.snapshot();
    await expect(f.history.restoreHistory(owner, randomUUID(), [batch])).rejects.toMatchObject({
      code: 'RECYCLE_CONFLICT',
    });
    expect(await f.snapshot()).toEqual(before);
  },
);

it.each(['missing-parent', 'hidden-ancestor'])(
  'falls back to root and allocates a Unicode-safe folder copy name for %s',
  async (mode) => {
    const f = await fixture();
    const ancestor = await f.folder('ancestor'),
      parent = await f.folder('parent', ancestor),
      root = await f.folder('İ', parent);
    const child = await f.folder('child', root);
    const batch = await f.freeze('folder', root, [root, child], []);
    await f.pool.query('UPDATE mio_personal_folders SET deleted_at=clock_timestamp() WHERE id=$1', [
      mode === 'missing-parent' ? parent : ancestor,
    ]);
    await f.folder('İ');
    await f.folder('İ 副本');
    const response = await f.history.restoreHistory(owner, randomUUID(), [batch]);
    expect(response.items[0]).toMatchObject({
      actualParentId: null,
      actualPath: ['İ 副本 2'],
      actualName: 'İ 副本 2',
      renamed: true,
      fallbackToRoot: true,
    });
    const rows = (
      await f.pool.query(
        'SELECT id,name,name_key,display_depth FROM mio_personal_folders WHERE id=ANY($1::uuid[]) ORDER BY display_depth',
        [[root, child]],
      )
    ).rows;
    expect(rows.map((r) => r.display_depth)).toEqual([2, 3]);
    expect(rows[0]!.name_key).toBe('İ 副本 2'.toLowerCase());
  },
);

it('rejects a restore exceeding depth ten and leaves the history batch untouched', async () => {
  const f = await fixture();
  const parent = await f.folder('parent'),
    root = await f.folder('root', parent);
  const batch = await f.freeze('folder', root, [root], []),
    history = await f.historyBatch();
  let target = await f.folder('level2');
  for (let depth = 3; depth <= 9; depth++) target = await f.folder('level' + depth, target);
  await f.pool.query('UPDATE mio_personal_folders SET parent_id=$2,display_depth=10 WHERE id=$1', [
    parent,
    target,
  ]);
  const before = await f.snapshot();
  await expect(
    f.history.restoreHistory(owner, randomUUID(), [history, batch]),
  ).rejects.toMatchObject({ code: 'RECYCLE_DEPTH_EXCEEDED' });
  expect(await f.snapshot()).toEqual(before);
});

it('rejects expired/foreign batches atomically and replays successful receipts after later dependency changes', async () => {
  const f = await fixture();
  const item = await f.file(),
    expiredItem = await f.file();
  const batch = await f.freeze('file', item, [], [item]);
  const expired = await f.freeze(
    'file',
    expiredItem,
    [],
    [expiredItem],
    new Date(Date.now() - 31 * 86400000).toISOString(),
  );
  const before = await f.snapshot();
  await expect(
    f.history.restoreHistory(owner, randomUUID(), [batch, expired]),
  ).rejects.toMatchObject({ code: 'RECYCLE_EXPIRED' });
  expect(await f.snapshot()).toEqual(before);
  await expect(f.history.restoreHistory('foreign', randomUUID(), [batch])).rejects.toMatchObject({
    code: 'RECYCLE_NOT_FOUND',
  });
  const request = randomUUID(),
    response = await f.history.restoreHistory(owner, request, [batch]);
  await f.pool.query('DELETE FROM mio_library_references WHERE resource_id=$1', [item]);
  expect(await f.history.restoreHistory(owner, request, [batch])).toEqual(response);
  await expect(f.history.restoreHistory(owner, randomUUID(), [batch])).rejects.toMatchObject({
    code: 'RECYCLE_CONFLICT',
  });
});

it('serializes concurrent restores and folder copy naming through the owner lock', async () => {
  const f = await fixture();
  const first = await f.folder('same'),
    b1 = await f.freeze('folder', first, [first], []);
  const second = await f.folder('same'),
    b2 = await f.freeze('folder', second, [second], []);
  await f.folder('same');
  const responses = await Promise.all([
    f.history.restoreHistory(owner, randomUUID(), [b1]),
    f.history.restoreHistory(owner, randomUUID(), [b2]),
  ]);
  expect(
    responses.map((r) => r.items[0]).map((r) => (r?.kind === 'folder' ? r.actualName : '')),
  ).toEqual(expect.arrayContaining(['same 副本', 'same 副本 2']));
  const item = await f.file(),
    batch = await f.freeze('file', item, [], [item]),
    request = randomUUID();
  const replay = await Promise.all([
    f.history.restoreHistory(owner, request, [batch]),
    f.history.restoreHistory(owner, request, [batch]),
  ]);
  expect(replay[0]).toEqual(replay[1]);
  expect(
    (await f.pool.query('SELECT revision FROM mio_personal_items WHERE id=$1', [item])).rows[0]!
      .revision,
  ).toBe('1');
});

it('serves mixed recycle types and atomic restore through the authenticated HTTP boundary', async () => {
  const f = await fixture(),
    file = await f.file(),
    batch = await f.freeze('file', file, [], [file]);
  const origin = 'http://personal-recycle-ui.test';
  const server = createServer(
    createRecycleHandler(
      f.history,
      async (headers) =>
        headers.get('cookie') === 'session=owner' ? { userId: owner, sessionId: 'same' } : null,
      [origin],
    ),
  );
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((ok) => server.close(() => ok()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture address');
  const url = 'http://127.0.0.1:' + address.port + '/api/v1/recycle-bin';
  const page = await fetch(url, { headers: { cookie: 'session=owner' } });
  expect(page.status).toBe(200);
  expect((await page.json()).items[0]).toMatchObject({ kind: 'file', libraryItemId: file });
  const response = await fetch(url + '/restores', {
    method: 'POST',
    headers: { cookie: 'session=owner', origin, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: randomUUID(), batchIds: [batch] }),
  });
  expect(response.status).toBe(200);
  expect((await response.json()).items[0]).toMatchObject({
    kind: 'file',
    libraryItemId: file,
    actualPath: [],
  });
});

it('keeps a mixed restore and its idempotent receipt across store, server and cookie-session restart', async () => {
  const f = await fixture(),
    root = await f.folder('restart'),
    nested = await f.file(root),
    standalone = await f.file(null, 'standalone.png'),
    folderBatch = await f.freeze('folder', root, [root], [nested]),
    fileBatch = await f.freeze('file', standalone, [], [standalone]),
    historyBatch = await f.historyBatch(),
    requestId = randomUUID(),
    origin = 'http://personal-recycle-ui.test';

  async function startServer(store: typeof f.history, cookie: string, sessionId: string) {
    const server = createServer(
      createRecycleHandler(
        store,
        async (headers) =>
          headers.get('cookie') === `session=${cookie}` ? { userId: owner, sessionId } : null,
        [origin],
      ),
    );
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('fixture address');
    return {
      server,
      url: 'http://127.0.0.1:' + address.port + '/api/v1/recycle-bin',
      async close() {
        server.closeAllConnections();
        await new Promise<void>((ok) => server.close(() => ok()));
      },
    };
  }

  const before = await startServer(f.history, 'old', 'old-session');
  const body = { requestId, batchIds: [historyBatch, folderBatch, fileBatch] };
  const restored = await fetch(before.url + '/restores', {
    method: 'POST',
    headers: { cookie: 'session=old', origin, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(restored.status).toBe(200);
  const receipt = await restored.json();
  expect(receipt.items.map((item: { kind: string }) => item.kind)).toEqual([
    'history',
    'folder',
    'file',
  ]);
  await before.close();
  await f.closeHistory();

  const restartedHistory = await createHistoryStore(f.db.url, 'personal-recycle-secret', f.objects);
  const restartedPersonal = await createPersonalFolders(f.db.url, 'personal-recycle-secret');
  onTestFinished(async () => {
    await restartedPersonal.close();
    await restartedHistory.close();
  });
  const after = await startServer(restartedHistory, 'fresh', 'fresh-session');
  onTestFinished(() => after.close());

  expect((await fetch(after.url, { headers: { cookie: 'session=old' } })).status).toBe(401);
  expect((await fetch(after.url, { headers: { cookie: 'session=fresh' } })).status).toBe(200);
  expect(
    (await (await fetch(after.url, { headers: { cookie: 'session=fresh' } })).json()).items,
  ).toEqual([]);
  expect(await restartedPersonal.get(owner, root)).toMatchObject({
    folderId: root,
    name: 'restart',
  });
  expect(
    (await restartedPersonal.listNodes(owner, root, 10)).items.map((item) =>
      item.kind === 'file' ? item.libraryItemId : null,
    ),
  ).toContain(nested);
  expect(
    (await restartedPersonal.listNodes(owner, null, 10)).items.map((item) =>
      item.kind === 'file' ? item.libraryItemId : null,
    ),
  ).toContain(standalone);
  expect(
    (await restartedHistory.list(owner, { mediaType: null, limit: 10 })).items.map(
      (item) => item.displayName,
    ),
  ).toContain('history.png');

  const revisions = async () => ({
    folder: (await f.pool.query('SELECT revision FROM mio_personal_folders WHERE id=$1', [root]))
      .rows[0]!.revision,
    nested: (await f.pool.query('SELECT revision FROM mio_personal_items WHERE id=$1', [nested]))
      .rows[0]!.revision,
    standalone: (
      await f.pool.query('SELECT revision FROM mio_personal_items WHERE id=$1', [standalone])
    ).rows[0]!.revision,
    history: (
      await f.pool.query(
        'SELECT revision FROM mio_library_history WHERE deleted_at IS NULL LIMIT 1',
      )
    ).rows[0]!.revision,
  });
  const firstRevisions = await revisions();
  const replayed = await fetch(after.url + '/restores', {
    method: 'POST',
    headers: { cookie: 'session=fresh', origin, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(replayed.status).toBe(200);
  expect(await replayed.json()).toEqual(receipt);
  expect(await revisions()).toEqual(firstRevisions);
  expect((await restartedHistory.listRecycle(owner, { limit: 20 })).items).toEqual([]);
});

it.each(['foreign-owner', 'not-ready', 'empty-key'])(
  'rejects personal originals that are %s without changing any logical records',
  async (fault) => {
    const f = await fixture(),
      item = await f.file(),
      batch = await f.freeze('file', item, [], [item]);
    if (fault === 'foreign-owner')
      await f.pool.query("UPDATE mio_assets SET owner_id='foreign' WHERE id=$1", [f.assetId]);
    if (fault === 'not-ready')
      await f.pool.query("UPDATE mio_assets SET state='pending' WHERE id=$1", [f.assetId]);
    if (fault === 'empty-key')
      await f.pool.query("UPDATE mio_assets SET raw_key='' WHERE id=$1", [f.assetId]);
    const before = await f.snapshot();
    await expect(f.history.restoreHistory(owner, randomUUID(), [batch])).rejects.toMatchObject({
      code: 'RECYCLE_SOURCE_UNAVAILABLE',
    });
    expect(await f.snapshot()).toEqual(before);
  },
);

it.each([
  'current-item',
  'frozen-item',
  'frozen-member-deleted',
  'parent-changed',
  'active-child-added',
  'expiry',
])('revalidates %s after a real asset-row lock wait', async (fault) => {
  const f = await fixture();
  const treeFault = fault === 'parent-changed' || fault === 'active-child-added';
  const root = treeFault ? await f.folder('root') : null;
  const other = fault === 'parent-changed' ? await f.folder('other') : null;
  const item = await f.file(root);
  const stamp =
    fault === 'expiry'
      ? (
          await f.pool.query<{ at: string }>(
            "SELECT (clock_timestamp()-interval '30 days'+interval '1 second')::text AS at",
          )
        ).rows[0]!.at
      : undefined;
  const batch = treeFault
    ? await f.freeze('folder', root!, [root!], [item], stamp)
    : await f.freeze('file', item, [], [item], stamp);
  const intruderAsset = randomUUID();
  if (fault === 'active-child-added')
    await f.pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
         VALUES($1,$2,'intruder.png','image/png',123,$3,$4,'ready',clock_timestamp())`,
      [intruderAsset, owner, 'staging/' + intruderAsset, 'raw/' + intruderAsset],
    );
  const blocker = await f.pool.connect();
  let run: Promise<unknown> | undefined;
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE', [f.assetId]);
    const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
      .pid;
    run = f.history.restoreHistory(owner, randomUUID(), [batch]).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await expect
      .poll(
        async () =>
          (
            await f.pool.query(
              `SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND $2=ANY(pg_blocking_pids(pid)) AND position('mio_assets' in query)>0`,
              [f.db.applicationName, pid],
            )
          ).rowCount,
        { timeout: 2000, interval: 15 },
      )
      .toBe(1);
    if (fault === 'current-item')
      await f.pool.query("UPDATE mio_personal_items SET name='changed' WHERE id=$1", [item]);
    if (fault === 'frozen-item')
      await f.pool.query("UPDATE mio_personal_recycle_items SET name='changed' WHERE batch_id=$1", [
        batch,
      ]);
    if (fault === 'frozen-member-deleted')
      await f.pool.query('DELETE FROM mio_personal_recycle_items WHERE batch_id=$1', [batch]);
    if (fault === 'parent-changed')
      await f.pool.query('UPDATE mio_personal_items SET folder_id=$2 WHERE id=$1', [item, other]);
    if (fault === 'active-child-added') {
      const intruder = randomUUID();
      await f.pool.query(
        `INSERT INTO mio_personal_items(id,owner_id,folder_id,asset_id,name,name_key)
           VALUES($1,$2,$3,$4,'intruder.png','intruder.png')`,
        [intruder, owner, root, intruderAsset],
      );
      await f.pool.query(
        `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
           VALUES($1,$2,$3,'personal-library-item',$4,'source')`,
        [randomUUID(), owner, intruderAsset, intruder],
      );
    }
    if (fault === 'expiry') await blocker.query('SELECT pg_sleep(1.05)');
    const before = await f.snapshot();
    await blocker.query('ROLLBACK');
    expect(await run).toMatchObject({
      error: { code: fault === 'expiry' ? 'RECYCLE_EXPIRED' : 'RECYCLE_CONFLICT' },
    });
    expect(await f.snapshot()).toEqual(before);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await run;
  }
});

it('rolls back already restored personal rows and history when the final receipt insert fails', async () => {
  const f = await fixture(),
    root = await f.folder('root'),
    file = await f.file(root);
  const batch = await f.freeze('folder', root, [root], [file]),
    history = await f.historyBatch();
  await f.pool
    .query(`CREATE FUNCTION reject_mixed_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated receipt failure'; END $$;
    CREATE TRIGGER reject_mixed_receipt BEFORE INSERT ON mio_library_restore_requests FOR EACH ROW EXECUTE FUNCTION reject_mixed_receipt()`);
  const before = await f.snapshot();
  await expect(
    f.history.restoreHistory(owner, randomUUID(), [history, batch]),
  ).rejects.toMatchObject({ code: 'P0001' });
  expect(await f.snapshot()).toEqual(before);
});

it('orders cross-type pages by PostgreSQL microseconds rather than JavaScript milliseconds', async () => {
  const f = await fixture(),
    first = await f.file(),
    second = await f.file();
  const older = await f.freeze('file', first, [], [first], '2026-11-28T00:00:00.000001Z');
  const history = await f.historyBatch('2026-11-28T00:00:00.000002Z');
  const newer = await f.freeze('file', second, [], [second], '2026-11-28T00:00:00.000003Z');
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await f.history.listRecycle(owner, { limit: 1, ...(cursor ? { cursor } : {}) });
    ids.push(...page.items.map((i) => i.batchId));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(ids).toEqual([newer, history, older]);
});

it('fails closed on partially migrated personal tables while replaying a frozen old receipt', async () => {
  const f = await fixture(),
    file = await f.file(),
    batch = await f.freeze('file', file, [], [file]);
  const history = await f.historyBatch(),
    request = randomUUID();
  const response = await f.history.restoreHistory(owner, request, [history]);
  await f.pool.query('DROP TABLE mio_personal_recycle_items');
  await expect(f.history.listRecycle(owner, { limit: 10 })).rejects.toThrow(
    'PERSONAL_RECYCLE_SCHEMA_INCOMPLETE',
  );
  await expect(f.history.restoreHistory(owner, randomUUID(), [batch])).rejects.toThrow(
    'PERSONAL_RECYCLE_SCHEMA_INCOMPLETE',
  );
  expect(await f.history.restoreHistory(owner, request, [history])).toEqual(response);
});

it.each([999, 1000])(
  'bounds restored personal members at 1000 (root plus %i children)',
  async (count) => {
    const f = await fixture(),
      root = await f.folder('root');
    const children = Array.from({ length: count }, () => randomUUID());
    await f.pool.query(
      `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,name_key,display_depth)
    SELECT id,$1,$2,'child-'||ord,'child-'||ord,3 FROM unnest($3::uuid[]) WITH ORDINALITY AS child(id,ord)`,
      [owner, root, children],
    );
    const batch = await f.freeze('folder', root, [root, ...children], []),
      before = await f.snapshot();
    if (count === 999) {
      expect((await f.history.restoreHistory(owner, randomUUID(), [batch])).items[0]).toMatchObject(
        { kind: 'folder', folderId: root },
      );
      expect(
        (
          await f.pool.query(
            'SELECT count(*)::integer AS n FROM mio_personal_folders WHERE deleted_at IS NULL',
          )
        ).rows[0]!.n,
      ).toBe(1000);
    } else {
      await expect(f.history.restoreHistory(owner, randomUUID(), [batch])).rejects.toMatchObject({
        code: 'RECYCLE_MEMBER_LIMIT_EXCEEDED',
      });
      expect(await f.snapshot()).toEqual(before);
    }
  },
);
