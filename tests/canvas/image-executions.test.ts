import { HistoryStore, RecycleStore } from '../../src/asset-library/history-store.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { checkUploadCanvas } from '../../src/canvas/media-bindings.ts';
import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { expect, it, onTestFinished, vi } from 'vitest';
import { startCanvasExecutions } from '../../src/canvas/execution-worker.ts';
import { OUTPAINT_DEFAULT_INSTRUCTION } from '../../src/generations/image/contracts.ts';
import { createPromptRuntime } from '../../src/prompts/runner.ts';
import type { PromptRuntime } from '../../src/prompts/runner.ts';
import type { PromptModelCaller } from '../../src/prompts/contracts.ts';
import { sha256Utf8 } from '@mio/foundation/hash';
import { canonicalMedia } from '../../src/compute/media/model.ts';
import {
  bindImageSceneFixture,
  findFixtureRoute,
  makeChatRouteFixture,
  makeKlingExpandRoute,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { generationFixture } from '../generations/fixture.ts';
import { document, node, serveCanvas } from './fixture.ts';

const bound = (fromId: string, toId: string, role: 'prompt' | 'reference', order: number) => ({
  id: fromId + ':' + toId,
  fromId,
  toId,
  role,
  order,
  enabled: true,
});

it('charges a canvas image once until the project and the recycled history are permanently removed', async () => {
  const f = await generationFixture();
  let api: Awaited<ReturnType<typeof serveCanvas>> | undefined;
  try {
    const owner = f.actor.userId;
    const storage = new StorageAccounting(f.pool, () => defaultStoragePolicy);
    const history = new HistoryStore(f.pool);
    const key = () => ({ requestId: randomUUID() });
    api = await serveCanvas(
      f.database.url,
      f.actor,
      randomUUID(),
      false,
      undefined,
      await f.start(),
    );
    const { projectId, firstCanvasId } = await api.project();
    const canvas = 'canvases/' + firstCanvasId;
    const root = 'canvas-projects/' + projectId;
    const initial = await api.request(canvas, 'PATCH', {
      ...key(),
      baseRevision: 0,
      document: document([node('picture', 'image')]),
    });
    expect(initial.status).toBe(200);
    const created = await api.request(canvas + '/executions', 'POST', {
      ...key(),
      nodeId: 'picture',
      baseRevision: 1,
      expectedOutputVersion: 0,
      operation: 'image.generate',
      modelRef: f.modelRef,
      parameters: { prompt: 'at the lake' },
    });
    expect(created.status).toBe(202);
    const { executionId } = await created.json();
    const read = async () => (await api!.request(canvas + '/executions/' + executionId)).json();
    await expect.poll(read, { timeout: 7000 }).toMatchObject({ status: 'succeeded' });
    const charged = { usedBytes: f.bytes.length, objectCount: 1 };
    expect(await storage.usage(owner)).toMatchObject(charged);
    const removed = await api.request(canvas, 'PATCH', {
      ...key(),
      baseRevision: 1,
      document: document(),
    });
    expect(removed.status, await removed.clone().text()).toBe(200);
    expect(await storage.usage(owner)).toMatchObject(charged);
    expect((await api.request(root, 'DELETE', key())).status).toBe(200);
    expect((await api.request(root + '/purge', 'POST', key())).status).toBe(200);
    expect(await storage.usage(owner)).toMatchObject(charged);
    const items = await history.list(owner, { mediaType: 'image', cursor: null, limit: 10 });
    expect(items).toHaveLength(1);
    await history.delete(owner, { ...key(), historyIds: [items[0]!.id] });
    expect(await storage.usage(owner)).toMatchObject(charged);
    expect(await new RecycleStore(f.pool).empty(owner, randomUUID())).toEqual({
      purgedBatchCount: 1,
    });
    expect(await storage.usage(owner)).toMatchObject({ usedBytes: 0, objectCount: 0 });
  } finally {
    await api?.stopExecutions();
    await f.close();
  }
});

it('upscales only the explicit source while freezing the linked text and output version', async () => {
  const f = await generationFixture();
  let api: Awaited<ReturnType<typeof serveCanvas>> | undefined;
  try {
    const images = await f.start({ transport: f.transport });
    const sceneKey = 'image.smart_upscale';
    const base = findFixtureRoute('doubao-seedream-5.0-lite', 'image.generate');
    const route = {
      ...base,
      rawModelId: 'canvas-upscale-private',
      paramSpec: {
        ...base.paramSpec,
        allowedSizes: null,
        maxReferenceImages: 0,
        allowedInputImageTypes: [],
        allowGenerateReferences: false,
      },
    };
    await bindImageSceneFixture(f.pool, f.provider, sceneKey, [route]);
    api = await serveCanvas(
      f.database.url,
      f.actor,
      randomUUID(),
      false,
      undefined,
      images,
      f.objects,
      undefined,
      undefined,
      f.provider,
    );
    const { firstCanvasId } = await api.project();
    const path = 'canvases/' + firstCanvasId;
    const [source, linked, slot] = await Promise.all([
      f.addImageSource(),
      f.addImageSource(),
      f.addImageSource(),
    ]);
    await f.pool.query("UPDATE mio_assets SET staging_key='mio/staging/'||id WHERE owner_id=$1", [
      f.actor.userId,
    ]);
    const updated = await api.request(path, 'PATCH', {
      requestId: randomUUID(),
      baseRevision: 0,
      document: {
        ...document([
          node('upscale', 'image', { references: [{ assetId: slot.assetId }] }),
          node('linked', 'image'),
          node('text', 'text'),
        ]),
        businessBindings: [
          bound('text', 'upscale', 'prompt', 0),
          bound('linked', 'upscale', 'reference', 1),
        ],
      },
    });
    expect(updated.status, await updated.clone().text()).toBe(200);
    const linkedResult = await api.request(path + '/nodes/linked/results', 'POST', {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      assetId: linked.assetId,
    });
    expect(linkedResult.status, await linkedResult.clone().text()).toBe(201);
    const textResult = await api.request(path + '/nodes/text/results', 'POST', {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      text: '恢复 <原图> 细节',
    });
    expect(textResult.status).toBe(201);
    const { currentResultId: textId } = await textResult.json();
    const body = {
      requestId: randomUUID(),
      nodeId: 'upscale',
      operation: sceneKey,
      baseRevision: 1,
      expectedOutputVersion: 0,
      parameters: { imageAssetId: source.assetId, size: '4K', aspectRatio: '16:9' },
    };
    const submit = (payload: object) => api!.request(path + '/executions', 'POST', payload);
    for (const invalid of [
      { ...body, modelRef: null },
      { ...body, modelRef: f.modelRef },
      { ...body, parameters: { ...body.parameters, maskAssetId: source.assetId } },
      { ...body, parameters: { ...body.parameters, async: true } },
      { ...body, parameters: { ...body.parameters, size: '1K' } },
    ]) {
      const rejected = await submit(invalid);
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
    }
    const invalidSize = await submit({ ...body, parameters: { ...body.parameters, size: '1K' } });
    expect(await invalidSize.json()).toMatchObject({
      error: { code: 'BODY_INVALID', message: '请选择有效的超分档位（2K、3K、4K）' },
    });
    const wrongVersion = await submit({ ...body, expectedOutputVersion: 1 });
    expect(wrongVersion.status).toBe(409);
    expect(await wrongVersion.json()).toMatchObject({ error: { code: 'OUTPUT_VERSION_CONFLICT' } });

    const response = await submit(body);
    expect(response.status, await response.clone().text()).toBe(202);
    const accepted = await response.json();
    expect(accepted).toMatchObject({
      operation: sceneKey,
      usedInputs: [{ resultId: textId, nodeId: 'text', outputVersion: 1 }],
    });
    const execution = async () =>
      (await api!.request(path + '/executions/' + accepted.executionId)).json();
    await expect.poll(execution, { timeout: 7000 }).toMatchObject({
      status: 'succeeded',
      outputs: [{ index: 0, assetId: expect.any(String) }],
    });
    const { rows } = await f.pool.query('SELECT prepared FROM mio_canvas_executions WHERE id=$1', [
      accepted.executionId,
    ]);
    expect(rows[0].prepared.parameters).toEqual({
      size: '4K',
      aspect_ratio: '16:9',
      imageAssetIds: [source.assetId],
    });
    expect(f.transport).toHaveBeenCalledOnce();
    const [url, options] = f.transport.mock.calls[0]!;
    expect(new URL(String(url)).pathname).toBe(route.submitPath);
    const sent = JSON.parse(String(options?.body));
    expect(sent).toMatchObject({
      size: '4K',
      model: route.rawModelId,
      image: 'data:image/png;base64,' + f.bytes.toString('base64'),
      prompt: '<mio_material name="text">恢复 &lt;原图&gt; 细节</mio_material>',
    });
    expect(sent).not.toHaveProperty('aspect_ratio');
    const history = (
      await f.pool.query(
        'SELECT display_prompt,source_snapshot FROM mio_asset_history WHERE context_id=$1',
        [firstCanvasId],
      )
    ).rows;
    expect(history).toEqual([
      {
        display_prompt: null,
        source_snapshot: {
          ...rows[0].prepared.history.sourceSnapshot,
          sceneKey,
          parameters: { size: '4K', aspect_ratio: '16:9' },
        },
      },
    ]);
    expect(JSON.stringify(history)).not.toContain(source.assetId);
    expect(JSON.stringify(history)).not.toContain('mio_material');
    expect(vi.mocked(f.objects.readImage!).mock.calls.map(([key]) => key)).toEqual([source.key]);
  } finally {
    await api?.stopExecutions();
    await f.close();
  }
});

async function outpaintFixture() {
  const f = await generationFixture();
  onTestFinished(f.close);
  const api = await serveCanvas(
    f.database.url,
    f.actor,
    randomUUID(),
    false,
    undefined,
    await f.start(),
    f.objects,
    undefined,
    undefined,
    f.provider,
  );
  const { firstCanvasId } = await api.project();
  const path = 'canvases/' + firstCanvasId;
  const [source, slot] = await Promise.all([f.addImageSource(), f.addImageSource()]);
  await f.pool.query("UPDATE mio_assets SET staging_key='mio/staging/'||id WHERE owner_id=$1", [
    f.actor.userId,
  ]);
  const updated = await api.request(path, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 0,
    document: {
      ...document([
        node('expand', 'image', { references: [{ assetId: slot.assetId }] }),
        node('linked', 'image'),
        node('ready', 'text'),
        node('pending', 'text'),
      ]),
      businessBindings: [
        bound('linked', 'expand', 'reference', 0),
        bound('ready', 'expand', 'prompt', 1),
        bound('pending', 'expand', 'prompt', 2),
      ],
    },
  });
  expect(updated.status, await updated.clone().text()).toBe(200);
  const text = await api.request(path + '/nodes/ready/results', 'POST', {
    requestId: randomUUID(),
    expectedOutputVersion: 0,
    text: '不应拼入扩图的上游文案',
  });
  expect(text.status, await text.clone().text()).toBe(201);
  const sceneKey = 'image.outpaint';
  const geometry = { left: 3, top: 0, right: 0, bottom: 1 };
  const body = {
    requestId: randomUUID(),
    nodeId: 'expand',
    baseRevision: 1,
    expectedOutputVersion: 0,
    operation: sceneKey,
    parameters: { imageAssetId: source.assetId, geometry },
  };
  const submit = (payload: object) => api.request(path + '/executions', 'POST', payload);
  return { f, api, firstCanvasId, path, body, submit };
}

