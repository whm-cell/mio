import { createHmac, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { personalLibrarySchemaSQL } from '../../src/asset-library/personal-schema.ts';
import { CANVAS_SAVE_BODY_LIMIT } from '../../src/canvas/document.ts';
import type { ResultSource } from '../../src/canvas/result-input.ts';
import { canvasSchemaSQL } from '../../src/canvas/schema.ts';
import { createCanvasProjects } from '../../src/canvas/store.ts';
import { authDatabase } from '../support/auth-database.ts';

type Store = Awaited<ReturnType<typeof createCanvasProjects>>;
type NodeType = 'text' | 'image' | 'video' | 'audio';
const secret = 'isolated-canvas-results-secret';
const defaultNodes: [string, NodeType][] = [
  ['text:1', 'text'],
  ['text:2', 'text'],
  ['image:1', 'image'],
  ['image:2', 'image'],
  ['video:1', 'video'],
  ['audio:1', 'audio'],
];

function graph(nodes = defaultNodes) {
  return {
    schemaVersion: 1,
    records: nodes.map(([id, nodeType], i) => ({
      id,
      type: 'free-canvas-node',
      x: i * 100,
      y: 0,
      props: { nodeType, content: 'editable draft' } as Record<string, unknown>,
    })),
    businessBindings: [] as {
      id: string;
      fromId: string;
      toId: string;
      role: string;
      order: number;
      enabled: boolean;
    }[],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

const textInput = (expectedOutputVersion = '0', text = '手动正文', select = true) => ({
  requestId: randomUUID(),
  expectedOutputVersion,
  text,
  select,
});
const mediaInput = (
  assetId: string,
  source: ResultSource,
  expectedOutputVersion = '0',
  select = true,
) => ({ requestId: randomUUID(), expectedOutputVersion, assetId, source, select });
const selection = (resultId: string, expectedOutputVersion: string) => ({
  requestId: randomUUID(),
  expectedOutputVersion,
  resultId,
});

async function fixture() {
  // The shared fixture selects only the dedicated regression DB and owns a random schema.
  const database = await authDatabase();
  const observer = new Pool({ connectionString: database.observerURL });
  const stores = new Set<Store>();
  const downloadUrl = vi.fn((key: string) => 'https://signed.example/' + encodeURIComponent(key));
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
  async function start(
    objects: Pick<AssetObjectStore, 'downloadUrl'> | null = { downloadUrl },
    signingSecret = secret,
  ) {
    const store = await createCanvasProjects(database.url, signingSecret, objects ?? undefined);
    stores.add(store);
    return store;
  }
  async function stop(store: Store) {
    await store.close();
    stores.delete(store);
  }
  const store = await start();
  const project = await store.createProject('owner', { requestId: randomUUID(), name: '结果项目' });
  const id = project.firstCanvasId;
  await store.saveCanvas('owner', id, {
    requestId: randomUUID(),
    baseRevision: '0',
    document: graph(),
  });
  const page = (node = 'text:1', query = new URLSearchParams()) =>
    store.listResults('owner', id, node, query);
  const holds = async () =>
    (
      await observer.query(
        `SELECT owner_id AS "ownerId",asset_id AS "assetId",consumer_kind AS "consumerKind",
         resource_id AS "resourceId",position_key AS "positionKey" FROM mio_library_references
         WHERE consumer_kind='canvas-result' AND resource_id=$1 ORDER BY position_key`,
        [id],
      )
    ).rows;
  const snapshot = async () =>
    (
      await observer.query(`SELECT
        (SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM mio_canvases c) AS canvases,
        (SELECT jsonb_agg(to_jsonb(n)||jsonb_build_object('output_version',output_version::text)
          ORDER BY canvas_id,node_id) FROM mio_canvas_nodes n) AS nodes,
        (SELECT jsonb_agg(to_jsonb(r)||jsonb_build_object(
          'created_output_version',created_output_version::text,'sequence',sequence::text)
          ORDER BY id) FROM mio_canvas_results r) AS results,
        (SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM mio_library_references h) AS holds,
        (SELECT jsonb_agg(to_jsonb(q) ORDER BY owner_id,operation,request_id)
          FROM mio_canvas_requests q) AS receipts,
        (SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM mio_library_outputs o) AS outputs,
        (SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM mio_library_history h) AS histories`)
    ).rows[0];
  return {
    database,
    observer,
    store,
    start,
    stop,
    downloadUrl,
    project,
    id,
    page,
    holds,
    snapshot,
  };
}

async function readyAsset(
  pool: Pool,
  mediaType: Exclude<NodeType, 'text'> = 'image',
  owner = 'owner',
) {
  const id = randomUUID();
  const extension = { image: 'png', video: 'mp4', audio: 'mp3' }[mediaType];
  const contentType = { image: 'image/png', video: 'video/mp4', audio: 'audio/mpeg' }[mediaType];
  const filename = '原件.' + extension;
  const rawKey = 'raw/' + id;
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
     VALUES($1,$2,$3,$4,12345,$5,$6,'ready',now())`,
    [id, owner, filename, contentType, 'staging/' + id, rawKey],
  );
  return { id, owner, mediaType, filename, contentType, rawKey, size: 12345 };
}

async function historySource(
  pool: Pool,
  asset: Awaited<ReturnType<typeof readyAsset>>,
  owner = asset.owner,
) {
  const historyId = randomUUID(),
    outputId = randomUUID();
  await pool.query(
    `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id,completed_at)
     VALUES($1,$2,'fixture',$3,0,$4,now())`,
    [outputId, owner, randomUUID(), asset.id],
  );
  await pool.query(
    `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,completed_at,source_snapshot)
     VALUES($1,$2,$3,$4,$5,$6,now(),'{}')`,
    [historyId, owner, outputId, asset.id, asset.filename, asset.mediaType],
  );
  return { historyId, outputId, source: { kind: 'generation_history' as const, historyId } };
}

async function personalSource(pool: Pool, asset: Awaited<ReturnType<typeof readyAsset>>) {
  const parentId = randomUUID(),
    folderId = randomUUID(),
    libraryItemId = randomUUID();
  await pool.query(
    `INSERT INTO mio_personal_folders(id,owner_id,parent_id,name,name_key,display_depth)
     VALUES($1,$3,NULL,'parent','parent',2),($2,$3,$1,'child','child',3)`,
    [parentId, folderId, asset.owner],
  );
  await pool.query(
    `INSERT INTO mio_personal_items(id,owner_id,folder_id,name,name_key,asset_id)
     VALUES($1,$2,$3,'personal.png','personal.png',$4)`,
    [libraryItemId, asset.owner, folderId, asset.id],
  );
  await pool.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
     VALUES($1,$2,$3,'personal-library-item',$4,'source')`,
    [randomUUID(), asset.owner, asset.id, libraryItemId],
  );
  return {
    parentId,
    folderId,
    libraryItemId,
    source: { kind: 'personal_library' as const, libraryItemId },
  };
}

const resultHold = (canvas: string, assetId: string, resultId: string) => ({
  ownerId: 'owner',
  assetId,
  consumerKind: 'canvas-result',
  resourceId: canvas,
  positionKey: resultId,
});
const sortedHolds = (holds: ReturnType<typeof resultHold>[]) =>
  holds.sort((a, b) => a.positionKey.localeCompare(b.positionKey));

