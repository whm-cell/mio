import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import type { DownloadSource } from '../../src/asset-library/download-contracts.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { CANVAS_SAVE_BODY_LIMIT } from '../../src/canvas/document.ts';
import { canvasSchemaSQL } from '../../src/canvas/schema.ts';
import { createCanvasProjects } from '../../src/canvas/store.ts';
import { authDatabase } from '../support/auth-database.ts';

type Store = Awaited<ReturnType<typeof createCanvasProjects>>;
type Imported = Awaited<ReturnType<Store['importProject']>>;
type MediaType = 'image' | 'video' | 'audio';
type Snapshot = {
  sources: unknown;
  projects: unknown[];
  canvases: unknown[];
  nodes: unknown[];
  results: unknown[];
  holds: unknown[];
  receipts: unknown[];
};
const secret = 'isolated-canvas-import-secret';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function fixture() {
  // Dedicated regression database, random schema, and no business credentials or media I/O.
  const database = await authDatabase();
  const observer = new Pool({ connectionString: database.observerURL, max: 3 });
  const stores = new Set<Store>();
  const downloadUrl = vi.fn((key: string) => 'https://signed.invalid/' + encodeURIComponent(key));
  onTestFinished(async () => {
    try {
      await Promise.all([...stores].map((store) => store.close()));
    } finally {
      try {
        await observer.end();
      } finally {
        await database.close();
      }
    }
  });
  for (const sql of [
    assetSchemaSQL,
    assetLibrarySchemaSQL,
    personalLibrarySchemaSQL,
    canvasSchemaSQL,
  ])
    await observer.query(sql);
  async function start(objects: Pick<AssetObjectStore, 'downloadUrl'> | null = { downloadUrl }) {
    const store = await createCanvasProjects(database.url, secret, objects ?? undefined);
    stores.add(store);
    return store;
  }
  async function stop(store: Store) {
    await store.close();
    stores.delete(store);
  }
  const snapshot = async () =>
    (
      await observer.query<Snapshot>(`SELECT jsonb_build_object(
        'assets',(SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM mio_assets a),
        'integrity',(SELECT jsonb_agg(to_jsonb(i) ORDER BY asset_id) FROM mio_library_asset_integrity i),
        'outputs',(SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM mio_library_outputs o),
        'history',(SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM mio_library_history h),
        'folders',(SELECT jsonb_agg(to_jsonb(f) ORDER BY id) FROM mio_personal_folders f),
        'items',(SELECT jsonb_agg(to_jsonb(i) ORDER BY id) FROM mio_personal_items i),
        'sourceHolds',(SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM mio_library_references h
          WHERE consumer_kind<>'canvas-result')) AS sources,
        coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM mio_canvas_projects p),'[]') AS projects,
        coalesce((SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM mio_canvases c),'[]') AS canvases,
        coalesce((SELECT jsonb_agg(to_jsonb(n) ORDER BY canvas_id,node_id) FROM mio_canvas_nodes n),'[]') AS nodes,
        coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM mio_canvas_results r),'[]') AS results,
        coalesce((SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM mio_library_references h
          WHERE consumer_kind='canvas-result'),'[]') AS holds,
        coalesce((SELECT jsonb_agg(to_jsonb(q) ORDER BY owner_id,operation,request_id)
          FROM mio_canvas_requests q),'[]') AS receipts`)
    ).rows[0]!;
  return { database, observer, store: await start(), start, stop, downloadUrl, snapshot };
}

