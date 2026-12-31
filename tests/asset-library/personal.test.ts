import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { request as httpRequest } from 'node:http';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { createAssetService } from '../../src/assets/service.ts';
import { createAssetStore } from '../../src/assets/store.ts';
import { createMaterialService } from '../../src/materials/service.ts';
import { createMaterialStore } from '../../src/materials/store.ts';
import { createMaterialUpstream } from '../../src/integrations/onelink/materials.ts';
import { materialFixture } from '../materials/fixture.ts';
import { personalFixture } from './personal-fixture.ts';
import { replaceBusinessAssetReference } from '../../src/asset-library/references.ts';
import type { ResolveContext } from '../../src/asset-library/contracts.ts';
import type {
  Folder,
  LibraryItem,
  OperationResult,
  SaveSource,
  Selection,
} from '../../src/personal-library/contracts.ts';

type Fixture = Awaited<ReturnType<typeof personalFixture>>;
async function success<T>(response: Promise<Response>): Promise<T> {
  const result = await response;
  const body = await result.json();
  expect(result.status, JSON.stringify(body)).toBe(200);
  return body as T;
}
async function failure(response: Promise<Response>, status: number, code: string) {
  const result = await response;
  const body = await result.json();
  expect(result.status, JSON.stringify(body)).toBe(status);
  expect(body.error.code).toBe(code);
}
function folder(f: Fixture, name: string, parentId: string | null = null) {
  return success<Folder>(f.personalCall('/folders', { name, parentId }));
}
function save(f: Fixture, sources: readonly SaveSource[], targetFolderId: string | null = null) {
  return success<{ items: LibraryItem[] }>(
    f.personalCall('/saves', {
      requestId: randomUUID(),
      targetFolderId,
      sources,
    }),
  );
}
const historySource = (historyId: string): SaveSource => ({
  kind: 'generation_history',
  historyId,
});
const selectedFolder = (value: Folder): Selection => ({
  kind: 'folder',
  folderId: value.folderId,
  baseRevision: value.revision,
});
const selectedItem = (value: LibraryItem): Selection => ({
  kind: 'item',
  libraryItemId: value.libraryItemId,
  baseRevision: value.revision,
});
function operate(
  f: Fixture,
  kind: 'moves' | 'copies' | 'deletions',
  items: readonly Selection[],
  targetFolderId: string | null = null,
) {
  return f.personalCall('/' + kind, {
    requestId: randomUUID(),
    items,
    ...(kind === 'deletions' ? {} : { targetFolderId }),
  });
}
const cursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

it('enforces exact Origin, JSON, methods, no-store and single Cookie authentication', async () => {
  const f = await personalFixture();
  await failure(f.personalCall('/nodes', undefined, ''), 401, 'UNAUTHORIZED');
  await failure(f.personalCall('/nodes', undefined, 'owner', 'DELETE'), 405, 'METHOD_NOT_ALLOWED');
  await failure(f.personalCall('/unknown'), 404, 'NOT_FOUND');
  await failure(f.personalCall('/folders/not-a-uuid'), 404, 'NOT_FOUND');
  await failure(
    fetch(f.base + '/api/v1/personal-library/nodes', {
      headers: { cookie: 'owner', origin: 'https://evil.invalid' },
    }),
    403,
    'ORIGIN_DENIED',
  );
  await failure(
    fetch(f.base + '/api/v1/personal-library/folders', {
      method: 'POST',
      headers: { cookie: 'owner', 'content-type': 'application/json' },
      body: '{}',
    }),
    403,
    'ORIGIN_REQUIRED',
  );
  await failure(
    fetch(f.base + '/api/v1/personal-library/folders', {
      method: 'POST',
      headers: { cookie: 'owner', origin: f.origin, 'content-type': 'text/plain' },
      body: '{}',
    }),
    415,
    'JSON_REQUIRED',
  );
  const preflight = await f.personalCall('/folders/' + randomUUID(), undefined, '', 'OPTIONS');
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, PATCH, OPTIONS');
  expect(preflight.headers.get('access-control-allow-credentials')).toBe('true');
  const read = await fetch(f.base + '/api/v1/personal-library/nodes', {
    headers: { cookie: 'owner' },
  });
  expect(read.status).toBe(200);
  expect(read.headers.get('cache-control')).toContain('no-store');
  f.personalIdentity.mockClear();
  await failure(f.personalCall('/folders', { name: 'not created' }, ''), 401, 'UNAUTHORIZED');
  expect(f.personalIdentity).toHaveBeenCalledOnce();
  expect((await f.pool.query('SELECT * FROM mio_personal_folders')).rows).toEqual([]);
  f.personalIdentity.mockClear();
  expect((await f.personalCall('/folders', { name: 'Created' })).status).toBe(200);
  expect(f.personalIdentity).toHaveBeenCalledOnce();
  expect((await f.pool.query('SELECT name FROM mio_personal_folders')).rows).toEqual([
    { name: 'Created' },
  ]);
});

