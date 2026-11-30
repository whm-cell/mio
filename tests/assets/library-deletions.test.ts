import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { createHistoryStore } from '../../src/asset-library/history.ts';
import { createPersonalFolders } from '../../src/asset-library/personal-folders.ts';
import type { PersonalSelection } from '../../src/asset-library/personal-contracts.ts';
import { createLibraryDeletionHandler } from '../../src/asset-library/deletion-http.ts';
import { authDatabase } from '../support/auth-database.ts';

const owner = 'logical-deletion-owner';
async function fixture() {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  await pool.query(personalLibrarySchemaSQL);
  const objects = { downloadUrl: vi.fn(() => 'https://isolated.invalid/raw') };
  const history = await createHistoryStore(database.url, 'isolated-deletion-secret', objects);
  const personal = await createPersonalFolders(database.url, 'isolated-deletion-secret', true);
  onTestFinished(async () => {
    await history.close();
    await personal.close();
    await pool.end();
    await database.close();
  });
  async function seed(actor = owner) {
    const assetId = randomUUID(),
      outputId = randomUUID(),
      historyId = randomUUID();
    await pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      VALUES($1,$2,'original.png','image/png',123,$3,$4,'ready',clock_timestamp())`,
      [assetId, actor, 'staging/' + assetId, 'raw/' + assetId],
    );
    await pool.query(
      `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id,completed_at)
      VALUES($1,$2,'image',$3,0,$4,'2026-01-01T00:00:00.123456Z')`,
      [outputId, actor, randomUUID(), assetId],
    );
    await pool.query(
      `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,completed_at,source_snapshot)
      VALUES($1,$2,$3,$4,'original.png','image','2026-01-01T00:00:00.123456Z','{"sourceName":"原始来源"}')`,
      [historyId, actor, outputId, assetId],
    );
    return { assetId, outputId, historyId, revision: '0' };
  }
  const folder = (parentId: string | null = null, name = randomUUID()) =>
    personal.create(owner, randomUUID(), parentId, name);
  const save = async (historyId: string, folderId: string | null = null) =>
    (await personal.save(owner, randomUUID(), folderId, [historyId])).items[0]!;
  return { pool, history, personal, seed, folder, save, database };
}
const fileSelection = (item: { libraryItemId: string; revision: string }): PersonalSelection => ({
  kind: 'file',
  libraryItemId: item.libraryItemId,
  revision: item.revision,
});
const folderSelection = (folder: { folderId: string; revision: string }): PersonalSelection => ({
  kind: 'folder',
  folderId: folder.folderId,
  revision: folder.revision,
});

it('deletes history visibility only, freezes exact 30-day batch and replays before/after restore', async () => {
  const f = await fixture(),
    source = await f.seed();
  const copy = await f.save(source.historyId);
  await f.pool.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
    VALUES($1,$2,$3,'canvas-result','retained-node','output:0')`,
    [randomUUID(), owner, source.assetId],
  );
  const raw = (await f.pool.query('SELECT * FROM mio_assets WHERE id=$1', [source.assetId])).rows;
  const holds = (await f.pool.query('SELECT * FROM mio_library_references ORDER BY id')).rows;
  const requestId = randomUUID(),
    items = [{ historyId: source.historyId, revision: '0' }];
  const result = await f.history.remove(owner, requestId, items);
  expect(result.items[0]).toMatchObject({
    kind: 'history',
    historyId: source.historyId,
    memberCount: 1,
  });
  expect(await f.history.remove(owner, requestId, items)).toEqual(result);
  expect((await f.history.list(owner, { mediaType: null, limit: 20 })).items).toEqual([]);
  expect((await f.history.listRecycle(owner, { limit: 20 })).items).toHaveLength(1);
  expect((await f.personal.listNodes(owner, null, 20)).items[0]).toMatchObject({
    libraryItemId: copy.libraryItemId,
  });
  expect(
    (await f.pool.query('SELECT * FROM mio_assets WHERE id=$1', [source.assetId])).rows,
  ).toEqual(raw);
  expect((await f.pool.query('SELECT * FROM mio_library_references ORDER BY id')).rows).toEqual(
    holds,
  );
  expect(
    (
      await f.pool
        .query(`SELECT b.deleted_at=h.deleted_at AS exact,b.expires_at-b.deleted_at=interval '30 days' AS lifetime
    FROM mio_library_recycle_batches b JOIN mio_library_history h ON h.id=b.history_id`)
    ).rows[0],
  ).toEqual({ exact: true, lifetime: true });
  await f.history.restoreHistory(owner, randomUUID(), [result.items[0]!.batchId]);
  const restored = (await f.history.list(owner, { mediaType: null, limit: 20 })).items[0]!;
  expect(restored).toMatchObject({
    historyId: source.historyId,
    revision: '2',
    completedAt: '2026-01-01T00:00:00.123Z',
  });
  expect(await f.history.remove(owner, requestId, items)).toEqual(result);
  expect((await f.history.list(owner, { mediaType: null, limit: 20 })).items).toHaveLength(1);
  await expect(
    f.history.remove(owner, requestId, [{ historyId: source.historyId, revision: '2' }]),
  ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
});

