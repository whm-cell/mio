import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import {
  lockAssetOwner,
  replaceBusinessAssetReference,
} from '../../src/asset-library/references.ts';
import { personalFixture } from './personal-fixture.ts';

const bin = '/api/v1/recycle-bin';
const history = '/api/v1/asset-history';

async function recycleFixture() {
  const f = await personalFixture();
  const deleteHistory = async (...historyIds: string[]) => {
    const result = await f.store.history.delete(f.ownerId, { requestId: randomUUID(), historyIds });
    return result.items.map((entry) => entry.recycleBatchId);
  };
  const backdate = (batchId: string, days: number) =>
    f.pool.query(
      `UPDATE mio_recycle_batches SET deleted_at=statement_timestamp()-make_interval(days=>$2),
       expires_at=statement_timestamp()-make_interval(days=>$2)+interval '30 days' WHERE id=$1`,
      [batchId, days],
    );
  const post = (action: string, batchIds: string[], requestId = randomUUID(), cookie = 'owner') =>
    f.call(`${bin}/${action}`, { requestId, batchIds }, cookie);
  return { ...f, deleteHistory, backdate, post };
}

test('R01–R03 pages open snapshots and restores at day 29 while day 30 expires in the database', async () => {
  const f = await recycleFixture();
  const first = await f.history({
    completedAt: '2026-08-02T00:00:00.123456Z',
    displayName: '先前成片.png',
  });
  const second = await f.history();
  const [recoverable, expired] = await f.deleteHistory(first.historyId, second.historyId);
  await f.backdate(recoverable!, 29);
  await f.backdate(expired!, 30);
  const page = await (await f.call(`${bin}?limit=1`)).json();
  expect(page.items).toEqual([
    expect.objectContaining({
      recycleBatchId: recoverable,
      kind: 'history',
      rootId: first.historyId,
      name: '先前成片.png',
      remainingDays: 1,
      snapshot: { displayName: '先前成片.png', source: { name: '角色甲' } },
    }),
  ]);
  expect(Date.parse(page.items[0].expiresAt) - Date.parse(page.items[0].deletedAt)).toBe(
    30 * 86400 * 1000,
  );
  const older = await (await f.call(`${bin}?limit=1&cursor=${page.nextCursor}`)).json();
  expect(older).toMatchObject({
    items: [{ recycleBatchId: expired, remainingDays: 0 }],
    nextCursor: null,
  });
  expect((await f.call(`${bin}?cursor=${page.nextCursor}`, undefined, 'other')).status).toBe(400);
  expect((await f.post('restores', [recoverable!, recoverable!])).status).toBe(400);
  expect((await f.post('restores', [recoverable!], randomUUID(), 'other')).status).toBe(404);
  const rejected = await f.post('restores', [recoverable!, expired!]);
  expect(rejected.status).toBe(409);
  expect((await rejected.json()).error.code).toBe('RECYCLE_BATCH_EXPIRED');
  expect((await (await f.call(history)).json()).items).toEqual([]);
  const requestId = randomUUID();
  const restored = await f.post('restores', [recoverable!], requestId);
  expect(restored.status).toBe(200);
  const restoredBody = await restored.json();
  expect(restoredBody.items[0]).toMatchObject({
    actualName: '先前成片.png',
    actualPath: [],
    renamed: false,
    fallbackToRoot: false,
  });
  expect(await (await f.post('restores', [recoverable!], requestId)).json()).toEqual(restoredBody);
  expect((await f.post('restores', [expired!], requestId)).status).toBe(409);
  expect((await (await f.call(history)).json()).items[0]).toMatchObject({
    historyId: first.historyId,
    completedAt: first.input.completedAt,
  });
  expect(await f.store.recycle.expire()).toBe(1);
  expect(await f.store.recycle.expire()).toBe(0);
  const replay = await f.history(second.input);
  expect(replay).toMatchObject({ historyId: second.historyId, state: 'purged' });
});

