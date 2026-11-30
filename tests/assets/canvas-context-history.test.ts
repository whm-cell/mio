import { createHmac, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { HttpError } from '@mio/foundation/errors';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { canvasSchemaSQL } from '../../src/canvas/schema.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import {
  createHistoryStore,
  HistoryContextError,
  HistoryCursorError,
} from '../../src/asset-library/history.ts';
import { authDatabase } from '../support/auth-database.ts';

const secret = 'isolated-canvas-context-history';
const owner = 'canvas-owner';
const page = { mediaType: null, limit: 100 };
type Context = { canvasId: string; projectId: string; nodeId: string; instanceId: string };
type Store = Awaited<ReturnType<typeof createHistoryStore>>;

async function fixture(options: { canvas?: boolean; generation?: boolean } = {}) {
  const database = await authDatabase();
  const pool = new Pool({ connectionString: database.url });
  const stores: Store[] = [];
  onTestFinished(async () => {
    for (const store of stores) await store.close();
    await pool.end();
    await database.close();
  });
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  if (options.canvas !== false) await pool.query(canvasSchemaSQL);
  if (options.generation !== false) await pool.query(generationSchemaSQL);
  const signer = vi.fn((key: string) => `https://original.example/${key}`);
  const readonlyURL = new URL(database.url);
  readonlyURL.searchParams.set(
    'options',
    `${readonlyURL.searchParams.get('options')} -cdefault_transaction_read_only=on`,
  );
  const store = await createHistoryStore(readonlyURL.toString(), secret, { downloadUrl: signer });
  stores.push(store);
  return { pool, store, signer };
}

async function context(pool: Pool, user = owner, nodeId = '原始节点/百分号%') {
  const projectId = randomUUID(),
    canvasId = randomUUID(),
    instanceId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO mio_canvas_projects(id,owner_id,name,name_key,first_canvas_id)
       VALUES($1,$2,'最初项目','最初项目',$3)`,
      [projectId, user, canvasId],
    );
    await client.query(
      `INSERT INTO mio_canvases(id,project_id,owner_id,title,title_key,document)
       VALUES($1,$2,$3,'最初画布','最初画布','{"records":[]}')`,
      [canvasId, projectId, user],
    );
    await client.query(
      `INSERT INTO mio_canvas_nodes(canvas_id,owner_id,node_id,instance_id,node_type)
       VALUES($1,$2,$3,$4,'image')`,
      [canvasId, user, nodeId, instanceId],
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  return { projectId, canvasId, nodeId, instanceId };
}

// Listing fixture only: directly seed durable execution -> real job -> output ->
// history. Actual admission and producer publication are verified by their owners.
async function history(
  pool: Pool,
  input: {
    context?: Context;
    owner?: string;
    jobOwner?: string;
    intentOwner?: string;
    completedAt?: string | null;
    sequence?: string;
    revision?: string;
    source?: Record<string, unknown>;
    sourceKind?: string;
    mediaType?: string;
    linkJob?: boolean;
    assetOwner?: string;
  } = {},
) {
  const user = input.owner ?? owner;
  const assetId = randomUUID(),
    outputId = randomUUID(),
    historyId = randomUUID(),
    jobId = randomUUID();
  const generationRequestId = randomUUID(),
    executionId = randomUUID();
  const source = input.source ?? {
    module: 'canvas',
    contextType: 'canvas',
    projectId: input.context?.projectId,
    canvasId: input.context?.canvasId,
    nodeId: input.context?.nodeId,
    nodeInstanceId: input.context?.instanceId,
    projectName: '最初项目',
    canvasName: '最初画布',
    contextName: '最初节点',
    sourceName: '最初生成来源',
  };
  const completedAt = input.completedAt === undefined ? '2026-11-01T00:00:00Z' : input.completedAt;
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
     VALUES($1,$2,'original.png','image/png',23597725,$3,$4,'ready',now())`,
    [assetId, input.assetOwner ?? user, `stage/${assetId}`, `raw/${assetId}`],
  );
  if (input.context) {
    await pool.query(
      `INSERT INTO mio_canvas_image_executions(id,owner_id,project_id,canvas_id,node_id,node_instance_id,
       request_id,input_hash,generation_request_id,base_revision,expected_output_version,model_ref,parameters,input_snapshot,source_snapshot)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,0,0,'fixture-model','{}','{}',$10)`,
      [
        executionId,
        input.intentOwner ?? user,
        input.context.projectId,
        input.context.canvasId,
        input.context.nodeId,
        input.context.instanceId,
        randomUUID(),
        'a'.repeat(64),
        generationRequestId,
        JSON.stringify(source),
      ],
    );
  }
  if (input.linkJob !== false)
    await pool.query(
      `INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,state) VALUES($1,$2,$3,'fixture','{}','completed')`,
      [jobId, input.jobOwner ?? user, generationRequestId],
    );
  await pool.query(
    `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id,completed_at)
     VALUES($1,$2,$3,$4,0,$5,$6)`,
    [outputId, user, input.sourceKind ?? 'image', jobId, assetId, completedAt],
  );
  if (input.sequence)
    await pool.query(
      "SELECT setval(pg_get_serial_sequence('mio_library_history','sequence'),$1::bigint,false)",
      [input.sequence],
    );
  await pool.query(
    `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,completed_at,source_snapshot,revision)
     VALUES($1,$2,$3,$4,'首次作品名.png',$5,$6,$7,$8)`,
    [
      historyId,
      user,
      outputId,
      assetId,
      input.mediaType ?? 'image',
      completedAt,
      JSON.stringify(source),
      input.revision ?? '0',
    ],
  );
  return { assetId, outputId, historyId, jobId, executionId };
}