it('rejects stale, missing and cross-owner history selections atomically without receipts', async () => {
  const f = await fixture(),
    own = await f.seed(),
    other = await f.seed('another-owner');
  for (const items of [
    [
      { historyId: own.historyId, revision: '0' },
      { historyId: other.historyId, revision: '0' },
    ],
    [{ historyId: own.historyId, revision: '3' }],
    [
      { historyId: own.historyId, revision: '0' },
      { historyId: randomUUID(), revision: '0' },
    ],
  ])
    await expect(f.history.remove(owner, randomUUID(), items)).rejects.toMatchObject({
      status: 409,
    });
  expect(
    (
      await f.pool.query(
        'SELECT count(*)::int AS n FROM mio_library_history WHERE deleted_at IS NOT NULL',
      )
    ).rows[0].n,
  ).toBe(0);
  expect(
    (await f.pool.query('SELECT count(*)::int AS n FROM mio_library_deletion_requests')).rows[0].n,
  ).toBe(0);
});

it('normalizes parent-child selections, freezes current subtree and excludes earlier independently deleted children', async () => {
  const f = await fixture(),
    source = await f.seed(),
    root = await f.folder(),
    child = await f.folder(root.folderId);
  const earlier = await f.save(source.historyId, child.folderId),
    current = await f.save(source.historyId, child.folderId);
  const oldBatch = await f.personal.remove(owner, randomUUID(), [fileSelection(earlier)]);
  const requestId = randomUUID();
  const items = [folderSelection(root), folderSelection(child), fileSelection(current)];
  const deleted = await f.personal.remove(owner, requestId, items);
  expect(deleted.items).toHaveLength(1);
  expect(deleted.items[0]).toMatchObject({
    kind: 'folder',
    folderId: root.folderId,
    memberCount: 3,
  });
  const frozen = (
    await f.pool.query('SELECT item_id FROM mio_personal_recycle_items WHERE batch_id=$1', [
      deleted.items[0]!.batchId,
    ])
  ).rows;
  expect(frozen).toEqual([{ item_id: current.libraryItemId }]);
  expect(await f.personal.remove(owner, requestId, items)).toEqual(deleted);
  expect((await f.personal.listNodes(owner, null, 20)).items).toEqual([]);
  await f.history.restoreHistory(owner, randomUUID(), [deleted.items[0]!.batchId]);
  expect((await f.personal.listNodes(owner, child.folderId, 20)).items).toHaveLength(1);
  expect(
    (await f.history.listRecycle(owner, { limit: 20 })).items.map((item) => item.batchId),
  ).toEqual([oldBatch.items[0]!.batchId]);
  await f.history.restoreHistory(owner, randomUUID(), [oldBatch.items[0]!.batchId]);
  expect((await f.personal.listNodes(owner, child.folderId, 20)).items).toHaveLength(2);
});

it('restores a separately deleted file to root if its original folder is still recycled', async () => {
  const f = await fixture(),
    source = await f.seed(),
    root = await f.folder(),
    item = await f.save(source.historyId, root.folderId);
  const one = await f.personal.remove(owner, randomUUID(), [fileSelection(item)]);
  const tree = await f.personal.remove(owner, randomUUID(), [folderSelection(root)]);
  const restored = await f.history.restoreHistory(owner, randomUUID(), [one.items[0]!.batchId]);
  expect(restored.items[0]).toMatchObject({
    kind: 'file',
    fallbackToRoot: true,
    actualParentId: null,
  });
  await f.history.restoreHistory(owner, randomUUID(), [tree.items[0]!.batchId]);
  expect((await f.personal.listNodes(owner, root.folderId, 20)).items).toHaveLength(0);
  expect(
    (await f.personal.listNodes(owner, null, 20)).items.some(
      (node) => node.kind === 'file' && node.libraryItemId === item.libraryItemId,
    ),
  ).toBe(true);
});