it('keeps immutable manual text versions, explicit selection and graph revision independent', async () => {
  const f = await fixture();
  expect(await f.page()).toEqual({
    nodeInstanceId: expect.any(String),
    nodeType: 'text',
    outputVersion: '0',
    currentResultId: null,
    currentResult: null,
    items: [],
    nextCursor: null,
  });
  const input = textInput('0', '  cafe\u0301\n中文 🧪  ');
  const first = await f.store.createResult('owner', f.id, 'text:1', input);
  expect(first).toEqual({
    nodeInstanceId: expect.any(String),
    outputVersion: '1',
    currentResultId: first.result.resultId,
    result: {
      resultId: expect.any(String),
      nodeType: 'text',
      text: input.text,
      batchId: first.result.resultId,
      outputIndex: 0,
      createdOutputVersion: '1',
      createdAt: expect.any(String),
    },
  });
  expect(new Date(first.result.createdAt).toISOString()).toBe(first.result.createdAt);
  const second = await f.store.createResult('owner', f.id, 'text:1', textInput('1', '', false));
  expect(second).toMatchObject({
    nodeInstanceId: first.nodeInstanceId,
    outputVersion: '2',
    currentResultId: first.result.resultId,
    result: { text: '', createdOutputVersion: '2' },
  });
  const selected = await f.store.selectResult(
    'owner',
    f.id,
    'text:1',
    selection(second.result.resultId, '2'),
  );
  expect(selected).toEqual({
    nodeInstanceId: first.nodeInstanceId,
    outputVersion: '3',
    currentResultId: second.result.resultId,
    result: second.result,
  });
  const sameSelection = await f.store.selectResult(
    'owner',
    f.id,
    'text:1',
    selection(second.result.resultId, '3'),
  );
  expect(sameSelection.outputVersion).toBe('4');
  expect(await f.page()).toEqual({
    nodeInstanceId: first.nodeInstanceId,
    nodeType: 'text',
    outputVersion: '4',
    currentResultId: second.result.resultId,
    currentResult: second.result,
    items: [second.result, first.result],
    nextCursor: null,
  });
  expect(await f.holds()).toEqual([]);
  expect(await f.store.getCanvas('owner', f.id)).toMatchObject({
    revision: '1',
    document: graph(),
  });
  const before = await f.snapshot();
  expect(await f.store.createResult('owner', f.id, 'text:1', input)).toEqual(first);
  expect(
    await f.store.createResult('owner', f.id, 'text:1', {
      select: input.select,
      text: input.text,
      expectedOutputVersion: input.expectedOutputVersion,
      requestId: input.requestId.toUpperCase(),
    }),
  ).toEqual(first);
  for (const changed of [
    { ...input, text: 'changed' },
    { ...input, select: false },
    { ...input, expectedOutputVersion: '4' },
  ])
    await expect(f.store.createResult('owner', f.id, 'text:1', changed)).rejects.toMatchObject({
      status: 409,
      code: 'REQUEST_CONFLICT',
    });
  await expect(f.store.createResult('owner', f.id, 'text:1', textInput('0'))).rejects.toMatchObject(
    { status: 409, code: 'OUTPUT_VERSION_CONFLICT', currentOutputVersion: '4' },
  );
  await expect(
    f.store.selectResult('owner', f.id, 'text:1', selection(first.result.resultId, '2')),
  ).rejects.toMatchObject({
    status: 409,
    code: 'OUTPUT_VERSION_CONFLICT',
    currentOutputVersion: '4',
  });
  expect(await f.snapshot()).toEqual(before);
  expect(f.downloadUrl).not.toHaveBeenCalled();
});

it('rejects malformed or authority-bearing result inputs without results, holds or receipts', async () => {
  const f = await fixture(),
    before = await f.snapshot(),
    good = textInput();
  const invalid = [
    null,
    [],
    { ...good, ownerId: 'other' },
    { ...good, resultId: randomUUID() },
    { ...good, assetId: randomUUID() },
    { ...good, expectedOutputVersion: 0 },
    { ...good, expectedOutputVersion: '00' },
    { ...good, expectedOutputVersion: '-1' },
    { ...good, expectedOutputVersion: '9223372036854775808' },
    { ...good, select: 'true' },
    { ...good, text: 'x\u0000y' },
    { ...good, text: '\ud800' },
    { ...good, requestId: 'bad' },
    { requestId: good.requestId, expectedOutputVersion: '0', text: 'x' },
  ];
  for (const input of invalid) {
    await expect(f.store.createResult('owner', f.id, 'text:1', input)).rejects.toMatchObject({
      status: 400,
    });
    expect(await f.snapshot()).toEqual(before);
  }
  for (const input of [
    { ...selection(randomUUID(), '0'), source: {} },
    { ...selection(randomUUID(), '0'), expectedOutputVersion: 0 },
    { ...selection(randomUUID(), '0'), resultId: 'bad' },
  ])
    await expect(f.store.selectResult('owner', f.id, 'text:1', input)).rejects.toMatchObject({
      status: 400,
    });
  for (const node of ['', 'x\u0001y', '字'.repeat(86), '\ud800'])
    await expect(f.store.createResult('owner', f.id, node, good)).rejects.toMatchObject({
      status: 400,
      code: 'NODE_ID_INVALID',
    });
  expect(await f.snapshot()).toEqual(before);
  const asset = await readyAsset(f.observer);
  const history = await historySource(f.observer, asset);
  const media = mediaInput(asset.id, history.source);
  const withSources = await f.snapshot();
  for (const input of [
    { ...media, source: { ...history.source, outputId: history.outputId } },
    { ...media, source: { kind: 'generation_history', historyId: 'bad' } },
    { ...media, source: { kind: 'raw', assetId: asset.id } },
    { ...media, select: undefined },
    { ...media, text: 'cannot mix variants' },
  ])
    await expect(f.store.createResult('owner', f.id, 'image:1', input)).rejects.toMatchObject({
      status: 400,
    });
  expect(await f.snapshot()).toEqual(withSources);
});

it('accepts long text without a separate text cap and rejects an oversized body atomically', async () => {
  const f = await fixture();
  const text = '中'.repeat(100000);
  const created = await f.store.createResult('owner', f.id, 'text:1', textInput('0', text));
  expect(created.result).toMatchObject({ text, createdOutputVersion: '1' });
  const before = await f.snapshot();
  await expect(
    f.store.createResult(
      'owner',
      f.id,
      'text:1',
      textInput('1', 'x'.repeat(CANVAS_SAVE_BODY_LIMIT)),
    ),
  ).rejects.toMatchObject({ status: 413, code: 'BODY_TOO_LARGE' });
  expect(await f.snapshot()).toEqual(before);
});