it('rejects unknown/duplicate query keys and non-canonical or wrong-context cursors', async () => {
  const f = await personalFixture();
  const valid = {
    ownerId: f.ownerId,
    folderId: null,
    q: null,
    rank: 0,
    name: '目录',
    id: randomUUID(),
  };
  for (const query of [
    'q=x',
    'folderId=',
    'folderId=not-uuid',
    'folderId=' + randomUUID() + '&folderId=' + randomUUID(),
    'limit=0',
    'limit=101',
    'limit=01',
    'limit=1&limit=2',
    'cursor=',
    'cursor=not-json',
    'cursor=' + cursor(valid) + '&cursor=' + cursor(valid),
    ...[
      { ...valid, ownerId: f.otherId },
      { ...valid, folderId: randomUUID() },
      { ...valid, q: '猫' },
      { ...valid, rank: 2 },
      { ...valid, rank: '0' },
      { ...valid, name: 'a'.repeat(256) },
      { ...valid, name: '😀'.repeat(128) },
      { ...valid, id: 'bad' },
      { ...valid, extra: true },
    ].map((value) => 'cursor=' + cursor(value)),
    'cursor=' + cursor(valid) + '=',
  ])
    await failure(f.personalCall('/nodes?' + query), 400, 'QUERY_INVALID');
  for (const query of [
    '',
    'q=',
    'q=' + '猫'.repeat(256),
    'q=x&q=x',
    'q=x&folderId=' + randomUUID(),
    'q=x&name=x',
  ])
    await failure(f.personalCall('/search?' + query), 400, 'QUERY_INVALID');
  const target = await folder(f, 'Target');
  await failure(f.personalCall('/folders/' + target.folderId + '?limit=1'), 400, 'QUERY_INVALID');
  await failure(f.personalCall('/folders?name=x', { name: 'x' }), 400, 'QUERY_INVALID');
  expect((await f.personalCall('/nodes?limit=100')).status).toBe(200);
});

it('rejects U+0000 search text before storage without rejecting other control characters', async () => {
  const f = await personalFixture();
  const list = vi.spyOn(f.personal, 'list');
  onTestFinished(() => list.mockRestore());
  for (const q of ['\u0000', '猫\u0000片']) {
    await failure(f.personalCall('/search?q=' + encodeURIComponent(q)), 400, 'QUERY_INVALID');
    expect(list).not.toHaveBeenCalled();
  }
  await success(f.personalCall('/search?q=%01'));
  expect(list).toHaveBeenCalledExactlyOnceWith(f.ownerId, {
    folderId: null,
    q: '\u0001',
    limit: 20,
    cursor: null,
  });
});

it.each(['nodes', 'search'] as const)(
  'rejects U+0000 cursor names at %s before storage without rejecting other control characters',
  async (route) => {
    const f = await personalFixture();
    const list = vi.spyOn(f.personal, 'list');
    onTestFinished(() => list.mockRestore());
    const query = {
      ownerId: f.ownerId,
      folderId: null,
      q: route === 'search' ? '猫' : null,
      rank: 1,
      name: '\u0001',
      id: randomUUID(),
    };
    const prefix = route === 'search' ? '/search?q=猫&cursor=' : '/nodes?cursor=';
    for (const name of ['\u0000', '猫\u0000片']) {
      await failure(f.personalCall(prefix + cursor({ ...query, name })), 400, 'QUERY_INVALID');
      expect(list).not.toHaveBeenCalled();
    }
    await success(f.personalCall(prefix + cursor(query)));
    expect(list).toHaveBeenCalledExactlyOnceWith(f.ownerId, {
      folderId: null,
      q: query.q,
      limit: 20,
      cursor: query,
    });
  },
);

it.each(['business_reference', 'project_upload'] as const)(
  'rejects U+0000 in %s position IDs before calling storage',
  async (kind) => {
    const f = await personalFixture();
    const saveSources = vi.spyOn(f.personal, 'save');
    onTestFinished(() => saveSources.mockRestore());
    for (const positionId of ['\u0000', 'slot\u0000output']) {
      await failure(
        f.personalCall('/saves', {
          requestId: randomUUID(),
          sources: [
            {
              kind,
              assetId: randomUUID(),
              context: { type: 'canvas', id: randomUUID() },
              positionId,
            },
          ],
        }),
        400,
        'BODY_INVALID',
      );
      expect(saveSources).not.toHaveBeenCalled();
    }
  },
);

it('parses strict names, UUIDv4 and positive safe baseRevision without admitting extra JSON fields', async () => {
  const f = await personalFixture();
  for (const body of [
    {},
    { name: '' },
    { name: '   ' },
    { name: 'a/b' },
    { name: 'a\\b' },
    { name: 'a\u0000b' },
    { name: 'a\u0085b' },
    { name: '\nname' },
    { name: '\ud800' },
    { name: 'a'.repeat(256) },
    { name: '😀'.repeat(128) },
    { name: 'x', parentId: 'bad' },
    { name: 'x', revision: 1 },
  ])
    await failure(f.personalCall('/folders', body), 400, 'BODY_INVALID');
  const current = await folder(f, '  Trimmed  ');
  expect(current.name).toBe('Trimmed');
  expect((await folder(f, 'a'.repeat(255))).name).toHaveLength(255);
  for (const baseRevision of [undefined, null, 0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1])
    await failure(
      f.personalCall(
        '/folders/' + current.folderId,
        { name: 'New', baseRevision },
        'owner',
        'PATCH',
      ),
      400,
      'BODY_INVALID',
    );
  await failure(
    f.personalCall(
      '/folders/' + current.folderId,
      { name: 'New', baseRevision: 1, revision: 1 },
      'owner',
      'PATCH',
    ),
    400,
    'BODY_INVALID',
  );
  await failure(
    f.personalCall(
      '/folders/' + current.folderId,
      { name: 'New', baseRevision: Number.MAX_SAFE_INTEGER },
      'owner',
      'PATCH',
    ),
    409,
    'REVISION_CONFLICT',
  );
  const renamed = await success<Folder>(
    f.personalCall(
      '/folders/' + current.folderId,
      { name: '  New  ', baseRevision: 1 },
      'owner',
      'PATCH',
    ),
  );
  expect(renamed).toMatchObject({ name: 'New', revision: 2 });
  await failure(
    f.personalCall(
      '/folders/' + current.folderId,
      { name: 'Stale', baseRevision: 1 },
      'owner',
      'PATCH',
    ),
    409,
    'REVISION_CONFLICT',
  );
  const malformed = await fetch(f.base + '/api/v1/personal-library/folders', {
    method: 'POST',
    headers: { cookie: 'owner', origin: f.origin, 'content-type': 'application/json' },
    body: '[1]',
  });
  expect(malformed.status).toBe(400);
});