it('refuses a personal subtree missing a durable source hold and rolls back every member', async () => {
  const f = await fixture(),
    source = await f.seed(),
    root = await f.folder(),
    item = await f.save(source.historyId, root.folderId);
  await f.pool.query('DELETE FROM mio_library_references WHERE resource_id=$1', [
    item.libraryItemId,
  ]);
  await expect(
    f.personal.remove(owner, randomUUID(), [folderSelection(root)]),
  ).rejects.toMatchObject({ code: 'REFERENCE_PROTECTION_REQUIRED' });
  expect((await f.personal.listNodes(owner, null, 20)).items).toHaveLength(1);
  expect((await f.personal.listNodes(owner, root.folderId, 20)).items).toHaveLength(1);
  expect(
    (await f.pool.query('SELECT count(*)::int AS n FROM mio_personal_recycle_batches')).rows[0].n,
  ).toBe(0);
});

it('serializes duplicate delete requests and restore/redelete preserves independent batches and receipts', async () => {
  const f = await fixture(),
    source = await f.seed(),
    item = await f.save(source.historyId);
  const id = randomUUID(),
    selection = [fileSelection(item)];
  const [a, b] = await Promise.all([
    f.personal.remove(owner, id, selection),
    f.personal.remove(owner, id, selection),
  ]);
  expect(a).toEqual(b);
  expect(
    (await f.pool.query('SELECT count(*)::int AS n FROM mio_personal_recycle_batches')).rows[0].n,
  ).toBe(1);
  await f.history.restoreHistory(owner, randomUUID(), [a.items[0]!.batchId]);
  const again = await f.personal.remove(owner, randomUUID(), [
    { ...fileSelection(item), revision: '2' },
  ]);
  expect(again.items[0]!.batchId).not.toBe(a.items[0]!.batchId);
  expect(await f.personal.remove(owner, id, selection)).toEqual(a);
});

it('does not delete the first selected item when a later personal revision is stale or foreign', async () => {
  const f = await fixture(),
    source = await f.seed(),
    a = await f.save(source.historyId),
    b = await f.save(source.historyId);
  await f.personal.renameItem(owner, b.libraryItemId, b.revision, 'changed.png');
  await expect(
    f.personal.remove(owner, randomUUID(), [fileSelection(a), fileSelection(b)]),
  ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  await expect(
    f.personal.remove('other-owner', randomUUID(), [fileSelection(a)]),
  ).rejects.toMatchObject({ code: 'ITEM_NOT_FOUND' });
  expect((await f.personal.listNodes(owner, null, 20)).items).toHaveLength(2);
  expect(
    (await f.pool.query('SELECT count(*)::int AS n FROM mio_personal_deletion_requests')).rows[0].n,
  ).toBe(0);
});

it('enforces 100 explicit roots, exact input fields and 1000 expanded members', async () => {
  const f = await fixture(),
    source = await f.seed(),
    root = await f.folder();
  for (const items of [
    [],
    Array.from({ length: 101 }, () => ({ historyId: randomUUID(), revision: '0' })),
    [{ historyId: source.historyId, revision: '00' }],
    [{ historyId: source.historyId, revision: '9223372036854775808' }],
    [{ historyId: source.historyId, revision: '0', assetId: source.assetId }],
    [
      { historyId: source.historyId, revision: '0' },
      { historyId: source.historyId, revision: '0' },
    ],
  ]) {
    await expect(f.history.remove(owner, randomUUID(), items)).rejects.toMatchObject({
      code: 'BODY_INVALID',
    });
  }
  await f.pool.query(
    `INSERT INTO mio_personal_items(id,owner_id,folder_id,asset_id,name,name_key)
    SELECT gen_random_uuid(),$1,$2,$3,'large.png','large.png' FROM generate_series(1,1000)`,
    [owner, root.folderId, source.assetId],
  );
  await expect(
    f.personal.remove(owner, randomUUID(), [folderSelection(root)]),
  ).rejects.toMatchObject({ code: 'SUBTREE_LIMIT_EXCEEDED' });
  expect(
    (
      await f.pool.query(
        'SELECT count(*)::int AS n FROM mio_personal_items WHERE deleted_at IS NULL',
      )
    ).rows[0].n,
  ).toBe(1000);
});

async function httpFixture(enabled = false) {
  const actor = { userId: owner, sessionId: 'session' };
  const identity = vi.fn(async () => actor as typeof actor | null);
  const history = { remove: vi.fn(async () => ({ items: [] })) },
    personal = { remove: vi.fn(async () => ({ items: [] })) };
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing address');
  const origin = `http://127.0.0.1:${address.port}`;
  server.on(
    'request',
    createLibraryDeletionHandler(history, personal, identity, [origin], enabled),
  );
  onTestFinished(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
  });
  const call = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        origin,
        cookie: 'fixture-session',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { origin, identity, actor, history, personal, call };
}