it('resolves mixed asset IDs in first-occurrence order with exact holds and per-item signing failures', async () => {
  const f = await fixture();
  const good = await readyAsset(f.observer),
    signing = await readyAsset(f.observer);
  const unready = await readyAsset(f.observer),
    holdless = await readyAsset(f.observer);
  const unbound = await readyAsset(f.observer),
    foreign = await readyAsset(f.observer, 'image', 'other');
  const missing = randomUUID();
  let version = '0';
  for (const asset of [good, signing, unready, holdless]) {
    const history = await historySource(f.observer, asset);
    const created = await f.store.createResult(
      'owner',
      f.id,
      'image:1',
      mediaInput(asset.id, history.source, version),
    );
    version = created.outputVersion;
  }
  await historySource(f.observer, unbound);
  await personalSource(f.observer, unbound);
  await historySource(f.observer, foreign);
  await f.observer.query("UPDATE mio_assets SET state='pending' WHERE id=$1", [unready.id]);
  await f.observer.query(
    "UPDATE mio_library_references SET position_key='wrong-result' WHERE asset_id=$1 AND consumer_kind='canvas-result'",
    [holdless.id],
  );
  f.downloadUrl.mockImplementation((key) => {
    if (key === signing.rawKey) throw new Error('isolated signing outage');
    return 'https://signed.example/' + encodeURIComponent(key);
  });
  const before = await f.snapshot();
  const body = {
    assetIds: [
      foreign.id,
      good.id,
      missing,
      unbound.id,
      signing.id,
      holdless.id,
      unready.id,
      good.id.toUpperCase(),
      good.id,
    ],
  };
  expect(await f.store.resolveCanvasAssets('owner', f.id, body)).toEqual({
    items: [
      { assetId: foreign.id, available: false },
      {
        assetId: good.id,
        available: true,
        filename: good.filename,
        contentType: good.contentType,
        size: good.size,
        downloadUrl: 'https://signed.example/' + encodeURIComponent(good.rawKey),
      },
      ...[missing, unbound.id, signing.id, holdless.id, unready.id].map((assetId) => ({
        assetId,
        available: false,
      })),
    ],
  });
  expect(f.downloadUrl.mock.calls.map(([key]) => key)).toEqual([good.rawKey, signing.rawKey]);
  expect(await f.snapshot()).toEqual(before);
  const withoutSigner = await f.start(null);
  expect(await withoutSigner.resolveCanvasAssets('owner', f.id, { assetIds: [good.id] })).toEqual({
    items: [{ assetId: good.id, available: false }],
  });
  expect(await f.snapshot()).toEqual(before);
});

it('rejects malformed resolve bodies without signing or writing and accepts the existing 100-ID boundary', async () => {
  const f = await fixture(),
    id = randomUUID(),
    before = await f.snapshot();
  for (const body of [
    null,
    [],
    {},
    { assetIds: [] },
    { assetIds: [id], ownerId: 'other' },
    { assetIds: 'bad' },
    { assetIds: ['bad'] },
    { assetIds: Array.from({ length: 101 }, () => id) },
  ])
    await expect(f.store.resolveCanvasAssets('owner', f.id, body)).rejects.toMatchObject({
      status: 400,
    });
  const ids = Array.from({ length: 100 }, () => randomUUID());
  expect(await f.store.resolveCanvasAssets('owner', f.id, { assetIds: ids })).toEqual({
    items: ids.map((assetId) => ({ assetId, available: false })),
  });
  expect(f.downloadUrl).not.toHaveBeenCalled();
  expect(await f.snapshot()).toEqual(before);
});

it('paginates exact bigint sequences and created output versions beyond Number.MAX_SAFE_INTEGER', async () => {
  const f = await fixture();
  await f.observer.query(
    "UPDATE mio_canvas_nodes SET output_version=9007199254740992 WHERE canvas_id=$1 AND node_id='text:1'",
    [f.id],
  );
  await f.observer.query(
    'ALTER TABLE mio_canvas_results ALTER COLUMN sequence RESTART WITH 9007199254740997',
  );
  const a = await f.store.createResult(
    'owner',
    f.id,
    'text:1',
    textInput('9007199254740992', 'oldest'),
  );
  const b = await f.store.createResult(
    'owner',
    f.id,
    'text:1',
    textInput('9007199254740993', 'middle', false),
  );
  const c = await f.store.createResult(
    'owner',
    f.id,
    'text:1',
    textInput('9007199254740994', 'newest', false),
  );
  expect([a, b, c].map((r) => r.result.createdOutputVersion)).toEqual([
    '9007199254740993',
    '9007199254740994',
    '9007199254740995',
  ]);
  const selected = await f.store.selectResult(
    'owner',
    f.id,
    'text:1',
    selection(a.result.resultId, '9007199254740995'),
  );
  expect(selected.outputVersion).toBe('9007199254740996');
  const first = await f.page('text:1', new URLSearchParams({ limit: '1' }));
  expect(first).toEqual({
    nodeInstanceId: a.nodeInstanceId,
    nodeType: 'text',
    outputVersion: '9007199254740996',
    currentResultId: a.result.resultId,
    currentResult: a.result,
    items: [c.result],
    nextCursor: expect.any(String),
  });
  const [body, mac] = first.nextCursor!.split('.');
  expect(JSON.parse(Buffer.from(body!, 'base64url').toString('utf8'))).toEqual([
    a.nodeInstanceId,
    '9007199254740999',
  ]);
  expect(mac).toBe(
    createHmac('sha256', secret)
      .update(JSON.stringify(['canvas-results-v1', 'owner', f.id, 'text:1', body]))
      .digest('base64url'),
  );
  const second = await f.page(
    'text:1',
    new URLSearchParams({ limit: '1', cursor: first.nextCursor! }),
  );
  expect(second.items).toEqual([b.result]);
  expect(second.currentResult).toEqual(a.result);
  const third = await f.page(
    'text:1',
    new URLSearchParams({ limit: '1', cursor: second.nextCursor! }),
  );
  expect(third.items).toEqual([a.result]);
  expect(third.nextCursor).toBeNull();
  expect((await f.page()).items).toEqual([c.result, b.result, a.result]);
  expect(
    (
      await f.observer.query(
        'SELECT sequence::text,created_output_version::text FROM mio_canvas_results ORDER BY sequence',
      )
    ).rows,
  ).toEqual([
    { sequence: '9007199254740997', created_output_version: '9007199254740993' },
    { sequence: '9007199254740998', created_output_version: '9007199254740994' },
    { sequence: '9007199254740999', created_output_version: '9007199254740995' },
  ]);
});

it('binds signed result cursors to owner, canvas, node and secret and rejects malformed query contexts', async () => {
  const f = await fixture();
  const first = await f.store.createResult('owner', f.id, 'text:1', textInput());
  await f.store.createResult('owner', f.id, 'text:1', textInput('1', 'second'));
  const page = await f.page('text:1', new URLSearchParams({ limit: '1' }));
  const cursor = page.nextCursor!;
  const another = await f.store.createCanvas('owner', {
    requestId: randomUUID(),
    projectId: f.project.projectId,
    title: 'another',
  });
  await f.store.saveCanvas('owner', another.id, {
    requestId: randomUUID(),
    baseRevision: '0',
    document: graph(),
  });
  const changedSecret = await f.start({ downloadUrl: f.downloadUrl }, 'different-secret');
  for (const [owner, canvas, node, store] of [
    ['other', f.id, 'text:1', f.store],
    ['owner', another.id, 'text:1', f.store],
    ['owner', f.id, 'text:2', f.store],
    ['owner', f.id, 'text:1', changedSecret],
  ] as [string, string, string, Store][])
    await expect(
      store.listResults(owner, canvas, node, new URLSearchParams({ cursor })),
    ).rejects.toMatchObject({ status: 400, code: 'CURSOR_INVALID' });
  const before = await f.snapshot();
  for (const query of [
    'limit=0',
    'limit=101',
    'limit=01',
    'limit=1&limit=2',
    'owner=other',
    'cursor=',
    'cursor=garbage',
    'cursor=a.b.c',
    'cursor=' + cursor + '&cursor=' + cursor,
    'cursor=' + cursor.slice(0, -1),
    'cursor=' + 'a'.repeat(2049),
  ])
    await expect(f.page('text:1', new URLSearchParams(query))).rejects.toMatchObject({
      status: 400,
    });
  for (const anchor of [0, '0', '-1', '01', '9223372036854775808']) {
    const body = Buffer.from(JSON.stringify([first.nodeInstanceId, anchor])).toString('base64url');
    const mac = createHmac('sha256', secret)
      .update(JSON.stringify(['canvas-results-v1', 'owner', f.id, 'text:1', body]))
      .digest('base64url');
    await expect(
      f.page('text:1', new URLSearchParams({ cursor: body + '.' + mac })),
    ).rejects.toMatchObject({ status: 400, code: 'CURSOR_INVALID' });
  }
  expect(await f.snapshot()).toEqual(before);
});