it('rejects duplicate logical IDs, extra selection fields and batches over 200 without using assetId as identity', async () => {
  const f = await personalFixture();
  const root = await folder(f, 'Root');
  const selection = selectedFolder(root);
  for (const items of [
    [],
    [selection, selection],
    [{ ...selection, baseRevision: undefined }],
    [{ ...selection, baseRevision: 0 }],
    [{ ...selection, revision: 1 }],
    [{ ...selection, libraryItemId: randomUUID() }],
    [{ kind: 'item', libraryItemId: 'bad', baseRevision: 1 }],
    [{ kind: 'item', libraryItemId: randomUUID(), baseRevision: 1, assetId: randomUUID() }],
    Array.from({ length: 201 }, () => ({
      kind: 'folder',
      folderId: randomUUID(),
      baseRevision: 1,
    })),
  ])
    await failure(
      f.personalCall('/copies', { requestId: randomUUID(), items }),
      400,
      'BODY_INVALID',
    );
  for (const body of [
    { requestId: 'bad', items: [selection] },
    { requestId: randomUUID(), items: [selection], targetFolderId: 'bad' },
    { requestId: randomUUID(), items: [selection], unknown: true },
  ])
    await failure(f.personalCall('/moves', body), 400, 'BODY_INVALID');
  await failure(
    f.personalCall('/deletions', {
      requestId: randomUUID(),
      items: [selection],
      targetFolderId: null,
    }),
    400,
    'BODY_INVALID',
  );
  const history = await f.history();
  const first = (await save(f, [historySource(history.historyId)])).items[0]!;
  const second = (await save(f, [historySource(history.historyId)])).items[0]!;
  expect(first.assetId).toBe(second.assetId);
  const copied = await success<OperationResult>(
    operate(f, 'copies', [selectedItem(first), selectedItem(second)]),
  );
  expect(copied.items).toHaveLength(2);
  expect(
    new Set([
      first.libraryItemId,
      second.libraryItemId,
      ...copied.items.map((item) => item.libraryItemId),
    ]).size,
  ).toBe(4);
});

it('requires exact SaveSource history or context+position identity, rejects duplicates and accepts the 200-source boundary', async () => {
  const f = await personalFixture();
  const source = {
    kind: 'business_reference',
    assetId: randomUUID(),
    context: { type: 'canvas', id: randomUUID() },
    positionId: 'node:1',
  };
  for (const sources of [
    [],
    [{ kind: 'generation_history', historyId: 'bad' }],
    [{ kind: 'generation_history', historyId: randomUUID(), assetId: randomUUID() }],
    [source, { ...source, kind: 'project_upload', assetId: randomUUID() }],
    [{ ...source, context: undefined }],
    [{ ...source, context: { type: 'canvas', id: 'bad' } }],
    [{ ...source, context: { ...source.context, ownerId: f.ownerId } }],
    [{ ...source, context: { ...source.context, type: 'project' } }],
    [{ ...source, positionId: '' }],
    [{ ...source, positionId: 'x'.repeat(256) }],
    [{ ...source, assetId: undefined }],
    Array.from({ length: 201 }, () => historySource(randomUUID())),
  ])
    await failure(
      f.personalCall('/saves', { requestId: randomUUID(), sources }),
      400,
      'BODY_INVALID',
    );
  const h = await f.history();
  await failure(
    f.personalCall('/saves', {
      requestId: randomUUID(),
      sources: [historySource(h.historyId), historySource(h.historyId)],
    }),
    400,
    'BODY_INVALID',
  );
  await failure(
    f.personalCall('/saves', {
      requestId: randomUUID(),
      sources: [historySource(h.historyId)],
      extra: true,
    }),
    400,
    'BODY_INVALID',
  );
  const context: ResolveContext = await f.canvas();
  const sources: SaveSource[] = Array.from({ length: 200 }, (_, index) => ({
    kind: 'business_reference',
    assetId: h.input.assetId,
    context,
    positionId: String(index).padStart(3, '0') + '\u0001'.repeat(252),
  }));
  await f.transaction(async (client) => {
    for (const value of sources)
      if (value.kind !== 'generation_history')
        await replaceBusinessAssetReference(client, f.ownerId, {
          ...value,
          assetIds: [value.assetId],
        });
  });
  const result = await save(f, sources);
  expect(result.items).toHaveLength(200);
  expect(new Set(result.items.map((item) => item.libraryItemId)).size).toBe(200);
});

it('F01: saves each explicit request as an independent copy and replays the same key across concurrent retries', async () => {
  const f = await personalFixture();
  const h = await f.history();
  const request = { requestId: randomUUID(), sources: [historySource(h.historyId)] };
  const results = await Promise.all(
    Array.from({ length: 3 }, () =>
      success<{ items: LibraryItem[] }>(f.personalCall('/saves', request)),
    ),
  );
  expect(results[1]).toEqual(results[0]);
  expect(results[2]).toEqual(results[0]);
  const second = await save(f, [historySource(h.historyId)]);
  expect(second.items[0]!.libraryItemId).not.toBe(results[0]!.items[0]!.libraryItemId);
  expect(second.items[0]!.assetId).toBe(h.input.assetId);
  const target = await folder(f, 'Elsewhere');
  await failure(
    f.personalCall('/saves', { ...request, targetFolderId: target.folderId }),
    409,
    'IDEMPOTENCY_CONFLICT',
  );
  expect((await f.pool.query('SELECT * FROM mio_personal_items')).rows).toHaveLength(2);
  expect(
    (await f.pool.query("SELECT * FROM mio_asset_holders WHERE holder_type='personal_item'")).rows,
  ).toHaveLength(2);
});

