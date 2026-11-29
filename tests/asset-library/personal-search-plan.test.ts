import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { libraryFixture } from './fixture.ts';
import { personalNodesSQL } from '../../src/personal-library/listing.ts';

it('F08/F09: PG 18.6 uses the real trigram GIN index for Chinese substring search at 40k files', async () => {
  const f = await libraryFixture();
  const version = (
    await f.pool.query<{ version: string }>("SELECT current_setting('server_version') AS version")
  ).rows[0]!;
  // This is the deployment/CI contract, not a cross-version compatibility promise.
  expect(version.version).toMatch(/^18\.6(?:\D|$)/);
  const assetId = await f.asset();
  const folder = await f.store.personal.createFolder(f.ownerId, {
    parentId: null,
    name: '完整目录路径',
  });
  await f.pool.query(
    `INSERT INTO mio_personal_items(owner_id,folder_id,name,asset_id,media_type,source)
      SELECT $1,$2,CASE WHEN n%1000=0 THEN '春日樱花_'||n||'.png'
        ELSE '文件样本_'||md5(n::text)||'.png' END,$3,'image','{}'
      FROM generate_series(1,40000) n`,
    [f.ownerId, folder.folderId, assetId],
  );
  await f.pool.query('ANALYZE mio_personal_items');
  await f.pool.query('ANALYZE mio_assets');
  const plan = (
    await f.pool.query<{ 'QUERY PLAN': unknown }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${personalNodesSQL}`,
      [f.ownerId, null, '%春日樱花%', null, null, null, 101],
    )
  ).rows[0]!['QUERY PLAN'];
  // No enable_seqscan=off or cost knob: this is the same parameterized query used by the HTTP boundary.
  expect(JSON.stringify(plan)).toContain('mio_personal_item_name_search');
  expect(JSON.stringify(plan)).toContain('Bitmap Index Scan');
  const page = await f.store.personal.list(f.ownerId, {
    folderId: null,
    q: '春日樱花',
    cursor: null,
    limit: 100,
  });
  expect(page.items).toHaveLength(40);
  expect(page.nextCursor).toBeNull();
  expect(
    page.items.every(
      (item) =>
        item.kind === 'item' && item.path.map((p) => p.name).join('/') === '我的资产/完整目录路径',
    ),
  ).toBe(true);
  const other = await f.store.personal.list(f.otherId, {
    folderId: null,
    q: '春日樱花',
    cursor: null,
    limit: 100,
  });
  expect(other.items).toEqual([]);
  // A shorter query remains literal substring matching; no assertion pretends every selectivity uses GIN.
  const short = await f.store.personal.list(f.ownerId, {
    folderId: null,
    q: '樱',
    cursor: null,
    limit: 100,
  });
  expect(short.items).toHaveLength(40);
});

it('F08: filename search treats LIKE punctuation literally and returns independent same-name copies', async () => {
  const f = await libraryFixture();
  const history = await f.history();
  const saved = await f.store.personal.save(f.ownerId, {
    requestId: randomUUID(),
    targetFolderId: null,
    sources: [{ kind: 'generation_history', historyId: history.historyId }],
  });
  const item = saved.items[0]!;
  await f.store.personal.renameItem(f.ownerId, item.libraryItemId, {
    name: '特惠100%_\\文件.png',
    baseRevision: 1,
  });
  // Internal typed calls are intentionally not a second HTTP filename validation boundary.
  const copy = await f.store.personal.operate(f.ownerId, 'copies', {
    requestId: randomUUID(),
    targetFolderId: null,
    items: [{ kind: 'item', libraryItemId: item.libraryItemId, baseRevision: 2 }],
  });
  expect(copy.items[0]!.libraryItemId).not.toBe(item.libraryItemId);
  const exact = await f.store.personal.list(f.ownerId, {
    folderId: null,
    q: '%_\\',
    cursor: null,
    limit: 100,
  });
  expect(exact.items).toHaveLength(2);
  const missing = await f.store.personal.list(f.ownerId, {
    folderId: null,
    q: '%_X',
    cursor: null,
    limit: 100,
  });
  expect(missing.items).toEqual([]);
});