async function readyAsset(
  pool: Pool,
  mediaType: MediaType = 'image',
  owner = 'owner',
  size = 12345,
) {
  const id = randomUUID();
  const filename = '原件.' + { image: 'png', video: 'mp4', audio: 'mp3' }[mediaType];
  const contentType = { image: 'image/png', video: 'video/mp4', audio: 'audio/mpeg' }[mediaType];
  const rawKey = 'raw/' + id;
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,'ready',now())`,
    [id, owner, filename, contentType, size, 'staging/' + id, rawKey],
  );
  return { id, owner, filename, contentType, size, rawKey, mediaType };
}

type Asset = Awaited<ReturnType<typeof readyAsset>>;

async function historySource(pool: Pool, asset: Asset, name = '生成 ' + asset.filename) {
  const historyId = randomUUID(),
    outputId = randomUUID();
  // A retained source context must not become canvas state or acquire canvas result identities.
  const context = {
    prompt: '保留原始上下文',
    input: { assetIds: [asset.id], parameters: { seed: 7 } },
  };
  await pool.query(
    `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id,completed_at)
     VALUES($1,$2,'fixture',$3,0,$4,now())`,
    [outputId, asset.owner, randomUUID(), asset.id],
  );
  await pool.query(
    `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,completed_at,source_snapshot)
     VALUES($1,$2,$3,$4,$5,$6,now(),$7::jsonb)`,
    [historyId, asset.owner, outputId, asset.id, name, asset.mediaType, JSON.stringify(context)],
  );
  return {
    source: { kind: 'generation_history' as const, historyId },
    historyId,
    outputId,
    name,
    asset,
  };
}

async function personalSource(pool: Pool, asset: Asset, name = '个人 ' + asset.filename) {
  const parentId = randomUUID(),
    folderId = randomUUID(),
    libraryItemId = randomUUID();
  await pool.query(
    `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,name_key,display_depth)
     VALUES($1,$3,NULL,$4,$4,2),($2,$3,$1,'child','child',3)`,
    [parentId, folderId, asset.owner, 'parent-' + parentId],
  );
  await pool.query(
    `INSERT INTO mio_personal_items(id,owner_id,folder_id,name,name_key,asset_id)
     VALUES($1,$2,$3,$4,$5,$6)`,
    [libraryItemId, asset.owner, folderId, name, name.toLowerCase(), asset.id],
  );
  await pool.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
     VALUES($1,$2,$3,'personal-library-item',$4,'source')`,
    [randomUUID(), asset.owner, asset.id, libraryItemId],
  );
  return {
    source: { kind: 'personal_library' as const, libraryItemId },
    libraryItemId,
    parentId,
    folderId,
    name,
    asset,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type ExpectedSource = { source: DownloadSource; name: string; asset: Asset };

async function expectImported(
  f: Fixture,
  store: Store,
  imported: Imported,
  sources: ExpectedSource[],
  name = '素材导入',
) {
  expect(imported).toEqual({
    projectId: expect.stringMatching(uuid),
    canvasId: expect.stringMatching(uuid),
    revision: '0',
    inputToNode: sources.map(({ source, asset }) => ({
      source,
      nodeId: expect.stringMatching(uuid),
      resultId: expect.stringMatching(uuid),
      assetId: asset.id,
      nodeType: asset.mediaType,
      outputVersion: '1',
    })),
  });
  const entries = imported.inputToNode;
  expect(new Set(entries.map((e) => e.nodeId)).size).toBe(sources.length);
  expect(new Set(entries.map((e) => e.resultId)).size).toBe(sources.length);
  expect(await store.getProject('owner', imported.projectId)).toMatchObject({
    projectId: imported.projectId,
    firstCanvasId: imported.canvasId,
    name,
    revision: '0',
  });
  const canvas = await store.getCanvas('owner', imported.canvasId);
  expect(canvas).toMatchObject({
    id: imported.canvasId,
    projectId: imported.projectId,
    title: '画布1',
    revision: '0',
  });
  expect(canvas.document).toEqual({
    schemaVersion: 1,
    records: entries.map((entry, i) => ({
      id: entry.nodeId,
      type: 'free-canvas-node',
      x: (i % 3) * 360,
      y: Math.floor(i / 3) * 260,
      props: { nodeType: entry.nodeType, label: sources[i]!.name, sequence: i },
    })),
    businessBindings: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  });
  const canvases = await store.listCanvases(
    'owner',
    new URLSearchParams({ projectId: imported.projectId }),
  );
  expect(canvases.items.map((c) => ({ id: c.id, title: c.title, revision: c.revision }))).toEqual([
    { id: imported.canvasId, title: '画布1', revision: '0' },
  ]);
  expect(canvases.nextCursor).toBeNull();
  const instances: string[] = [];
  for (const entry of entries) {
    const page = await store.listResults(
      'owner',
      imported.canvasId,
      entry.nodeId,
      new URLSearchParams(),
    );
    const result = {
      resultId: entry.resultId,
      nodeType: entry.nodeType,
      assetId: entry.assetId,
      batchId: entry.resultId,
      outputIndex: 0,
      createdOutputVersion: '1',
      createdAt: expect.any(String),
    };
    expect(page).toEqual({
      nodeInstanceId: expect.stringMatching(uuid),
      nodeType: entry.nodeType,
      outputVersion: '1',
      currentResultId: entry.resultId,
      currentResult: result,
      items: [result],
      nextCursor: null,
    });
    instances.push(page.nodeInstanceId);
  }
  expect(new Set(instances).size).toBe(sources.length);
  const holds = (
    await f.observer.query(
      `SELECT owner_id,asset_id,consumer_kind,resource_id,position_key FROM mio_library_references
     WHERE consumer_kind='canvas-result' AND resource_id=$1 ORDER BY position_key`,
      [imported.canvasId],
    )
  ).rows;
  expect(holds).toEqual(
    entries
      .map((entry) => ({
        owner_id: 'owner',
        asset_id: entry.assetId,
        consumer_kind: 'canvas-result',
        resource_id: imported.canvasId,
        position_key: entry.resultId,
      }))
      .sort((a, b) => a.position_key.localeCompare(b.position_key)),
  );
}

it('imports image, large video and audio without SHA, preserving source contexts and a complete graph at revision zero', async () => {
  const f = await fixture();
  const image = await readyAsset(f.observer);
  const video = await readyAsset(f.observer, 'video', 'owner', 20 * 1024 * 1024 + 1);
  const audio = await readyAsset(f.observer, 'audio', 'owner', 24 * 1024 * 1024);
  const history = await historySource(f.observer, image, '图片中文 🧪.png');
  const movie = await historySource(f.observer, video);
  const sound = await personalSource(f.observer, audio);
  const deep = await personalSource(f.observer, image, '最深目录图片.png');
  let parent = deep.folderId;
  for (let depth = 4; depth <= 10; depth++) {
    const id = randomUUID();
    await f.observer.query(
      `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,name_key,display_depth)
       VALUES($1,'owner',$2,$3,$3,$4)`,
      [id, parent, 'depth-' + depth, depth],
    );
    parent = id;
  }
  await f.observer.query('UPDATE mio_personal_items SET folder_id=$2 WHERE id=$1', [
    deep.libraryItemId,
    parent,
  ]);
  expect((await f.observer.query('SELECT asset_id FROM mio_library_asset_integrity')).rows).toEqual(
    [],
  );
  const before = await f.snapshot();
  const sources = [movie, history, sound, deep];
  const imported = await f.store.importProject('owner', {
    requestId: randomUUID(),
    sources: sources.map((s) => s.source),
  });
  await expectImported(f, f.store, imported, sources);
  const after = await f.snapshot();
  expect(after.sources).toEqual(before.sources);
  expect(after.projects).toHaveLength(1);
  expect(after.canvases).toHaveLength(1);
  expect(after.nodes).toHaveLength(4);
  expect(after.results).toHaveLength(4);
  expect(after.holds).toHaveLength(4);
  expect(after.receipts).toHaveLength(1);
  expect(f.downloadUrl).not.toHaveBeenCalled();
});

it('rejects an entire batch with a legacy history label of at least 8 MiB before allocating a project', async () => {
  const f = await fixture(),
    asset = await readyAsset(f.observer);
  const good = await historySource(f.observer, asset);
  // Seed legacy metadata directly; ordinary upload names retain their 255-byte limit.
  const legacy = await historySource(f.observer, asset, 'x'.repeat(CANVAS_SAVE_BODY_LIMIT));
  const before = await f.snapshot();
  await expect(
    f.store.importProject('owner', {
      requestId: randomUUID(),
      sources: [good.source, legacy.source],
    }),
  ).rejects.toMatchObject({ status: 413, code: 'BODY_TOO_LARGE' });
  expect(await f.snapshot()).toEqual(before);
  expect(before.projects).toEqual([]);
  expect(before.canvases).toEqual([]);
  expect(before.nodes).toEqual([]);
  expect(before.results).toEqual([]);
  expect(before.holds).toEqual([]);
  expect(before.receipts).toEqual([]);
  expect(f.downloadUrl).not.toHaveBeenCalled();
});

it('deduplicates exact logical sources in first occurrence order and independently holds aliases of one physical asset', async () => {
  const f = await fixture(),
    asset = await readyAsset(f.observer);
  const a = await historySource(f.observer, asset, '历史一.png');
  const b = await historySource(f.observer, asset, '历史二.png');
  const c = await personalSource(f.observer, asset, '个人一.png');
  const d = await personalSource(f.observer, asset, '根目录副本.png');
  await f.observer.query('UPDATE mio_personal_items SET folder_id=NULL WHERE id=$1', [
    d.libraryItemId,
  ]);
  const before = await f.snapshot();
  const imported = await f.store.importProject('owner', {
    requestId: randomUUID(),
    sources: [d.source, a.source, { ...d.source }, b.source, c.source, a.source],
  });
  await expectImported(f, f.store, imported, [d, a, b, c]);
  expect(new Set(imported.inputToNode.map((entry) => entry.assetId))).toEqual(new Set([asset.id]));
  expect((await f.snapshot()).sources).toEqual(before.sources);
  expect(f.downloadUrl).not.toHaveBeenCalled();
});

it('replays canonical UUIDs, normalized names and duplicate additions but rejects changed effective input', async () => {
  const f = await fixture(),
    asset = await readyAsset(f.observer);
  const a = await historySource(f.observer, asset),
    b = await personalSource(f.observer, asset);
  const extra = await historySource(f.observer, asset, '另一个历史位置.png');
  const input = {
    requestId: randomUUID(),
    projectName: '  Cafe\u0301  ',
    sources: [a.source, b.source],
  };
  const first = await f.store.importProject('owner', input);
  await expectImported(f, f.store, first, [a, b], 'Café');
  const before = await f.snapshot();
  expect(
    await f.store.importProject('owner', {
      sources: [
        { historyId: a.historyId.toUpperCase(), kind: 'generation_history' },
        { libraryItemId: b.libraryItemId.toUpperCase(), kind: 'personal_library' },
        a.source,
        b.source,
      ],
      projectName: 'Café',
      requestId: input.requestId.toUpperCase(),
    }),
  ).toEqual(first);
  for (const changed of [
    { ...input, projectName: 'changed' },
    { ...input, sources: [b.source, a.source] },
    { ...input, sources: [a.source] },
    { ...input, sources: [...input.sources, extra.source] },
  ]) {
    await expect(f.store.importProject('owner', changed)).rejects.toMatchObject({
      status: 409,
      code: 'REQUEST_CONFLICT',
    });
    expect(await f.snapshot()).toEqual(before);
  }
  const next = await f.store.importProject('owner', { ...input, requestId: randomUUID() });
  expect(next.projectId).not.toBe(first.projectId);
  expect(next.canvasId).not.toBe(first.canvasId);
  await expectImported(f, f.store, next, [a, b], 'Café');
  expect(
    next.inputToNode.every(
      (entry) =>
        !first.inputToNode.some(
          (old) => old.nodeId === entry.nodeId || old.resultId === entry.resultId,
        ),
    ),
  ).toBe(true);
  expect((await f.snapshot()).sources).toEqual(before.sources);
  expect(f.downloadUrl).not.toHaveBeenCalled();
});

it('allows repeated default project names under new request keys and replays the explicit default', async () => {
  const f = await fixture(),
    source = await historySource(f.observer, await readyAsset(f.observer));
  const input = { requestId: randomUUID(), sources: [source.source] };
  const first = await f.store.importProject('owner', input);
  expect(await f.store.importProject('owner', { ...input, projectName: '素材导入' })).toEqual(
    first,
  );
  const next = await f.store.importProject('owner', { ...input, requestId: randomUUID() });
  expect(next.projectId).not.toBe(first.projectId);
  const listed = await f.store.listProjects('owner', new URLSearchParams());
  expect(listed.items.map((project) => project.name)).toEqual(['素材导入', '素材导入']);
  expect((await f.snapshot()).receipts).toHaveLength(2);
});

it('serializes identical and changed request races across separate pools without orphan projects', async () => {
  const f = await fixture(),
    other = await f.start();
  const source = await historySource(f.observer, await readyAsset(f.observer));
  const input = { requestId: randomUUID(), sources: [source.source] };
  const replies = await Promise.all(
    Array.from({ length: 6 }, (_, i) => (i % 2 ? other : f.store).importProject('owner', input)),
  );
  for (const reply of replies) expect(reply).toEqual(replies[0]);
  const first = await f.snapshot();
  for (const rows of [
    first.projects,
    first.canvases,
    first.nodes,
    first.results,
    first.holds,
    first.receipts,
  ])
    expect(rows).toHaveLength(1);
  const requestId = randomUUID();
  const raced = await Promise.allSettled([
    f.store.importProject('owner', { ...input, requestId, projectName: 'one' }),
    other.importProject('owner', { ...input, requestId, projectName: 'two' }),
  ]);
  const success = raced.filter((result) => result.status === 'fulfilled');
  const failures = raced.filter((result) => result.status === 'rejected');
  expect(success).toHaveLength(1);
  expect(failures).toHaveLength(1);
  expect(failures[0]!.reason).toMatchObject({ status: 409, code: 'REQUEST_CONFLICT' });
  const after = await f.snapshot();
  for (const rows of [
    after.projects,
    after.canvases,
    after.nodes,
    after.results,
    after.holds,
    after.receipts,
  ])
    expect(rows).toHaveLength(2);
  const winner = raced[0]!.status === 'fulfilled' ? 'one' : 'two';
  const stable = await f.snapshot();
  expect(await other.importProject('owner', { ...input, requestId, projectName: winner })).toEqual(
    success[0]!.value,
  );
  expect(await f.snapshot()).toEqual(stable);
  expect(after.sources).toEqual(first.sources);
  expect(f.downloadUrl).not.toHaveBeenCalled();
});

it('rejects direct upload and client supplied authority before allocating any state', async () => {
  const f = await fixture(),
    asset = await readyAsset(f.observer);
  const source = await historySource(f.observer, asset);
  await f.observer.query('INSERT INTO mio_asset_direct_uploads(asset_id,owner_id) VALUES($1,$2)', [
    asset.id,
    asset.owner,
  ]);
  const input = { requestId: randomUUID(), sources: [source.source] };
  const before = await f.snapshot();
  for (const invalid of [
    { ...input, sources: [source.source, { kind: 'direct_upload', assetId: asset.id }] },
    { ...input, targetProjectId: randomUUID() },
    { ...input, sources: [{ ...source.source, assetId: asset.id }] },
  ]) {
    await expect(f.store.importProject('owner', invalid)).rejects.toMatchObject({
      status: 400,
      code: 'BODY_INVALID',
    });
    expect(await f.snapshot()).toEqual(before);
  }
});

const unavailableCases = [
  'missing-history',
  'foreign-history',
  'hidden-history',
  'output-mismatch',
  'history-type-mismatch',
  'personal-missing',
  'personal-foreign',
  'personal-hidden',
  'personal-missing-hold',
  'personal-wrong-hold-asset',
  'personal-wrong-hold-position',
  'personal-wrong-hold-owner',
  'personal-hidden-ancestor',
  'personal-invalid-depth',
  'personal-cycle',
  'personal-missing-ancestor',
  'personal-foreign-ancestor',
  'foreign-asset',
  'pending',
  'finalizing',
  'expired',
  'rawless',
  'unsupported',
] as const;

it.each(unavailableCases)(
  'rejects the whole batch for %s without project, graph, result, hold or receipt writes',
  async (fault) => {
    const f = await fixture(),
      goodAsset = await readyAsset(f.observer),
      badAsset = await readyAsset(f.observer);
    const good = await historySource(f.observer, goodAsset),
      tail = await historySource(f.observer, goodAsset, '末尾有效位置');
    const history = await historySource(f.observer, badAsset),
      personal = await personalSource(f.observer, badAsset);
    let source: DownloadSource = fault.startsWith('personal-') ? personal.source : history.source;
    switch (fault) {
      case 'missing-history':
        source = { kind: 'generation_history', historyId: randomUUID() };
        break;
      case 'foreign-history':
        source = (await historySource(f.observer, await readyAsset(f.observer, 'image', 'other')))
          .source;
        break;
      case 'hidden-history':
        await f.observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [
          history.historyId,
        ]);
        break;
      case 'output-mismatch':
        await f.observer.query('UPDATE mio_library_outputs SET asset_id=$2 WHERE id=$1', [
          history.outputId,
          goodAsset.id,
        ]);
        break;
      case 'history-type-mismatch':
        await f.observer.query("UPDATE mio_library_history SET media_type='video' WHERE id=$1", [
          history.historyId,
        ]);
        break;
      case 'personal-missing':
        source = { kind: 'personal_library', libraryItemId: randomUUID() };
        break;
      case 'personal-foreign':
        source = (await personalSource(f.observer, await readyAsset(f.observer, 'image', 'other')))
          .source;
        break;
      case 'personal-hidden':
        await f.observer.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=$1', [
          personal.libraryItemId,
        ]);
        break;
      case 'personal-missing-hold':
        await f.observer.query('DELETE FROM mio_library_references WHERE resource_id=$1', [
          personal.libraryItemId,
        ]);
        break;
      case 'personal-wrong-hold-asset':
        await f.observer.query(
          'UPDATE mio_library_references SET asset_id=$2 WHERE resource_id=$1',
          [personal.libraryItemId, goodAsset.id],
        );
        break;
      case 'personal-wrong-hold-position':
        await f.observer.query(
          "UPDATE mio_library_references SET position_key='other' WHERE resource_id=$1",
          [personal.libraryItemId],
        );
        break;
      case 'personal-wrong-hold-owner':
        await f.observer.query(
          "UPDATE mio_library_references SET owner_id='other' WHERE resource_id=$1",
          [personal.libraryItemId],
        );
        break;
      case 'personal-hidden-ancestor':
        await f.observer.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
          personal.parentId,
        ]);
        break;
      case 'personal-invalid-depth':
        await f.observer.query('UPDATE mio_personal_folders SET display_depth=4 WHERE id=$1', [
          personal.folderId,
        ]);
        break;
      case 'personal-cycle':
        await f.observer.query('UPDATE mio_personal_folders SET parent_id=$2 WHERE id=$1', [
          personal.parentId,
          personal.folderId,
        ]);
        break;
      case 'personal-missing-ancestor':
      case 'personal-foreign-ancestor': {
        // Corrupt legacy ancestry must fail closed even if its old FK was absent.
        await f.observer.query(
          'ALTER TABLE mio_personal_folders DROP CONSTRAINT mio_personal_folders_parent_id_owner_id_fkey',
        );
        const parentId = randomUUID();
        if (fault === 'personal-foreign-ancestor')
          await f.observer.query(
            `INSERT INTO mio_personal_folders(id,owner_id,name,name_key,display_depth)
         VALUES($1,'other','foreign','foreign',2)`,
            [parentId],
          );
        await f.observer.query('UPDATE mio_personal_folders SET parent_id=$2 WHERE id=$1', [
          personal.folderId,
          parentId,
        ]);
        break;
      }
      case 'foreign-asset':
        await f.observer.query("UPDATE mio_assets SET owner_id='other' WHERE id=$1", [badAsset.id]);
        break;
      case 'pending':
      case 'finalizing':
      case 'expired':
        await f.observer.query('UPDATE mio_assets SET state=$2 WHERE id=$1', [badAsset.id, fault]);
        break;
      case 'rawless':
        await f.observer.query('UPDATE mio_assets SET raw_key=NULL WHERE id=$1', [badAsset.id]);
        break;
      case 'unsupported':
        await f.observer.query("UPDATE mio_assets SET content_type='application/pdf' WHERE id=$1", [
          badAsset.id,
        ]);
        await f.observer.query(
          "UPDATE mio_library_history SET media_type='application' WHERE id=$1",
          [history.historyId],
        );
        break;
    }
    const before = await f.snapshot();
    await expect(
      f.store.importProject('owner', {
        requestId: randomUUID(),
        sources: [good.source, source, tail.source],
      }),
    ).rejects.toMatchObject({ status: 409, code: 'IMPORT_SOURCE_UNAVAILABLE' });
    expect(await f.snapshot()).toEqual(before);
    expect(f.downloadUrl).not.toHaveBeenCalled();
  },
);