it('F02–F03: saves project-upload positions and videos over 20 MiB, never trusting asset ownership alone', async () => {
  const f = await personalFixture();
  const projectAsset = await f.upload();
  const context: ResolveContext = await f.drama();
  const source: SaveSource = {
    kind: 'project_upload',
    assetId: projectAsset,
    context,
    positionId: 'uploads:1',
  };
  await failure(
    f.personalCall('/saves', { requestId: randomUUID(), sources: [source] }),
    404,
    'SOURCE_NOT_FOUND',
  );
  await f.transaction((client) =>
    replaceBusinessAssetReference(client, f.ownerId, {
      context,
      positionId: 'uploads:1',
      assetIds: [projectAsset],
    }),
  );
  const uploaded = await save(f, [source]);
  expect(uploaded.items[0]!.assetId).toBe(projectAsset);
  const copiedUpload = await success<OperationResult>(
    operate(f, 'copies', [selectedItem(uploaded.items[0]!)]),
  );
  expect(copiedUpload.items[0]!.assetId).toBe(projectAsset);
  expect(copiedUpload.items[0]!.libraryItemId).not.toBe(uploaded.items[0]!.libraryItemId);
  expect(
    (await f.pool.query('SELECT * FROM mio_asset_history WHERE asset_id=$1', [projectAsset])).rows,
  ).toEqual([]);
  const videoAsset = await f.asset(f.ownerId, 'video/mp4');
  await f.pool.query('UPDATE mio_assets SET size_bytes=$2,filename=$3 WHERE id=$1', [
    videoAsset,
    20 * 1024 * 1024 + 1,
    '大视频.mp4',
  ]);
  const video = await f.history({
    assetId: videoAsset,
    mediaType: 'video',
    width: 1920,
    height: 1080,
    durationSeconds: 42,
  });
  expect((await save(f, [historySource(video.historyId)])).items[0]).toMatchObject({
    assetId: videoAsset,
    mediaType: 'video',
  });
  const listing = await success<Awaited<ReturnType<Fixture['personal']['list']>>>(
    f.personalCall('/nodes'),
  );
  expect(
    listing.items.find((item) => item.kind === 'item' && item.assetId === videoAsset),
  ).toMatchObject({ size: 20 * 1024 * 1024 + 1, durationSeconds: 42 });
  await f.transaction((client) =>
    replaceBusinessAssetReference(client, f.ownerId, {
      context,
      positionId: 'uploads:1',
      assetIds: [],
    }),
  );
  await failure(
    f.personalCall('/saves', { requestId: randomUUID(), sources: [source] }),
    404,
    'SOURCE_NOT_FOUND',
  );
  expect(
    (
      await f.pool.query('SELECT state FROM mio_personal_items WHERE id=$1', [
        uploaded.items[0]!.libraryItemId,
      ])
    ).rows[0].state,
  ).toBe('active');
});

it('F04: folder uniqueness is sibling/case/trim scoped, but files may share names and use independent revisions', async () => {
  const f = await personalFixture();
  const first = await folder(f, '  Portrait  ');
  await failure(f.personalCall('/folders', { name: 'pOrTrAiT' }), 409, 'FOLDER_NAME_CONFLICT');
  const sibling = await folder(f, 'Other');
  await failure(
    f.personalCall(
      '/folders/' + sibling.folderId,
      { name: 'portrait', baseRevision: 1 },
      'owner',
      'PATCH',
    ),
    409,
    'FOLDER_NAME_CONFLICT',
  );
  const child = await folder(f, 'Portrait', sibling.folderId);
  await failure(operate(f, 'moves', [selectedFolder(child)]), 409, 'FOLDER_NAME_CONFLICT');
  const h = await f.history();
  const one = (await save(f, [historySource(h.historyId)])).items[0]!;
  const two = (await save(f, [historySource(h.historyId)])).items[0]!;
  for (const value of [one, two]) {
    const renamed = await success<LibraryItem>(
      f.personalCall(
        '/items/' + value.libraryItemId,
        { name: 'Portrait', baseRevision: 1 },
        'owner',
        'PATCH',
      ),
    );
    expect(renamed).toMatchObject({ name: 'Portrait', revision: 2 });
  }
  await failure(
    f.personalCall(
      '/items/' + one.libraryItemId,
      { name: 'Stale', baseRevision: 1 },
      'owner',
      'PATCH',
    ),
    409,
    'REVISION_CONFLICT',
  );
  const deleted = await success<OperationResult>(operate(f, 'deletions', [selectedFolder(first)]));
  expect(deleted.recycleBatchIds).toHaveLength(1);
  expect((await folder(f, 'portrait')).name).toBe('portrait');
});

it('F05: maps virtual root to depth 1, accepts folder depth 10 and rejects depth 11 by create, move and copy', async () => {
  const f = await personalFixture();
  const root = await success<Awaited<ReturnType<Fixture['personal']['list']>>>(
    f.personalCall('/nodes'),
  );
  expect(root).toMatchObject({ folderId: null, displayDepth: 1, items: [], nextCursor: null });
  let deepest: Folder | null = null;
  for (let depth = 2; depth <= 10; depth++) {
    deepest = await folder(f, `层${depth}`, deepest?.folderId ?? null);
    expect(deepest.displayDepth).toBe(depth);
  }
  const detail = await success<Folder & { breadcrumbs: unknown[] }>(
    f.personalCall('/folders/' + deepest!.folderId),
  );
  expect(detail.displayDepth).toBe(10);
  expect(detail.breadcrumbs).toHaveLength(10);
  await failure(
    f.personalCall('/folders', { name: '第十一层', parentId: deepest!.folderId }),
    409,
    'DEPTH_EXCEEDED',
  );
  const subtree = await folder(f, 'Subtree');
  await folder(f, 'Child', subtree.folderId);
  for (const operation of ['moves', 'copies'] as const)
    await failure(
      operate(f, operation, [selectedFolder(subtree)], deepest!.folderId),
      409,
      'DEPTH_EXCEEDED',
    );
  expect((await f.personal.folder(f.ownerId, subtree.folderId)).parentId).toBeNull();
  expect(
    (
      await f.personal.list(f.ownerId, { folderId: null, q: null, cursor: null, limit: 100 })
    ).items.filter((item) => item.kind === 'folder'),
  ).toHaveLength(2);
});