it('rejects malformed outpaint requests and checks scene availability before enqueueing', async () => {
  const { f, body, submit } = await outpaintFixture();
  const { imageAssetId, geometry } = body.parameters;
  for (const invalid of [
    { ...body, modelRef: null },
    { ...body, modelRef: f.modelRef },
    ...[
      { imageAssetId: undefined },
      { imageAssetId: 'bad' },
      { imageAssetIds: [imageAssetId] },
      { geometry: undefined },
      { geometry: { ...geometry, left: -1 } },
      { geometry: { ...geometry, left: 0, bottom: 0 } },
      { size: '2K' },
      { maskAssetId: imageAssetId },
    ].map((extra) => ({ ...body, parameters: { ...body.parameters, ...extra } })),
  ]) {
    const rejected = await submit(invalid);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  }
  for (const prompt of [123, null, '提示\0词', '\ud800']) {
    const response = await submit({ ...body, parameters: { ...body.parameters, prompt } });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'BODY_INVALID', message: 'BODY_INVALID' },
    });
  }
  for (const prompt of ['x'.repeat(8192), '图'.repeat(32001)]) {
    const oversized = await submit({ ...body, parameters: { ...body.parameters, prompt } });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({
      error: { code: 'BODY_TOO_LARGE', message: 'BODY_TOO_LARGE' },
    });
  }
  for (const [geometryInput, message] of [
    [{ ...geometry, left: -1 }, '当前图片模型不支持扩图或扩图边距设置无效'],
    [{ ...geometry, top: 'bad' }, 'BODY_INVALID'],
  ] as const) {
    const invalidGeometry = await submit({
      ...body,
      parameters: { ...body.parameters, geometry: geometryInput },
    });
    expect(invalidGeometry.status).toBe(400);
    expect(await invalidGeometry.json()).toMatchObject({
      error: { code: 'BODY_INVALID', message },
    });
  }
  const unavailable = await submit(body);
  expect(unavailable.status).toBe(409);
  expect(await unavailable.json()).toMatchObject({ error: { code: 'SCENE_NOT_ENABLED' } });
  expect((await f.pool.query('SELECT id FROM mio_canvas_executions')).rows).toEqual([]);
});

it.each([
  [{}, OUTPAINT_DEFAULT_INSTRUCTION],
  [{ prompt: '' }, OUTPAINT_DEFAULT_INSTRUCTION],
  [{ prompt: '   ' }, OUTPAINT_DEFAULT_INSTRUCTION],
  [{ prompt: '  延伸背景  ' }, '  延伸背景  '],
] as const)(
  'isolates outpaint from upstream results and preserves the prompt for %j',
  async (input, expectedPrompt) => {
    const { f, api, firstCanvasId, path, body: base, submit } = await outpaintFixture();
    const body = { ...base, parameters: { ...base.parameters, ...input } };
    const sceneKey = body.operation;
    const route = makeKlingExpandRoute('canvas-expand-private');
    await bindImageSceneFixture(f.pool, f.provider, sceneKey, [route]);

    const response = await submit(body);
    expect(response.status, await response.clone().text()).toBe(202);
    const accepted = await response.json();
    expect(accepted).toMatchObject({ operation: sceneKey, usedInputs: [], displayPrompt: null });
    const routeTarget = { kind: 'scene', sceneKey };
    expect(
      (
        await f.pool.query('SELECT fingerprint FROM mio_canvas_requests WHERE request_id=$1', [
          body.requestId,
        ])
      ).rows,
    ).toEqual([{ fingerprint: sha256Utf8(canonicalMedia({ ...body, routeTarget })) }]);
    const execution = async () =>
      (await api.request(path + '/executions/' + accepted.executionId)).json();
    await expect.poll(execution, { timeout: 7000 }).toMatchObject({
      status: 'succeeded',
      displayPrompt: null,
      usedInputs: [],
      outputs: [{ index: 0, assetId: expect.any(String) }],
    });
    expect(await (await api.request(path + '/nodes/expand/results')).json()).toMatchObject({
      batches: [{ batchId: accepted.executionId, usedInputs: [] }],
    });
    expect(
      (
        await f.pool.query('SELECT display_prompt FROM mio_asset_history WHERE context_id=$1', [
          firstCanvasId,
        ])
      ).rows,
    ).toEqual([{ display_prompt: null }]);
    expect(f.asyncTransport.submit).toHaveBeenCalledOnce();
    expect(f.asyncTransport.submit.mock.calls[0]![0]).toEqual({
      model: route.rawModelId,
      operation: 'outpaint',
      async: true,
      geometry: body.parameters.geometry,
      prompt: expectedPrompt,
      images: [expect.objectContaining({ assetId: body.parameters.imageAssetId })],
    });
    await f.pool.query('UPDATE mio_provider_scene_bindings SET enabled=false WHERE scene_key=$1', [
      sceneKey,
    ]);
    const replay = await submit(body);
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(accepted);
    expect(f.asyncTransport.submit).toHaveBeenCalledOnce();
  },
  15000,
);