it.each(['result', 'hold', 'receipt'] as const)(
  'rolls back all import writes after a late %s trigger failure and permits the same key to retry',
  async (stage) => {
    const f = await fixture();
    const first = await historySource(f.observer, await readyAsset(f.observer));
    const second = await historySource(f.observer, await readyAsset(f.observer));
    const input = { requestId: randomUUID(), sources: [first.source, second.source] };
    const before = await f.snapshot();
    const table = {
      result: 'mio_canvas_results',
      hold: 'mio_library_references',
      receipt: 'mio_canvas_requests',
    }[stage];
    const condition =
      stage === 'receipt'
        ? "NEW.operation='canvas-project-import'"
        : `NEW.asset_id='${second.asset.id}'::uuid` +
          (stage === 'hold' ? " AND NEW.consumer_kind='canvas-result'" : '');
    const results = stage === 'result' ? 1 : 2,
      holds = stage === 'receipt' ? 2 : 1;
    await f.observer
      .query(`CREATE FUNCTION fail_import_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF (SELECT count(*) FROM mio_canvas_projects)<>1 OR (SELECT count(*) FROM mio_canvases)<>1
        OR (SELECT count(*) FROM mio_canvas_nodes)<>2 OR (SELECT count(*) FROM mio_canvas_results)<>${results}
        OR (SELECT count(*) FROM mio_library_references WHERE consumer_kind='canvas-result')<>${holds}
      THEN RAISE EXCEPTION 'import fault did not reach the late write'; END IF;
      RAISE EXCEPTION 'isolated-import-${stage}-failure';
    END $$;
    CREATE TRIGGER fail_import_write BEFORE INSERT ON ${table}
      FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION fail_import_write()`);
    await expect(f.store.importProject('owner', input)).rejects.toThrow(
      `isolated-import-${stage}-failure`,
    );
    expect(await f.snapshot()).toEqual(before);
    await f.observer.query(`DROP TRIGGER fail_import_write ON ${table}`);
    await expectImported(f, f.store, await f.store.importProject('owner', input), [first, second]);
    expect((await f.snapshot()).sources).toEqual(before.sources);
    expect((await f.snapshot()).receipts).toHaveLength(1);
    expect(f.downloadUrl).not.toHaveBeenCalled();
  },
);