it('F06: serializes cross moves and refuses moving/copying a folder into itself or descendants', async () => {
  const f = await personalFixture();
  const a = await folder(f, 'A');
  const b = await folder(f, 'B');
  const results = await Promise.all([
    operate(f, 'moves', [selectedFolder(a)], b.folderId),
    operate(f, 'moves', [selectedFolder(b)], a.folderId),
  ]);
  expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
  const rows = (await f.pool.query('SELECT id,parent_id,display_depth FROM mio_personal_folders'))
    .rows;
  const parent = rows.find((row) => row.parent_id === null)!;
  const child = rows.find((row) => row.parent_id !== null)!;
  expect(child.parent_id).toBe(parent.id);
  expect([parent.display_depth, child.display_depth]).toEqual([2, 3]);
  const current = await f.personal.folder(f.ownerId, parent.id);
  for (const kind of ['moves', 'copies'] as const) {
    await failure(operate(f, kind, [selectedFolder(current)], current.folderId), 409, 'TREE_CYCLE');
    await failure(operate(f, kind, [selectedFolder(current)], child.id), 409, 'TREE_CYCLE');
  }
});

it('F07: merges parent+child selections, clones a whole tree with new IDs/holders and atomically recycles one root batch', async () => {
  const f = await personalFixture();
  const root = await folder(f, 'Tree');
  const child = await folder(f, 'Child', root.folderId);
  const h = await f.history();
  const file = (await save(f, [historySource(h.historyId)], child.folderId)).items[0]!;
  const selections = [selectedFolder(root), selectedFolder(child), selectedItem(file)];
  const request = { requestId: randomUUID(), items: selections };
  const copied = await success<OperationResult>(f.personalCall('/copies', request));
  expect(copied.folders).toHaveLength(2);
  expect(copied.items).toHaveLength(1);
  expect(copied.folders.find((entry) => entry.parentId === null)!.name).toBe('Tree 副本');
  expect(
    copied.folders.every((entry) => ![root.folderId, child.folderId].includes(entry.folderId)),
  ).toBe(true);
  expect(copied.items[0]!.libraryItemId).not.toBe(file.libraryItemId);
  expect(copied.items[0]!.assetId).toBe(file.assetId);
  const copiedRoot = copied.folders.find((entry) => entry.parentId === null)!;
  const copiedChild = copied.folders.find((entry) => entry.parentId !== null)!;
  expect(copiedChild.parentId).toBe(copiedRoot.folderId);
  expect(copied.items[0]!.folderId).toBe(copiedChild.folderId);
  expect(await success<OperationResult>(f.personalCall('/copies', request))).toEqual(copied);
  const copies = await Promise.all(
    Array.from({ length: 2 }, () =>
      success<OperationResult>(operate(f, 'copies', [selectedFolder(root)])),
    ),
  );
  expect(
    copies
      .flatMap((value) =>
        value.folders.filter((entry) => entry.parentId === null).map((entry) => entry.name),
      )
      .sort(),
  ).toEqual(['Tree 副本 2', 'Tree 副本 3']);
  const holders = (
    await f.pool.query(
      "SELECT holder_id FROM mio_asset_holders WHERE holder_type='personal_item' ORDER BY holder_id",
    )
  ).rows;
  expect(holders).toHaveLength(4);
  const removed = await success<OperationResult>(operate(f, 'deletions', selections));
  expect(removed.recycleBatchIds).toHaveLength(1);
  expect(
    (
      await f.pool.query('SELECT member_kind FROM mio_recycle_members WHERE batch_id=$1', [
        removed.recycleBatchIds[0],
      ])
    ).rows,
  ).toHaveLength(3);
  expect(
    (await f.pool.query('SELECT state FROM mio_personal_items WHERE id=$1', [file.libraryItemId]))
      .rows[0].state,
  ).toBe('recycled');
  expect(
    (
      await f.pool.query(
        "SELECT * FROM mio_asset_holders WHERE holder_type='personal_item' AND holder_id=$1",
        [file.libraryItemId],
      )
    ).rows,
  ).toEqual([]);
  expect(
    (
      await f.pool.query(
        "SELECT * FROM mio_asset_holders WHERE holder_type='personal_item' AND holder_id=$1",
        [copied.items[0]!.libraryItemId],
      )
    ).rows,
  ).toHaveLength(1);
  expect(
    (
      await f.pool.query(
        "SELECT * FROM mio_asset_holders WHERE holder_type='recycle_batch' AND holder_id=$1",
        [removed.recycleBatchIds[0]],
      )
    ).rows,
  ).toHaveLength(1);
});