async function metadata(pool: Pool) {
  const tables = [
    'mio_library_history',
    'mio_library_outputs',
    'mio_library_references',
    'mio_canvas_image_executions',
  ];
  const rows = [];
  for (const table of tables)
    rows.push((await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY id`)).rows);
  return rows;
}

it('returns the same real history IDs and projection globally and in owned canvas context, without writes', async () => {
  const { pool, store, signer } = await fixture();
  const origin = await context(pool);
  const item = await history(pool, { context: origin, revision: '9007199254740993' });
  const before = await metadata(pool);
  const global = await store.list(owner, page);
  const local = await store.listCanvas(owner, origin.canvasId, page);
  expect(local.items).toEqual(global.items);
  expect(local.items).toHaveLength(1);
  expect(local.items[0]).toEqual({
    historyId: item.historyId,
    assetId: item.assetId,
    displayName: '首次作品名.png',
    mediaType: 'image',
    completedAt: '2026-11-01T00:00:00.000Z',
    source: {
      projectName: '最初项目',
      canvasName: '最初画布',
      contextName: '最初节点',
      sourceName: '最初生成来源',
      sourceDeleted: false,
    },
    revision: '9007199254740993',
    original: {
      contentType: 'image/png',
      sizeBytes: 23597725,
      downloadUrl: `https://original.example/raw/${item.assetId}`,
    },
    thumbnail: null,
  });
  expect(local.nextCursor).toBeNull();
  expect(signer).toHaveBeenCalledTimes(2);
  expect(await metadata(pool)).toEqual(before);
  signer.mockImplementation(() => {
    throw new Error('SIGNING_UNAVAILABLE');
  });
  const degraded = await store.listCanvas(owner, origin.canvasId, page);
  expect(degraded.items[0]).toMatchObject({
    historyId: item.historyId,
    original: { downloadUrl: null },
  });
});

