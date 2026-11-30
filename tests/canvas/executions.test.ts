import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createHistoryStore } from '../../src/asset-library/history.ts';
import { canvasSchemaSQL } from '../../src/canvas/schema.ts';
import { createCanvasProjects } from '../../src/canvas/store.ts';
import { createCanvasImageExecutionService } from '../../src/canvas/execution-service.ts';
import type { GenerationService } from '../../src/generations/service.ts';
import type { GenerationTransports } from '../../src/generations/runner.ts';
import { generationFixture } from '../generations/fixture.ts';

const secret = 'isolated-canvas-image-executions';
const targetId = 'image:目标/百分号%';
const sourceId = 'image:来源';
const textId = 'text:正文';
type Props = {
  nodeType: string;
  prompt?: string;
  content?: string;
  imageSourceIds?: string[];
  textSourceIds?: string[];
  referenceInputs?: { sourceId: string; slot: number }[];
};

function graph() {
  return {
    schemaVersion: 1,
    records: [
      [sourceId, 'image'],
      [textId, 'text'],
      [targetId, 'image'],
      ['video:错误类型', 'video'],
    ].map(([id, nodeType], index) => ({
      id: id!,
      type: 'free-canvas-node',
      x: index * 300,
      y: 0,
      props: { nodeType: nodeType!, prompt: '保存的指令', content: '尚未发布的草稿' } as Props,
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

async function fixture() {
  const f = await generationFixture();
  const stores: Awaited<ReturnType<typeof createCanvasProjects>>[] = [];
  const services: ReturnType<typeof createCanvasImageExecutionService>[] = [];
  const histories: Awaited<ReturnType<typeof createHistoryStore>>[] = [];
  onTestFinished(async () => {
    try {
      for (const service of services) await service.close();
      for (const store of histories) await store.close();
      for (const store of stores) await store.close();
    } finally {
      await f.close();
    }
  });
  await f.pool.query(canvasSchemaSQL);
  const open = async () => {
    const store = await createCanvasProjects(f.database.url, secret, f.objects);
    stores.push(store);
    const service = createCanvasImageExecutionService(store, () => generation);
    services.push(service);
    return { store, service };
  };
  let generation: GenerationService | undefined;
  const { store, service } = await open();
  const owner = f.actor.userId;
  const project = await store.createProject(owner, { requestId: randomUUID(), name: '原始项目' });
  const canvasId = project.firstCanvasId;
  await store.saveCanvas(owner, canvasId, {
    requestId: randomUUID(),
    baseRevision: '0',
    document: graph(),
  });
  const node = async (id = targetId) =>
    (
      await f.pool.query<{
        instance_id: string;
        output_version: string;
        current_result_id: string | null;
        active: boolean;
      }>(
        'SELECT instance_id,output_version::text,current_result_id,active FROM mio_canvas_nodes WHERE canvas_id=$1 AND node_id=$2',
        [canvasId, id],
      )
    ).rows[0]!;
  const body = async (id = targetId) => ({
    requestId: randomUUID(),
    nodeId: id,
    baseRevision: (await store.getCanvas(owner, canvasId)).revision,
    expectedOutputVersion: (await node(id)).output_version,
    operation: 'image.generate',
    modelRef: f.modelRef,
    parameters: { n: 4 },
  });
  const save = async (document: ReturnType<typeof graph>) =>
    store.saveCanvas(owner, canvasId, {
      requestId: randomUUID(),
      baseRevision: (await store.getCanvas(owner, canvasId)).revision,
      document,
    });
  const connect = async () => {
    const document = graph();
    const props = document.records.find((r) => r.id === targetId)!.props;
    props.textSourceIds = [textId];
    props.imageSourceIds = [sourceId];
    props.referenceInputs = [{ sourceId, slot: 0 }];
    document.businessBindings = [
      {
        id: 'reference',
        fromId: sourceId,
        toId: targetId,
        role: 'reference',
        order: 0,
        enabled: true,
      },
      { id: 'prompt', fromId: textId, toId: targetId, role: 'prompt', order: 1, enabled: true },
      {
        id: 'material',
        fromId: sourceId,
        toId: targetId,
        role: 'material',
        order: 2,
        enabled: true,
      },
    ];
    await save(document);
    return document;
  };
  const snapshot = async () =>
    (
      await f.pool.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM mio_canvas_image_executions e) AS intents,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY owner_id,operation,request_id) FROM mio_canvas_requests r) AS receipts,
      (SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM mio_library_references h) AS holds,
      (SELECT jsonb_agg(to_jsonb(n) ORDER BY node_id) FROM mio_canvas_nodes n) AS nodes,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM mio_canvas_results r) AS results,
      (SELECT jsonb_agg(to_jsonb(j) ORDER BY id) FROM mio_image_jobs j) AS jobs`)
    ).rows[0];
  const addSelectedSource = async () => {
    // Only input media/provenance are fixtures; generation outcomes always use the real runner.
    const asset = await f.addImageSource();
    await f.pool.query('INSERT INTO mio_asset_direct_uploads(asset_id,owner_id) VALUES($1,$2)', [
      asset.assetId,
      owner,
    ]);
    const image = await store.createResult(owner, canvasId, sourceId, {
      requestId: randomUUID(),
      expectedOutputVersion: '0',
      assetId: asset.assetId,
      source: { kind: 'direct_upload', assetId: asset.assetId },
      select: true,
    });
    const text = await store.createResult(owner, canvasId, textId, {
      requestId: randomUUID(),
      expectedOutputVersion: '0',
      text: '已选正文',
      select: true,
    });
    await connect();
    return { asset, image, text };
  };
  const start = async (transports?: Parameters<typeof f.start>[0]) => {
    generation = await f.start(transports);
    return generation;
  };
  const complete = async (id: string) => {
    await vi.waitFor(
      async () => {
        expect((await service.get(f.actor, canvasId, id)).status).toBe('completed');
      },
      { timeout: 8000 },
    );
    return service.get(f.actor, canvasId, id);
  };
  const history = async () => {
    const store = await createHistoryStore(f.database.url, secret, f.objects);
    histories.push(store);
    return store;
  };
  return {
    ...f,
    store,
    service,
    owner,
    project,
    canvasId,
    open,
    node,
    body,
    save,
    connect,
    snapshot,
    addSelectedSource,
    start,
    complete,
    history,
    stop: async () => {
      generation = undefined;
      await f.stop();
    },
  };
}

it('runs one real four-output job, publishes one version and exposes the same four global/canvas history IDs across restart', async () => {
  const f = await fixture();
  await f.start();
  const input = await f.body();
  const accepted = await f.service.create(f.actor, f.canvasId, input);
  const done = await f.complete(accepted.executionId);
  expect(done).toMatchObject({
    status: 'completed',
    requestedCount: 4,
    createdOutputVersion: '1',
    canCancel: false,
  });
  expect(done.outputs.map((o) => o.index)).toEqual([0, 1, 2, 3]);
  expect(new Set(done.outputs.map((o) => o.assetId)).size).toBe(4);
  const page = await f.store.listResults(f.owner, f.canvasId, targetId, new URLSearchParams());
  expect(page.outputVersion).toBe('1');
  expect(page.items).toHaveLength(4);
  expect(
    page.items.every((r) => r.createdOutputVersion === '1' && r.batchId === done.executionId),
  ).toBe(true);
  expect(page.currentResultId).toBe(done.outputs[0]!.resultId);
  const holds = (
    await f.pool.query(
      "SELECT owner_id,asset_id,resource_id,position_key FROM mio_library_references WHERE consumer_kind='canvas-result' ORDER BY position_key",
    )
  ).rows;
  expect(holds).toHaveLength(4);
  for (const output of done.outputs)
    expect(holds).toContainEqual({
      owner_id: f.owner,
      asset_id: output.assetId,
      resource_id: f.canvasId,
      position_key: output.resultId,
    });
  const history = await f.history();
  const global = await history.list(f.owner, { mediaType: 'image', limit: 100 });
  const local = await history.listCanvas(f.owner, f.canvasId, { mediaType: 'image', limit: 100 });
  expect(global.items).toHaveLength(4);
  expect(local.items).toEqual(global.items);
  expect(new Set(local.items.map((h) => h.assetId))).toEqual(
    new Set(done.outputs.map((o) => o.assetId)),
  );
  expect(
    local.items.every(
      (h) =>
        h.source.projectName === '原始项目' &&
        h.source.canvasName === '画布1' &&
        h.source.sourceDeleted === false,
    ),
  ).toBe(true);
  const before = await f.snapshot();
  const privateIntent = (
    await f.pool.query(
      'SELECT generation_request_id,admitted_job_id FROM mio_canvas_image_executions',
    )
  ).rows[0]!;
  expect(privateIntent.generation_request_id).not.toBe(input.requestId);
  expect(privateIntent.admitted_job_id).toBe(done.jobId);
  await f.stop();
  await f.start();
  const reopened = await f.open();
  expect(await reopened.service.get(f.actor, f.canvasId, done.executionId)).toEqual(done);
  expect(await reopened.service.create(f.actor, f.canvasId, input)).toEqual(done);
  expect(await f.snapshot()).toEqual(before);
  expect(f.transport).toHaveBeenCalledOnce();
  expect(f.objects.putImage).toHaveBeenCalledTimes(4);
});

it('freezes the actual second output and selected text through saved input positions, then sends those exact bytes after selections/layout change', async () => {
  const f = await fixture();
  const sourceBytes = await Promise.all(
    ['#aabbcc', '#112233', '#ee9933', '#44cc88'].map((background) =>
      sharp({ create: { width: 3, height: 2, channels: 4, background } })
        .png()
        .toBuffer(),
    ),
  );
  f.transport.mockImplementationOnce(async () =>
    Response.json({ data: sourceBytes.map((bytes) => ({ b64_json: bytes.toString('base64') })) }),
  );
  await f.start();
  const upstream = await f.service.create(f.actor, f.canvasId, await f.body(sourceId));
  const source = await f.complete(upstream.executionId);
  const second = source.outputs[1]!;
  await f.store.selectResult(f.owner, f.canvasId, sourceId, {
    requestId: randomUUID(),
    expectedOutputVersion: '1',
    resultId: second.resultId!,
  });
  const text = await f.store.createResult(f.owner, f.canvasId, textId, {
    requestId: randomUUID(),
    expectedOutputVersion: '0',
    text: '已发布的正文',
    select: true,
  });
  await f.store.createResult(f.owner, f.canvasId, textId, {
    requestId: randomUUID(),
    expectedOutputVersion: '1',
    text: '未选中的文本版本',
    select: false,
  });
  await f.connect();
  const input = {
    ...(await f.body()),
    modelRef: f.asyncModelRef,
    parameters: { async: true },
  };
  const frozen = await f.store.prepareImageExecution(f.owner, f.canvasId, input);
  const publicRecord = await f.service.get(f.actor, f.canvasId, frozen.executionId);
  expect(publicRecord.parameters).toMatchObject({
    prompt: '保存的指令\n\n已发布的正文',
    imageAssetIds: [second.assetId],
  });
  expect(publicRecord.input).toMatchObject({
    instruction: '保存的指令',
    positions: [
      { nodeId: textId, role: 'prompt' },
      { nodeId: sourceId, role: 'material', wireIndex: 0 },
      { nodeId: sourceId, role: 'reference', slot: 0, wireIndex: 0 },
    ],
    inputs: [
      expect.objectContaining({
        nodeId: textId,
        resultId: text.result.resultId,
        text: '已发布的正文',
      }),
      expect.objectContaining({
        nodeId: sourceId,
        resultId: second.resultId,
        assetId: second.assetId,
        outputVersion: '2',
      }),
    ],
  });
  expect(publicRecord.input).not.toHaveProperty('originals');
  expect(JSON.stringify(publicRecord)).not.toContain('mio/raw/');
  expect(
    (
      await f.pool.query(
        "SELECT asset_id,position_key FROM mio_library_references WHERE consumer_kind='canvas-image-execution-input' AND resource_id=$1",
        [frozen.executionId],
      )
    ).rows,
  ).toEqual([{ asset_id: second.assetId, position_key: 'image:0' }]);
  await f.store.selectResult(f.owner, f.canvasId, sourceId, {
    requestId: randomUUID(),
    expectedOutputVersion: '2',
    resultId: source.outputs[0]!.resultId!,
  });
  await f.store.createResult(f.owner, f.canvasId, textId, {
    requestId: randomUUID(),
    expectedOutputVersion: '2',
    text: '后来发布正文',
    select: true,
  });
  const document = graph();
  document.records[0]!.x = -999;
  document.records[2]!.props.prompt = '后来草稿';
  await f.save(document);
  const transport = vi.fn<typeof fetch>(async (_url, request) =>
    request?.method === 'POST'
      ? Response.json({ task_id: 'downstream-real-query' })
      : Response.json({
          id: 'downstream-real-query',
          state: 'success',
          creations: [{ url: 'https://image01.vidu.zone/frozen.png' }],
        }),
  );
  const downloadSpy = vi.fn();
  const download: NonNullable<GenerationTransports['download']> = async (url, _signal, consume) => {
    downloadSpy(url);
    return consume(new Response(f.bytes));
  };
  await f.stop();
  await f.start({ transport, download });
  const downstream = await f.service.create(f.actor, f.canvasId, input);
  expect(downstream.executionId).toBe(frozen.executionId);
  expect(downstream.errorCode).toBeNull();
  const done = await f.complete(frozen.executionId);
  expect(done.parameters).toEqual(publicRecord.parameters);
  expect(done.input).toEqual(publicRecord.input);
  expect(done.outputs).toHaveLength(1);
  const reads = (f.objects.readImage as ReturnType<typeof vi.fn>).mock.calls;
  const rawKey = (
    await f.pool.query('SELECT raw_key FROM mio_assets WHERE id=$1', [second.assetId])
  ).rows[0]!.raw_key;
  expect(reads.some(([key]) => key === rawKey)).toBe(true);
  expect(transport.mock.calls.filter(([, request]) => request?.method === 'POST')).toHaveLength(1);
  const request = JSON.parse(
    String(transport.mock.calls.find(([, request]) => request?.method === 'POST')![1]!.body),
  );
  expect(JSON.stringify(request)).toContain('已发布的正文');
  expect(JSON.stringify(request)).not.toContain('后来');
  expect(request.images).toBe(
    'data:image/png;base64,' + f.stored.get(rawKey)!.bytes.toString('base64'),
  );
  expect(downloadSpy).toHaveBeenCalledOnce();
  expect(
    (
      await f.pool.query(
        "SELECT id FROM mio_library_references WHERE consumer_kind IN('canvas-image-execution-input','image-generation-task')",
      )
    ).rowCount,
  ).toBe(0);
});

it('preserves original names and completes a genuinely admitted job after its frozen canvas is archived', async () => {
  const f = await fixture();
  const input = await f.body();
  const frozen = await f.store.prepareImageExecution(f.owner, f.canvasId, input);
  await f.pool.query(
    "UPDATE mio_canvas_projects SET name='后来项目名',archived_at=now() WHERE id=$1",
    [f.project.projectId],
  );
  await f.pool.query("UPDATE mio_canvases SET title='后来画布名',archived_at=now() WHERE id=$1", [
    f.canvasId,
  ]);
  await f.start();
  expect((await f.service.create(f.actor, f.canvasId, input)).executionId).toBe(frozen.executionId);
  await f.complete(frozen.executionId);
  const history = await f.history();
  const page = await history.listCanvas(f.owner, f.canvasId, { mediaType: null, limit: 100 });
  expect(page.items).toHaveLength(4);
  for (const item of page.items)
    expect(item.source).toMatchObject({
      projectName: '原始项目',
      canvasName: '画布1',
      contextName: '画布1',
      sourceDeleted: true,
    });
  const before = await f.snapshot();
  await expect(
    f.store.prepareImageExecution(f.owner, f.canvasId, { ...input, requestId: randomUUID() }),
  ).rejects.toMatchObject({ code: 'CANVAS_NOT_FOUND' });
  expect(await f.snapshot()).toEqual(before);
  expect(f.transport).toHaveBeenCalledOnce();
});

it('serializes simultaneous identical intent submissions into one immutable execution and one receipt', async () => {
  const f = await fixture();
  const input = await f.body();
  const attempts = await Promise.all(
    Array.from({ length: 4 }, () => f.store.prepareImageExecution(f.owner, f.canvasId, input)),
  );
  expect(new Set(attempts.map((result) => result.executionId)).size).toBe(1);
  expect((await f.pool.query('SELECT id FROM mio_canvas_image_executions')).rowCount).toBe(1);
  expect(
    (
      await f.pool.query('SELECT request_id FROM mio_canvas_requests WHERE operation=$1', [
        'canvas-image-execution:' + f.canvasId,
      ])
    ).rows,
  ).toEqual([{ request_id: input.requestId }]);
  expect((await f.pool.query('SELECT id FROM mio_image_jobs')).rowCount).toBe(0);
});

it('replays a committed intent before checking changed graph, removed source or output version', async () => {
  const f = await fixture();
  await f.addSelectedSource();
  const input = await f.body();
  const original = await f.store.prepareImageExecution(f.owner, f.canvasId, input);
  await f.save({ ...graph(), records: [] });
  const before = await f.snapshot();
  expect(await f.store.prepareImageExecution(f.owner, f.canvasId, input)).toEqual(original);
  expect(await f.snapshot()).toEqual(before);
  await expect(
    f.store.prepareImageExecution(f.owner, f.canvasId, { ...input, parameters: { n: 1 } }),
  ).rejects.toMatchObject({ code: 'REQUEST_CONFLICT' });
});

it('retains one pending intent and private request identity after admission failure, then retries actual admission once', async () => {
  const f = await fixture();
  const generation = await f.start();
  const create = vi
    .spyOn(generation, 'createImage')
    .mockRejectedValueOnce(
      Object.assign(new Error('before admission'), { code: 'COMPUTE_UNAVAILABLE' }),
    );
  const input = await f.body();
  const pending = await f.service.create(f.actor, f.canvasId, input);
  expect(pending).toMatchObject({
    status: 'admission_failed',
    jobId: null,
    canRecover: true,
    requestedCount: 4,
    errorCode: 'COMPUTE_UNAVAILABLE',
  });
  const identity = (
    await f.pool.query('SELECT generation_request_id FROM mio_canvas_image_executions')
  ).rows[0]!.generation_request_id;
  expect((await f.pool.query('SELECT id FROM mio_image_jobs')).rowCount).toBe(0);
  const accepted = await f.service.recover(f.actor, f.canvasId, pending.executionId);
  expect(accepted.executionId).toBe(pending.executionId);
  const done = await f.complete(pending.executionId);
  expect(done.errorCode).toBeNull();
  expect(create.mock.calls.map(([, request]) => request)).toEqual([identity, identity]);
  expect((await f.pool.query('SELECT request_id FROM mio_image_jobs')).rows).toEqual([
    { request_id: identity },
  ]);
  expect(
    (await f.pool.query('SELECT count(*)::int AS n FROM mio_canvas_image_executions')).rows[0]!.n,
  ).toBe(1);
  expect(f.transport).toHaveBeenCalledOnce();
});

it('reconciles lost admission acknowledgement after the real job was created without submitting another job', async () => {
  const f = await fixture();
  const generation = await f.start();
  const original = generation.createImage.bind(generation);
  const create = vi.spyOn(generation, 'createImage').mockImplementationOnce(async (...args) => {
    await original(...args);
    throw new Error('lost acknowledgement after real job creation');
  });
  const input = await f.body();
  const response = await f.service.create(f.actor, f.canvasId, input);
  expect(response.jobId).not.toBeNull();
  const done = await f.complete(response.executionId);
  expect((await f.service.create(f.actor, f.canvasId, input)).jobId).toBe(done.jobId);
  expect(create).toHaveBeenCalledOnce();
  expect((await f.pool.query('SELECT id FROM mio_image_jobs')).rowCount).toBe(1);
  expect((await f.pool.query('SELECT id FROM mio_canvas_image_executions')).rowCount).toBe(1);
  expect(f.transport).toHaveBeenCalledOnce();
});

it.each([
  'revision',
  'output-version',
  'missing-node',
  'node-type',
  'foreign-owner',
  'foreign-canvas',
  'forged-asset',
  'forged-source',
  'forged-operation',
] as const)('rejects %s before intent, receipt, hold or job writes', async (fault) => {
  const f = await fixture();
  const input = await f.body();
  let owner = f.owner,
    canvas = f.canvasId,
    expected = 'BODY_INVALID';
  let value: unknown = input;
  if (fault === 'revision') {
    value = { ...input, baseRevision: '0' };
    expected = 'REVISION_CONFLICT';
  }
  if (fault === 'output-version') {
    value = { ...input, expectedOutputVersion: '1' };
    expected = 'OUTPUT_VERSION_CONFLICT';
  }
  if (fault === 'missing-node') {
    value = { ...input, nodeId: 'missing' };
    expected = 'NODE_NOT_FOUND';
  }
  if (fault === 'node-type') {
    value = { ...input, nodeId: 'video:错误类型' };
    expected = 'RESULT_TYPE_INVALID';
  }
  if (fault === 'foreign-owner') {
    owner = randomUUID();
    expected = 'CANVAS_NOT_FOUND';
  }
  if (fault === 'foreign-canvas') {
    const other = await f.store.createProject(randomUUID(), {
      requestId: randomUUID(),
      name: '别人的',
    });
    canvas = other.firstCanvasId;
    expected = 'CANVAS_NOT_FOUND';
  }
  if (fault === 'forged-asset') value = { ...input, parameters: { imageAssetIds: [randomUUID()] } };
  if (fault === 'forged-source')
    value = { ...input, source: { module: 'canvas', canvasId: f.canvasId } };
  if (fault === 'forged-operation') value = { ...input, operation: 'image.edit' };
  const before = await f.snapshot();
  await expect(f.store.prepareImageExecution(owner, canvas, value)).rejects.toMatchObject({
    code: expected,
  });
  expect(await f.snapshot()).toEqual(before);
  expect(f.transport).not.toHaveBeenCalled();
});

it.each([
  'hold',
  'state',
  'owner',
  'raw-key',
  'media-type',
  'selection',
  'too-large',
  'blank-text',
] as const)('rolls back execution input %s faults atomically', async (fault) => {
  const f = await fixture();
  const source = await f.addSelectedSource();
  let code = 'EXECUTION_INPUT_UNAVAILABLE';
  if (fault === 'hold')
    await f.pool.query(
      "DELETE FROM mio_library_references WHERE consumer_kind='canvas-result' AND position_key=$1",
      [source.image.result.resultId],
    );
  if (fault === 'state')
    await f.pool.query("UPDATE mio_assets SET state='pending' WHERE id=$1", [source.asset.assetId]);
  if (fault === 'owner')
    await f.pool.query('UPDATE mio_assets SET owner_id=$2 WHERE id=$1', [
      source.asset.assetId,
      randomUUID(),
    ]);
  if (fault === 'raw-key')
    await f.pool.query('UPDATE mio_assets SET raw_key=NULL WHERE id=$1', [source.asset.assetId]);
  if (fault === 'media-type')
    await f.pool.query("UPDATE mio_assets SET content_type='video/mp4' WHERE id=$1", [
      source.asset.assetId,
    ]);
  if (fault === 'selection')
    await f.pool.query(
      'UPDATE mio_canvas_nodes SET current_result_id=NULL WHERE canvas_id=$1 AND node_id=$2',
      [f.canvasId, sourceId],
    );
  if (fault === 'too-large') {
    await f.pool.query('UPDATE mio_assets SET size_bytes=52428801 WHERE id=$1', [
      source.asset.assetId,
    ]);
    code = 'EXECUTION_INPUT_INVALID';
  }
  if (fault === 'blank-text') {
    await f.store.createResult(f.owner, f.canvasId, textId, {
      requestId: randomUUID(),
      expectedOutputVersion: '1',
      text: '',
      select: true,
    });
    const document = graph();
    document.records[2]!.props.textSourceIds = [textId];
    document.records[2]!.props.prompt = '';
    document.businessBindings = [
      {
        id: 'blank-prompt',
        fromId: textId,
        toId: targetId,
        role: 'prompt',
        order: 0,
        enabled: true,
      },
    ];
    await f.save(document);
    code = 'EXECUTION_INPUT_INVALID';
  }
  const before = await f.snapshot();
  await expect(
    f.store.prepareImageExecution(f.owner, f.canvasId, await f.body()),
  ).rejects.toMatchObject({ code });
  expect(await f.snapshot()).toEqual(before);
  expect((await f.pool.query('SELECT id FROM mio_canvas_image_executions')).rowCount).toBe(0);
  expect(
    (
      await f.pool.query(
        "SELECT id FROM mio_library_references WHERE consumer_kind='canvas-image-execution-input'",
      )
    ).rowCount,
  ).toBe(0);
});

it.each(['key', 'size', 'type'] as const)(
  'rejects physical original %s changes after freeze before admitting any real job',
  async (fault) => {
    const f = await fixture();
    const source = await f.addSelectedSource();
    const input = {
      ...(await f.body()),
      modelRef: f.asyncModelRef,
      parameters: { async: true },
    };
    const frozen = await f.store.prepareImageExecution(f.owner, f.canvasId, input);
    const changedKey = `mio/raw/${source.asset.assetId}/${randomUUID()}`;
    if (fault === 'key') f.stored.set(changedKey, f.stored.get(source.asset.key)!);
    if (fault === 'key')
      await f.pool.query('UPDATE mio_assets SET raw_key=$2 WHERE id=$1', [
        source.asset.assetId,
        changedKey,
      ]);
    if (fault === 'size')
      f.stored.set(source.asset.key, {
        ...f.stored.get(source.asset.key)!,
        bytes: Buffer.concat([f.bytes, Buffer.from([0])]),
      });
    if (fault === 'size')
      await f.pool.query('UPDATE mio_assets SET size_bytes=size_bytes+1 WHERE id=$1', [
        source.asset.assetId,
      ]);
    if (fault === 'type')
      await f.pool.query("UPDATE mio_assets SET content_type='image/jpeg' WHERE id=$1", [
        source.asset.assetId,
      ]);
    await f.start();
    const rejected = await f.service.create(f.actor, f.canvasId, input);
    expect(rejected).toMatchObject({
      executionId: frozen.executionId,
      status: 'admission_failed',
      jobId: null,
      errorCode: 'RESULT_CONFLICT',
    });
    expect((await f.pool.query('SELECT id FROM mio_image_jobs')).rowCount).toBe(0);
    expect(
      (
        await f.pool.query(
          "SELECT id FROM mio_library_references WHERE consumer_kind='canvas-image-execution-input' AND resource_id=$1",
          [frozen.executionId],
        )
      ).rowCount,
    ).toBe(1);
    expect(f.asyncTransport.submit).not.toHaveBeenCalled();
    expect(f.transport).not.toHaveBeenCalled();
    expect(f.objects.putImage).not.toHaveBeenCalled();
  },
);

it.each(['recreate', 'new-selection'] as const)(
  'finishes a real delayed job while preserving %s and its original history context',
  async (change) => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const transport = vi.fn<typeof fetch>(async () => {
      await gate;
      return Response.json({
        data: Array.from({ length: 4 }, () => ({ b64_json: f.bytes.toString('base64') })),
      });
    });
    try {
      await f.start({ transport });
      const input = await f.body();
      const accepted = await f.service.create(f.actor, f.canvasId, input);
      await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
      const originalNode = await f.node();
      if (change === 'recreate') {
        await f.save({ ...graph(), records: graph().records.filter((r) => r.id !== targetId) });
        await f.save(graph());
        expect((await f.node()).instance_id).not.toBe(originalNode.instance_id);
      } else {
        const source = await f.addSelectedSource();
        await f.store.createResult(f.owner, f.canvasId, targetId, {
          requestId: randomUUID(),
          expectedOutputVersion: '0',
          assetId: source.asset.assetId,
          source: { kind: 'direct_upload', assetId: source.asset.assetId },
          select: true,
        });
      }
      const selected = await f.node();
      release();
      const done = await f.complete(accepted.executionId);
      const current = await f.node();
      expect(current.current_result_id).toBe(selected.current_result_id);
      expect(current.instance_id).toBe(selected.instance_id);
      const history = await f.history();
      const page = await history.listCanvas(f.owner, f.canvasId, {
        mediaType: null,
        limit: 100,
        nodeId: targetId,
      });
      expect(page.items).toHaveLength(4);
      expect(page.items.every((h) => h.source.sourceDeleted === (change === 'recreate'))).toBe(
        true,
      );
      if (change === 'recreate') {
        expect(done).toMatchObject({ errorCode: 'NODE_CHANGED', createdOutputVersion: null });
        expect(done.outputs.every((o) => o.resultId === null)).toBe(true);
        expect(current).toEqual(selected);
      } else {
        expect(current.output_version).toBe('2');
        expect(done.createdOutputVersion).toBe('2');
        expect(done.outputs.every((o) => o.resultId !== null)).toBe(true);
      }
    } finally {
      release();
    }
  },
);

it('scopes detail and signed execution pages to owner, canvas, node and status without leaking private originals', async () => {
  const f = await fixture();
  await f.addSelectedSource();
  const ids: string[] = [];
  for (const id of [targetId, sourceId, targetId])
    ids.push(
      (await f.store.prepareImageExecution(f.owner, f.canvasId, await f.body(id))).executionId,
    );
  const first = await f.service.list(
    f.actor,
    f.canvasId,
    new URLSearchParams({ limit: '1', nodeId: targetId, status: 'pending' }),
  );
  expect(first.items.map((item) => item.executionId)).toEqual([ids[2]]);
  expect(first.items[0]).not.toHaveProperty('input');
  expect(first.items[0]).not.toHaveProperty('parameters');
  expect(first.items[0]).toMatchObject({ requestedCount: 4, status: 'pending', canRecover: false });
  expect(first.nextCursor).not.toBeNull();
  const cursor = first.nextCursor!;
  const next = await f.service.list(
    f.actor,
    f.canvasId,
    new URLSearchParams({ limit: '100', nodeId: targetId, status: 'pending', cursor }),
  );
  expect(next.items.map((item) => item.executionId)).toEqual([ids[0]]);
  expect(next.nextCursor).toBeNull();
  const other = await f.store.createProject(f.owner, {
    requestId: randomUUID(),
    name: '另一个项目',
  });
  for (const query of [
    new URLSearchParams({ cursor }),
    new URLSearchParams({ cursor, nodeId: sourceId, status: 'pending' }),
    new URLSearchParams({ cursor, nodeId: targetId, status: 'admission_failed' }),
    new URLSearchParams({ cursor: cursor + 'x', nodeId: targetId, status: 'pending' }),
  ]) {
    await expect(f.service.list(f.actor, f.canvasId, query)).rejects.toMatchObject({
      code: 'CURSOR_INVALID',
    });
  }
  await expect(
    f.service.list(
      f.actor,
      other.firstCanvasId,
      new URLSearchParams({ cursor, nodeId: targetId, status: 'pending' }),
    ),
  ).rejects.toMatchObject({ code: 'CURSOR_INVALID' });
  await expect(
    f.service.get({ ...f.actor, userId: randomUUID() }, f.canvasId, ids[0]!),
  ).rejects.toMatchObject({ code: 'EXECUTION_NOT_FOUND' });
  await expect(f.service.get(f.actor, other.firstCanvasId, ids[0]!)).rejects.toMatchObject({
    code: 'EXECUTION_NOT_FOUND',
  });
  for (const query of [
    'limit=0',
    'limit=101',
    'nodeId=',
    'status=invented',
    'limit=1&limit=2',
    'unknown=1',
  ])
    await expect(
      f.service.list(f.actor, f.canvasId, new URLSearchParams(query)),
    ).rejects.toMatchObject({ code: expect.stringMatching(/QUERY_INVALID|NODE_ID_INVALID/) });
  const detail = await f.service.get(f.actor, f.canvasId, ids[0]!);
  expect(detail.input).not.toHaveProperty('originals');
  expect(JSON.stringify(detail)).not.toContain('mio/raw/');
  expect(
    (
      await f.pool.query(
        "SELECT input_snapshot->'originals' AS originals FROM mio_canvas_image_executions WHERE id=$1",
        [ids[0]],
      )
    ).rows[0]!.originals,
  ).toHaveLength(1);
});