it('F08–F09: paginates folders before files, searches literal case-insensitive filenames across paths, and isolates recycled/other/history/unsaved/material rows', async () => {
  const f = await personalFixture();
  const z = await folder(f, 'z folder');
  const deep = await folder(f, '中国猫目录', z.folderId);
  const h = await f.history({ displayPrompt: '只存在提示词的秘密' });
  const item = (await save(f, [historySource(h.historyId)], deep.folderId)).items[0]!;
  const renamed = await success<LibraryItem>(
    f.personalCall(
      '/items/' + item.libraryItemId,
      { name: '中国猫 %_ AbC.png', baseRevision: 1 },
      'owner',
      'PATCH',
    ),
  );
  await save(f, [historySource(h.historyId)]);
  const historyOnly = await f.history({ displayPrompt: '中国猫' });
  await f.pool.query('UPDATE mio_asset_history SET display_name=$2 WHERE id=$1', [
    historyOnly.historyId,
    '中国猫 history.png',
  ]);
  const otherHistory = await f.history({ ownerId: f.otherId });
  const otherSaved = await success<{ items: LibraryItem[] }>(
    f.personalCall(
      '/saves',
      { requestId: randomUUID(), sources: [historySource(otherHistory.historyId)] },
      'other',
    ),
  );
  await success<LibraryItem>(
    f.personalCall(
      '/items/' + otherSaved.items[0]!.libraryItemId,
      { name: '中国猫 other.png', baseRevision: 1 },
      'other',
      'PATCH',
    ),
  );
  const unsaved = await f.asset();
  await f.pool.query('UPDATE mio_assets SET filename=$2 WHERE id=$1', [
    unsaved,
    '中国猫 unsaved.png',
  ]);
  for (const q of ['中国猫', 'abc', '%_']) {
    const found = await success<Awaited<ReturnType<Fixture['personal']['list']>>>(
      f.personalCall('/search?q=' + encodeURIComponent(q)),
    );
    expect(found.items).toHaveLength(1);
    expect(found.items[0]).toMatchObject({
      libraryItemId: item.libraryItemId,
      contentType: 'image/png',
      size: 42,
      width: 100,
      height: 200,
    });
    if (found.items[0]!.kind === 'item')
      expect(found.items[0]!.path.map((entry) => entry.folderId)).toEqual([
        null,
        z.folderId,
        deep.folderId,
      ]);
  }
  expect(
    (
      await success<{ items: unknown[] }>(
        f.personalCall('/search?q=' + encodeURIComponent('只存在提示词的秘密')),
      )
    ).items,
  ).toEqual([]);
  const firstPage = await success<Awaited<ReturnType<Fixture['personal']['list']>>>(
    f.personalCall('/nodes?limit=1'),
  );
  expect(firstPage.items[0]!.kind).toBe('folder');
  expect(firstPage.nextCursor).not.toBeNull();
  const next = await success<Awaited<ReturnType<Fixture['personal']['list']>>>(
    f.personalCall('/nodes?limit=1&cursor=' + firstPage.nextCursor),
  );
  expect(next.items[0]!.kind).toBe('item');
  await failure(f.personalCall('/search?q=x&cursor=' + firstPage.nextCursor), 400, 'QUERY_INVALID');
  await failure(
    f.personalCall('/nodes?cursor=' + firstPage.nextCursor, undefined, 'other'),
    400,
    'QUERY_INVALID',
  );
  await failure(
    f.personalCall('/nodes?folderId=' + deep.folderId + '&cursor=' + firstPage.nextCursor),
    400,
    'QUERY_INVALID',
  );
  await success<OperationResult>(operate(f, 'deletions', [selectedItem(renamed)]));
  expect(
    (
      await success<{ items: unknown[] }>(
        f.personalCall('/search?q=' + encodeURIComponent('中国猫')),
      )
    ).items,
  ).toEqual([]);
});

it('returns 404 for missing/other entities, 409 for own recycled entities, and rolls back mixed batches', async () => {
  const f = await personalFixture();
  const root = await folder(f, 'Owned');
  const h = await f.history();
  const file = (await save(f, [historySource(h.historyId)], root.folderId)).items[0]!;
  const other = await success<Folder>(f.personalCall('/folders', { name: 'Other' }, 'other'));
  await failure(f.personalCall('/folders/' + other.folderId), 404, 'FOLDER_NOT_FOUND');
  await failure(f.personalCall('/nodes?folderId=' + other.folderId), 404, 'FOLDER_NOT_FOUND');
  await failure(f.personalCall('/folders/' + randomUUID()), 404, 'FOLDER_NOT_FOUND');
  await failure(
    f.personalCall(
      '/items/' + file.libraryItemId,
      { name: 'bad', baseRevision: 1 },
      'other',
      'PATCH',
    ),
    404,
    'ITEM_NOT_FOUND',
  );
  for (const kind of ['moves', 'copies', 'deletions'] as const)
    await failure(
      operate(f, kind, [selectedItem(file), selectedFolder(other)]),
      404,
      'FOLDER_NOT_FOUND',
    );
  expect((await f.pool.query('SELECT * FROM mio_recycle_batches')).rows).toEqual([]);
  expect(
    (
      await f.pool.query('SELECT revision FROM mio_personal_items WHERE id=$1', [
        file.libraryItemId,
      ])
    ).rows[0].revision,
  ).toBe(1);
  const deleted = await success<OperationResult>(operate(f, 'deletions', [selectedFolder(root)]));
  expect(deleted.recycleBatchIds).toHaveLength(1);
  await failure(f.personalCall('/folders/' + root.folderId), 409, 'FOLDER_NOT_ACTIVE');
  await failure(f.personalCall('/nodes?folderId=' + root.folderId), 409, 'FOLDER_NOT_ACTIVE');
  await failure(
    f.personalCall('/folders', { name: 'Child', parentId: root.folderId }),
    409,
    'FOLDER_NOT_ACTIVE',
  );
  await failure(
    f.personalCall(
      '/items/' + file.libraryItemId,
      { name: 'bad', baseRevision: 2 },
      'owner',
      'PATCH',
    ),
    409,
    'ITEM_NOT_ACTIVE',
  );
  await failure(
    f.personalCall('/saves', {
      requestId: randomUUID(),
      targetFolderId: root.folderId,
      sources: [historySource(h.historyId)],
    }),
    409,
    'FOLDER_NOT_ACTIVE',
  );
  await failure(
    f.personalCall('/folders/' + root.folderId, undefined, 'other'),
    404,
    'FOLDER_NOT_FOUND',
  );
});