test('L08 and L13 restore the frozen subtree, exclude an earlier deleted child and number a fallback folder', async () => {
  const f = await recycleFixture();
  const h = await f.history({ displayName: '记录.png' });
  const parent = await f.personal.createFolder(f.ownerId, { name: '原父', parentId: null });
  const root = await f.personal.createFolder(f.ownerId, {
    name: '目录',
    parentId: parent.folderId,
  });
  const sub = await f.personal.createFolder(f.ownerId, { name: '嵌套', parentId: root.folderId });
  const saved = (
    await f.personal.save(f.ownerId, {
      requestId: randomUUID(),
      targetFolderId: sub.folderId,
      sources: [{ kind: 'generation_history', historyId: h.historyId }],
    })
  ).items[0]!;
  const earlier = (
    await f.personal.save(f.ownerId, {
      requestId: randomUUID(),
      targetFolderId: sub.folderId,
      sources: [{ kind: 'generation_history', historyId: h.historyId }],
    })
  ).items[0]!;
  const remove = (items: Parameters<typeof f.personal.operate>[2]['items']) =>
    f.personal.operate(f.ownerId, 'deletions', {
      requestId: randomUUID(),
      items,
      targetFolderId: null,
    });
  const oldChild = (
    await remove([
      { kind: 'item', libraryItemId: earlier.libraryItemId, baseRevision: earlier.revision },
    ])
  ).recycleBatchIds[0]!;
  const folderBatch = (
    await remove([{ kind: 'folder', folderId: root.folderId, baseRevision: root.revision }])
  ).recycleBatchIds[0]!;
  await remove([{ kind: 'folder', folderId: parent.folderId, baseRevision: parent.revision }]);
  await f.personal.createFolder(f.ownerId, { name: '目录', parentId: null });
  await f.personal.createFolder(f.ownerId, { name: '目录 副本', parentId: null });
  const response = await f.post('restores', [folderBatch]);
  expect(response.status).toBe(200);
  expect((await response.json()).items).toEqual([
    {
      recycleBatchId: folderBatch,
      kind: 'folder',
      actualName: '目录 副本 2',
      actualParentId: null,
      actualPath: [{ folderId: null, name: '我的资产', displayDepth: 1 }],
      renamed: true,
      fallbackToRoot: true,
    },
  ]);
  const subtree = await f.personal.folder(f.ownerId, sub.folderId);
  expect(subtree).toMatchObject({ displayDepth: 3, parentId: root.folderId });
  const rows = (
    await f.pool.query('SELECT id,state,recycle_batch_id FROM mio_personal_items ORDER BY id')
  ).rows;
  expect(rows).toEqual(
    expect.arrayContaining([
      { id: saved.libraryItemId, state: 'active', recycle_batch_id: null },
      { id: earlier.libraryItemId, state: 'recycled', recycle_batch_id: oldChild },
    ]),
  );
  expect((await f.post('restores', [oldChild])).status).toBe(200);
  const children = await (await f.personalCall(`/nodes?folderId=${sub.folderId}`)).json();
  expect(children.items).toHaveLength(2);
  expect(children.items.map((entry: { name: string }) => entry.name)).toEqual([
    '记录.png',
    '记录.png',
  ]);
});

test('R04–R06 purge wins only once and clearing keeps both existing work and independent copies readable', async () => {
  const f = await recycleFixture();
  const output = await f.history();
  const other = await f.history();
  const context = await f.canvas();
  const positionId = `result:${randomUUID()}`;
  await f.transaction((client) =>
    replaceBusinessAssetReference(client, f.ownerId, {
      context,
      positionId,
      assetIds: [output.input.assetId],
    }),
  );
  const copied = (
    await f.personal.save(f.ownerId, {
      requestId: randomUUID(),
      targetFolderId: null,
      sources: [{ kind: 'generation_history', historyId: output.historyId }],
    })
  ).items[0]!;
  const [outputBatch, contested] = await f.deleteHistory(output.historyId, other.historyId);
  const purgeId = randomUUID();
  const [restore, purge] = await Promise.all([
    f.post('restores', [contested!]),
    f.post('purges', [contested!], purgeId),
  ]);
  expect([restore.status, purge.status].sort()).toEqual([200, 409]);
  if (purge.status === 200)
    expect(await (await f.post('purges', [contested!], purgeId)).json()).toEqual({
      purgedBatchCount: 1,
    });
  const requestId = randomUUID();
  expect(await (await f.call(`${bin}/empty`, { requestId })).json()).toEqual({
    purgedBatchCount: 1,
  });
  expect(await (await f.call(`${bin}/empty`, { requestId })).json()).toEqual({
    purgedBatchCount: 1,
  });
  expect((await f.post('restores', [outputBatch!])).status).toBe(409);
  const download = '/api/v1/downloads/resolve';
  for (const source of [
    { kind: 'business_reference', context, positionId, assetId: output.input.assetId },
    { kind: 'item', libraryItemId: copied.libraryItemId },
  ]) {
    const result = await f.call(download, { source });
    expect(result.status).toBe(200);
    expect((await result.json()).assetId).toBe(output.input.assetId);
  }
  expect(
    (
      await f.call(download, {
        source: { kind: 'generation_history', historyId: output.historyId },
      })
    ).status,
  ).toBe(404);
});