it('replays the one committed import after the real COMMIT succeeds and its acknowledgement is lost', async () => {
  const f = await fixture(),
    source = await historySource(f.observer, await readyAsset(f.observer));
  const input = { requestId: randomUUID(), sources: [source.source] };
  const query = Client.prototype.query;
  let armed = true,
    committed = false;
  const intercept = function (this: Client, ...args: unknown[]): unknown {
    const reply: unknown = Reflect.apply(query, this, args);
    if (args[0] === 'COMMIT' && armed) {
      armed = false;
      // This bridge reflects the actual promise call, not pg's callback/submittable overloads.
      return (reply as Promise<unknown>).then(() => {
        committed = true;
        throw new Error('isolated import acknowledgement loss');
      });
    }
    return reply;
  };
  const spy = vi
    .spyOn(Client.prototype, 'query')
    .mockImplementation(intercept as unknown as Client['query']);
  try {
    await expect(f.store.importProject('owner', input)).rejects.toThrow(
      'isolated import acknowledgement loss',
    );
  } finally {
    spy.mockRestore();
  }
  expect(committed).toBe(true);
  const beforeReplay = await f.snapshot();
  for (const rows of [
    beforeReplay.projects,
    beforeReplay.canvases,
    beforeReplay.nodes,
    beforeReplay.results,
    beforeReplay.holds,
    beforeReplay.receipts,
  ])
    expect(rows).toHaveLength(1);
  const receipt = (
    await f.observer.query<{ response_body: string }>(
      "SELECT response_body FROM mio_canvas_requests WHERE owner_id='owner' AND operation='canvas-project-import' AND request_id=$1",
      [input.requestId],
    )
  ).rows[0]!;
  await f.stop(f.store);
  const restarted = await f.start();
  const replay = await restarted.importProject('owner', input);
  expect(replay).toEqual(JSON.parse(receipt.response_body));
  await expectImported(f, restarted, replay, [source]);
  expect(await f.snapshot()).toEqual(beforeReplay);
  expect(f.downloadUrl).not.toHaveBeenCalled();
});