it('accepts exactly 500 expanded nodes, rejects 501 with 409, and leaves the entire tree untouched', async () => {
  const f = await personalFixture();
  const root = await folder(f, 'Large');
  const h = await f.history();
  const ids = Array.from({ length: 499 }, () => randomUUID());
  await f.pool.query(
    `INSERT INTO mio_personal_items(id,owner_id,folder_id,name,asset_id,media_type,source)
    SELECT id,$1,$2,'file.png',$3,'image','{"kind":"test"}'::jsonb FROM unnest($4::uuid[]) id`,
    [f.ownerId, root.folderId, h.input.assetId, ids],
  );
  await f.pool.query(
    `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
    SELECT $1,$2,'personal_item',id::text FROM unnest($3::uuid[]) id`,
    [f.ownerId, h.input.assetId, ids],
  );
  const copied = await success<OperationResult>(operate(f, 'copies', [selectedFolder(root)]));
  expect(copied.folders).toHaveLength(1);
  expect(copied.items).toHaveLength(499);
  await save(f, [historySource(h.historyId)], root.folderId);
  for (const kind of ['moves', 'copies', 'deletions'] as const)
    await failure(operate(f, kind, [selectedFolder(root)]), 409, 'SUBTREE_LIMIT');
  expect(
    (
      await f.pool.query('SELECT state,revision FROM mio_personal_folders WHERE id=$1', [
        root.folderId,
      ])
    ).rows[0],
  ).toEqual({ state: 'active', revision: 1 });
  expect((await f.pool.query('SELECT * FROM mio_recycle_batches')).rows).toEqual([]);
  expect(
    (
      await f.pool.query("SELECT * FROM mio_personal_items WHERE folder_id=$1 AND state='active'", [
        root.folderId,
      ])
    ).rows,
  ).toHaveLength(500);
});

it('rolls back saved copies and idempotency receipts when any source is missing, recycled, foreign or GC-claimed', async () => {
  const f = await personalFixture();
  const valid = await f.history();
  const recycled = await f.history();
  const foreign = await f.history({ ownerId: f.otherId });
  await success<unknown>(
    f.call('/api/v1/asset-history/deletions', {
      requestId: randomUUID(),
      historyIds: [recycled.historyId],
    }),
  );
  for (const [historyId, status, code] of [
    [randomUUID(), 404, 'SOURCE_NOT_FOUND'],
    [foreign.historyId, 404, 'SOURCE_NOT_FOUND'],
    [recycled.historyId, 409, 'SOURCE_NOT_ACTIVE'],
  ] as const)
    await failure(
      f.personalCall('/saves', {
        requestId: randomUUID(),
        sources: [historySource(valid.historyId), historySource(historyId)],
      }),
      status,
      code,
    );
  const claimed = await f.history();
  await f.pool.query(
    `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state)
    SELECT raw_key,owner_id,'deleting' FROM mio_assets WHERE id=$1`,
    [claimed.input.assetId],
  );
  const requestId = randomUUID();
  await failure(
    f.personalCall('/saves', {
      requestId,
      sources: [historySource(valid.historyId), historySource(claimed.historyId)],
    }),
    404,
    'ASSET_NOT_FOUND',
  );
  expect((await f.pool.query('SELECT * FROM mio_personal_items')).rows).toEqual([]);
  expect(
    (await f.pool.query("SELECT * FROM mio_asset_holders WHERE holder_type='personal_item'")).rows,
  ).toEqual([]);
  expect(
    (await f.pool.query("SELECT * FROM mio_asset_library_requests WHERE scope='personal.saves'"))
      .rows,
  ).toEqual([]);
  await f.pool.query('DELETE FROM mio_asset_gc_objects');
  expect(
    (
      await success<{ items: LibraryItem[] }>(
        f.personalCall('/saves', {
          requestId,
          sources: [historySource(valid.historyId), historySource(claimed.historyId)],
        }),
      )
    ).items,
  ).toHaveLength(2);
});

it('L07: deleting one personal copy preserves history, other copies and exact saved business references across refresh', async () => {
  const f = await personalFixture();
  const h = await f.history();
  const one = (await save(f, [historySource(h.historyId)])).items[0]!;
  const two = (await save(f, [historySource(h.historyId)])).items[0]!;
  const context: ResolveContext = await f.canvas();
  await f.transaction((client) =>
    replaceBusinessAssetReference(client, f.ownerId, {
      context,
      positionId: 'node:retained:v1',
      assetIds: [h.input.assetId],
    }),
  );
  await success<OperationResult>(operate(f, 'deletions', [selectedItem(one)]));
  expect(
    (await f.pool.query('SELECT state FROM mio_asset_history WHERE id=$1', [h.historyId])).rows[0]
      .state,
  ).toBe('active');
  expect(
    (await f.pool.query('SELECT state FROM mio_personal_items WHERE id=$1', [two.libraryItemId]))
      .rows[0].state,
  ).toBe('active');
  await success<unknown>(
    f.call('/api/v1/asset-history/deletions', {
      requestId: randomUUID(),
      historyIds: [h.historyId],
    }),
  );
  await success<OperationResult>(operate(f, 'deletions', [selectedItem(two)]));
  expect(
    (
      await success<{ assets: { available: boolean }[] }>(
        f.call('/api/v1/assets/resolve', { assetIds: [h.input.assetId] }),
      )
    ).assets[0]!.available,
  ).toBe(false);
  for (let attempt = 0; attempt < 2; attempt++)
    expect(
      (
        await success<{ assets: { available: boolean; originalUrl?: string }[] }>(
          f.call('/api/v1/assets/resolve', { assetIds: [h.input.assetId], canvasId: context.id }),
        )
      ).assets[0]!.available,
    ).toBe(true);
  expect(
    (
      await f.pool.query(
        "SELECT * FROM mio_asset_holders WHERE holder_type=$1 AND holder_id='node:retained:v1'",
        ['canvas:' + context.id],
      )
    ).rows,
  ).toHaveLength(1);
  expect(
    (await f.pool.query('SELECT state,raw_key FROM mio_assets WHERE id=$1', [h.input.assetId]))
      .rows[0],
  ).toMatchObject({ state: 'ready', raw_key: expect.stringContaining('mio/raw/') });
});