it('fails at the exact bigint ceiling without overflowing or partially releasing media holds', async () => {
  const f = await fixture(),
    asset = await readyAsset(f.observer);
  const history = await historySource(f.observer, asset);
  const created = await f.store.createResult(
    'owner',
    f.id,
    'image:1',
    mediaInput(asset.id, history.source),
  );
  await f.observer.query(
    "UPDATE mio_canvas_nodes SET output_version=9223372036854775807 WHERE canvas_id=$1 AND node_id='image:1'",
    [f.id],
  );
  const before = await f.snapshot();
  await expect(
    f.store.createResult(
      'owner',
      f.id,
      'image:1',
      mediaInput(asset.id, history.source, '9223372036854775807'),
    ),
  ).rejects.toMatchObject({
    status: 409,
    code: 'OUTPUT_VERSION_CONFLICT',
    currentOutputVersion: '9223372036854775807',
  });
  await expect(
    f.store.selectResult(
      'owner',
      f.id,
      'image:1',
      selection(created.result.resultId, '9223372036854775807'),
    ),
  ).rejects.toMatchObject({
    status: 409,
    code: 'OUTPUT_VERSION_CONFLICT',
    currentOutputVersion: '9223372036854775807',
  });
  await expect(
    f.store.saveCanvas('owner', f.id, {
      requestId: randomUUID(),
      baseRevision: '1',
      document: graph([]),
    }),
  ).rejects.toMatchObject({ status: 409, code: 'OUTPUT_VERSION_EXHAUSTED' });
  expect(await f.snapshot()).toEqual(before);
  expect((await f.page('image:1')).outputVersion).toBe('9223372036854775807');
});

it.each(['canvas', 'project'])(
  'reopens archived %s after a pool restart, replays receipts and blocks new writes',
  async (kind) => {
    const f = await fixture(),
      asset = await readyAsset(f.observer);
    const history = await historySource(f.observer, asset),
      input = mediaInput(asset.id, history.source);
    const created = await f.store.createResult('owner', f.id, 'image:1', input);
    const selectInput = selection(created.result.resultId, '1');
    const selected = await f.store.selectResult('owner', f.id, 'image:1', selectInput);
    const original = await f.page('image:1');
    await f.observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [
      history.historyId,
    ]);
    if (kind === 'canvas')
      await f.observer.query('UPDATE mio_canvases SET archived_at=now() WHERE id=$1', [f.id]);
    else
      await f.observer.query('UPDATE mio_canvas_projects SET archived_at=now() WHERE id=$1', [
        f.project.projectId,
      ]);
    const before = await f.snapshot();
    await f.stop(f.store);
    const reopened = await f.start();
    expect(await reopened.listResults('owner', f.id, 'image:1', new URLSearchParams())).toEqual(
      original,
    );
    expect((await reopened.getCanvas('owner', f.id)).document).toEqual(graph());
    expect(await reopened.createResult('owner', f.id, 'image:1', input)).toEqual(created);
    expect(await reopened.selectResult('owner', f.id, 'image:1', selectInput)).toEqual(selected);
    expect(await reopened.resolveCanvasAssets('owner', f.id, { assetIds: [asset.id] })).toEqual({
      items: [
        {
          assetId: asset.id,
          available: true,
          filename: asset.filename,
          contentType: asset.contentType,
          size: asset.size,
          downloadUrl: 'https://signed.example/' + encodeURIComponent(asset.rawKey),
        },
      ],
    });
    await expect(
      reopened.createResult('owner', f.id, 'image:1', mediaInput(asset.id, history.source, '2')),
    ).rejects.toMatchObject({ status: 404, code: 'CANVAS_NOT_FOUND' });
    await expect(
      reopened.selectResult('owner', f.id, 'image:1', selection(created.result.resultId, '2')),
    ).rejects.toMatchObject({ status: 404, code: 'CANVAS_NOT_FOUND' });
    await expect(
      reopened.saveCanvas('owner', f.id, {
        requestId: randomUUID(),
        baseRevision: '1',
        document: graph([]),
      }),
    ).rejects.toMatchObject({ status: 404, code: 'CANVAS_NOT_FOUND' });
    expect(await f.snapshot()).toEqual(before);
  },
);

it('denies foreign or missing canvases and nodes without changing any durable fact', async () => {
  const f = await fixture();
  const created = await f.store.createResult('owner', f.id, 'text:1', textInput());
  const before = await f.snapshot();
  for (const [owner, canvas] of [
    ['other', f.id],
    ['owner', randomUUID()],
  ]) {
    await expect(
      f.store.createResult(owner!, canvas!, 'text:1', textInput()),
    ).rejects.toMatchObject({ status: 404, code: 'CANVAS_NOT_FOUND' });
    await expect(
      f.store.selectResult(owner!, canvas!, 'text:1', selection(created.result.resultId, '1')),
    ).rejects.toMatchObject({ status: 404, code: 'CANVAS_NOT_FOUND' });
    await expect(
      f.store.listResults(owner!, canvas!, 'text:1', new URLSearchParams()),
    ).rejects.toMatchObject({ status: 404, code: 'NODE_NOT_FOUND' });
    await expect(
      f.store.resolveCanvasAssets(owner!, canvas!, { assetIds: [randomUUID()] }),
    ).rejects.toMatchObject({ status: 404, code: 'CANVAS_NOT_FOUND' });
  }
  await expect(
    f.store.createResult('owner', f.id, 'missing-node', textInput()),
  ).rejects.toMatchObject({ status: 404, code: 'NODE_NOT_FOUND' });
  await expect(
    f.store.selectResult('owner', f.id, 'missing-node', selection(created.result.resultId, '0')),
  ).rejects.toMatchObject({ status: 404, code: 'NODE_NOT_FOUND' });
  expect(await f.snapshot()).toEqual(before);
  expect(f.downloadUrl).not.toHaveBeenCalled();
});

