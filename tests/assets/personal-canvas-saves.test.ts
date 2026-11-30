import { createHash, randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { PersonalFolders } from '../../src/asset-library/personal-folders.ts';
import { canvasSchemaSQL } from '../../src/canvas/schema.ts';
import { createCanvasProjects } from '../../src/canvas/store.ts';
import type { ResultSource } from '../../src/canvas/result-input.ts';
import { authDatabase } from '../support/auth-database.ts';

type CanvasStore = Awaited<ReturnType<typeof createCanvasProjects>>;
type Media = 'image' | 'video' | 'audio';
type Snapshot = { sources: unknown; items: unknown[]; holds: unknown[]; receipts: unknown[] };
const secret = 'isolated-personal-canvas-save-secret';
const business = (canvasId: string, resultId: string) => ({
  kind: 'business_reference' as const,
  module: 'canvas' as const,
  canvasId,
  resultId,
});
const upload = (canvasId: string, assetId: string) => ({
  kind: 'project_upload' as const,
  module: 'canvas' as const,
  canvasId,
  assetId,
});
function graph(nodes: [string, Media | 'text'][] = [['media', 'image']]) {
  return {
    schemaVersion: 1,
    records: nodes.map(([id, nodeType], i) => ({
      id,
      type: 'free-canvas-node',
      x: i * 100,
      y: 0,
      props: { nodeType },
    })),
    businessBindings: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

async function fixture(withCanvas = true) {
  // authDatabase accepts only the regression DB and isolates every test in its own schema.
  const database = await authDatabase();
  const observer = new Pool({ connectionString: database.observerURL, statement_timeout: 5000 });
  const personalPools = new Set<Pool>();
  const canvasStores = new Set<CanvasStore>();
  const downloadUrl = vi.fn((): string => {
    throw new Error('personal save must not sign or read media');
  });
  onTestFinished(async () => {
    try {
      await Promise.all([...canvasStores].map((store) => store.close()));
    } finally {
      try {
        await Promise.all([...personalPools].map((pool) => pool.end()));
      } finally {
        try {
          await observer.end();
        } finally {
          await database.close();
        }
      }
    }
  });
  for (const sql of [assetSchemaSQL, assetLibrarySchemaSQL, personalLibrarySchemaSQL])
    await observer.query(sql);
  if (withCanvas) await observer.query(canvasSchemaSQL);
  function startPersonal() {
    const pool = new Pool({ connectionString: database.url, statement_timeout: 5000 });
    personalPools.add(pool);
    return { pool, folders: new PersonalFolders(pool, secret) };
  }
  async function stopPersonal(pool: Pool) {
    await pool.end();
    personalPools.delete(pool);
  }
  async function startCanvas() {
    const store = await createCanvasProjects(database.url, secret, { downloadUrl });
    canvasStores.add(store);
    return store;
  }
  async function stopCanvas(store: CanvasStore) {
    await store.close();
    canvasStores.delete(store);
  }
  const snapshot = async () =>
    (
      await observer.query<Snapshot>(`SELECT jsonb_build_object(
    'assets',(SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM mio_assets a),
    'origins',(SELECT jsonb_agg(to_jsonb(d) ORDER BY asset_id) FROM mio_asset_direct_uploads d),
    'policies',(SELECT jsonb_agg(to_jsonb(p) ORDER BY asset_id) FROM mio_asset_upload_policies p),
    'integrity',(SELECT jsonb_agg(to_jsonb(i) ORDER BY asset_id) FROM mio_library_asset_integrity i),
    'outputs',(SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM mio_library_outputs o),
    'history',(SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM mio_library_history h),
    'projects',(SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM mio_canvas_projects p),
    'canvases',(SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM mio_canvases c),
    'nodes',(SELECT jsonb_agg(to_jsonb(n) ORDER BY canvas_id,node_id) FROM mio_canvas_nodes n),
    'results',(SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM mio_canvas_results r),
    'canvasRequests',(SELECT jsonb_agg(to_jsonb(q) ORDER BY owner_id,operation,request_id) FROM mio_canvas_requests q),
    'folders',(SELECT jsonb_agg(to_jsonb(f) ORDER BY id) FROM mio_personal_folders f),
    'sourceHolds',(SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM mio_library_references h
      WHERE consumer_kind<>'personal-library-item')) AS sources,
    coalesce((SELECT jsonb_agg(to_jsonb(i) ORDER BY id) FROM mio_personal_items i),'[]') AS items,
    coalesce((SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM mio_library_references h
      WHERE consumer_kind='personal-library-item'),'[]') AS holds,
    coalesce((SELECT jsonb_agg(to_jsonb(q) ORDER BY owner_id,request_id) FROM mio_personal_save_requests q),'[]') AS receipts`)
    ).rows[0]!;
  const personal = startPersonal();
  return {
    database,
    observer,
    ...personal,
    startPersonal,
    stopPersonal,
    startCanvas,
    stopCanvas,
    downloadUrl,
    snapshot,
    sourceAssetStore: new AssetStore(observer),
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function readyAsset(
  f: Fixture,
  media: Media = 'image',
  direct = false,
  owner = 'owner',
  size = 12345,
) {
  const id = randomUUID();
  const filename = 'İ 原件.' + { image: 'png', video: 'mp4', audio: 'mp3' }[media];
  const contentType = { image: 'image/png', video: 'video/mp4', audio: 'audio/mpeg' }[media];
  const rawKey = 'isolated/raw/' + id;
  if (direct) {
    // Exercise the atomic asset + server provenance writer, then finalize metadata only in this schema.
    await f.sourceAssetStore.create(id, owner, filename, contentType, size);
    expect(
      (
        await f.observer.query('SELECT owner_id FROM mio_asset_direct_uploads WHERE asset_id=$1', [
          id,
        ])
      ).rows,
    ).toEqual([{ owner_id: owner }]);
    await f.observer.query("UPDATE mio_assets SET state='ready',raw_key=$2 WHERE id=$1", [
      id,
      rawKey,
    ]);
  } else {
    await f.observer.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,'ready',now())`,
      [id, owner, filename, contentType, size, 'isolated/staging/' + id, rawKey],
    );
  }
  return { id, owner, media, filename, contentType, size, rawKey };
}
type Asset = Awaited<ReturnType<typeof readyAsset>>;
async function history(f: Fixture, asset: Asset) {
  const historyId = randomUUID(),
    outputId = randomUUID(),
    name = '生成 ' + asset.filename;
  await f.observer.query(
    `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id)
    VALUES($1,$2,'personal-canvas-fixture',$3,0,$4)`,
    [outputId, asset.owner, randomUUID(), asset.id],
  );
  await f.observer.query(
    `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,source_snapshot)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`,
    [
      historyId,
      asset.owner,
      outputId,
      asset.id,
      name,
      asset.media,
      JSON.stringify({ prompt: '来源上下文保留', assetId: asset.id, seed: 37 }),
    ],
  );
  return { historyId, outputId, name, source: { kind: 'generation_history' as const, historyId } };
}
async function canvasContext(
  _f: Fixture,
  store: CanvasStore,
  nodes: [string, Media | 'text'][] = [['media', 'image']],
  owner = 'owner',
) {
  const project = await store.createProject(owner, { requestId: randomUUID(), name: '保存来源' });
  const canvasId = project.firstCanvasId;
  await store.saveCanvas(owner, canvasId, {
    requestId: randomUUID(),
    baseRevision: '0',
    document: graph(nodes),
  });
  return { canvasId, projectId: project.projectId };
}
async function publish(
  store: CanvasStore,
  canvasId: string,
  asset: Asset,
  source: ResultSource,
  node = 'media',
  version = '0',
  select = true,
) {
  return store.createResult(asset.owner, canvasId, node, {
    requestId: randomUUID(),
    expectedOutputVersion: version,
    assetId: asset.id,
    source,
    select,
  });
}
async function importedSource(f: Fixture, store: CanvasStore, asset: Asset) {
  const h = await history(f, asset);
  const imported = await store.importProject(asset.owner, {
    requestId: randomUUID(),
    sources: [h.source],
  });
  const entry = imported.inputToNode[0]!;
  return { ...h, ...imported, entry, source: business(imported.canvasId, entry.resultId) };
}
async function unavailable(f: Fixture, source: unknown, prefix: unknown[] = []) {
  const before = await f.snapshot();
  await expect(
    f.folders.saveSources('owner', { requestId: randomUUID(), sources: [...prefix, source] }),
  ).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
  expect(await f.snapshot()).toEqual(before);
}

// Intercept only pg's promise path while still executing the real query. Gates always release in finally.
function queryGate(match: (sql: string) => boolean, phase: 'before' | 'after' = 'after') {
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const original = Client.prototype.query;
  let used = false;
  const intercept = function (this: Client, ...args: unknown[]): unknown {
    const first = args[0];
    const sql =
      typeof first === 'string'
        ? first
        : first && typeof first === 'object' && 'text' in first
          ? String(first.text)
          : '';
    if (used || !match(sql)) return Reflect.apply(original, this, args);
    used = true;
    if (phase === 'before') {
      entered.resolve();
      return resume.promise.then(() => Reflect.apply(original, this, args));
    }
    const reply: unknown = Reflect.apply(original, this, args);
    return (reply as Promise<unknown>).then(async (value) => {
      entered.resolve();
      await resume.promise;
      return value;
    });
  };
  const spy = vi
    .spyOn(Client.prototype, 'query')
    .mockImplementation(intercept as unknown as Client['query']);
  return {
    entered: entered.promise,
    release: () => resume.resolve(),
    restore: () => spy.mockRestore(),
  };
}
async function enteredGate(gate: ReturnType<typeof queryGate>, outcome: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      gate.entered,
      outcome.then(() => {
        throw new Error('operation finished before reaching the query gate');
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('query gate was not reached')), 2500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
it('copies ready image, video, audio and retained results independently without history or media writes', async () => {
  const f = await fixture(),
    store = await f.startCanvas();
  const image = await readyAsset(f),
    video = await readyAsset(f, 'video', false, 'owner', 23597725),
    audio = await readyAsset(f, 'audio');
  const contexts = await Promise.all(
    [image, video, audio].map((asset) => importedSource(f, store, asset)),
  );
  const retained = contexts[0]!;
  const second = await publish(
    store,
    retained.canvasId,
    image,
    { kind: 'generation_history', historyId: retained.historyId },
    retained.entry.nodeId,
    '1',
  );
  expect(second.currentResultId).not.toBe(retained.entry.resultId);
  const folder = await f.folders.create('owner', randomUUID(), null, '副本');
  const before = await f.snapshot();
  const sources = contexts.map((context) => context.source);
  const input = { requestId: randomUUID(), folderId: folder.folderId, sources };
  const saved = await f.folders.saveSources('owner', input);
  expect(saved.items).toHaveLength(3);
  for (const [i, asset] of [image, video, audio].entries()) {
    expect(saved.items[i]).toMatchObject({
      kind: 'file',
      folderId: folder.folderId,
      assetId: asset.id,
      name: asset.filename,
      contentType: asset.contentType,
      size: asset.size,
      revision: '0',
    });
  }
  expect(new Set(saved.items.map((item) => item.libraryItemId)).size).toBe(3);
  const after = await f.snapshot();
  expect(after.sources).toEqual(before.sources);
  expect(after.items).toHaveLength(3);
  expect(after.holds).toHaveLength(3);
  expect(after.receipts).toHaveLength(1);
  for (let i = 0; i < saved.items.length; i++) {
    const item = saved.items[i]!;
    expect(after.items).toContainEqual(
      expect.objectContaining({
        id: item.libraryItemId,
        source_kind: 'canvas_result',
        source_id: contexts[i]!.entry.resultId,
      }),
    );
    expect(after.holds).toContainEqual(
      expect.objectContaining({
        owner_id: 'owner',
        asset_id: item.assetId,
        consumer_kind: 'personal-library-item',
        resource_id: item.libraryItemId,
        position_key: 'source',
      }),
    );
  }
  expect((await f.observer.query('SELECT * FROM mio_library_asset_integrity')).rows).toEqual([]);
  const again = await f.folders.saveSources('owner', { ...input, requestId: randomUUID() });
  expect(again.items[0]!.libraryItemId).not.toBe(saved.items[0]!.libraryItemId);
  await f.folders.renameItem('owner', saved.items[0]!.libraryItemId, '0', '独立.png');
  expect((await f.folders.listNodes('owner', folder.folderId, 100)).items).toContainEqual(
    expect.objectContaining({
      libraryItemId: again.items[0]!.libraryItemId,
      name: image.filename,
      revision: '0',
    }),
  );
  expect(
    (await f.folders.search('owner', 'İ 原件', 100)).items.map((item) => item.libraryItemId),
  ).toContain(again.items[0]!.libraryItemId);
  expect(await f.folders.saveSources('owner', input)).toEqual(saved);
  expect((await f.snapshot()).sources).toEqual(before.sources);
  expect(f.downloadUrl).not.toHaveBeenCalled();
});

it.each([
  'missing-result',
  'wrong-canvas',
  'foreign-result',
  'text-result',
  'deleted-node',
  'old-incarnation',
  'missing-hold',
  'hold-owner',
  'hold-asset',
  'hold-resource',
  'hold-position',
  'hold-kind',
  'result-type',
  'node-type',
  'asset-type',
  'asset-owner',
  'unready',
  'missing-raw',
] as const)('rejects %s canvas authority and rolls back the entire mixed batch', async (kind) => {
  const f = await fixture(),
    store = await f.startCanvas(),
    asset = await readyAsset(f);
  const context = await importedSource(f, store, asset),
    good = await history(f, await readyAsset(f));
  let selected = context.source;
  switch (kind) {
    case 'missing-result':
      selected = business(context.canvasId, randomUUID());
      break;
    case 'wrong-canvas':
      selected = business((await canvasContext(f, store)).canvasId, context.entry.resultId);
      break;
    case 'foreign-result': {
      const other = await importedSource(f, store, await readyAsset(f, 'image', false, 'other'));
      selected = other.source;
      break;
    }
    case 'text-result': {
      const text = await canvasContext(f, store, [['text', 'text']]);
      const result = await store.createResult('owner', text.canvasId, 'text', {
        requestId: randomUUID(),
        expectedOutputVersion: '0',
        text: '正文',
        select: true,
      });
      selected = business(text.canvasId, result.result.resultId);
      break;
    }
    case 'deleted-node':
    case 'old-incarnation': {
      await store.saveCanvas('owner', context.canvasId, {
        requestId: randomUUID(),
        baseRevision: '0',
        document: graph([]),
      });
      if (kind === 'old-incarnation') {
        await store.saveCanvas('owner', context.canvasId, {
          requestId: randomUUID(),
          baseRevision: '1',
          document: graph([[context.entry.nodeId, 'image']]),
        });
        // Even a newly forged exact hold must not revive the result from the previous node instance.
        await f.observer.query(
          `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
          VALUES($1,'owner',$2,'canvas-result',$3,$4)`,
          [randomUUID(), asset.id, context.canvasId, context.entry.resultId],
        );
      }
      break;
    }
    case 'missing-hold':
      await f.observer.query(
        "DELETE FROM mio_library_references WHERE consumer_kind='canvas-result' AND position_key=$1",
        [context.entry.resultId],
      );
      break;
    case 'hold-owner':
      await f.observer.query(
        "UPDATE mio_library_references SET owner_id='other' WHERE position_key=$1",
        [context.entry.resultId],
      );
      break;
    case 'hold-asset':
      await f.observer.query(
        'UPDATE mio_library_references SET asset_id=$2 WHERE position_key=$1',
        [context.entry.resultId, (await readyAsset(f)).id],
      );
      break;
    case 'hold-resource':
      await f.observer.query(
        'UPDATE mio_library_references SET resource_id=$2 WHERE position_key=$1',
        [context.entry.resultId, randomUUID()],
      );
      break;
    case 'hold-position':
      await f.observer.query(
        'UPDATE mio_library_references SET position_key=$2 WHERE position_key=$1',
        [context.entry.resultId, randomUUID()],
      );
      break;
    case 'hold-kind':
      await f.observer.query(
        "UPDATE mio_library_references SET consumer_kind='generation-output' WHERE position_key=$1",
        [context.entry.resultId],
      );
      break;
    case 'result-type':
      await f.observer.query("UPDATE mio_canvas_results SET node_type='video' WHERE id=$1", [
        context.entry.resultId,
      ]);
      break;
    case 'node-type':
      await f.observer.query("UPDATE mio_canvas_nodes SET node_type='video' WHERE canvas_id=$1", [
        context.canvasId,
      ]);
      break;
    case 'asset-type':
      await f.observer.query("UPDATE mio_assets SET content_type='video/mp4' WHERE id=$1", [
        asset.id,
      ]);
      break;
    case 'asset-owner':
      await f.observer.query("UPDATE mio_assets SET owner_id='other' WHERE id=$1", [asset.id]);
      break;
    case 'unready':
      await f.observer.query("UPDATE mio_assets SET state='pending' WHERE id=$1", [asset.id]);
      break;
    case 'missing-raw':
      await f.observer.query('UPDATE mio_assets SET raw_key=NULL WHERE id=$1', [asset.id]);
      break;
  }
  await unavailable(f, selected, [good.source]);
});

it('does not treat an owned asset, direct provenance, or a forged hold alone as a canvas source', async () => {
  const f = await fixture(),
    store = await f.startCanvas(),
    context = await canvasContext(f, store);
  const bare = await readyAsset(f),
    direct = await readyAsset(f, 'image', true),
    resultId = randomUUID();
  for (const asset of [bare, direct]) {
    await f.observer.query(
      `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
      VALUES($1,'owner',$2,'canvas-result',$3,$4)`,
      [randomUUID(), asset.id, context.canvasId, asset.id === bare.id ? randomUUID() : resultId],
    );
    await unavailable(f, upload(context.canvasId, asset.id));
  }
  await unavailable(f, business(context.canvasId, resultId));
});

it.each([
  'no-origin',
  'origin-owner',
  'personal-policy',
  'wrong-canvas',
  'foreign-canvas',
  'missing-hold',
  'old-incarnation',
  'wrong-type',
  'unready',
  'missing-raw',
] as const)('rejects project uploads with %s despite a real saved result', async (kind) => {
  const f = await fixture(),
    store = await f.startCanvas(),
    asset = await readyAsset(f, 'image', true);
  const context = await canvasContext(f, store);
  await publish(store, context.canvasId, asset, { kind: 'direct_upload', assetId: asset.id });
  let canvasId = context.canvasId;
  switch (kind) {
    case 'no-origin':
      await f.observer.query('DELETE FROM mio_asset_direct_uploads WHERE asset_id=$1', [asset.id]);
      break;
    case 'origin-owner':
      await f.observer.query(
        "UPDATE mio_asset_direct_uploads SET owner_id='other' WHERE asset_id=$1",
        [asset.id],
      );
      break;
    case 'personal-policy':
      await f.observer.query(
        "INSERT INTO mio_asset_upload_policies(asset_id,purpose) VALUES($1,'personal-library')",
        [asset.id],
      );
      break;
    case 'wrong-canvas':
      canvasId = (await canvasContext(f, store)).canvasId;
      break;
    case 'foreign-canvas':
      canvasId = (await canvasContext(f, store, [['media', 'image']], 'other')).canvasId;
      break;
    case 'missing-hold':
      await f.observer.query(
        "DELETE FROM mio_library_references WHERE consumer_kind='canvas-result' AND resource_id=$1",
        [canvasId],
      );
      break;
    case 'old-incarnation':
      await store.saveCanvas('owner', canvasId, {
        requestId: randomUUID(),
        baseRevision: '1',
        document: graph([]),
      });
      await store.saveCanvas('owner', canvasId, {
        requestId: randomUUID(),
        baseRevision: '2',
        document: graph(),
      });
      break;
    case 'wrong-type':
      await f.observer.query("UPDATE mio_assets SET content_type='audio/mpeg' WHERE id=$1", [
        asset.id,
      ]);
      break;
    case 'unready':
      await f.observer.query("UPDATE mio_assets SET state='expired' WHERE id=$1", [asset.id]);
      break;
    case 'missing-raw':
      await f.observer.query('UPDATE mio_assets SET raw_key=NULL WHERE id=$1', [asset.id]);
      break;
  }
  await unavailable(f, upload(canvasId, asset.id));
});

it.each([
  'output-asset',
  'history-asset',
  'output-owner',
  'history-owner',
  'asset-owner',
  'missing-output',
  'media-type',
] as const)(
  'requires exact history/output/asset identity for %s through both save APIs',
  async (kind) => {
    const f = await fixture(),
      asset = await readyAsset(f),
      h = await history(f, asset);
    switch (kind) {
      case 'output-asset':
        await f.observer.query('UPDATE mio_library_outputs SET asset_id=$2 WHERE id=$1', [
          h.outputId,
          (await readyAsset(f)).id,
        ]);
        break;
      case 'history-asset':
        await f.observer.query('UPDATE mio_library_history SET asset_id=$2 WHERE id=$1', [
          h.historyId,
          (await readyAsset(f)).id,
        ]);
        break;
      case 'output-owner':
      case 'missing-output':
        // Only these corruption fixtures bypass the DB FK; runtime must still prove the join exactly.
        await f.observer.query(
          'ALTER TABLE mio_library_history DROP CONSTRAINT mio_library_history_output_id_owner_id_fkey',
        );
        if (kind === 'output-owner')
          await f.observer.query("UPDATE mio_library_outputs SET owner_id='other' WHERE id=$1", [
            h.outputId,
          ]);
        else await f.observer.query('DELETE FROM mio_library_outputs WHERE id=$1', [h.outputId]);
        break;
      case 'history-owner':
        await f.observer.query(
          'ALTER TABLE mio_library_history DROP CONSTRAINT mio_library_history_output_id_owner_id_fkey',
        );
        await f.observer.query("UPDATE mio_library_history SET owner_id='other' WHERE id=$1", [
          h.historyId,
        ]);
        break;
      case 'asset-owner':
        await f.observer.query("UPDATE mio_assets SET owner_id='other' WHERE id=$1", [asset.id]);
        break;
      case 'media-type':
        await f.observer.query("UPDATE mio_library_history SET media_type='video' WHERE id=$1", [
          h.historyId,
        ]);
        break;
    }
    await unavailable(f, h.source);
    const before = await f.snapshot();
    await expect(f.folders.save('owner', randomUUID(), null, [h.historyId])).rejects.toMatchObject({
      code: 'SOURCE_NOT_FOUND',
    });
    expect(await f.snapshot()).toEqual(before);
  },
);

it('keeps history saves usable when optional canvas tables are absent and never falls back to bare holds', async () => {
  const f = await fixture(false),
    asset = await readyAsset(f),
    h = await history(f, asset);
  const canvasId = randomUUID(),
    resultId = randomUUID();
  await f.observer.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
    VALUES($1,'owner',$2,'canvas-result',$3,$4)`,
    [randomUUID(), asset.id, canvasId, resultId],
  );
  for (const source of [business(canvasId, resultId), upload(canvasId, asset.id)])
    await expect(
      f.folders.saveSources('owner', { requestId: randomUUID(), sources: [h.source, source] }),
    ).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
  expect((await f.observer.query('SELECT id FROM mio_personal_items')).rows).toEqual([]);
  expect(
    (await f.observer.query('SELECT request_id FROM mio_personal_save_requests')).rows,
  ).toEqual([]);
  expect((await f.folders.save('owner', randomUUID(), null, [h.historyId])).items).toHaveLength(1);
  expect((await f.observer.query("SELECT to_regclass('mio_canvases') AS relation")).rows).toEqual([
    { relation: null },
  ]);
});

it.each(['hold', 'receipt'] as const)(
  'rolls back every copy and hold after a late %s failure, then retries the same key',
  async (stage) => {
    const f = await fixture(),
      store = await f.startCanvas();
    const first = await importedSource(f, store, await readyAsset(f));
    const second = await importedSource(f, store, await readyAsset(f, 'video'));
    const input = { requestId: randomUUID(), sources: [first.source, second.source] },
      before = await f.snapshot();
    const table = stage === 'hold' ? 'mio_library_references' : 'mio_personal_save_requests';
    const condition =
      stage === 'hold'
        ? `NEW.consumer_kind='personal-library-item' AND NEW.asset_id='${second.entry.assetId}'::uuid`
        : 'true';
    await f.observer
      .query(`CREATE FUNCTION fail_personal_canvas_save() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF (SELECT count(*) FROM mio_personal_items)<>2 OR
        (SELECT count(*) FROM mio_library_references WHERE consumer_kind='personal-library-item')<>${stage === 'hold' ? 1 : 2}
      THEN RAISE EXCEPTION 'personal save fault did not reach the late write'; END IF;
      RAISE EXCEPTION 'isolated-personal-${stage}-failure';
    END $$;
    CREATE TRIGGER fail_personal_canvas_save BEFORE INSERT ON ${table}
      FOR EACH ROW WHEN (${condition}) EXECUTE FUNCTION fail_personal_canvas_save()`);
    await expect(f.folders.saveSources('owner', input)).rejects.toThrow(
      `isolated-personal-${stage}-failure`,
    );
    expect(await f.snapshot()).toEqual(before);
    await f.observer.query(`DROP TRIGGER fail_personal_canvas_save ON ${table}`);
    expect((await f.folders.saveSources('owner', input)).items).toHaveLength(2);
    const after = await f.snapshot();
    expect(after.items).toHaveLength(2);
    expect(after.holds).toHaveLength(2);
    expect(after.receipts).toHaveLength(1);
    expect(after.sources).toEqual(before.sources);
  },
);

it('replays a real successful COMMIT after its acknowledgement is lost and the personal store restarts', async () => {
  const f = await fixture(),
    store = await f.startCanvas(),
    context = await importedSource(f, store, await readyAsset(f));
  const input = { requestId: randomUUID(), sources: [context.source] };
  const query = Client.prototype.query;
  let armed = true,
    committed = false;
  const intercept = function (this: Client, ...args: unknown[]): unknown {
    const reply: unknown = Reflect.apply(query, this, args);
    if (args[0] === 'COMMIT' && armed) {
      armed = false;
      return (reply as Promise<unknown>).then(() => {
        committed = true;
        throw new Error('isolated personal commit acknowledgement lost');
      });
    }
    return reply;
  };
  const spy = vi
    .spyOn(Client.prototype, 'query')
    .mockImplementation(intercept as unknown as Client['query']);
  try {
    await expect(f.folders.saveSources('owner', input)).rejects.toThrow(
      'isolated personal commit acknowledgement lost',
    );
  } finally {
    spy.mockRestore();
  }
  expect(committed).toBe(true);
  const before = await f.snapshot();
  expect(before.items).toHaveLength(1);
  expect(before.holds).toHaveLength(1);
  expect(before.receipts).toHaveLength(1);
  const receipt = (
    await f.observer.query<{ response: Awaited<ReturnType<PersonalFolders['saveSources']>> }>(
      'SELECT response FROM mio_personal_save_requests WHERE request_id=$1',
      [input.requestId],
    )
  ).rows[0]!;
  await f.stopPersonal(f.pool);
  const restarted = f.startPersonal();
  expect(await restarted.folders.saveSources('owner', input)).toEqual(receipt.response);
  expect(await f.snapshot()).toEqual(before);
});

it('copies caller input before awaiting the personal owner lock', async () => {
  const f = await fixture(),
    store = await f.startCanvas(),
    context = await importedSource(f, store, await readyAsset(f));
  const input = { requestId: randomUUID(), sources: [context.source] },
    original = structuredClone(input);
  const gate = queryGate(
    (sql) => sql.includes('pg_advisory_xact_lock') && sql.includes('72849713'),
  );
  const pending = Promise.allSettled([f.folders.saveSources('owner', input)]);
  try {
    await enteredGate(gate, pending);
    input.requestId = randomUUID();
    input.sources[0]!.canvasId = randomUUID();
    input.sources[0]!.resultId = randomUUID();
    input.sources.push(business(randomUUID(), randomUUID()));
    gate.release();
    const outcome = (await pending)[0]!;
    expect(outcome.status).toBe('fulfilled');
    if (outcome.status !== 'fulfilled') throw outcome.reason;
    expect(outcome.value.items).toHaveLength(1);
    expect(await f.folders.saveSources('owner', original)).toEqual(outcome.value);
  } finally {
    gate.release();
    gate.restore();
    await pending;
  }
});

it('deduplicates first exact sources while retaining different result, history and upload contexts on one direct asset', async () => {
  const f = await fixture(),
    store = await f.startCanvas(),
    asset = await readyAsset(f, 'video', true, 'owner', 20971521);
  const first = await canvasContext(f, store, [['media', 'video']]);
  const second = await canvasContext(f, store, [['media', 'video']]);
  const direct = { kind: 'direct_upload' as const, assetId: asset.id };
  const a = await publish(store, first.canvasId, asset, direct);
  const b = await publish(store, first.canvasId, asset, direct, 'media', '1', false);
  const c = await publish(store, second.canvasId, asset, direct);
  const h = await history(f, asset);
  const ordered = [
    upload(second.canvasId, asset.id),
    business(first.canvasId, b.result.resultId),
    h.source,
    business(first.canvasId, a.result.resultId),
    upload(first.canvasId, asset.id),
    business(second.canvasId, c.result.resultId),
  ];
  const input = {
    requestId: randomUUID(),
    sources: [ordered[0], ordered[1], ordered[0], ...ordered.slice(2), ordered[1]],
  };
  const before = await f.snapshot();
  const attempts = await Promise.all(
    Array.from({ length: 8 }, () => f.folders.saveSources('owner', input)),
  );
  const saved = attempts[0]!;
  for (const result of attempts) expect(result).toEqual(saved);
  expect(saved.items).toHaveLength(6);
  expect(new Set(saved.items.map((item) => item.libraryItemId)).size).toBe(6);
  expect(saved.items.every((item) => item.assetId === asset.id)).toBe(true);
  const rows = (await f.observer.query('SELECT id,source_kind,source_id FROM mio_personal_items'))
    .rows;
  const expected = [
    ['canvas_upload', second.canvasId],
    ['canvas_result', b.result.resultId],
    ['generation_history', h.historyId],
    ['canvas_result', a.result.resultId],
    ['canvas_upload', first.canvasId],
    ['canvas_result', c.result.resultId],
  ];
  for (let i = 0; i < expected.length; i++)
    expect(rows).toContainEqual({
      id: saved.items[i]!.libraryItemId,
      source_kind: expected[i]![0],
      source_id: expected[i]![1],
    });
  expect((await f.snapshot()).sources).toEqual(before.sources);
  expect((await f.snapshot()).receipts).toHaveLength(1);
  for (const change of [
    { sources: [...ordered].reverse() },
    { sources: ordered.slice(1) },
    { sources: [business(second.canvasId, a.result.resultId), ...ordered.slice(1)] },
    { sources: [business(second.canvasId, c.result.resultId), ...ordered.slice(1)] },
    { folderId: randomUUID() },
  ])
    await expect(f.folders.saveSources('owner', { ...input, ...change })).rejects.toMatchObject({
      code: 'REQUEST_CONFLICT',
    });
  expect(await f.folders.saveSources('owner', { ...input, sources: ordered })).toEqual(saved);
  expect(f.downloadUrl).not.toHaveBeenCalled();
});

it('accepts 100 retained result positions and enforces the raw limit before deduplication', async () => {
  const f = await fixture(),
    store = await f.startCanvas(),
    asset = await readyAsset(f, 'audio', true);
  const context = await canvasContext(f, store, [['media', 'audio']]);
  const sources: ReturnType<typeof business>[] = [];
  for (let i = 0; i < 100; i++) {
    const result = await publish(
      store,
      context.canvasId,
      asset,
      { kind: 'direct_upload', assetId: asset.id },
      'media',
      String(i),
      false,
    );
    sources.push(business(context.canvasId, result.result.resultId));
  }
  const before = await f.snapshot(),
    requestId = randomUUID();
  await expect(
    f.folders.saveSources('owner', {
      requestId,
      sources: Array.from({ length: 101 }, () => sources[0]),
    }),
  ).rejects.toMatchObject({ code: 'BODY_INVALID' });
  expect(await f.snapshot()).toEqual(before);
  const saved = await f.folders.saveSources('owner', { requestId, sources });
  expect(saved.items).toHaveLength(100);
  expect(new Set(saved.items.map((item) => item.libraryItemId)).size).toBe(100);
  expect((await f.snapshot()).holds).toHaveLength(100);
  expect((await f.snapshot()).sources).toEqual(before.sources);
});

it('keeps exact legacy history receipt hashes and replays both APIs before checking removed dependencies', async () => {
  const f = await fixture(),
    asset = await readyAsset(f),
    a = await history(f, asset),
    b = await history(f, asset);
  const folder = await f.folders.create('owner', randomUUID(), null, 'legacy');
  const requestId = randomUUID(),
    ids = [a.historyId, b.historyId];
  const saved = await f.folders.save('owner', requestId, folder.folderId, [
    ids[0]!,
    ids[0]!,
    ids[1]!,
  ]);
  const hash = createHash('sha256')
    .update(JSON.stringify(['generation_history', folder.folderId, ids]))
    .digest('hex');
  expect(
    (
      await f.observer.query(
        'SELECT input_hash FROM mio_personal_save_requests WHERE request_id=$1',
        [requestId],
      )
    ).rows,
  ).toEqual([{ input_hash: hash }]);
  const oldRequest = randomUUID();
  await f.observer.query(
    `INSERT INTO mio_personal_save_requests(owner_id,request_id,input_hash,response)
    VALUES('owner',$1,$2,$3::jsonb)`,
    [oldRequest, hash, JSON.stringify(saved)],
  );
  await f.observer.query('DELETE FROM mio_library_history');
  await f.observer.query('DELETE FROM mio_library_outputs');
  await f.observer.query('UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1', [
    folder.folderId,
  ]);
  const before = await f.snapshot();
  for (const id of [requestId, oldRequest]) {
    expect(await f.folders.save('owner', id, folder.folderId, ids)).toEqual(saved);
    expect(
      await f.folders.saveSources('owner', {
        requestId: id,
        folderId: folder.folderId,
        sources: [a.source, b.source],
      }),
    ).toEqual(saved);
    await expect(
      f.folders.save('owner', id, folder.folderId, [...ids].reverse()),
    ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
  }
  expect(await f.snapshot()).toEqual(before);
});

it('saves archived contexts with hidden originals and preserves the personal hold through node deletion, replay and restart', async () => {
  const f = await fixture(),
    store = await f.startCanvas(),
    asset = await readyAsset(f);
  const imported = await importedSource(f, store, asset);
  const seedCopy = await f.folders.save('owner', randomUUID(), null, [imported.historyId]);
  await f.observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [
    imported.historyId,
  ]);
  await f.observer.query('UPDATE mio_personal_items SET deleted_at=now() WHERE id=$1', [
    seedCopy.items[0]!.libraryItemId,
  ]);
  await f.observer.query('UPDATE mio_canvas_projects SET archived_at=now() WHERE id=$1', [
    imported.projectId,
  ]);
  await f.observer.query('UPDATE mio_canvases SET archived_at=now() WHERE id=$1', [
    imported.canvasId,
  ]);
  const input = { requestId: randomUUID(), sources: [imported.source] };
  const saved = await f.folders.saveSources('owner', input);
  await f.observer.query('UPDATE mio_canvas_projects SET archived_at=NULL WHERE id=$1', [
    imported.projectId,
  ]);
  await f.observer.query('UPDATE mio_canvases SET archived_at=NULL WHERE id=$1', [
    imported.canvasId,
  ]);
  const originalInstance = imported.entry.nodeId;
  await store.saveCanvas('owner', imported.canvasId, {
    requestId: randomUUID(),
    baseRevision: '0',
    document: graph([]),
  });
  await store.saveCanvas('owner', imported.canvasId, {
    requestId: randomUUID(),
    baseRevision: '1',
    document: graph([[originalInstance, 'image']]),
  });
  expect(
    (
      await f.observer.query('SELECT id FROM mio_canvas_results WHERE id=$1', [
        imported.entry.resultId,
      ])
    ).rows,
  ).toEqual([]);
  expect(
    (
      await f.observer.query(
        "SELECT id FROM mio_library_references WHERE consumer_kind='canvas-result' AND resource_id=$1",
        [imported.canvasId],
      )
    ).rows,
  ).toEqual([]);
  await f.stopPersonal(f.pool);
  await f.stopCanvas(store);
  const restarted = f.startPersonal(),
    restartedCanvas = await f.startCanvas();
  const before = await f.snapshot();
  expect(await restarted.folders.saveSources('owner', input)).toEqual(saved);
  expect((await restarted.folders.listNodes('owner', null, 100)).items).toContainEqual(
    expect.objectContaining({ libraryItemId: saved.items[0]!.libraryItemId, assetId: asset.id }),
  );
  expect(
    (
      await restartedCanvas.listResults(
        'owner',
        imported.canvasId,
        originalInstance,
        new URLSearchParams(),
      )
    ).items,
  ).toEqual([]);
  await expect(
    restarted.folders.saveSources('owner', { ...input, requestId: randomUUID() }),
  ).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
  expect(await f.snapshot()).toEqual(before);
  expect(before.holds).toContainEqual(
    expect.objectContaining({
      resource_id: saved.items[0]!.libraryItemId,
      asset_id: asset.id,
      position_key: 'source',
    }),
  );
  expect(f.downloadUrl).not.toHaveBeenCalled();
});

async function waitForPersonalSaveLock(f: Fixture, table: string) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const row = await f.observer.query(
      `SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock' AND strpos(query,$2)>0`,
      [f.database.applicationName, table],
    );
    if (row.rowCount) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Expected actual PostgreSQL lock wait on ' + table);
}