it('S04: real material registration from a saved asset keeps authentication associations independent in both deletion directions', async () => {
  const f = await personalFixture();
  const provider = await materialFixture();
  onTestFinished(() => provider.close());
  await provider.provider.save(f.actor, 0, 'synthetic-personal-material-key');
  const bytes = await sharp({ create: { width: 300, height: 300, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  const assetId = await f.asset();
  const rawKey = (await f.pool.query('SELECT raw_key FROM mio_assets WHERE id=$1', [assetId]))
    .rows[0].raw_key as string;
  await f.pool.query(
    "UPDATE mio_assets SET size_bytes=$2,expires_at=now()+interval '1 day' WHERE id=$1",
    [assetId, bytes.length],
  );
  const objects: AssetObjectStore = {
    ...f.objects,
    head: async (key) => {
      expect(key).toBe(rawKey);
      return { size: bytes.length, etag: 'material-source-etag' };
    },
    readImage: async (key, etag, size) => {
      expect([key, etag, size]).toEqual([rawKey, 'material-source-etag', bytes.length]);
      return bytes;
    },
    materialUrl: (key) => `https://cos.invalid/${key}?private=material`,
  };
  const assets = createAssetService(await createAssetStore(f.database.url), objects);
  onTestFinished(() => assets.close());
  const materialStore = await createMaterialStore(f.database.url);
  const materials = createMaterialService(
    materialStore,
    provider.provider,
    createMaterialUpstream(provider.transport),
    assets,
  );
  onTestFinished(() => materials.close());
  const h = await f.history({ assetId });
  const one = (await save(f, [historySource(h.historyId)])).items[0]!;
  const groupResult = await materials.createGroup(f.actor, randomUUID(), '认证素材组');
  if (!('group' in groupResult) || !groupResult.group)
    throw new Error('material group creation failed');
  const group = groupResult.group;
  const imported = await materials.register(
    f.actor,
    group.groupId,
    randomUUID(),
    assetId,
    '中国猫认证',
  );
  expect(imported.operation.state).toBe('succeeded');
  const materialId = imported.material!.materialId;
  const upstreamAssetId = (
    await f.pool.query<{ upstream_asset_id: string }>(
      `SELECT upstream_asset_id FROM mio_material_asset_bindings
       WHERE material_id=$1 AND supplier_id='33' AND state NOT IN ('invalidated','deleted')`,
      [materialId],
    )
  ).rows[0]?.upstream_asset_id;
  if (!upstreamAssetId) throw new Error('fixture asset binding missing');
  provider.items.get(upstreamAssetId)!.Status = 'Active';
  await f.pool.query(
    'UPDATE mio_material_asset_bindings SET next_query_at=NULL WHERE material_id=$1',
    [materialId],
  );
  expect((await materials.refresh(f.actor, materialId)).state).toBe('active');
  await success<OperationResult>(operate(f, 'deletions', [selectedItem(one)]));
  await success<unknown>(
    f.call('/api/v1/asset-history/deletions', {
      requestId: randomUUID(),
      historyIds: [h.historyId],
    }),
  );
  expect((await materialStore.ownedMaterial(f.ownerId, materialId)).state).toBe('active');
  const afterSourceDeletion = await success<{
    materials: { available: boolean; assetId: string }[];
  }>(f.call('/api/v1/assets/resolve', { assetIds: [], materialIds: [materialId] }));
  expect(afterSourceDeletion.materials[0]).toMatchObject({ available: true, assetId });
  expect(
    (
      await success<{ items: unknown[] }>(
        f.personalCall('/search?q=' + encodeURIComponent('中国猫')),
      )
    ).items,
  ).toEqual([]);
  const secondHistory = await f.history({ assetId });
  const two = (await save(f, [historySource(secondHistory.historyId)])).items[0]!;
  const current = await materialStore.ownedMaterial(f.ownerId, materialId);
  await materials.remove(f.actor, 'material', materialId, randomUUID(), current.revision, 'local');
  expect(
    (await f.pool.query('SELECT state FROM mio_personal_items WHERE id=$1', [two.libraryItemId]))
      .rows[0].state,
  ).toBe('active');
  expect(
    (
      await f.pool.query('SELECT state FROM mio_asset_history WHERE id=$1', [
        secondHistory.historyId,
      ])
    ).rows[0].state,
  ).toBe('active');
  expect(
    (
      await success<{ assets: { available: boolean }[] }>(
        f.call('/api/v1/assets/resolve', { assetIds: [assetId] }),
      )
    ).assets[0]!.available,
  ).toBe(true);
  expect(
    (await f.pool.query('SELECT * FROM mio_asset_history WHERE asset_id=$1', [assetId])).rows,
  ).toHaveLength(2);
  expect(
    (await f.pool.query('SELECT state FROM mio_assets WHERE id=$1', [assetId])).rows[0].state,
  ).toBe('ready');
});

it('rejects malformed UTF-8 JSON without mutating the library', async () => {
  const f = await personalFixture();
  const body = Buffer.concat([
    Buffer.from('{"name":"'),
    Buffer.from([0xc3, 0x28]),
    Buffer.from('"}'),
  ]);
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(
      f.base + '/api/v1/personal-library/folders',
      {
        method: 'POST',
        headers: { cookie: 'owner', origin: f.origin, 'content-type': 'application/json' },
      },
      (response) => {
        response.resume();
        response.once('end', () => resolve(response.statusCode));
      },
    );
    request.once('error', reject);
    request.end(body);
  });
  expect(status).toBe(400);
  expect((await f.pool.query('SELECT * FROM mio_personal_folders')).rows).toEqual([]);
});