it('transfers a selected 7 MiB text only once when listing 100 later unselected results', async () => {
  const f = await fixture();
  const largeText = 'x'.repeat(7 * 1024 * 1024);
  const selected = await f.store.createResult('owner', f.id, 'text:1', textInput('0', largeText));
  const tiny = [];
  for (let index = 0; index < 100; index++)
    tiny.push(
      await f.store.createResult(
        'owner',
        f.id,
        'text:1',
        textInput(String(index + 1), 'tiny-' + index, false),
      ),
    );
  const transfers: { bytes: number; rows: number }[] = [];
  const original = Pool.prototype.query;
  const spy = vi.spyOn(Pool.prototype, 'query').mockImplementation(function (
    this: Pool,
    ...args: Parameters<Pool['query']>
  ) {
    const result = Reflect.apply(original, this, args);
    const first: unknown = args[0];
    const sql =
      typeof first === 'string'
        ? first
        : first && typeof first === 'object' && 'text' in first
          ? first.text
          : undefined;
    if (
      typeof sql === 'string' &&
      /\b(?:SELECT|WITH)\b/i.test(sql) &&
      sql.includes('mio_canvas_results') &&
      sql.includes('mio_canvas_nodes')
    ) {
      return (result as unknown as Promise<{ rows: unknown[] }>).then((reply) => {
        transfers.push({
          bytes: Buffer.byteLength(JSON.stringify(reply.rows)),
          rows: reply.rows.length,
        });
        return reply;
      });
    }
    return result;
  });
  try {
    const page = await f.page('text:1', new URLSearchParams({ limit: '100' }));
    expect(page.currentResult).toEqual(selected.result);
    expect(page.currentResultId).toBe(selected.result.resultId);
    expect(page.outputVersion).toBe('101');
    expect(page.items).toEqual(tiny.map((r) => r.result).reverse());
    expect(page.nextCursor).toEqual(expect.any(String));
    expect(transfers).toHaveLength(1);
    expect(transfers[0]!.rows).toBe(1);
    expect(transfers[0]!.bytes).toBeLessThan(16 * 1024 * 1024);
  } finally {
    spy.mockRestore();
  }
}, 30000);

it('publishes ready image, video and audio history outputs without inventing library history or signing URLs', async () => {
  const f = await fixture(),
    expected = [];
  for (const type of ['image', 'video', 'audio'] as const) {
    const asset = await readyAsset(f.observer, type);
    const history = await historySource(f.observer, asset);
    const created = await f.store.createResult(
      'owner',
      f.id,
      type + ':1',
      mediaInput(asset.id, history.source),
    );
    expect(created).toEqual({
      nodeInstanceId: expect.any(String),
      outputVersion: '1',
      currentResultId: created.result.resultId,
      result: {
        resultId: expect.any(String),
        nodeType: type,
        assetId: asset.id,
        batchId: created.result.resultId,
        outputIndex: 0,
        createdOutputVersion: '1',
        createdAt: expect.any(String),
      },
    });
    expect((await f.page(type + ':1')).items).toEqual([created.result]);
    expected.push(resultHold(f.id, asset.id, created.result.resultId));
  }
  expect(await f.holds()).toEqual(sortedHolds(expected));
  expect(
    (
      await f.observer.query(`SELECT
    (SELECT count(*)::int FROM mio_library_history) AS histories,
    (SELECT count(*)::int FROM mio_library_outputs) AS outputs,
    (SELECT count(*)::int FROM mio_library_asset_integrity) AS integrity`)
    ).rows[0],
  ).toEqual({ histories: 3, outputs: 3, integrity: 0 });
  expect(f.downloadUrl).not.toHaveBeenCalled();
});

it('requires exact visible history/output/owner/asset correspondence rather than a generic ready asset', async () => {
  const f = await fixture(),
    asset = await readyAsset(f.observer),
    otherAsset = await readyAsset(f.observer);
  const mismatchedOutput = await historySource(f.observer, asset);
  await f.observer.query('UPDATE mio_library_outputs SET asset_id=$2 WHERE id=$1', [
    mismatchedOutput.outputId,
    otherAsset.id,
  ]);
  const deleted = await historySource(f.observer, asset);
  await f.observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [
    deleted.historyId,
  ]);
  const wrongType = await historySource(f.observer, asset);
  await f.observer.query("UPDATE mio_library_history SET media_type='video' WHERE id=$1", [
    wrongType.historyId,
  ]);
  const foreign = await historySource(f.observer, asset, 'other');
  const other = await historySource(f.observer, otherAsset);
  const before = await f.snapshot();
  for (const source of [
    mismatchedOutput.source,
    deleted.source,
    wrongType.source,
    foreign.source,
    other.source,
    { kind: 'generation_history' as const, historyId: randomUUID() },
  ]) {
    await expect(
      f.store.createResult('owner', f.id, 'image:1', mediaInput(asset.id, source)),
    ).rejects.toMatchObject({ status: 409, code: 'RESULT_SOURCE_UNAVAILABLE' });
    expect(await f.snapshot()).toEqual(before);
  }
  const visible = await historySource(f.observer, asset);
  const input = mediaInput(asset.id, visible.source);
  const created = await f.store.createResult('owner', f.id, 'image:1', input);
  await f.observer.query('UPDATE mio_library_history SET deleted_at=now() WHERE id=$1', [
    visible.historyId,
  ]);
  const hidden = await f.snapshot();
  await expect(
    f.store.createResult('owner', f.id, 'image:2', mediaInput(asset.id, visible.source)),
  ).rejects.toMatchObject({ code: 'RESULT_SOURCE_UNAVAILABLE' });
  expect(await f.store.createResult('owner', f.id, 'image:1', input)).toEqual(created);
  expect((await f.page('image:1')).items).toEqual([created.result]);
  expect(
    (await f.store.resolveCanvasAssets('owner', f.id, { assetIds: [asset.id] })).items[0],
  ).toMatchObject({ assetId: asset.id, available: true });
  expect(await f.snapshot()).toEqual(hidden);
});

it('rejects foreign, missing, wrong-type, pending and rawless media before granting any hold', async () => {
  const f = await fixture();
  const sources = [];
  for (const [type, owner, state, raw] of [
    ['image', 'other', 'ready', true],
    ['video', 'owner', 'ready', true],
    ['image', 'owner', 'pending', true],
    ['image', 'owner', 'expired', true],
    ['image', 'owner', 'ready', false],
  ] as const) {
    const asset = await readyAsset(f.observer, type, owner);
    const history = await historySource(f.observer, asset);
    await f.observer.query('UPDATE mio_assets SET state=$2,raw_key=$3 WHERE id=$1', [
      asset.id,
      state,
      raw ? asset.rawKey : null,
    ]);
    sources.push(mediaInput(asset.id, history.source));
  }
  sources.push(mediaInput(randomUUID(), { kind: 'generation_history', historyId: randomUUID() }));
  const before = await f.snapshot();
  for (const input of sources) {
    await expect(f.store.createResult('owner', f.id, 'image:1', input)).rejects.toMatchObject({
      status: 409,
      code: 'RESULT_MEDIA_UNAVAILABLE',
    });
    expect(await f.snapshot()).toEqual(before);
  }
});