it('never reuses a displayed or selected output on redraw and sends the selected history only downstream', async () => {
  const f = await generationFixture('doubao-seedream-5.0-lite');
  let api: Awaited<ReturnType<typeof serveCanvas>> | undefined;
  try {
    const images = await f.start();
    api = await serveCanvas(f.database.url, f.actor, randomUUID(), false, undefined, images);
    const { firstCanvasId } = await api.project();
    const path = 'canvases/' + firstCanvasId;
    const { assetId } = await f.addImageSource();
    await f.pool.query("UPDATE mio_assets SET staging_key='mio/staging/'||id WHERE id=$1", [
      assetId,
    ]);
    const saved = await api.request(path, 'PATCH', {
      requestId: randomUUID(),
      baseRevision: 0,
      document: {
        ...document([node('source', 'image', { assetId }), node('linked', 'image', { assetId })]),
        businessBindings: [bound('source', 'linked', 'reference', 0)],
      },
    });
    expect(saved.status, await saved.clone().text()).toBe(200);

    for (const [parameters, message] of [
      [{ prompt: ' ' }, '请填写图片提示词或连接包含文本的上游节点'],
      [
        { prompt: '海边', imageAssetId: assetId, imageAssetIds: [assetId] },
        '单张参考图和参考图列表只能选择一种输入方式',
      ],
      [{ prompt: '海边', imageAssetIds: [assetId, assetId] }, '参考图片不能重复选择同一素材'],
      [{ prompt: '海边', imageAssetIds: ['invalid'] }, 'BODY_INVALID'],
    ] as const) {
      const response = await api.request(path + '/executions', 'POST', {
        requestId: randomUUID(),
        baseRevision: 1,
        nodeId: 'source',
        expectedOutputVersion: 0,
        operation: 'image.generate',
        modelRef: f.asyncModelRef,
        parameters,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID', message } });
    }
    const generate = async (
      nodeId: string,
      expectedOutputVersion: number,
      references: string[],
      n = 1,
    ) => {
      const response = await api!.request(path + '/executions', 'POST', {
        requestId: randomUUID(),
        baseRevision: 1,
        nodeId,
        expectedOutputVersion,
        operation: 'image.generate',
        modelRef: f.asyncModelRef,
        parameters: { prompt: '海边的小屋', n },
      });
      expect(response.status, await response.clone().text()).toBe(202);
      const { executionId } = await response.json();
      const { rows } = await f.pool.query(
        'SELECT prepared FROM mio_canvas_executions WHERE id=$1',
        [executionId],
      );
      const { prepared } = rows[0];
      expect(prepared.operation).toBe('image.generate');
      expect(prepared.inputAssetIds).toEqual(references);
      expect(prepared.parameters).toEqual({
        operation: 'generate',
        n,
        ...(references.length ? { imageAssetIds: references } : {}),
      });
      const read = async () => (await api!.request(path + '/executions/' + executionId)).json();
      await expect.poll(async () => (await read()).status, { timeout: 7000 }).toBe('succeeded');
      const result = await read();
      expect(result.outputs).toHaveLength(n);
      return result;
    };
    const select = async (resultId: string, expectedOutputVersion: number) => {
      const response = await api!.request(path + '/nodes/source/current-result', 'PUT', {
        requestId: randomUUID(),
        expectedOutputVersion,
        resultId,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        currentResultId: resultId,
        outputVersion: expectedOutputVersion + 1,
      });
    };

    const first = (await generate('source', 0, [])).outputs[0];
    const second = (await generate('source', 1, [])).outputs[0];
    await generate('source', 2, []);
    await select(first.resultId, 3);
    await generate('source', 4, [], 4);

    await select(second.resultId, 5);
    for (const version of [0, 1, 2]) {
      const result = await generate('linked', version, [second.assetId]);
      expect(result.usedInputs).toEqual([
        { nodeId: 'source', resultId: second.resultId, outputVersion: 6 },
      ]);
    }
  } finally {
    await api?.stopExecutions();
    await f.close();
  }
}, 20000);

it('freezes ordered selected sources, materializes four outputs, and preserves a manual selection on late settlement', async () => {
  const f = await generationFixture();
  const gate = Promise.withResolvers<void>();
  try {
    const images = await f.start();
    const api = await serveCanvas(f.database.url, f.actor, randomUUID(), false, undefined, images);
    const { projectId, firstCanvasId } = await api.project();
    const path = 'canvases/' + firstCanvasId;
    const executions = path + '/executions';
    const first = 'node:image';
    const firstURL = path + '/nodes/' + encodeURIComponent(first);
    const draw = {
      ...document([
        node('text1', 'text'),
        node('text2', 'text'),
        node(first, 'image'),
        node('downstream', 'image'),
      ]),
      businessBindings: [
        bound('text2', first, 'prompt', 1),
        bound('text1', first, 'prompt', 0),
        bound(first, 'downstream', 'reference', 0),
      ],
    };
    expect(
      (
        await api.request(path, 'PATCH', {
          requestId: randomUUID(),
          baseRevision: 0,
          document: draw,
        })
      ).status,
    ).toBe(200);
    const text = async (nodeId: string, value: string, expectedOutputVersion = 0) => {
      const response = await api.request(path + '/nodes/' + nodeId + '/results', 'POST', {
        text: value,
        requestId: randomUUID(),
        expectedOutputVersion,
      });
      expect(response.status).toBe(201);
      return response.json();
    };
    const firstText = await text('text1', '先写的内容 <背景>&色彩');
    const secondText = await text('text2', '后写的内容');
    const sources = [
      { nodeId: 'text1', resultId: firstText.currentResultId, outputVersion: 1 },
      { nodeId: 'text2', resultId: secondText.currentResultId, outputVersion: 1 },
    ];
    const rendered = f.bytes.toString('base64');
    f.transport.mockImplementationOnce(async (_url, options) => {
      expect(JSON.parse(String(options?.body))).toMatchObject({
        n: 4,
        prompt:
          '画一张插图\n\n<mio_material name="text1">先写的内容 &lt;背景&gt;&amp;色彩</mio_material>' +
          '\n\n<mio_material name="text2">后写的内容</mio_material>',
      });
      await gate.promise;
      return Response.json({ data: Array.from({ length: 4 }, () => ({ b64_json: rendered })) });
    });
    const firstBody = {
      requestId: randomUUID(),
      nodeId: first,
      expectedOutputVersion: 0,
      baseRevision: 1,
      operation: 'image.generate',
      modelRef: f.modelRef,
      parameters: { prompt: '画一张插图', n: 4 },
    };
    const submission = await api.request(executions, 'POST', firstBody);
    expect(submission.status).toBe(202);
    const accepted = await submission.json();
    expect(accepted).toMatchObject({
      status: 'queued',
      usedInputs: sources,
      displayPrompt: '画一张插图\n\n先写的内容 <背景>&色彩\n\n后写的内容',
    });
    await expect.poll(() => f.transport.mock.calls.length).toBe(1);
    await text('text1', '后来改成这一句', 1);
    const manual = await f.addImageSource();
    await f.pool.query("UPDATE mio_assets SET staging_key='mio/staging/'||id WHERE id=$1", [
      manual.assetId,
    ]);
    const authored = await api.request(firstURL + '/results', 'POST', {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      assetId: manual.assetId,
    });
    expect(authored.status).toBe(201);
    const manualResult = await authored.json();
    gate.resolve();

    const view = async (id = accepted.executionId) =>
      (await api.request(executions + '/' + id)).json();
    await expect.poll(async () => (await view()).status, { timeout: 8000 }).toBe('succeeded');
    const settled = await view();
    expect(settled.usedInputs).toEqual(sources);
    expect(settled.outputs.map((output: { index: number }) => output.index)).toEqual([0, 1, 2, 3]);
    const versions = await (await api.request(firstURL + '/results')).json();
    expect(versions).toMatchObject({
      currentResultId: manualResult.currentResultId,
      outputVersion: 1,
      batches: [{}, { usedInputs: sources, outputs: settled.outputs }],
    });
    const selected = settled.outputs[1];
    const change = await api.request(firstURL + '/current-result', 'PUT', {
      requestId: randomUUID(),
      expectedOutputVersion: 1,
      resultId: selected.resultId,
    });
    expect(change.status).toBe(200);
    expect(await change.json()).toMatchObject({
      currentResultId: selected.resultId,
      outputVersion: 2,
    });
    const reopened = await (await api.request(path)).json();
    expect(
      reopened.nodeStates.find((item: { nodeId: string }) => item.nodeId === first),
    ).toMatchObject({ currentResultId: selected.resultId, usedInputs: sources });
    expect(
      reopened.nodeStates.find((item: { nodeId: string }) => item.nodeId === 'text1').outputVersion,
    ).toBeGreaterThan(settled.usedInputs[0].outputVersion);

    const downstream = await api.request(executions, 'POST', {
      ...firstBody,
      nodeId: 'downstream',
      requestId: randomUUID(),
      modelRef: f.asyncModelRef,
      parameters: { prompt: '仿照参考图' },
    });
    expect(downstream.status).toBe(202);
    const pending = await downstream.json();
    expect(pending.usedInputs).toEqual([
      { nodeId: first, resultId: selected.resultId, outputVersion: 2 },
    ]);
    await expect.poll(() => f.asyncTransport.submit.mock.calls.length, { timeout: 5000 }).toBe(1);
    expect(f.asyncTransport.submit.mock.calls[0]![0].images).toMatchObject([
      { assetId: selected.assetId },
    ]);
    await expect
      .poll(async () => (await view(pending.executionId)).status, { timeout: 8000 })
      .toBe('succeeded');
    const page = await (await api.request(executions + '?limit=1')).json();
    expect(page.items[0].executionId).toBe(pending.executionId);
    expect(
      (await (await api.request(executions + '?limit=1&cursor=' + page.nextCursor)).json()).items[0]
        .executionId,
    ).toBe(accepted.executionId);
    expect(
      (await api.request(executions + '/' + pending.executionId, 'GET', undefined, 'bob')).status,
    ).toBe(404);
    expect(
      (await api.request(executions + '?cursor=' + page.nextCursor, 'GET', undefined, 'bob'))
        .status,
    ).toBe(400);
    expect(await (await api.request(executions, 'POST', firstBody)).json()).toEqual(accepted);
    expect(
      (await api.request(executions, 'POST', { ...firstBody, parameters: { prompt: '更改' } }))
        .status,
    ).toBe(409);
    expect((await api.request(firstURL.replace('%3A', '%2F') + '/results')).status).toBe(404);
    expect((await api.request(firstURL.replace('%3A', '%253A') + '/results')).status).toBe(404);

    const history = (
      await f.pool.query(
        'SELECT display_prompt,project_id,context_type,context_id,asset_id,source_snapshot FROM mio_asset_history ORDER BY history_seq',
      )
    ).rows;
    expect(history).toHaveLength(5);
    expect(history.slice(0, 4)).toEqual(
      settled.outputs.map(({ assetId }: { assetId: string }) => ({
        display_prompt: accepted.displayPrompt,
        project_id: projectId,
        context_type: 'canvas',
        context_id: firstCanvasId,
        asset_id: assetId,
        source_snapshot: {
          canvasTitle: '画布1',
          context: { type: 'canvas', id: firstCanvasId },
          projectId,
          nodeId: first,
          operation: 'image.generate',
          modelRef: f.modelRef,
          parameters: { n: 4 },
          usedInputs: sources,
        },
      })),
    );
    expect(
      (await api.request('canvas-projects/' + projectId, 'DELETE', { requestId: randomUUID() }))
        .status,
    ).toBe(200);
    expect((await view()).outputs).toEqual(settled.outputs);
    expect(
      (await api.request(executions, 'POST', { ...firstBody, requestId: randomUUID() })).status,
    ).toBe(409);
  } finally {
    gate.resolve();
    await f.close();
  }
}, 20000);

it('keeps independent Ark draws in one partial canvas batch and preserves their history indexes', async () => {
  const f = await generationFixture('doubao-seedream-5.0-lite');
  let api: Awaited<ReturnType<typeof serveCanvas>> | undefined;
  try {
    const images = await f.start();
    api = await serveCanvas(f.database.url, f.actor, randomUUID(), false, undefined, images);
    const { firstCanvasId } = await api.project();
    const canvas = 'canvases/' + firstCanvasId;
    const patch = await api.request(canvas, 'PATCH', {
      requestId: randomUUID(),
      baseRevision: 0,
      document: document([node('image', 'image')]),
    });
    expect(patch.status).toBe(200);
    f.transport
      .mockResolvedValueOnce(Response.json({ data: [{ b64_json: f.bytes.toString('base64') }] }))
      .mockRejectedValueOnce(new Error('connection lost'));
    const body = {
      requestId: randomUUID(),
      nodeId: 'image',
      baseRevision: 1,
      expectedOutputVersion: 0,
      operation: 'image.generate',
      modelRef: f.asyncModelRef,
      parameters: { prompt: 'independent portraits', n: 3 },
    };
    const accepted = await api.request(canvas + '/executions', 'POST', body);
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const { executionId } = await accepted.json();
    const read = async () => (await api!.request(canvas + '/executions/' + executionId)).json();
    await expect.poll(read, { timeout: 7500 }).toMatchObject({
      status: 'partial',
      outputs: [{ index: 0 }, { index: 2 }],
    });
    const { outputs } = await read();
    const results = await (await api.request(canvas + '/nodes/image/results')).json();
    expect(results).toMatchObject({ batches: [{ outputs }] });
    expect(
      (await (await api.request(canvas + '/executions', 'POST', body)).json()).executionId,
    ).toBe(executionId);
    expect(f.transport).toHaveBeenCalledTimes(3);
    const { rows } = await f.pool.query(
      'SELECT output_index FROM mio_asset_history WHERE context_id=$1 ORDER BY output_index',
      [firstCanvasId],
    );
    expect(rows).toEqual([{ output_index: 0 }, { output_index: 2 }]);
  } finally {
    await api?.stopExecutions();
    await f.close();
  }
});

it('keeps sparse output indexes, uses the checkpoint recovery path, and does not resend a submission-unknown job', async () => {
  const f = await generationFixture();
  try {
    const native = await f.start();
    let loseRecoveryReply = true;
    const images = {
      ...native,
      async recoverImage(...args: Parameters<typeof native.recoverImage>) {
        const recovered = await native.recoverImage(...args);
        if (loseRecoveryReply) {
          loseRecoveryReply = false;
          throw new Error('fixture recovery reply lost after database commit');
        }
        return recovered;
      },
    };
    const api = await serveCanvas(f.database.url, f.actor, randomUUID(), false, undefined, images);
    const { firstCanvasId } = await api.project();
    const canvas = 'canvases/' + firstCanvasId;
    const executions = canvas + '/executions';
    expect(
      (
        await api.request(canvas, 'PATCH', {
          requestId: randomUUID(),
          baseRevision: 0,
          document: document([node('image', 'image')]),
        })
      ).status,
    ).toBe(200);
    const invoke = (prompt: string, options = {}) =>
      api.request(executions, 'POST', {
        requestId: randomUUID(),
        nodeId: 'image',
        baseRevision: 1,
        expectedOutputVersion: 0,
        operation: 'image.generate',
        modelRef: f.modelRef,
        parameters: { prompt, ...options },
      });
    const get = async (id: string) => (await api.request(executions + '/' + id)).json();
    const unknown = await (await invoke('unknown')).json();
    await expect
      .poll(async () => (await get(unknown.executionId)).status, { timeout: 6000 })
      .toBe('unknown');
    expect(await get(unknown.executionId)).toMatchObject({
      canRecover: false,
      errorCode: 'IMAGE_SUBMISSION_UNKNOWN',
      errorMessage: null,
    });
    expect(
      (
        await api.request(executions + '/' + unknown.executionId + '/recover', 'POST', {
          requestId: randomUUID(),
        })
      ).status,
    ).toBe(409);
    expect(f.transport).toHaveBeenCalledTimes(1);

    f.transport.mockResolvedValueOnce(Response.json({ data: [] }));
    const empty = await (await invoke('no output')).json();
    await expect
      .poll(async () => (await get(empty.executionId)).status, { timeout: 7000 })
      .toBe('failed');
    expect(await get(empty.executionId)).toMatchObject({
      outputs: [],
      errorCode: 'IMAGE_NO_OUTPUTS',
      errorMessage: null,
    });

    f.transport.mockResolvedValueOnce(
      Response.json({
        data: [
          { b64_json: f.bytes.toString('base64') },
          {},
          { b64_json: f.bytes.toString('base64') },
        ],
      }),
    );
    const sparse = await (await invoke('sparse', { n: 3 })).json();
    await expect
      .poll(async () => (await get(sparse.executionId)).status, { timeout: 7500 })
      .toBe('partial');
    expect(
      (await get(sparse.executionId)).outputs.map((output: { index: number }) => output.index),
    ).toEqual([0, 2]);

    const storage = vi.mocked(f.objects.putImage!);
    const putImage = storage.getMockImplementation()!;
    let blocked = true;
    storage.mockImplementation(async (...args) => {
      if (blocked && args[0].includes('/images/1-')) throw new Error('slot 1 storage unavailable');
      return putImage(...args);
    });
    const accepted = await api.request(executions, 'POST', {
      requestId: randomUUID(),
      nodeId: 'image',
      baseRevision: 1,
      expectedOutputVersion: 1,
      operation: 'image.generate',
      modelRef: f.modelRef,
      parameters: { n: 2, prompt: 'recoverable checkpoint' },
    });
    expect(accepted.status).toBe(202);
    const failed = await accepted.json();
    await expect
      .poll(async () => (await get(failed.executionId)).canRecover, { timeout: 9000 })
      .toBe(true);
    const original = (await get(failed.executionId)).outputs[0];
    expect(original).toMatchObject({ index: 0, resultId: expect.any(String) });
    expect((await get(failed.executionId)).status).toBe('partial');
    await api.stopExecutions();
    const recovery = executions + '/' + failed.executionId + '/recover';
    const body = { requestId: randomUUID() };
    const response = await api.request(recovery, 'POST', body);
    expect(response.status).toBe(202);
    const receipt = await response.json();
    expect(await (await api.request(recovery, 'POST', body)).json()).toEqual(receipt);
    const reopened = startCanvasExecutions(api.store, images);
    try {
      await expect
        .poll(async () => (await get(failed.executionId)).canRecover, { timeout: 11000 })
        .toBe(true);
      const seq = async () =>
        (
          await f.pool.query<{ rank: number }>(
            "SELECT active_recovery_seq AS rank FROM mio_image_jobs WHERE command->'input'->>'prompt'='recoverable checkpoint'",
          )
        ).rows[0]?.rank;
      expect(await seq()).toBe(1);
      expect(await (await api.request(recovery, 'POST', body)).json()).toEqual(receipt);
      blocked = false;
      expect((await api.request(recovery, 'POST', { requestId: randomUUID() })).status).toBe(202);
      await expect
        .poll(async () => (await get(failed.executionId)).status, { timeout: 9000 })
        .toBe('succeeded');
      expect(await seq()).toBe(2);
      expect(f.transport).toHaveBeenCalledTimes(4);
      expect((await get(failed.executionId)).outputs).toEqual([
        original,
        { index: 1, resultId: expect.any(String), assetId: expect.any(String) },
      ]);
      const selected = await (await api.request(canvas + '/nodes/image/results')).json();
      expect(selected.currentResultId).toBe(original.resultId);
      expect(
        (await f.pool.query('SELECT count(*)::int AS count FROM mio_asset_history')).rows[0]?.count,
      ).toBe(4);
      expect(
        (
          await f.pool.query(
            `SELECT history.output_index,history.context_id,history.display_prompt
           FROM mio_asset_history history JOIN mio_image_jobs job ON history.business_task_id=job.id::text
           WHERE job.request_id=$1 ORDER BY history.output_index`,
            [failed.executionId],
          )
        ).rows,
      ).toEqual([
        { output_index: 0, context_id: firstCanvasId, display_prompt: 'recoverable checkpoint' },
        { output_index: 1, context_id: firstCanvasId, display_prompt: 'recoverable checkpoint' },
      ]);
    } finally {
      await reopened.close();
    }
  } finally {
    await f.close();
  }
}, 35000);

async function canvasMask() {
  return sharp(Buffer.from([1, 2, 3, 255, 4, 5, 6, 0, 7, 8, 9, 255]), {
    raw: { width: 3, height: 1, channels: 4 },
  })
    .png()
    .toBuffer();
}

const repaintInstruction = '把画面中部的路牌改为木质指示牌，维持地面投影。';
async function repaintRuntime(f: Awaited<ReturnType<typeof generationFixture>>) {
  await bindImageSceneFixture(f.pool, f.provider, 'chat.vision_understand', [
    {
      ...makeChatRouteFixture('canvas-repaint-vision', 'openai'),
      capabilityMetadata: {
        inputModalities: ['text', 'image'],
        maxOutputTokens: 1024,
        allowedInputImageTypes: ['image/jpeg'],
      },
    },
  ]);
  const prompts = createPromptRuntime({
    async callModel({ observe }) {
      const observation = { status: 200, finish: 'stop' };
      await observe(observation);
      return {
        status: 'succeeded',
        observation,
        text: JSON.stringify({ ambiguous: false, edit_instruction: repaintInstruction }),
      };
    },
    recordVerification: async () => {},
  });
  onTestFinished(() => prompts.close());
  return prompts;
}

async function maskedEditFixture(prompts?: PromptRuntime) {
  const f = await generationFixture();
  onTestFinished(f.close);
  const otherId = randomUUID();
  await bindImageSceneFixture(f.pool, f.provider, 'image.inpaint', [
    { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId: 'canvas-inpaint' },
  ]);
  const api = await serveCanvas(
    f.database.url,
    f.actor,
    otherId,
    false,
    undefined,
    await f.start({ transport: f.transport, prompts: prompts ?? (await repaintRuntime(f)) }),
    f.objects,
    undefined,
    undefined,
    f.provider,
  );
  // Each original pixel differs from the fixture provider's uniform output.
  const pixels = Buffer.from('102030ff405060ff708090ff112233ff445566ff778899ff', 'hex');
  const original = await sharp(pixels, { raw: { width: 3, height: 2, channels: 4 } })
    .png()
    .toBuffer();
  const maskBytes = await canvasMask();
  const [target, mask, linked, slot] = await Promise.all([
    f.addImageSource(original),
    f.addImageSource(maskBytes),
    f.addImageSource(),
    f.addImageSource(maskBytes),
  ]);
  await f.pool.query("UPDATE mio_assets SET staging_key='mio/staging/'||id WHERE owner_id=$1", [
    f.actor.userId,
  ]);
  return { f, api, otherId, original, pixels, target, mask, linked, slot };
}

async function linkedEditFixture(withPendingImage: boolean, prompts?: PromptRuntime) {
  const fixture = await maskedEditFixture(prompts);
  const { api, slot, linked } = fixture;
  const path = 'canvases/' + (await api.project()).firstCanvasId;
  const saved = await api.request(path, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 0,
    document: {
      ...document([
        node('edit', 'image', { references: [{ assetId: slot.assetId }] }),
        node('ready', 'image'),
        node('text', 'text'),
        node('pending', 'image'),
      ]),
      businessBindings: [
        bound('ready', 'edit', 'reference', 0),
        bound('text', 'edit', 'prompt', 1),
        ...(withPendingImage ? [bound('pending', 'edit', 'reference', 2)] : []),
      ],
    },
  });
  expect(saved.status, await saved.clone().text()).toBe(200);
  const results = [];
  for (const [nodeId, result] of [
    ['ready', { assetId: linked.assetId }],
    ['text', { text: '保留上游提示词' }],
  ] as const) {
    const created = await api.request(path + '/nodes/' + nodeId + '/results', 'POST', {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      ...result,
    });
    expect(created.status, await created.clone().text()).toBe(201);
    results.push({ nodeId, resultId: (await created.json()).currentResultId, outputVersion: 1 });
  }
  return { ...fixture, path, results };
}

it('erases only the explicit source and forwards vision failures without a paid image submission', async () => {
  const instruction = '移除画面中间的路牌，保留左侧的人。';
  const vision = vi.fn<PromptModelCaller>(async ({ observe }) => {
    const observation = { status: 200, finish: 'stop' };
    await observe(observation);
    return {
      status: 'succeeded',
      text: JSON.stringify({ ambiguous: false, edit_instruction: instruction }),
      observation,
    };
  });
  const prompts = createPromptRuntime({ callModel: vision, recordVerification: async () => {} });
  onTestFinished(() => prompts.close());
  const { f, api, path, original, target, mask } = await linkedEditFixture(true, prompts);
  const parameters = { imageAssetId: target.assetId, maskAssetId: mask.assetId };
  const body = {
    operation: 'image.erase',
    nodeId: 'edit',
    baseRevision: 1,
    expectedOutputVersion: 0,
    parameters,
  };
  const send = (change: object = {}) =>
    api.request(path + '/executions', 'POST', { ...body, requestId: randomUUID(), ...change });
  for (const change of [
    { modelRef: f.modelRef },
    { modelRef: null },
    { parameters: { ...parameters, prompt: '' } },
    { parameters: { ...parameters, maskMode: 'erase' } },
    { parameters: { ...parameters, n: 1 } },
    { parameters: { ...parameters, maskAssetId: 'bad' } },
    { parameters: { imageAssetId: target.assetId } },
    { parameters: { imageAssetIds: [target.assetId], maskAssetId: mask.assetId } },
  ]) {
    const response = await send(change);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  }
  const start = async () => {
    const response = await send();
    expect(response.status, await response.clone().text()).toBe(202);
    const view = await response.json();
    expect(view).toMatchObject({ operation: 'image.erase', displayPrompt: null, usedInputs: [] });
    return view.executionId as string;
  };
  const read = async (id: string) => (await api.request(path + '/executions/' + id)).json();
  const unavailable = await start();
  await expect
    .poll(() => read(unavailable), { timeout: 7000 })
    .toMatchObject({
      status: 'failed',
      errorCode: 'SCENE_NOT_ENABLED',
      errorMessage: expect.stringContaining('视觉理解'),
    });
  expect(
    (await f.pool.query('SELECT id FROM mio_image_jobs WHERE request_id=$1', [unavailable])).rows,
  ).toEqual([]);
  expect(vision).not.toHaveBeenCalled();
  expect(f.transport).not.toHaveBeenCalled();
  await bindImageSceneFixture(f.pool, f.provider, 'chat.vision_understand', [
    {
      ...makeChatRouteFixture('canvas-vision', 'openai'),
      capabilityMetadata: {
        inputModalities: ['text', 'image'],
        allowedInputImageTypes: ['image/jpeg'],
        maxOutputTokens: 1024,
      },
    },
  ]);
  const id = await start();
  const { rows } = await f.pool.query('SELECT prepared FROM mio_canvas_executions WHERE id=$1', [
    id,
  ]);
  expect(rows[0].prepared).toMatchObject({
    routeTarget: { kind: 'scene', sceneKey: 'image.inpaint' },
    sources: [],
    selectedSlots: [],
    displayPrompt: null,
    history: { displayPrompt: null },
    inputAssetIds: [target.assetId, mask.assetId],
  });
  expect(rows[0].prepared.parameters).toEqual({
    operation: 'edit',
    maskMode: 'erase',
    imageAssetIds: [target.assetId],
    maskAssetId: mask.assetId,
  });
  await expect
    .poll(() => read(id), { timeout: 7000 })
    .toMatchObject({
      status: 'succeeded',
      errorCode: null,
      errorMessage: null,
      displayPrompt: null,
      usedInputs: [],
      outputs: [{ index: 0 }],
    });
  expect(JSON.stringify(await read(id))).not.toContain(instruction);
  expect(vision).toHaveBeenCalledOnce();
  expect(f.transport).toHaveBeenCalledOnce();
  const form = f.transport.mock.calls[0]![1]!.body as FormData;
  expect(Buffer.from(await (form.get('image') as File).arrayBuffer())).toEqual(original);
  expect(form.get('prompt')).toBe(instruction);
  expect(form.has('mask')).toBe(false);
  expect(form.has('input_fidelity')).toBe(false);
}, 15000);

it.each(['imageAssetId', 'imageAssetIds'])(
  'isolates masked edits with %s from linked images, text and saved references',
  async (field) => {
    const { f, api, path, original, target, mask } = await linkedEditFixture(true);
    const prompt = '移除画面中央的路牌';
    const response = await api.request(path + '/executions', 'POST', {
      requestId: randomUUID(),
      baseRevision: 1,
      expectedOutputVersion: 0,
      nodeId: 'edit',
      operation: 'image.edit',
      parameters: {
        [field]: field === 'imageAssetId' ? target.assetId : [target.assetId],
        maskAssetId: mask.assetId,
        prompt,
      },
    });
    expect(response.status, await response.clone().text()).toBe(202);
    const { executionId, usedInputs } = await response.json();
    expect(usedInputs).toEqual([]);
    const { rows } = await f.pool.query('SELECT prepared FROM mio_canvas_executions WHERE id=$1', [
      executionId,
    ]);
    expect(rows[0].prepared).toMatchObject({
      routeTarget: { kind: 'scene', sceneKey: 'image.inpaint' },
      sources: [],
      selectedSlots: [],
      providerPrompt: prompt,
      inputAssetIds: [target.assetId, mask.assetId],
      parameters: { operation: 'edit', imageAssetIds: [target.assetId], maskAssetId: mask.assetId },
    });
    const read = async () => (await api.request(path + '/executions/' + executionId)).json();
    await expect
      .poll(read, { timeout: 7000 })
      .toMatchObject({ status: 'succeeded', usedInputs: [] });
    const { outputs } = await read();
    expect(outputs).toHaveLength(1);
    expect(await (await api.request(path + '/nodes/edit/results')).json()).toMatchObject({
      batches: [{ usedInputs: [], outputs }],
    });

    expect(f.transport).toHaveBeenCalledOnce();
    const form = f.transport.mock.calls[0]![1]!.body as FormData;
    expect(form.getAll('image')).toHaveLength(1);
    expect(form.has('image[]')).toBe(false);
    expect(Buffer.from(await (form.get('image') as File).arrayBuffer())).toEqual(original);
    expect(form.has('input_fidelity')).toBe(false);
    expect(form.has('mask')).toBe(false);
    expect(form.has('size')).toBe(false);
    expect(form.get('prompt')).toBe(repaintInstruction);
    expect(JSON.stringify(await read())).not.toContain(repaintInstruction);
    const asset = await f.pool.query(
      "SELECT raw_key FROM mio_assets WHERE id=$1 AND state='ready'",
      [outputs[0].assetId],
    );
    expect(f.stored.get(asset.rows[0].raw_key)!.bytes).toEqual(f.bytes);
  },
);

it('keeps explicit masked source order and anchors the edit to the first source', async () => {
  const { f, api, path, target, mask, linked } = await linkedEditFixture(true);
  const imageAssetIds = [target.assetId, linked.assetId];
  const response = await api.request(path + '/executions', 'POST', {
    requestId: randomUUID(),
    baseRevision: 1,
    expectedOutputVersion: 0,
    nodeId: 'edit',
    operation: 'image.edit',
    parameters: { imageAssetIds, maskAssetId: mask.assetId, prompt: '按参考图修改' },
  });
  expect(response.status, await response.clone().text()).toBe(202);
  const { executionId, usedInputs } = await response.json();
  expect(usedInputs).toEqual([]);
  const read = async () => (await api.request(path + '/executions/' + executionId)).json();
  await expect.poll(read, { timeout: 7000 }).toMatchObject({ status: 'succeeded' });
  const form = f.transport.mock.calls[0]![1]!.body as FormData;
  expect(form.has('image[]')).toBe(false);
  expect(form.has('mask')).toBe(false);
  expect(Buffer.from(await (form.get('image') as File).arrayBuffer())).toEqual(
    f.stored.get(target.key)!.bytes,
  );
  expect(form.get('prompt')).toBe(repaintInstruction);
  const { rows } = await f.pool.query('SELECT command FROM mio_image_jobs');
  expect(rows[0].command.input.images.map((image: { assetId: string }) => image.assetId)).toEqual(
    imageAssetIds,
  );
  expect(form.has('input_fidelity')).toBe(false);
});

it('requires a prompt for explicit masked edits and preserves input merging for other edits', async () => {
  const { f, api, path, target, mask, linked, slot, results } = await linkedEditFixture(false);
  const edit = { nodeId: 'edit', operation: 'image.edit', baseRevision: 1 };
  for (const prompt of [undefined, '   ']) {
    const denied = await api.request(path + '/executions', 'POST', {
      ...edit,
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      parameters: { imageAssetId: target.assetId, maskAssetId: mask.assetId, prompt },
    });
    expect(denied.status).toBe(400);
    expect(await denied.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  }
  expect(f.transport).not.toHaveBeenCalled();

  for (const [expectedOutputVersion, request, imageAssetIds] of [
    [
      0,
      { parameters: { imageAssetIds: [], maskAssetId: mask.assetId } },
      [linked.assetId, slot.assetId],
    ],
    [
      1,
      { modelRef: f.modelRef, parameters: { imageAssetId: target.assetId } },
      [linked.assetId, slot.assetId, target.assetId],
    ],
  ] as const) {
    const accepted = await api.request(path + '/executions', 'POST', {
      ...edit,
      requestId: randomUUID(),
      expectedOutputVersion,
      ...request,
    });
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const { executionId, usedInputs } = await accepted.json();
    expect(usedInputs).toEqual(results);
    const { rows } = await f.pool.query('SELECT prepared FROM mio_canvas_executions WHERE id=$1', [
      executionId,
    ]);
    expect(rows[0].prepared).toMatchObject({
      selectedSlots: [{ assetId: slot.assetId }],
      parameters: { operation: 'edit', imageAssetIds },
      providerPrompt: '<mio_material name="text">保留上游提示词</mio_material>',
    });
    const read = async () => (await api.request(path + '/executions/' + executionId)).json();
    await expect.poll(read, { timeout: 7000 }).toMatchObject({ status: 'succeeded' });
  }
});

it('rejects an explicitly selected read-only grant but ignores a linked grant for a masked edit', async () => {
  const { f, api, otherId, target, mask, linked } = await maskedEditFixture();
  await f.pool.query('UPDATE mio_assets SET owner_id=$2 WHERE id=$1', [linked.assetId, otherId]);
  const source = 'canvases/' + (await api.project('分享画布', 'bob')).firstCanvasId;
  const saved = await api.request(
    source,
    'PATCH',
    {
      requestId: randomUUID(),
      baseRevision: 0,
      document: {
        ...document([node('shared', 'image'), node('edit', 'image'), node('direct', 'image')]),
        businessBindings: [bound('shared', 'edit', 'reference', 0)],
      },
    },
    'bob',
  );
  expect(saved.status).toBe(200);
  const linkedResult = await api.request(
    source + '/nodes/shared/results',
    'POST',
    {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      assetId: linked.assetId,
    },
    'bob',
  );
  expect(linkedResult.status).toBe(201);
  const share = await api.request(
    source + '/share',
    'PUT',
    {
      requestId: randomUUID(),
      enabled: true,
    },
    'bob',
  );
  expect(share.status).toBe(200);
  const { token } = await share.json();
  const imported = await api.request('canvas-shares/' + token + '/imports', 'POST', {
    requestId: randomUUID(),
  });
  expect(imported.status).toBe(202);
  const { operationId } = await imported.json();
  const read = async () => (await api.request('canvas-operations/' + operationId)).json();
  await expect.poll(read, { timeout: 6000 }).toMatchObject({ status: 'succeeded' });
  const path = 'canvases/' + (await read()).result.canvasId;
  const execute = (nodeId: string, imageAssetId: string) =>
    api.request(path + '/executions', 'POST', {
      requestId: randomUUID(),
      nodeId,
      baseRevision: 0,
      expectedOutputVersion: 0,
      operation: 'image.edit',
      parameters: { prompt: '局部重绘', imageAssetId, maskAssetId: mask.assetId },
    });
  const denied = await execute('item-3', linked.assetId);
  expect(denied.status).toBe(409);
  expect(await denied.json()).toMatchObject({ error: { code: 'CANVAS_GRANTED_MEDIA_READ_ONLY' } });
  const accepted = await execute('item-2', target.assetId);
  expect(accepted.status, await accepted.clone().text()).toBe(202);
  const { executionId, usedInputs } = await accepted.json();
  expect(usedInputs).toEqual([]);
  await expect
    .poll(async () => (await api.request(path + '/executions/' + executionId)).json(), {
      timeout: 7000,
    })
    .toMatchObject({ status: 'succeeded', usedInputs: [] });
  expect(f.transport).toHaveBeenCalledOnce();
});

it.each([false, true])('stores the unmodified semantic edit (leased mask %s)', async (leased) => {
  const f = await generationFixture();
  let api: Awaited<ReturnType<typeof serveCanvas>> | undefined;
  try {
    const images = await f.start({ transport: f.transport, prompts: await repaintRuntime(f) });
    await bindImageSceneFixture(f.pool, f.provider, 'image.inpaint', [
      { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId: 'canvas-repaint' },
    ]);
    api = await serveCanvas(
      f.database.url,
      f.actor,
      randomUUID(),
      false,
      undefined,
      images,
      f.objects,
      undefined,
      undefined,
      f.provider,
    );
    const { firstCanvasId } = await api.project();
    const path = 'canvases/' + firstCanvasId;
    const source = await f.addImageSource();
    const displayed = await f.addImageSource();
    await f.pool.query("UPDATE mio_assets SET staging_key='mio/staging/'||id WHERE owner_id=$1", [
      f.actor.userId,
    ]);
    const bytes = await canvasMask();
    const mask = leased ? { assetId: randomUUID() } : await f.addImageSource(bytes);
    if (leased) {
      const store = new AssetStore(f.pool, false, checkUploadCanvas);
      const ticket = await store.create(
        mask.assetId,
        f.actor.userId,
        'mask.png',
        'image/png',
        bytes.length,
        firstCanvasId,
      );
      const key = ticket.staging_key!;
      f.stored.set(key, {
        bytes,
        etag: 'mask',
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
      const claim = randomUUID();
      await store.claim(mask.assetId, f.actor.userId, 'mask', claim);
      expect((await store.commit(mask.assetId, f.actor.userId, claim, key))?.state).toBe('ready');
    } else {
      await f.pool.query("UPDATE mio_assets SET staging_key='mio/staging/'||id WHERE id=$1", [
        mask.assetId,
      ]);
    }
    const updated = await api.request(path, 'PATCH', {
      requestId: randomUUID(),
      baseRevision: 0,
      document: document([
        node('paint', 'image', { references: [{ assetId: source.assetId }] }),
        node('explicit', 'image', { assetId: displayed.assetId }),
      ]),
    });
    expect(updated.status, await updated.clone().text()).toBe(200);
    const red = await sharp({
      create: { width: 3, height: 2, channels: 4, background: '#ff0000' },
    })
      .png()
      .toBuffer();
    f.transport.mockResolvedValueOnce(
      Response.json({ data: [{ b64_json: red.toString('base64') }] }),
    );
    const response = await api.request(path + '/executions', 'POST', {
      requestId: randomUUID(),
      baseRevision: 1,
      expectedOutputVersion: 0,
      nodeId: 'paint',
      operation: 'image.edit',
      parameters: { prompt: '消除笔', maskAssetId: mask.assetId },
    });
    expect(response.status, await response.clone().text()).toBe(202);
    const { executionId } = await response.json();
    await expect
      .poll(async () => (await api!.request(path + '/executions/' + executionId)).json(), {
        timeout: 7000,
      })
      .toMatchObject({ status: 'succeeded' });
    expect(f.transport).toHaveBeenCalledOnce();
    const form = f.transport.mock.calls[0]![1]!.body as FormData;
    expect(form.get('prompt')).toBe(repaintInstruction);
    expect(form.has('input_fidelity')).toBe(false);
    expect(form.has('mask')).toBe(false);
    expect(Buffer.from(await (form.get('image') as File).arrayBuffer())).toEqual(f.bytes);
    expect(vi.mocked(f.objects.putImage!).mock.calls[0]![1]).toEqual(red);

    const edit = await api.request(path + '/executions', 'POST', {
      requestId: randomUUID(),
      baseRevision: 1,
      expectedOutputVersion: 0,
      nodeId: 'explicit',
      operation: 'image.edit',
      parameters: { prompt: '消除笔', imageAssetId: source.assetId, maskAssetId: mask.assetId },
    });
    expect(edit.status, await edit.clone().text()).toBe(202);
    const { executionId: editId } = await edit.json();
    const { rows } = await f.pool.query('SELECT prepared FROM mio_canvas_executions WHERE id=$1', [
      editId,
    ]);
    expect(rows[0].prepared).toMatchObject({
      operation: 'image.edit',
      inputAssetIds: [source.assetId, mask.assetId],
      selectedSlots: [],
      parameters: {
        operation: 'edit',
        imageAssetIds: [source.assetId],
        maskAssetId: mask.assetId,
      },
    });
    await expect
      .poll(async () => (await api!.request(path + '/executions/' + editId)).json(), {
        timeout: 7000,
      })
      .toMatchObject({ status: 'succeeded' });
  } finally {
    await api?.stopExecutions();
    await f.close();
  }
});

it('uses stored slot order, anchors a PNG selection, and records a client transform atomically', async () => {
  const f = await generationFixture();
  let api: Awaited<ReturnType<typeof serveCanvas>> | undefined;
  try {
    const images = await f.start({ transport: f.transport, prompts: await repaintRuntime(f) });
    const otherId = randomUUID();
    const prefixKeys: string[] = [];
    let failPrefix = false;
    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    api = await serveCanvas(
      f.database.url,
      f.actor,
      otherId,
      false,
      undefined,
      images,
      {
        ...f.objects,
        async readPrefix(key, etag, size, count) {
          prefixKeys.push(key);
          if (failPrefix) {
            failPrefix = false;
            reading.resolve();
            await resume.promise;
            throw new Error('controlled prefix failure');
          }
          const object = f.stored.get(key);
          if (!object || object.etag !== etag || object.bytes.length !== size)
            throw new Error('fixture changed');
          return object.bytes.subarray(0, count);
        },
      },
      undefined,
      undefined,
      f.provider,
    );
    const { projectId, firstCanvasId } = await api.project();
    const path = 'canvases/' + firstCanvasId;
    const executions = path + '/executions';
    const maskBytes = await canvasMask();
    const [left, right, mask, transformed, mislabeled, foreign, wrongType] = await Promise.all([
      f.addImageSource(),
      f.addImageSource(),
      f.addImageSource(maskBytes),
      f.addImageSource(),
      f.addImageSource(Buffer.alloc(128, 1)),
      f.addImageSource(),
      f.addImageSource(f.bytes, 'image/jpeg'),
    ]);
    await f.pool.query("UPDATE mio_assets SET staging_key='mio/staging/'||id WHERE owner_id=$1", [
      f.actor.userId,
    ]);
    expect(
      (
        await api.request(path, 'PATCH', {
          requestId: randomUUID(),
          baseRevision: 0,
          document: {
            ...document([
              node('masked', 'image', {
                references: [{ assetId: right!.assetId }, { assetId: left!.assetId }],
              }),
              node('edit-text', 'text'),
              node('browser', 'image'),
            ]),
            businessBindings: [bound('edit-text', 'masked', 'prompt', 0)],
          },
        })
      ).status,
    ).toBe(200);
    // Simulate the older additive schema's existing positions when their order is first backfilled.
    await f.pool.query('ALTER TABLE mio_canvas_inputs DROP COLUMN position_order');
    const { migrateCanvasSchema } = await import('../../src/canvas/schema.ts');
    await migrateCanvasSchema(f.database.url);
    expect(
      (await f.pool.query('SELECT asset_id FROM mio_canvas_inputs ORDER BY position_order')).rows,
    ).toEqual([{ asset_id: right!.assetId }, { asset_id: left!.assetId }]);

    expect(
      (
        await api.request(path + '/nodes/edit-text/results', 'POST', {
          requestId: randomUUID(),
          expectedOutputVersion: 0,
          text: '局部 <标记>&线条',
        })
      ).status,
    ).toBe(201);
    const masked = {
      requestId: randomUUID(),
      baseRevision: 1,
      expectedOutputVersion: 0,
      nodeId: 'masked',
      operation: 'image.edit',
      parameters: { prompt: '按蒙版改图', maskAssetId: mask!.assetId },
    };
    for (const modelRef of [f.modelRef, null]) {
      const invalid = await api.request(executions, 'POST', { ...masked, modelRef });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
    }
    const disabled = await api.request(executions, 'POST', masked);
    expect(disabled.status).toBe(409);
    expect(await disabled.json()).toMatchObject({ error: { code: 'SCENE_NOT_ENABLED' } });
    expect((await f.pool.query('SELECT id FROM mio_canvas_executions')).rows).toEqual([]);
    expect(f.transport).not.toHaveBeenCalled();
    const sceneModel = 'canvas-inpaint-private';
    await f.provider.importRoutes([
      { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId: sceneModel },
    ]);
    await f.pool.query(
      'UPDATE mio_provider_catalog_models SET user_visible=false WHERE raw_model_id=$1',
      [sceneModel],
    );
    await f.pool.query(
      "INSERT INTO mio_provider_scene_bindings(scene_key,enabled) VALUES('image.inpaint',true)",
    );
    await f.pool.query(
      "INSERT INTO mio_provider_scene_binding_models(scene_key,priority,raw_model_id) VALUES ('image.inpaint',0,$1)",
      [sceneModel],
    );
    f.transport.mockImplementationOnce(async (_url, options) => {
      expect(options?.body).toBeInstanceOf(FormData);
      const form = options!.body as FormData;
      expect(form.has('image[]')).toBe(false);
      expect(form.getAll('image')).toHaveLength(1);
      expect(form.get('model')).toBe(sceneModel);
      expect(form.has('mask')).toBe(false);
      expect(form.has('input_fidelity')).toBe(false);
      expect(form.get('prompt')).toBe(repaintInstruction);
      return Response.json({ data: [{ b64_json: f.bytes.toString('base64') }] });
    });
    const accepted = await api.request(executions, 'POST', masked);
    expect(accepted.status).toBe(202);
    const edited = await accepted.json();
    expect(edited.displayPrompt).toBeNull();
    const detail = async (id: string) => (await api!.request(executions + '/' + id)).json();
    await expect
      .poll(async () => (await detail(edited.executionId)).status, { timeout: 7000 })
      .toBe('succeeded');
    expect((await detail(edited.executionId)).outputs).toHaveLength(1);
    await f.pool.query(
      "UPDATE mio_provider_scene_bindings SET enabled=false,revision=2 WHERE scene_key='image.inpaint'",
    );
    expect(await (await api.request(executions, 'POST', masked)).json()).toEqual(edited);
    expect(
      (await f.pool.query("SELECT command->'input'->'images' AS images FROM mio_image_jobs"))
        .rows[0]?.images,
    ).toMatchObject([{ assetId: right!.assetId }, { assetId: left!.assetId }]);
    const unsupported = await api.request(executions, 'POST', {
      ...masked,
      requestId: randomUUID(),
      expectedOutputVersion: 1,
      operation: 'image.outpaint',
      modelRef: f.modelRef,
      parameters: { prompt: '扩图', geometry: { left: 64, top: 0, right: 0, bottom: 0 } },
    });
    expect(unsupported.status).toBe(400);
    expect(await unsupported.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
    expect(f.transport).toHaveBeenCalledTimes(1);

    const source = (await detail(edited.executionId)).outputs[0].assetId;
    const transform = {
      requestId: randomUUID(),
      baseRevision: 1,
      expectedOutputVersion: 0,
      nodeId: 'browser',
      operation: 'image.transform',
      parameters: { sourceAssetId: source, assetId: transformed!.assetId },
    };
    await f.pool.query('UPDATE mio_assets SET owner_id=$2 WHERE id=$1', [
      foreign!.assetId,
      otherId,
    ]);
    for (const [assetId, status] of [
      [source, 400],
      [mislabeled!.assetId, 400],
      [foreign!.assetId, 404],
      [wrongType!.assetId, 400],
    ] as const) {
      const denied = await api.request(executions, 'POST', {
        ...transform,
        requestId: randomUUID(),
        parameters: { sourceAssetId: source, assetId },
      });
      expect(denied.status).toBe(status);
    }
    expect(prefixKeys).toEqual([mislabeled!.key]);
    failPrefix = true;
    const concurrent = api.request(executions, 'POST', transform);
    await reading.promise;
    const created = await api.request(executions, 'POST', transform);
    resume.resolve();
    expect(created.status).toBe(202);
    const transformedView = await created.json();
    expect(transformedView).toMatchObject({
      status: 'succeeded',
      displayPrompt: null,
      outputs: [{ index: 0, assetId: transformed!.assetId }],
    });
    expect(await (await api.request(executions, 'POST', transform)).json()).toEqual(
      transformedView,
    );
    expect(await (await concurrent).json()).toEqual(transformedView);
    expect(prefixKeys).toEqual([mislabeled!.key, transformed!.key, transformed!.key]);
    const duplicate = await api.request(executions, 'POST', {
      ...transform,
      requestId: randomUUID(),
      expectedOutputVersion: 1,
    });
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).error.code).toBe('UPLOAD_ORIGIN_REQUIRED');
    expect(
      (
        await f.pool.query(
          'SELECT display_prompt,context_id,project_id,source_snapshot FROM mio_asset_history ORDER BY history_seq',
        )
      ).rows,
    ).toMatchObject([
      {
        display_prompt: null,
        context_id: firstCanvasId,
        project_id: projectId,
        source_snapshot: {
          context: { type: 'canvas', id: firstCanvasId },
          projectId,
          nodeId: 'masked',
          operation: 'image.edit',
        },
      },
      {
        display_prompt: null,
        context_id: firstCanvasId,
        project_id: projectId,
        source_snapshot: { sourceAssetId: source },
      },
    ]);
    expect(f.transport).toHaveBeenCalledTimes(1);
  } finally {
    await api?.stopExecutions();
    await f.close();
  }
}, 18000);

it.each(['failed', 'unknown'] as const)(
  'recovers a %s image with a durable upstream identity through query only',
  async (state) => {
    const f = await generationFixture();
    let api: Awaited<ReturnType<typeof serveCanvas>> | undefined;
    const firstQuery = Promise.withResolvers<void>();
    try {
      f.asyncTransport.query.mockImplementationOnce(async () => {
        await firstQuery.promise;
        return { state: 'failed', code: 'IMAGE_QUERY_FAILED', publicMessage: '上游处理失败' };
      });
      const images = await f.start();
      api = await serveCanvas(f.database.url, f.actor, randomUUID(), false, undefined, images);
      const { firstCanvasId } = await api.project();
      const canvas = 'canvases/' + firstCanvasId;
      const executions = canvas + '/executions';
      const reference = await f.addImageSource();
      await f.pool.query("UPDATE mio_assets SET staging_key='mio/staging/'||id WHERE id=$1", [
        reference.assetId,
      ]);
      expect(
        (
          await api.request(canvas, 'PATCH', {
            requestId: randomUUID(),
            baseRevision: 0,
            document: document([node('image', 'image', { assetId: reference.assetId })]),
          })
        ).status,
      ).toBe(200);
      const response = await api.request(executions, 'POST', {
        requestId: randomUUID(),
        nodeId: 'image',
        baseRevision: 1,
        expectedOutputVersion: 0,
        operation: 'image.generate',
        modelRef: f.asyncModelRef,
        parameters: { prompt: '只查询原任务', imageAssetIds: [reference.assetId] },
      });
      expect(response.status).toBe(202);
      const accepted = await response.json();
      const detail = async () =>
        (await api!.request(executions + '/' + accepted.executionId)).json();
      await expect.poll(async () => (await detail()).status).toBe('running');
      await expect.poll(() => f.asyncTransport.query.mock.calls.length, { timeout: 6000 }).toBe(1);
      await api.stopExecutions();
      firstQuery.resolve();
      await expect
        .poll(async () => (await f.pool.query('SELECT state FROM mio_image_jobs')).rows[0]?.state)
        .toBe('failed');
      // Both persisted states are recoverable when the existing upstream task and query budget survive.
      if (state === 'unknown')
        await f.pool.query(
          "UPDATE mio_image_jobs SET state='unknown',error_message=NULL WHERE upstream_task_id IS NOT NULL",
        );
      const worker = startCanvasExecutions(api.store, images);
      try {
        await expect.poll(async () => (await detail()).status, { timeout: 6000 }).toBe(state);
        expect(await detail()).toMatchObject({
          canRecover: true,
          errorMessage: state === 'failed' ? '上游处理失败' : null,
        });
        const recovering = await api.request(
          executions + '/' + accepted.executionId + '/recover',
          'POST',
          {
            requestId: randomUUID(),
          },
        );
        expect(recovering.status).toBe(202);
        expect(await recovering.json()).toMatchObject({ errorCode: null, errorMessage: null });
        await expect.poll(async () => (await detail()).status, { timeout: 6000 }).toBe('succeeded');
        expect((await detail()).errorMessage).toBeNull();
        expect(f.asyncTransport.submit).toHaveBeenCalledTimes(1);
        expect(f.asyncTransport.submit.mock.calls[0]![0].images).toMatchObject([
          { assetId: reference.assetId },
        ]);
        expect(f.asyncTransport.query).toHaveBeenCalledTimes(2);
        expect(f.asyncTransport.query.mock.calls[1]![2]).toBe('original-upstream-task');
      } finally {
        await worker.close();
      }
    } finally {
      firstQuery.resolve();
      await api?.stopExecutions();
      await f.close();
    }
  },
  18000,
);

it('matches a lost native image receipt by hash and rejects another request with the same key', async () => {
  const f = await generationFixture();
  try {
    const native = await f.start();
    const api = await serveCanvas(f.database.url, f.actor, randomUUID(), false, undefined, native);
    await api.stopExecutions();
    const { firstCanvasId } = await api.project();
    const canvas = 'canvases/' + firstCanvasId;
    expect(
      (
        await api.request(canvas, 'PATCH', {
          requestId: randomUUID(),
          baseRevision: 0,
          document: document([node('legacy', 'image'), node('mismatch', 'image')]),
        })
      ).status,
    ).toBe(200);
    const prompt = 'Existing admission and output';
    async function enqueue(nodeId: string) {
      const body = {
        requestId: randomUUID(),
        nodeId,
        operation: 'image.generate',
        expectedOutputVersion: 0,
        baseRevision: 1,
        modelRef: f.modelRef,
        parameters: { prompt },
      };
      const pending = await api.request(canvas + '/executions', 'POST', body);
      expect(pending.status).toBe(202);
      expect(
        (
          await f.pool.query('SELECT fingerprint FROM mio_canvas_requests WHERE request_id=$1', [
            body.requestId,
          ])
        ).rows,
      ).toEqual([{ fingerprint: sha256Utf8(canonicalMedia(body)) }]);
      return (await pending.json()).executionId as string;
    }
    const executionId = await enqueue('legacy');
    const mismatchId = await enqueue('mismatch');
    await f.pool.query(
      `UPDATE mio_canvas_executions SET prepared=(prepared-ARRAY['history','providerPrompt','routeTarget'])
        || jsonb_build_object('modelRef',prepared#>>'{routeTarget,modelRef}') WHERE id=$1`,
      [executionId],
    );
    const job = await native.createImage(
      f.actor,
      executionId,
      f.modelRef,
      { operation: 'generate', prompt },
      { signal: new AbortController().signal },
    );
    const other = await native.createImage(f.actor, mismatchId, f.modelRef, {
      operation: 'generate',
      prompt: 'Different request under the same key',
    });
    const oldAdmission = vi.spyOn(native, 'createImage');
    const newAdmission = vi.spyOn(native, 'createBusinessImage');
    const worker = startCanvasExecutions(api.store, native);
    try {
      const view = async (id: string) => (await api.request(canvas + '/executions/' + id)).json();
      await expect
        .poll(async () => (await view(executionId)).status, { timeout: 6000 })
        .toBe('succeeded');
      await expect
        .poll(async () => (await view(mismatchId)).status, { timeout: 6000 })
        .toBe('failed');
      expect(await view(mismatchId)).toMatchObject({ errorCode: 'REQUEST_CONFLICT', outputs: [] });
      await expect
        .poll(async () => (await native.getImage(f.actor, other.jobId)).status, { timeout: 6000 })
        .toBe('completed');
      expect(oldAdmission).toHaveBeenCalledOnce();
      expect(newAdmission).toHaveBeenCalledOnce();
      expect(f.transport).toHaveBeenCalledTimes(2);
      expect(
        (
          await f.pool.query('SELECT downstream_id FROM mio_canvas_executions WHERE id=$1', [
            executionId,
          ])
        ).rows,
      ).toEqual([{ downstream_id: job.jobId }]);
      expect(
        (
          await f.pool.query(
            'SELECT context_id,project_id,display_prompt FROM mio_asset_history WHERE business_task_id=$1',
            [job.jobId],
          )
        ).rows,
      ).toEqual([{ context_id: null, project_id: null, display_prompt: prompt }]);
    } finally {
      await worker.close();
    }
  } finally {
    await f.close();
  }
});