it('excludes forged source snapshots, unrelated manual/imported results and mismatched producer ownership', async () => {
  const { pool, store } = await fixture();
  const origin = await context(pool);
  const foreign = await context(pool, 'foreign');
  const real = await history(pool, { context: origin });
  const forged = await history(pool, {
    source: {
      module: 'canvas',
      canvasId: origin.canvasId,
      nodeId: origin.nodeId,
      sourceName: '伪造',
    },
  });
  await history(pool, { context: origin, linkJob: false });
  await history(pool, { context: origin, sourceKind: 'video' });
  await history(pool, { context: origin, jobOwner: 'foreign' });
  await history(pool, { context: origin, intentOwner: 'foreign' });
  await history(pool, { context: foreign, owner: 'foreign' });
  await history(pool, { context: origin, assetOwner: 'foreign' });
  // An arbitrary result/hold imported from history is a current selection, not its producer origin.
  const resultId = randomUUID();
  await pool.query(
    `INSERT INTO mio_canvas_results(id,canvas_id,owner_id,node_instance_id,node_type,asset_id,batch_id,created_output_version)
    VALUES($1,$2,$3,$4,'image',$5,$6,1)`,
    [resultId, origin.canvasId, owner, origin.instanceId, forged.assetId, randomUUID()],
  );
  await pool.query(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
    VALUES($1,$2,$3,'canvas-result',$4,'source')`,
    [randomUUID(), owner, forged.assetId, resultId],
  );
  const local = await store.listCanvas(owner, origin.canvasId, page);
  expect(local.items.map((i) => i.historyId)).toEqual([real.historyId]);
  expect((await store.list(owner, page)).items.map((i) => i.historyId)).toContain(forged.historyId);
});

it('keeps frozen source names through rename/archive and derives deletion from original node incarnation', async () => {
  const { pool, store } = await fixture();
  const origin = await context(pool);
  const item = await history(pool, {
    context: origin,
    source: {
      projectName: '首次项目',
      canvasName: '首次画布',
      contextName: '首次节点',
      sourceName: '首次来源',
      sourceDeleted: true,
    },
  });
  const original = (
    await pool.query('SELECT source_snapshot FROM mio_library_history WHERE id=$1', [
      item.historyId,
    ])
  ).rows;
  await pool.query(
    "UPDATE mio_canvas_projects SET name='重命名项目',archived_at=now() WHERE id=$1",
    [origin.projectId],
  );
  await pool.query("UPDATE mio_canvases SET title='重命名画布',archived_at=now() WHERE id=$1", [
    origin.canvasId,
  ]);
  const opts = { ...page, nodeId: origin.nodeId };
  expect((await store.listCanvas(owner, origin.canvasId, opts)).items[0]?.source).toEqual({
    projectName: '首次项目',
    canvasName: '首次画布',
    contextName: '首次节点',
    sourceName: '首次来源',
    sourceDeleted: true,
  });
  await pool.query('UPDATE mio_canvas_nodes SET active=false WHERE canvas_id=$1', [
    origin.canvasId,
  ]);
  expect((await store.listCanvas(owner, origin.canvasId, opts)).items[0]).toMatchObject({
    historyId: item.historyId,
    source: { sourceDeleted: true },
  });
  await pool.query('UPDATE mio_canvas_nodes SET active=true,instance_id=$2 WHERE canvas_id=$1', [
    origin.canvasId,
    randomUUID(),
  ]);
  expect((await store.listCanvas(owner, origin.canvasId, opts)).items[0]).toMatchObject({
    historyId: item.historyId,
    source: { sourceDeleted: true },
  });
  expect((await store.list(owner, page)).items[0]?.source.sourceDeleted).toBe(true);
  await pool.query('DELETE FROM mio_canvas_nodes WHERE canvas_id=$1', [origin.canvasId]);
  expect((await store.listCanvas(owner, origin.canvasId, opts)).items[0]?.historyId).toBe(
    item.historyId,
  );
  expect(
    (
      await pool.query('SELECT source_snapshot FROM mio_library_history WHERE id=$1', [
        item.historyId,
      ])
    ).rows,
  ).toEqual(original);
});

it('shares deletion/revision state across both lists and retains deleted anchors for continuation', async () => {
  const { pool, store } = await fixture();
  const origin = await context(pool);
  const first = await history(pool, { context: origin, completedAt: '2026-11-02T00:00:00Z' });
  const second = await history(pool, { context: origin });
  const start = await store.listCanvas(owner, origin.canvasId, { ...page, limit: 1 });
  expect(start.items[0]?.historyId).toBe(first.historyId);
  await pool.query(
    'UPDATE mio_library_history SET deleted_at=now(),revision=revision+1 WHERE id=$1',
    [first.historyId],
  );
  expect((await store.list(owner, page)).items.map((i) => i.historyId)).toEqual([second.historyId]);
  expect(
    (await store.listCanvas(owner, origin.canvasId, page)).items.map((i) => i.historyId),
  ).toEqual([second.historyId]);
  const next = await store.listCanvas(owner, origin.canvasId, {
    ...page,
    limit: 1,
    cursor: start.nextCursor!,
  });
  expect(next.items.map((i) => i.historyId)).toEqual([second.historyId]);
  await pool.query('UPDATE mio_library_history SET deleted_at=NULL WHERE id=$1', [first.historyId]);
  expect((await store.listCanvas(owner, origin.canvasId, page)).items[0]?.revision).toBe('1');
});

it('preserves exact microsecond, bigint sequence and null completion ordering', async () => {
  const { pool, store } = await fixture();
  const origin = await context(pool);
  const a = await history(pool, {
    context: origin,
    completedAt: null,
    sequence: '9007199254740992',
  });
  const b = await history(pool, {
    context: origin,
    completedAt: '2026-11-02T00:00:00.000002Z',
    sequence: '9007199254740993',
  });
  const c = await history(pool, {
    context: origin,
    completedAt: '2026-11-02T00:00:00.000001Z',
    sequence: '9007199254740994',
  });
  const d = await history(pool, {
    context: origin,
    completedAt: null,
    sequence: '9007199254740995',
  });
  const e = await history(pool, {
    context: origin,
    completedAt: '2026-11-02T00:00:00.000002Z',
    sequence: '9007199254740996',
  });
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const result = await store.listCanvas(owner, origin.canvasId, {
      ...page,
      limit: 1,
      ...(cursor ? { cursor } : {}),
    });
    seen.push(...result.items.map((i) => i.historyId));
    cursor = result.nextCursor ?? undefined;
  } while (cursor);
  expect(seen).toEqual([e.historyId, b.historyId, c.historyId, d.historyId, a.historyId]);
});

it('isolates canvas cursors from global, other canvas, node, owner and media scopes', async () => {
  const { pool, store } = await fixture();
  const origin = await context(pool),
    other = await context(pool),
    foreign = await context(pool, 'foreign');
  await history(pool, { context: origin });
  await history(pool, { context: origin });
  const first = await store.listCanvas(owner, origin.canvasId, { ...page, limit: 1 });
  expect(first.nextCursor).toBeTypeOf('string');
  const cursor = first.nextCursor!;
  await expect(store.list(owner, { ...page, cursor })).rejects.toBeInstanceOf(HistoryCursorError);
  await expect(store.listCanvas(owner, other.canvasId, { ...page, cursor })).rejects.toBeInstanceOf(
    HistoryCursorError,
  );
  await expect(
    store.listCanvas(owner, origin.canvasId, { ...page, nodeId: origin.nodeId, cursor }),
  ).rejects.toBeInstanceOf(HistoryCursorError);
  await expect(
    store.listCanvas('foreign', foreign.canvasId, { ...page, cursor }),
  ).rejects.toBeInstanceOf(HistoryCursorError);
  await expect(
    store.listCanvas(owner, origin.canvasId, { ...page, mediaType: 'image', cursor }),
  ).rejects.toBeInstanceOf(HistoryCursorError);
  const node = await store.listCanvas(owner, origin.canvasId, {
    ...page,
    nodeId: origin.nodeId,
    limit: 1,
  });
  await expect(
    store.listCanvas(owner, origin.canvasId, { ...page, cursor: node.nextCursor! }),
  ).rejects.toBeInstanceOf(HistoryCursorError);
  await expect(
    store.listCanvas(owner, origin.canvasId, {
      ...page,
      nodeId: 'another',
      cursor: node.nextCursor!,
    }),
  ).rejects.toBeInstanceOf(HistoryCursorError);
  expect(
    (
      await store.listCanvas(owner, origin.canvasId, {
        ...page,
        nodeId: origin.nodeId,
        cursor: node.nextCursor!,
      })
    ).items,
  ).toHaveLength(1);
  const global = await store.list(owner, { ...page, limit: 1 });
  await expect(
    store.listCanvas(owner, origin.canvasId, { ...page, cursor: global.nextCursor! }),
  ).rejects.toBeInstanceOf(HistoryCursorError);
  const [body, mac] = global.nextCursor!.split('.');
  expect(mac).toBe(
    createHmac('sha256', secret)
      .update(JSON.stringify(['asset-history-v1', owner, body]))
      .digest('base64url'),
  );
  expect(JSON.parse(Buffer.from(body!, 'base64url').toString())).toEqual([
    global.items[0]!.historyId,
    null,
  ]);
});

it('rejects malformed and missing-anchor context cursors', async () => {
  const { pool, store } = await fixture();
  const origin = await context(pool);
  const make = (bodyValue: unknown) => {
    const body = Buffer.from(JSON.stringify(bodyValue)).toString('base64url');
    const mac = createHmac('sha256', secret)
      .update(JSON.stringify(['asset-canvas-history-v1', owner, origin.canvasId, null, body]))
      .digest('base64url');
    return `${body}.${mac}`;
  };
  for (const cursor of [
    'bad',
    'a.b',
    'x'.repeat(513),
    make({}),
    make(['not-uuid', null]),
    make([randomUUID(), 'video']),
    make([randomUUID(), null]),
  ])
    await expect(
      store.listCanvas(owner, origin.canvasId, { ...page, cursor }),
    ).rejects.toBeInstanceOf(HistoryCursorError);
  const item = await history(pool, { context: origin });
  const forged = make([item.historyId, null]);
  await pool.query('UPDATE mio_image_jobs SET request_id=$2 WHERE id=$1', [
    item.jobId,
    randomUUID(),
  ]);
  await expect(
    store.listCanvas(owner, origin.canvasId, { ...page, cursor: forged }),
  ).rejects.toBeInstanceOf(HistoryCursorError);
});

it('proves actual context ownership including project ownership before returning even an empty list', async () => {
  const { pool, store, signer } = await fixture();
  const origin = await context(pool),
    foreign = await context(pool, 'foreign');
  expect(await store.listCanvas(owner, origin.canvasId, page)).toEqual({
    items: [],
    nextCursor: null,
  });
  for (const canvasId of [randomUUID(), foreign.canvasId, 'invalid']) {
    const result = store.listCanvas(owner, canvasId, page);
    await expect(result).rejects.toBeInstanceOf(HistoryContextError);
    await expect(result).rejects.toBeInstanceOf(HttpError);
    await expect(result).rejects.toMatchObject({ status: 404, code: 'CANVAS_NOT_FOUND' });
  }
  expect(signer).not.toHaveBeenCalled();
});

it.each(['image', 'video', 'audio'] as const)(
  'filters %s without allowing history rows from other contexts',
  async (mediaType) => {
    const { pool, store } = await fixture();
    const origin = await context(pool),
      other = await context(pool);
    const selected = await history(pool, { context: origin });
    await history(pool, { context: other, mediaType });
    const result = await store.listCanvas(owner, origin.canvasId, { ...page, mediaType });
    expect(result.items.map((i) => i.historyId)).toEqual(
      mediaType === 'image' ? [selected.historyId] : [],
    );
  },
);

it.each(['neither', 'canvas-only', 'jobs-only', 'intent-missing'] as const)(
  'keeps legacy global history available with %s deployment tables',
  async (shape) => {
    const hasCanvas = shape === 'canvas-only' || shape === 'intent-missing';
    const { pool, store } = await fixture({
      canvas: hasCanvas,
      generation: shape === 'jobs-only' || shape === 'intent-missing',
    });
    let origin: Context | undefined;
    if (hasCanvas) origin = await context(pool);
    if (shape === 'intent-missing') await pool.query('DROP TABLE mio_canvas_image_executions');
    const item = await history(pool, {
      linkJob: shape === 'jobs-only' || shape === 'intent-missing',
      source: { sourceName: '旧列表', projectName: '旧项目' },
    });
    const global = await store.list(owner, page);
    expect(global.items[0]).toMatchObject({
      historyId: item.historyId,
      source: { sourceName: '旧列表', projectName: '旧项目' },
    });
    expect(global.items[0]?.source).not.toHaveProperty('sourceDeleted');
    if (origin)
      expect(await store.listCanvas(owner, origin.canvasId, page)).toEqual({
        items: [],
        nextCursor: null,
      });
    else
      await expect(store.listCanvas(owner, randomUUID(), page)).rejects.toMatchObject({
        status: 404,
        code: 'CANVAS_NOT_FOUND',
      });
  },
);

it('derives sourceDeleted globally when the original project and canvas no longer exist', async () => {
  const { pool, store } = await fixture();
  const origin = await context(pool);
  const item = await history(pool, { context: origin });
  await pool.query('DELETE FROM mio_canvas_nodes WHERE canvas_id=$1', [origin.canvasId]);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM mio_canvases WHERE id=$1', [origin.canvasId]);
    await client.query('DELETE FROM mio_canvas_projects WHERE id=$1', [origin.projectId]);
    await client.query('COMMIT');
  } finally {
    client.release();
  }
  expect((await store.list(owner, page)).items[0]).toMatchObject({
    historyId: item.historyId,
    source: { sourceDeleted: true, projectName: '最初项目' },
  });
  await expect(store.listCanvas(owner, origin.canvasId, page)).rejects.toMatchObject({
    status: 404,
    code: 'CANVAS_NOT_FOUND',
  });
});

it('guards absent optional canvas tables while retaining linked global history and deletion status', async () => {
  const { pool, store } = await fixture();
  const origin = await context(pool);
  const item = await history(pool, { context: origin });
  await pool.query(
    'DROP TABLE mio_canvas_projects,mio_canvases,mio_canvas_nodes,mio_canvas_results CASCADE',
  );
  expect((await store.list(owner, page)).items[0]).toMatchObject({
    historyId: item.historyId,
    source: { sourceDeleted: true },
  });
  await expect(store.listCanvas(owner, origin.canvasId, page)).rejects.toMatchObject({
    status: 404,
    code: 'CANVAS_NOT_FOUND',
  });
});

it('filters original node IDs across multiple nodes and preserves old and new incarnations of a reused ID', async () => {
  const { pool, store } = await fixture();
  const origin = await context(pool);
  const first = await history(pool, { context: origin });
  const neighbor = { ...origin, nodeId: '邻居节点', instanceId: randomUUID() };
  await pool.query(
    `INSERT INTO mio_canvas_nodes(canvas_id,owner_id,node_id,instance_id,node_type)
     VALUES($1,$2,$3,$4,'image')`,
    [origin.canvasId, owner, neighbor.nodeId, neighbor.instanceId],
  );
  const neighboring = await history(pool, { context: neighbor });
  expect(
    (await store.listCanvas(owner, origin.canvasId, { ...page, nodeId: origin.nodeId })).items.map(
      (i) => i.historyId,
    ),
  ).toEqual([first.historyId]);
  expect(
    (
      await store.listCanvas(owner, origin.canvasId, { ...page, nodeId: neighbor.nodeId })
    ).items.map((i) => i.historyId),
  ).toEqual([neighboring.historyId]);
  const replacement = { ...origin, instanceId: randomUUID() };
  await pool.query('UPDATE mio_canvas_nodes SET instance_id=$3 WHERE canvas_id=$1 AND node_id=$2', [
    origin.canvasId,
    origin.nodeId,
    replacement.instanceId,
  ]);
  const newer = await history(pool, { context: replacement });
  const result = await store.listCanvas(owner, origin.canvasId, { ...page, nodeId: origin.nodeId });
  expect(result.items.map((i) => i.historyId)).toEqual([newer.historyId, first.historyId]);
  expect(result.items.map((i) => i.source.sourceDeleted)).toEqual([false, true]);
  expect(
    (await store.listCanvas(owner, origin.canvasId, { ...page, nodeId: '不存在' })).items,
  ).toEqual([]);
});