it('checks personal item, exact personal hold and every ancestor only for new publication', async () => {
  const f = await fixture(),
    asset = await readyAsset(f.observer);
  const personal = await personalSource(f.observer, asset);
  const input = mediaInput(asset.id, personal.source);
  const created = await f.store.createResult('owner', f.id, 'image:1', input);
  const changes = [
    [
      'UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1',
      'UPDATE mio_personal_folders SET deleted_at=NULL WHERE id=$1',
      personal.parentId,
    ],
    [
      'UPDATE mio_personal_folders SET deleted_at=now() WHERE id=$1',
      'UPDATE mio_personal_folders SET deleted_at=NULL WHERE id=$1',
      personal.folderId,
    ],
    [
      'UPDATE mio_personal_items SET deleted_at=now() WHERE id=$1',
      'UPDATE mio_personal_items SET deleted_at=NULL WHERE id=$1',
      personal.libraryItemId,
    ],
    [
      "UPDATE mio_library_references SET position_key='wrong' WHERE resource_id=$1 AND consumer_kind='personal-library-item'",
      "UPDATE mio_library_references SET position_key='source' WHERE resource_id=$1 AND consumer_kind='personal-library-item'",
      personal.libraryItemId,
    ],
  ];
  for (const [hide, restore, id] of changes) {
    await f.observer.query(hide!, [id]);
    const before = await f.snapshot();
    await expect(
      f.store.createResult('owner', f.id, 'image:2', mediaInput(asset.id, personal.source)),
    ).rejects.toMatchObject({ status: 409, code: 'RESULT_SOURCE_UNAVAILABLE' });
    expect(await f.store.createResult('owner', f.id, 'image:1', input)).toEqual(created);
    expect((await f.page('image:1')).currentResult).toEqual(created.result);
    expect(
      (await f.store.resolveCanvasAssets('owner', f.id, { assetIds: [asset.id] })).items[0],
    ).toMatchObject({ assetId: asset.id, available: true });
    expect(await f.snapshot()).toEqual(before);
    await f.observer.query(restore!, [id]);
  }
  const otherAsset = await readyAsset(f.observer);
  const foreignAsset = await readyAsset(f.observer, 'image', 'other');
  const foreign = await personalSource(f.observer, foreignAsset);
  const before = await f.snapshot();
  for (const [assetId, source] of [
    [otherAsset.id, personal.source],
    [asset.id, foreign.source],
    [asset.id, { kind: 'personal_library', libraryItemId: randomUUID() }],
  ] as [string, ResultSource][])
    await expect(
      f.store.createResult('owner', f.id, 'image:2', mediaInput(assetId, source)),
    ).rejects.toMatchObject({ status: 409, code: 'RESULT_SOURCE_UNAVAILABLE' });
  expect(await f.snapshot()).toEqual(before);
});

it('retains separate result holds for the same asset on multiple nodes and all earlier versions', async () => {
  const f = await fixture(),
    asset = await readyAsset(f.observer),
    newerAsset = await readyAsset(f.observer);
  const history = await historySource(f.observer, asset),
    newerHistory = await historySource(f.observer, newerAsset);
  const first = await f.store.createResult(
    'owner',
    f.id,
    'image:1',
    mediaInput(asset.id, history.source),
  );
  const newer = await f.store.createResult(
    'owner',
    f.id,
    'image:1',
    mediaInput(newerAsset.id, newerHistory.source, '1'),
  );
  const other = await f.store.createResult(
    'owner',
    f.id,
    'image:2',
    mediaInput(asset.id, history.source, '0', false),
  );
  expect(other.currentResultId).toBeNull();
  const expected = sortedHolds([
    resultHold(f.id, asset.id, first.result.resultId),
    resultHold(f.id, newerAsset.id, newer.result.resultId),
    resultHold(f.id, asset.id, other.result.resultId),
  ]);
  expect(await f.holds()).toEqual(expected);
  await f.store.selectResult('owner', f.id, 'image:1', selection(first.result.resultId, '2'));
  expect((await f.page('image:1')).items).toEqual([newer.result, first.result]);
  expect(await f.holds()).toEqual(expected);
  const connected = graph();
  const target = connected.records.find((r) => r.id === 'image:2')!;
  target.x = -500;
  target.props.referenceInputs = [{ sourceId: 'image:1', slot: 0 }];
  connected.businessBindings = [
    {
      id: 'reference:1',
      fromId: 'image:1',
      toId: 'image:2',
      role: 'reference',
      order: 0,
      enabled: true,
    },
  ];
  await f.store.saveCanvas('owner', f.id, {
    requestId: randomUUID(),
    baseRevision: '1',
    document: connected,
  });
  await f.store.saveCanvas('owner', f.id, {
    requestId: randomUUID(),
    baseRevision: '2',
    document: graph(),
  });
  await f.store.saveCanvas('owner', f.id, {
    requestId: randomUUID(),
    baseRevision: '3',
    title: 'title only',
  });
  expect(await f.holds()).toEqual(expected);
  expect(await f.page('image:1')).toMatchObject({
    nodeInstanceId: first.nodeInstanceId,
    outputVersion: '3',
    currentResultId: first.result.resultId,
  });
  expect(await f.page('image:2')).toMatchObject({
    nodeInstanceId: other.nodeInstanceId,
    outputVersion: '1',
    currentResultId: null,
  });
  await f.store.saveCanvas('owner', f.id, {
    requestId: randomUUID(),
    baseRevision: '4',
    document: graph(defaultNodes.filter(([id]) => id !== 'image:1')),
  });
  expect(await f.holds()).toEqual([resultHold(f.id, asset.id, other.result.resultId)]);
  expect((await f.page('image:2')).items).toEqual([other.result]);
  expect(
    await f.store.resolveCanvasAssets('owner', f.id, { assetIds: [asset.id, newerAsset.id] }),
  ).toEqual({
    items: [
      {
        assetId: asset.id,
        available: true,
        filename: asset.filename,
        contentType: asset.contentType,
        size: asset.size,
        downloadUrl: 'https://signed.example/' + encodeURIComponent(asset.rawKey),
      },
      { assetId: newerAsset.id, available: false },
    ],
  });
});

it('preserves result holds, selection, graph and receipts on stale saves and a real failed save commit', async () => {
  const f = await fixture(),
    asset = await readyAsset(f.observer);
  const history = await historySource(f.observer, asset);
  const one = await f.store.createResult(
    'owner',
    f.id,
    'image:1',
    mediaInput(asset.id, history.source),
  );
  const two = await f.store.createResult(
    'owner',
    f.id,
    'image:2',
    mediaInput(asset.id, history.source),
  );
  const requestId = randomUUID();
  const input = { requestId, baseRevision: '1', document: graph([['image:2', 'image']]) };
  const before = await f.snapshot();
  await expect(
    f.store.saveCanvas('owner', f.id, { ...input, baseRevision: '0' }),
  ).rejects.toMatchObject({ status: 409, code: 'REVISION_CONFLICT', currentRevision: '1' });
  expect(await f.snapshot()).toEqual(before);
  await f.observer
    .query(`CREATE FUNCTION reject_result_graph_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'isolated-result-save-receipt-failure'; END $$;
    CREATE TRIGGER reject_result_graph_receipt BEFORE INSERT ON mio_canvas_requests
    FOR EACH ROW WHEN (NEW.operation LIKE 'canvas-save:%')
    EXECUTE FUNCTION reject_result_graph_receipt()`);
  await expect(f.store.saveCanvas('owner', f.id, input)).rejects.toThrow(
    'isolated-result-save-receipt-failure',
  );
  expect(await f.snapshot()).toEqual(before);
  expect((await f.page('image:1')).currentResult).toEqual(one.result);
  expect(await f.holds()).toEqual(
    sortedHolds([
      resultHold(f.id, asset.id, one.result.resultId),
      resultHold(f.id, asset.id, two.result.resultId),
    ]),
  );
  await f.observer.query('DROP TRIGGER reject_result_graph_receipt ON mio_canvas_requests');
  expect((await f.store.saveCanvas('owner', f.id, input)).revision).toBe('2');
  expect(await f.holds()).toEqual([resultHold(f.id, asset.id, two.result.resultId)]);
  await expect(f.page('image:1')).rejects.toMatchObject({ status: 404, code: 'NODE_NOT_FOUND' });
});