it('defaults deletion off at the real HTTP boundary while capabilities stay authenticated and no-store', async () => {
  const f = await httpFixture();
  const capability = await f.call('/api/v1/asset-library/capabilities');
  expect(capability.headers.get('cache-control')).toBe('no-store');
  expect(await capability.json()).toEqual({
    deletions: { history: false, personal: false, disabledReason: 'REFERENCE_COVERAGE_PENDING' },
    recycle: { purge: false, empty: false, disabledReason: 'REFERENCE_COVERAGE_PENDING' },
  });
  for (const path of ['/api/v1/asset-history/deletions', '/api/v1/personal-library/deletions']) {
    const response = await f.call(path, { requestId: randomUUID(), items: [] });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'DELETION_DISABLED' } });
  }
  expect(f.history.remove).not.toHaveBeenCalled();
  expect(f.personal.remove).not.toHaveBeenCalled();
  f.identity.mockResolvedValue(null);
  expect((await f.call('/api/v1/asset-library/capabilities')).status).toBe(401);
});

it.each(['revoked', 'user', 'session'])(
  'rejects %s identity changes while reading a deletion body',
  async (change) => {
    const f = await httpFixture(true);
    f.identity.mockResolvedValueOnce(f.actor).mockResolvedValueOnce(
      change === 'revoked'
        ? null
        : {
            ...f.actor,
            ...(change === 'user' ? { userId: 'other-owner' } : { sessionId: 'new-session' }),
          },
    );
    const response = await f.call('/api/v1/asset-history/deletions', {
      requestId: randomUUID(),
      items: [],
    });
    expect(response.status).toBe(401);
    expect(f.history.remove).not.toHaveBeenCalled();
  },
);

it('requires exact Origin, JSON, bounded bodies and no query; dispatches only server cookie identity', async () => {
  const f = await httpFixture(true),
    input = { requestId: randomUUID(), items: [] };
  expect(
    (await f.call('/api/v1/asset-history/deletions', input, { origin: 'https://foreign.invalid' }))
      .status,
  ).toBe(403);
  expect(
    (await f.call('/api/v1/asset-history/deletions', input, { 'content-type': 'text/plain' }))
      .status,
  ).toBe(415);
  expect((await f.call('/api/v1/asset-history/deletions?extra=1', input)).status).toBe(400);
  expect(
    (await f.call('/api/v1/asset-history/deletions', { ...input, userId: 'other' })).status,
  ).toBe(400);
  expect(
    (await f.call('/api/v1/asset-history/deletions', { padding: 'x'.repeat(33000) })).status,
  ).toBe(413);
  expect((await f.call('/api/v1/personal-library/deletions', input)).status).toBe(200);
  expect(f.personal.remove).toHaveBeenCalledWith(owner, input.requestId, []);
  expect(f.history.remove).not.toHaveBeenCalled();
});

it('fails enabled startup on missing deletion migration while keeping default-disabled installations usable', async () => {
  const f = await fixture();
  await f.pool.query('DROP TABLE mio_personal_deletion_requests');
  const legacy = await createPersonalFolders(f.database.url, 'isolated-deletion-secret');
  await legacy.close();
  await expect(
    createPersonalFolders(f.database.url, 'isolated-deletion-secret', true),
  ).rejects.toThrow('PERSONAL_LIBRARY_SCHEMA');
});

it('rolls back frozen batches, visibility and receipt when a database write fails, then retries the same request', async () => {
  const f = await fixture(),
    source = await f.seed(),
    item = await f.save(source.historyId);
  await f.pool
    .query(`CREATE FUNCTION reject_deletion_member() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'isolated deletion write failure'; END $$;
    CREATE TRIGGER reject_deletion_member BEFORE INSERT ON mio_personal_recycle_items FOR EACH ROW EXECUTE FUNCTION reject_deletion_member()`);
  const id = randomUUID(),
    items = [fileSelection(item)];
  await expect(f.personal.remove(owner, id, items)).rejects.toThrow(
    'isolated deletion write failure',
  );
  const observed = (
    await f.pool.query(`SELECT
    (SELECT count(*)::int FROM mio_personal_recycle_batches) AS batches,
    (SELECT count(*)::int FROM mio_personal_deletion_requests) AS receipts,
    (SELECT count(*)::int FROM mio_personal_items WHERE deleted_at IS NOT NULL) AS deleted`)
  ).rows[0];
  expect(observed).toEqual({ batches: 0, receipts: 0, deleted: 0 });
  await f.pool.query('DROP TRIGGER reject_deletion_member ON mio_personal_recycle_items');
  expect((await f.personal.remove(owner, id, items)).items).toHaveLength(1);
});