test('empty begins a fixed set before a concurrent late deletion is accepted', async () => {
  const f = await recycleFixture();
  const prior = await f.history();
  const later = await f.history();
  await f.deleteHistory(prior.historyId);
  const key = parseInt(randomUUID().slice(0, 7), 16);
  await f.pool.query(`CREATE FUNCTION recycle_pause_purge() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock(${key}); RETURN NEW; END $$;
    CREATE TRIGGER recycle_pause BEFORE UPDATE ON mio_recycle_batches FOR EACH ROW
    WHEN(NEW.state='purged') EXECUTE FUNCTION recycle_pause_purge()`);
  const blocker = await f.pool.connect();
  let clear: Promise<Response> | undefined;
  let late: Promise<string[]> | undefined;
  try {
    await blocker.query('SELECT pg_advisory_lock($1::bigint)', [key]);
    clear = f.call(`${bin}/empty`, { requestId: randomUUID() });
    await vi.waitFor(async () => {
      const result = await f.pool.query(
        "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND objid=$1 AND NOT granted",
        [key],
      );
      expect(result.rowCount).toBe(1);
    });
    late = f.deleteHistory(later.historyId);
  } finally {
    await blocker.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
    blocker.release();
  }
  expect(await (await clear!).json()).toEqual({ purgedBatchCount: 1 });
  const [laterBatch] = await late!;
  expect((await (await f.call(bin)).json()).items).toEqual([
    expect.objectContaining({ recycleBatchId: laterBatch }),
  ]);
});

test('restores one complete 500-node batch and installs 499 distinct file holds', async () => {
  const f = await recycleFixture();
  const folder = await f.personal.createFolder(f.ownerId, { name: '满载文件夹', parentId: null });
  const { rows } = await f.pool.query<{ id: string }>(
    `WITH ids AS MATERIALIZED (SELECT gen_random_uuid() AS id FROM generate_series(1,499)),
     files AS (INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
       SELECT id,$1,'source.png','image/png',42,'mio/staging/'||id,'mio/raw/'||id||'/'||gen_random_uuid(),'ready',now() FROM ids
       RETURNING id)
     INSERT INTO mio_personal_items(owner_id,folder_id,name,asset_id,media_type,source)
       SELECT $1,$2,'source.png',id,'image','{}' FROM files RETURNING id`,
    [f.ownerId, folder.folderId],
  );
  expect(rows).toHaveLength(499);
  const deletion = await f.personal.operate(f.ownerId, 'deletions', {
    requestId: randomUUID(),
    targetFolderId: null,
    items: [{ kind: 'folder', folderId: folder.folderId, baseRevision: folder.revision }],
  });
  expect((await f.post('restores', [...deletion.recycleBatchIds])).status).toBe(200);
  const count = await f.pool.query(
    `SELECT count(*)::int AS count FROM mio_personal_items i
    JOIN mio_asset_holders h ON h.owner_id=i.owner_id AND h.asset_id=i.asset_id
      AND h.holder_type='personal_item' AND h.holder_id=i.id::text
    WHERE i.owner_id=$1 AND i.folder_id=$2 AND i.state='active'`,
    [f.ownerId, folder.folderId],
  );
  expect(count.rows).toEqual([{ count: 499 }]);
});