it.each([
  'history-hidden',
  'personal-ancestor-hidden',
  'history-retargeted',
  'history-renamed',
] as const)(
  'revalidates %s after the preliminary snapshot waits for the actual asset lock',
  async (change) => {
    const f = await fixture(),
      asset = await readyAsset(f.observer);
    const history = await historySource(f.observer, asset),
      personal = await personalSource(f.observer, asset);
    const replacement = await readyAsset(f.observer);
    const selected = change === 'personal-ancestor-hidden' ? personal : history;
    const input = { requestId: randomUUID(), sources: [selected.source] };
    const lock = await f.observer.connect();
    let pending: Promise<PromiseSettledResult<Imported>[]> | undefined;
    try {
      await lock.query('BEGIN');
      const blocker = (await lock.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
        .pid;
      await lock.query('SELECT id FROM mio_assets WHERE id=$1 FOR UPDATE', [asset.id]);
      pending = Promise.allSettled([f.store.importProject('owner', input)]);
      await vi.waitFor(
        async () => {
          const waiting = await f.observer.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name=$1
           AND wait_event_type='Lock' AND $2::int=ANY(pg_blocking_pids(pid))
           AND query LIKE '%FROM mio_assets%'`,
            [f.database.applicationName, blocker],
          );
          expect(waiting.rows[0]!.n).toBe(1);
        },
        { timeout: 2000, interval: 20 },
      );
      if (change === 'history-hidden')
        await f.observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [
          history.historyId,
        ]);
      if (change === 'personal-ancestor-hidden')
        await f.observer.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
          personal.parentId,
        ]);
      if (change === 'history-retargeted') {
        await f.observer.query('UPDATE mio_library_outputs SET asset_id=$2 WHERE id=$1', [
          history.outputId,
          replacement.id,
        ]);
        await f.observer.query('UPDATE mio_library_history SET asset_id=$2 WHERE id=$1', [
          history.historyId,
          replacement.id,
        ]);
      }
      if (change === 'history-renamed')
        await f.observer.query(
          "UPDATE mio_library_history SET display_name='最终名称.png' WHERE id=$1",
          [history.historyId],
        );
      const beforeRelease = await f.snapshot();
      await lock.query('COMMIT');
      const outcome = (await pending)[0]!;
      if (change === 'history-renamed') {
        expect(outcome.status).toBe('fulfilled');
        if (outcome.status !== 'fulfilled') throw outcome.reason;
        await expectImported(f, f.store, outcome.value, [{ ...history, name: '最终名称.png' }]);
        expect((await f.snapshot()).sources).toEqual(beforeRelease.sources);
      } else {
        expect(outcome).toMatchObject({
          status: 'rejected',
          reason: { status: 409, code: 'IMPORT_SOURCE_UNAVAILABLE' },
        });
        expect(await f.snapshot()).toEqual(beforeRelease);
      }
      expect(f.downloadUrl).not.toHaveBeenCalled();
    } finally {
      try {
        await lock.query('ROLLBACK');
      } finally {
        lock.release();
      }
      if (pending) await pending;
    }
  },
);

it('snapshots source objects and project name before waiting on a request lock', async () => {
  const f = await fixture(),
    history = await historySource(f.observer, await readyAsset(f.observer));
  const input = {
    requestId: randomUUID(),
    projectName: '原始名称',
    sources: [{ ...history.source }],
  };
  const original = structuredClone(input),
    lock = await f.observer.connect();
  let pending: Promise<PromiseSettledResult<Imported>[]> | undefined;
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      JSON.stringify(['canvas-request', 'owner', 'canvas-project-import', input.requestId]),
    ]);
    pending = Promise.allSettled([f.store.importProject('owner', input)]);
    input.projectName = '迟到名称';
    input.sources[0]!.historyId = randomUUID();
    input.sources.push({ kind: 'generation_history', historyId: randomUUID() });
    await lock.query('COMMIT');
    const outcome = (await pending)[0]!;
    expect(outcome.status).toBe('fulfilled');
    if (outcome.status !== 'fulfilled') throw outcome.reason;
    await expectImported(f, f.store, outcome.value, [history], original.projectName);
    expect(await f.store.importProject('owner', original)).toEqual(outcome.value);
  } finally {
    try {
      await lock.query('ROLLBACK');
    } finally {
      lock.release();
    }
    if (pending) await pending;
  }
});

it('reopens held originals after restart and source hiding, denies unbound assets and foreign owners, and replays before source checks', async () => {
  const f = await fixture();
  const history = await historySource(f.observer, await readyAsset(f.observer));
  const personal = await personalSource(f.observer, await readyAsset(f.observer, 'video'));
  const unbound = await historySource(f.observer, await readyAsset(f.observer));
  const input = { requestId: randomUUID(), sources: [history.source, personal.source] };
  const imported = await f.store.importProject('owner', input);
  const originalCanvas = await f.store.getCanvas('owner', imported.canvasId);
  const originalPages = await Promise.all(
    imported.inputToNode.map((entry) =>
      f.store.listResults('owner', imported.canvasId, entry.nodeId, new URLSearchParams()),
    ),
  );
  await f.observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [
    history.historyId,
  ]);
  await f.observer.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
    personal.parentId,
  ]);
  await f.stop(f.store);
  const restarted = await f.start(),
    before = await f.snapshot();
  expect(await restarted.importProject('owner', input)).toEqual(imported);
  expect(await restarted.getCanvas('owner', imported.canvasId)).toEqual(originalCanvas);
  expect(
    await Promise.all(
      imported.inputToNode.map((entry) =>
        restarted.listResults('owner', imported.canvasId, entry.nodeId, new URLSearchParams()),
      ),
    ),
  ).toEqual(originalPages);
  await expect(
    restarted.importProject('owner', { ...input, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409, code: 'IMPORT_SOURCE_UNAVAILABLE' });
  expect(f.downloadUrl).not.toHaveBeenCalled();
  const missing = randomUUID();
  expect(
    await restarted.resolveCanvasAssets('owner', imported.canvasId, {
      assetIds: [personal.asset.id, unbound.asset.id, history.asset.id, missing],
    }),
  ).toEqual({
    items: [personal.asset, null, history.asset, null].map((asset, i) =>
      asset
        ? {
            assetId: asset.id,
            available: true,
            filename: asset.filename,
            contentType: asset.contentType,
            size: asset.size,
            downloadUrl: 'https://signed.invalid/' + encodeURIComponent(asset.rawKey),
          }
        : { assetId: i === 1 ? unbound.asset.id : missing, available: false },
    ),
  });
  expect(f.downloadUrl.mock.calls).toEqual([[personal.asset.rawKey], [history.asset.rawKey]]);
  f.downloadUrl.mockClear();
  await expect(restarted.getProject('other', imported.projectId)).rejects.toMatchObject({
    status: 404,
    code: 'PROJECT_NOT_FOUND',
  });
  await expect(restarted.getCanvas('other', imported.canvasId)).rejects.toMatchObject({
    status: 404,
    code: 'CANVAS_NOT_FOUND',
  });
  await expect(
    restarted.listResults(
      'other',
      imported.canvasId,
      imported.inputToNode[0]!.nodeId,
      new URLSearchParams(),
    ),
  ).rejects.toMatchObject({ status: 404, code: 'NODE_NOT_FOUND' });
  await expect(
    restarted.resolveCanvasAssets('other', imported.canvasId, { assetIds: [history.asset.id] }),
  ).rejects.toMatchObject({ status: 404, code: 'CANVAS_NOT_FOUND' });
  await expect(restarted.importProject('other', input)).rejects.toMatchObject({
    status: 409,
    code: 'IMPORT_SOURCE_UNAVAILABLE',
  });
  const unsigned = await f.start(null);
  expect(
    await unsigned.resolveCanvasAssets('owner', imported.canvasId, {
      assetIds: [history.asset.id],
    }),
  ).toEqual({ items: [{ assetId: history.asset.id, available: false }] });
  expect(await f.snapshot()).toEqual(before);
  expect(f.downloadUrl).not.toHaveBeenCalled();
});

it('imports all100 independent history positions on one >20MiB asset without merging nodes or holds', async () => {
  const f = await fixture(),
    asset = await readyAsset(f.observer, 'video', 'owner', 23597725);
  const sources: DownloadSource[] = [];
  for (let i = 0; i < 100; i++)
    sources.push((await historySource(f.observer, asset, '第' + i + '份.mp4')).source);
  const before = await f.snapshot();
  const imported = await f.store.importProject('owner', { requestId: randomUUID(), sources });
  expect(imported.inputToNode).toHaveLength(100);
  expect(new Set(imported.inputToNode.map((n) => n.nodeId)).size).toBe(100);
  expect(new Set(imported.inputToNode.map((n) => n.resultId)).size).toBe(100);
  expect(new Set(imported.inputToNode.map((n) => n.assetId))).toEqual(new Set([asset.id]));
  expect(imported.inputToNode.every((n) => n.nodeType === 'video' && n.outputVersion === '1')).toBe(
    true,
  );
  const after = await f.snapshot();
  expect(after.sources).toEqual(before.sources);
  expect(after.projects).toHaveLength(1);
  expect(after.canvases).toHaveLength(1);
  expect(after.nodes).toHaveLength(100);
  expect(after.results).toHaveLength(100);
  expect(after.holds).toHaveLength(100);
  expect(after.receipts).toHaveLength(1);
  const canvas = await f.store.getCanvas('owner', imported.canvasId);
  const document = canvas.document as { records: { id: string; x: number; y: number }[] };
  expect(document.records.at(-1)).toMatchObject({ x: 0, y: 8580 });
  expect(f.downloadUrl).not.toHaveBeenCalled();
});