it('rolls back a result and its version when its hold or subsequent receipt insert fails', async () => {
  const f = await fixture(),
    asset = await readyAsset(f.observer);
  const history = await historySource(f.observer, asset),
    input = mediaInput(asset.id, history.source);
  const before = await f.snapshot();
  await f.observer
    .query(`CREATE FUNCTION reject_canvas_result_hold() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'isolated-result-hold-failure'; END $$;
    CREATE TRIGGER reject_canvas_result_hold BEFORE INSERT ON mio_library_references
    FOR EACH ROW WHEN (NEW.consumer_kind='canvas-result') EXECUTE FUNCTION reject_canvas_result_hold()`);
  await expect(f.store.createResult('owner', f.id, 'image:1', input)).rejects.toThrow(
    'isolated-result-hold-failure',
  );
  expect(await f.snapshot()).toEqual(before);
  await f.observer.query('DROP TRIGGER reject_canvas_result_hold ON mio_library_references');
  const first = await f.store.createResult('owner', f.id, 'image:1', input);
  expect(first.outputVersion).toBe('1');
  const published = await f.snapshot();
  await f.observer
    .query(`CREATE FUNCTION reject_canvas_result_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'isolated-result-receipt-failure'; END $$;
    CREATE TRIGGER reject_canvas_result_receipt BEFORE INSERT ON mio_canvas_requests
    FOR EACH ROW EXECUTE FUNCTION reject_canvas_result_receipt()`);
  const secondInput = mediaInput(asset.id, history.source, '1');
  await expect(f.store.createResult('owner', f.id, 'image:1', secondInput)).rejects.toThrow(
    'isolated-result-receipt-failure',
  );
  expect(await f.snapshot()).toEqual(published);
  const selectInput = selection(first.result.resultId, '1');
  await expect(f.store.selectResult('owner', f.id, 'image:1', selectInput)).rejects.toThrow(
    'isolated-result-receipt-failure',
  );
  expect(await f.snapshot()).toEqual(published);
  await f.observer.query('DROP TRIGGER reject_canvas_result_receipt ON mio_canvas_requests');
  const second = await f.store.createResult('owner', f.id, 'image:1', secondInput);
  expect(second).toMatchObject({ outputVersion: '2', currentResultId: second.result.resultId });
  expect(await f.holds()).toEqual(
    sortedHolds([
      resultHold(f.id, asset.id, first.result.resultId),
      resultHold(f.id, asset.id, second.result.resultId),
    ]),
  );
});

it('rejects stale versions and old results after deleting and readding the same record ID', async () => {
  const f = await fixture(),
    asset = await readyAsset(f.observer);
  const history = await historySource(f.observer, asset),
    input = mediaInput(asset.id, history.source);
  const first = await f.store.createResult('owner', f.id, 'image:1', input);
  await f.store.createResult('owner', f.id, 'image:1', mediaInput(asset.id, history.source, '1'));
  const oldPage = await f.page('image:1', new URLSearchParams({ limit: '1' }));
  expect(oldPage.nextCursor).toEqual(expect.any(String));
  await f.store.saveCanvas('owner', f.id, {
    requestId: randomUUID(),
    baseRevision: '1',
    document: graph(defaultNodes.filter(([id]) => id !== 'image:1')),
  });
  const removed = await f.snapshot();
  await expect(f.page('image:1')).rejects.toMatchObject({ status: 404, code: 'NODE_NOT_FOUND' });
  await expect(
    f.store.createResult('owner', f.id, 'image:1', mediaInput(asset.id, history.source, '2')),
  ).rejects.toMatchObject({ status: 404, code: 'NODE_NOT_FOUND' });
  expect(await f.store.createResult('owner', f.id, 'image:1', input)).toEqual(first);
  expect(await f.snapshot()).toEqual(removed);
  expect(await f.holds()).toEqual([]);
  expect(
    (
      await f.observer.query(
        'SELECT active,output_version,current_result_id FROM mio_canvas_nodes WHERE canvas_id=$1 AND node_id=$2',
        [f.id, 'image:1'],
      )
    ).rows,
  ).toEqual([{ active: false, output_version: '3', current_result_id: null }]);
  await f.store.saveCanvas('owner', f.id, {
    requestId: randomUUID(),
    baseRevision: '2',
    document: graph(),
  });
  const readded = await f.page('image:1');
  expect(readded).toEqual({
    nodeInstanceId: expect.any(String),
    nodeType: 'image',
    outputVersion: '4',
    currentResultId: null,
    currentResult: null,
    items: [],
    nextCursor: null,
  });
  expect(readded.nodeInstanceId).not.toBe(first.nodeInstanceId);
  const before = await f.snapshot();
  await expect(
    f.store.createResult('owner', f.id, 'image:1', mediaInput(asset.id, history.source, '2')),
  ).rejects.toMatchObject({
    status: 409,
    code: 'OUTPUT_VERSION_CONFLICT',
    currentOutputVersion: '4',
  });
  await expect(
    f.store.selectResult('owner', f.id, 'image:1', selection(first.result.resultId, '4')),
  ).rejects.toMatchObject({ status: 404, code: 'RESULT_NOT_FOUND' });
  await expect(
    f.page('image:1', new URLSearchParams({ cursor: oldPage.nextCursor! })),
  ).rejects.toMatchObject({ status: 400, code: 'CURSOR_INVALID' });
  expect(await f.store.createResult('owner', f.id, 'image:1', input)).toEqual(first);
  expect(await f.snapshot()).toEqual(before);
  const fresh = await f.store.createResult(
    'owner',
    f.id,
    'image:1',
    mediaInput(asset.id, history.source, '4'),
  );
  expect(fresh).toMatchObject({ nodeInstanceId: readded.nodeInstanceId, outputVersion: '5' });
  expect(await f.holds()).toEqual([resultHold(f.id, asset.id, fresh.result.resultId)]);
});

it('replaces the node incarnation on type changes and releases only its obsolete media results', async () => {
  const f = await fixture(),
    asset = await readyAsset(f.observer);
  const history = await historySource(f.observer, asset);
  const old = await f.store.createResult(
    'owner',
    f.id,
    'image:1',
    mediaInput(asset.id, history.source),
  );
  const retained = await f.store.createResult(
    'owner',
    f.id,
    'image:2',
    mediaInput(asset.id, history.source),
  );
  const changed = graph(defaultNodes.map(([id, type]) => [id, id === 'image:1' ? 'text' : type]));
  await f.store.saveCanvas('owner', f.id, {
    requestId: randomUUID(),
    baseRevision: '1',
    document: changed,
  });
  const current = await f.page('image:1');
  expect(current).toMatchObject({
    nodeType: 'text',
    outputVersion: '3',
    currentResult: null,
    items: [],
  });
  expect(current.nodeInstanceId).not.toBe(old.nodeInstanceId);
  expect(await f.holds()).toEqual([resultHold(f.id, asset.id, retained.result.resultId)]);
  const before = await f.snapshot();
  await expect(
    f.store.createResult('owner', f.id, 'image:1', mediaInput(asset.id, history.source, '3')),
  ).rejects.toMatchObject({ status: 400, code: 'RESULT_TYPE_INVALID' });
  await expect(
    f.store.selectResult('owner', f.id, 'image:1', selection(old.result.resultId, '3')),
  ).rejects.toMatchObject({ status: 404, code: 'RESULT_NOT_FOUND' });
  await expect(
    f.store.createResult('owner', f.id, 'image:2', textInput('1')),
  ).rejects.toMatchObject({ status: 400, code: 'RESULT_TYPE_INVALID' });
  expect(await f.snapshot()).toEqual(before);
  const text = await f.store.createResult('owner', f.id, 'image:1', textInput('3'));
  expect(text.outputVersion).toBe('4');
  await f.store.saveCanvas('owner', f.id, {
    requestId: randomUUID(),
    baseRevision: '2',
    document: graph(),
  });
  const restored = await f.page('image:1');
  expect(restored).toMatchObject({
    nodeType: 'image',
    outputVersion: '6',
    currentResult: null,
    items: [],
  });
  expect(restored.nodeInstanceId).not.toBe(text.nodeInstanceId);
  await expect(
    f.store.selectResult('owner', f.id, 'image:1', selection(text.result.resultId, '6')),
  ).rejects.toMatchObject({ status: 404, code: 'RESULT_NOT_FOUND' });
  expect(
    (
      await f.store.createResult(
        'owner',
        f.id,
        'image:1',
        mediaInput(asset.id, history.source, '6'),
      )
    ).outputVersion,
  ).toBe('7');
});