test('restores a child to the actual frozen parent inside a separately selected deeper batch', async () => {
  const f = await recycleFixture();
  const create = (name: string, parentId: string | null = null) =>
    f.personal.createFolder(f.ownerId, { name, parentId });
  const original = await create('Original');
  const parent = await create('Parent', original.folderId);
  const child = await create('Child', parent.folderId);
  const remove = async (folderId: string, baseRevision: number) =>
    (
      await f.personal.operate(f.ownerId, 'deletions', {
        requestId: randomUUID(),
        items: [{ kind: 'folder', folderId, baseRevision }],
        targetFolderId: null,
      })
    ).recycleBatchIds[0]!;
  const childBatch = await remove(child.folderId, child.revision);
  const one = await create('Level 1');
  const two = await create('Level 2', one.folderId);
  const three = await create('Level 3', two.folderId);
  const moved = await f.personal.operate(f.ownerId, 'moves', {
    requestId: randomUUID(),
    items: [{ kind: 'folder', folderId: original.folderId, baseRevision: original.revision }],
    targetFolderId: three.folderId,
  });
  const movedOriginal = moved.folders.find((folder) => folder.folderId === original.folderId)!;
  const parentBatch = await remove(original.folderId, movedOriginal.revision);
  const response = await f.post('restores', [childBatch, parentBatch]);
  expect(response.status).toBe(200);
  const { items } = await response.json();
  expect(items.map(({ recycleBatchId }: { recycleBatchId: string }) => recycleBatchId)).toEqual([
    childBatch,
    parentBatch,
  ]);
  expect(items[0]).toMatchObject({ actualParentId: parent.folderId, fallbackToRoot: false });
  expect(items[0].actualPath.at(-1)).toMatchObject({ folderId: parent.folderId, name: 'Parent' });
});

test('drains more than one due page and isolates owners with a held lock or a failing transition', async () => {
  const f = await recycleFixture();
  const busyOwner = randomUUID(),
    failingOwner = randomUUID();
  const insert = async (owner: string, count: number, age: string) =>
    f.pool.query(
      `INSERT INTO mio_recycle_batches(id,owner_id,root_kind,root_id,state,deleted_at,expires_at,original_snapshot)
     SELECT gen_random_uuid(),$1,'history',gen_random_uuid(),'open',statement_timestamp()-$3::interval,
       statement_timestamp()-$3::interval+interval '30 days','{"displayName":"fixture"}'
     FROM generate_series(1,$2)`,
      [owner, count, age],
    );
  await f.transaction((client) => lockAssetOwner(client, busyOwner));
  await insert(busyOwner, 1, '60 days');
  await insert(failingOwner, 1, '59 days');
  await insert(f.ownerId, 205, '58 days');
  await f.pool
    .query(`CREATE FUNCTION reject_expiry_for_one_owner() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture owner blocked'; END $$;
    CREATE TRIGGER reject_expiry_for_one_owner BEFORE UPDATE ON mio_recycle_batches FOR EACH ROW
    WHEN(NEW.owner_id='${failingOwner}' AND NEW.state='purged') EXECUTE FUNCTION reject_expiry_for_one_owner()`);
  const gate = await f.pool.connect();
  try {
    await gate.query('BEGIN');
    await lockAssetOwner(gate, busyOwner);
    expect(await f.store.recycle.expire()).toBe(205);
    expect(
      (
        await f.pool.query(
          "SELECT count(*)::int AS count FROM mio_recycle_batches WHERE state='open'",
        )
      ).rows,
    ).toEqual([{ count: 2 }]);
  } finally {
    await gate.query('ROLLBACK');
    gate.release();
  }
  await f.pool.query('DROP TRIGGER reject_expiry_for_one_owner ON mio_recycle_batches');
  expect(await f.store.recycle.expire()).toBe(2);
  expect(await f.store.recycle.expire(AbortSignal.abort())).toBe(0);
});