it('rechecks a source removed before its context lock and creates no personal state', async () => {
  const f = await fixture(),
    store = await f.startCanvas(),
    asset = await readyAsset(f),
    source = await importedSource(f, store, asset);
  const gate = queryGate(
    (sql) => sql.includes('FROM mio_canvas_projects') && sql.includes('FOR SHARE'),
    'before',
  );
  const pending = f.folders.saveSources('owner', {
    requestId: randomUUID(),
    sources: [source.source],
  });
  try {
    await enteredGate(gate, pending);
    await store.saveCanvas('owner', source.canvasId, {
      requestId: randomUUID(),
      baseRevision: '0',
      document: graph([]),
    });
    const before = await f.snapshot();
    gate.release();
    await expect(pending).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
    expect(await f.snapshot()).toEqual(before);
  } finally {
    gate.release();
    gate.restore();
    await Promise.allSettled([pending]);
  }
});

it.each(['asset-unready', 'rawless', 'result-rebound', 'hold-removed'] as const)(
  'rejects %s after preflight and before the physical asset lock',
  async (fault) => {
    const f = await fixture(),
      store = await f.startCanvas(),
      asset = await readyAsset(f),
      source = await importedSource(f, store, asset);
    const replacement = await readyAsset(f);
    const gate = queryGate(
      (sql) => /FROM mio_assets\b/u.test(sql) && /FOR UPDATE\b/u.test(sql),
      'before',
    );
    const pending = f.folders.saveSources('owner', {
      requestId: randomUUID(),
      sources: [source.source],
    });
    try {
      await enteredGate(gate, pending);
      if (fault === 'asset-unready')
        await f.observer.query("UPDATE mio_assets SET state='expired' WHERE id=$1", [asset.id]);
      if (fault === 'rawless')
        await f.observer.query('UPDATE mio_assets SET raw_key=NULL WHERE id=$1', [asset.id]);
      if (fault === 'result-rebound')
        await f.observer.query('UPDATE mio_canvas_results SET asset_id=$2 WHERE id=$1', [
          source.entry.resultId,
          replacement.id,
        ]);
      if (fault === 'hold-removed')
        await f.observer.query(
          "DELETE FROM mio_library_references WHERE consumer_kind='canvas-result' AND position_key=$1",
          [source.entry.resultId],
        );
      const before = await f.snapshot();
      gate.release();
      await expect(pending).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
      expect(await f.snapshot()).toEqual(before);
    } finally {
      gate.release();
      gate.restore();
      await Promise.allSettled([pending]);
    }
  },
);