it('serializes identical publication and selection requests across independent pools', async () => {
  const f = await fixture(),
    other = await f.start(),
    asset = await readyAsset(f.observer);
  const history = await historySource(f.observer, asset),
    input = mediaInput(asset.id, history.source);
  const replies = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      (i % 2 ? other : f.store).createResult('owner', f.id, 'image:1', input),
    ),
  );
  const first = replies[0]!;
  for (const reply of replies) expect(reply).toEqual(first);
  expect(first.outputVersion).toBe('1');
  expect(await f.holds()).toEqual([resultHold(f.id, asset.id, first.result.resultId)]);
  const selectInput = selection(first.result.resultId, '1');
  const selections = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      (i % 2 ? other : f.store).selectResult('owner', f.id, 'image:1', selectInput),
    ),
  );
  for (const selected of selections)
    expect(selected).toEqual({
      nodeInstanceId: first.nodeInstanceId,
      outputVersion: '2',
      currentResultId: first.result.resultId,
      result: first.result,
    });
  const latest = await other.createResult(
    'owner',
    f.id,
    'image:1',
    mediaInput(asset.id, history.source, '2'),
  );
  const before = await f.snapshot();
  expect(await other.createResult('owner', f.id, 'image:1', input)).toEqual(first);
  expect(await f.store.selectResult('owner', f.id, 'image:1', selectInput)).toEqual(selections[0]);
  await expect(
    other.selectResult('owner', f.id, 'image:1', {
      ...selectInput,
      resultId: latest.result.resultId,
    }),
  ).rejects.toMatchObject({ status: 409, code: 'REQUEST_CONFLICT' });
  expect(await f.snapshot()).toEqual(before);
  expect((await f.page('image:1')).items).toEqual([latest.result, first.result]);
  expect(
    (
      await f.observer.query(
        'SELECT request_id,count(*)::int AS n FROM mio_canvas_requests WHERE request_id=ANY($1::uuid[]) GROUP BY request_id ORDER BY request_id',
        [[input.requestId, selectInput.requestId]],
      )
    ).rows,
  ).toEqual(
    [input.requestId, selectInput.requestId].sort().map((request_id) => ({ request_id, n: 1 })),
  );
});

it('commits exactly one competing request at an expected version across pools', async () => {
  const f = await fixture(),
    other = await f.start();
  const a = await readyAsset(f.observer),
    b = await readyAsset(f.observer);
  const ah = await historySource(f.observer, a),
    bh = await historySource(f.observer, b);
  const inputs = [mediaInput(a.id, ah.source), mediaInput(b.id, bh.source)];
  const results = await Promise.allSettled([
    f.store.createResult('owner', f.id, 'image:1', inputs[0]),
    other.createResult('owner', f.id, 'image:1', inputs[1]),
  ]);
  const successes = results.filter((r) => r.status === 'fulfilled');
  const failures = results.filter((r) => r.status === 'rejected');
  expect(successes).toHaveLength(1);
  expect(failures).toHaveLength(1);
  expect(failures[0]!.reason).toMatchObject({
    status: 409,
    code: 'OUTPUT_VERSION_CONFLICT',
    currentOutputVersion: '1',
  });
  const winner = successes[0]!.value;
  expect(winner.outputVersion).toBe('1');
  expect((await f.page('image:1')).items).toEqual([winner.result]);
  const winnerIndex = results.findIndex((r) => r.status === 'fulfilled');
  expect(await f.holds()).toEqual([
    resultHold(f.id, inputs[winnerIndex]!.assetId, winner.result.resultId),
  ]);
  expect(
    (
      await f.observer.query(
        'SELECT request_id FROM mio_canvas_requests WHERE request_id=ANY($1::uuid[])',
        [inputs.map((i) => i.requestId)],
      )
    ).rows,
  ).toEqual([{ request_id: inputs[winnerIndex]!.requestId }]);
  const loser = inputs[1 - winnerIndex]!;
  const retried = await other.createResult('owner', f.id, 'image:1', {
    ...loser,
    expectedOutputVersion: '1',
  });
  expect(retried.outputVersion).toBe('2');
  expect(await f.holds()).toHaveLength(2);
});

it('rejects changed input under one racing request ID and scopes the same key to node and operation', async () => {
  const f = await fixture(),
    other = await f.start(),
    requestId = randomUUID();
  const inputs = [textInput('0', 'one'), textInput('0', 'two')].map((i) => ({ ...i, requestId }));
  const results = await Promise.allSettled([
    f.store.createResult('owner', f.id, 'text:1', inputs[0]),
    other.createResult('owner', f.id, 'text:1', inputs[1]),
  ]);
  const successes = results.filter((r) => r.status === 'fulfilled');
  const failures = results.filter((r) => r.status === 'rejected');
  expect(successes).toHaveLength(1);
  expect(failures).toHaveLength(1);
  expect(failures[0]!.reason).toMatchObject({ status: 409, code: 'REQUEST_CONFLICT' });
  const first = successes[0]!.value;
  expect((await f.page()).items).toEqual([first.result]);
  const second = await other.createResult('owner', f.id, 'text:2', inputs[0]);
  expect(second.result.resultId).not.toBe(first.result.resultId);
  expect(second.outputVersion).toBe('1');
  const selectInput = { requestId, expectedOutputVersion: '1', resultId: first.result.resultId };
  expect((await other.selectResult('owner', f.id, 'text:1', selectInput)).outputVersion).toBe('2');
  const before = await f.snapshot();
  await expect(
    f.store.selectResult('owner', f.id, 'text:1', selection(second.result.resultId, '2')),
  ).rejects.toMatchObject({ status: 404, code: 'RESULT_NOT_FOUND' });
  expect(await f.snapshot()).toEqual(before);
});

it('paginates large complete texts by bytes without skipping retained results', async () => {
  const f = await fixture(),
    text = '中文正文'.repeat(100000);
  const results = [];
  for (let i = 0; i < 4; i++)
    results.push(
      await f.store.createResult('owner', f.id, 'text:1', textInput(String(i), text, false)),
    );
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await f.page(
      'text:1',
      new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) }),
    );
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toEqual(results[results.length - 1 - seen.length]!.result);
    expect(page.items[0]).toHaveProperty('text', text);
    seen.push(page.items[0]!.resultId);
    cursor = page.nextCursor;
  } while (cursor);
  expect(seen).toEqual(results.map((r) => r.result.resultId).reverse());
  expect(new Set(seen).size).toBe(4);
});