it.each(['graph-delete', 'node-result'] as const)(
  'serializes personal save before a concurrent %s and preserves its independent copy',
  async (action) => {
    const f = await fixture(),
      store = await f.startCanvas(),
      asset = await readyAsset(f),
      source = await importedSource(f, store, asset);
    const gate = queryGate(
      (sql) => /FROM mio_assets\b/u.test(sql) && /FOR UPDATE\b/u.test(sql),
      'before',
    );
    const pending = f.folders.saveSources('owner', {
      requestId: randomUUID(),
      sources: [source.source],
    });
    let mutation: Promise<unknown> | undefined;
    try {
      await enteredGate(gate, pending);
      mutation =
        action === 'graph-delete'
          ? store.saveCanvas('owner', source.canvasId, {
              requestId: randomUUID(),
              baseRevision: '0',
              document: graph([]),
            })
          : store.createResult('owner', source.canvasId, source.entry.nodeId, {
              requestId: randomUUID(),
              expectedOutputVersion: '1',
              assetId: asset.id,
              source: { kind: 'generation_history', historyId: source.historyId },
              select: true,
            });
      await waitForPersonalSaveLock(f, 'mio_canvases');
      gate.release();
      const outcomes = await Promise.allSettled([pending, mutation]);
      expect(outcomes.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
      const saved = (outcomes[0] as PromiseFulfilledResult<Awaited<typeof pending>>).value;
      expect((await f.folders.listNodes('owner', null, 100)).items).toContainEqual(saved.items[0]);
      expect((await f.snapshot()).holds).toContainEqual(
        expect.objectContaining({ resource_id: saved.items[0]!.libraryItemId, asset_id: asset.id }),
      );
      if (action === 'graph-delete')
        await expect(
          f.folders.saveSources('owner', { requestId: randomUUID(), sources: [source.source] }),
        ).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
    } finally {
      gate.release();
      gate.restore();
      await Promise.allSettled([pending, ...(mutation ? [mutation] : [])]);
    }
  },
);
