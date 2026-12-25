import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { CanvasDocument, CanvasRecord, ClipSegment } from '../../src/canvas/contracts.ts';
import { uploadSamples } from '../asset-library/uploads-fixture.ts';
import { clipMediaFixture } from './clip-media-fixture.ts';
import { document, node } from './fixture.ts';

const photo = {
  id: 'one',
  sourceId: 'photo',
  type: 'image',
  track: 'V1',
  start: 0,
  duration: 0.4,
} as const;
const caption = {
  id: 'caption',
  sourceId: null,
  type: 'subtitle',
  track: 'S1',
  start: 0,
  duration: 0.8,
  text: 'Title',
} as const;
function draft(
  inputs: [CanvasRecord, string][],
  segments: readonly ClipSegment[],
  aspectRatio: '5:4' | '1:1' = '5:4',
): CanvasDocument {
  const sources = inputs.map(([{ id }, key]) => ({ sourceId: id, key }));
  return {
    ...document([
      ...inputs.map(([record]) => record),
      node('cut', 'clip', {
        clip: { sources, segments, aspectRatio, resolution: '720p' },
        referenceInputs: sources.map(({ sourceId }, slot) => ({ sourceId, slot })),
      }),
    ]),
    businessBindings: inputs.map(([{ id, props }], order) => ({
      id,
      fromId: id,
      toId: 'cut',
      order,
      enabled: true,
      role: props.nodeType === 'text' ? 'prompt' : 'reference',
    })),
  };
}

async function json(pending: Promise<Response>, status = 200) {
  const response = await pending;
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json();
}
const render = (baseRevision: number, targetNodeId: string) => ({
  requestId: randomUUID(),
  baseRevision,
  nodeId: 'cut',
  expectedOutputVersion: 0,
  operation: 'clip.render',
  parameters: { targetNodeId },
});

type ClipFixture = Awaited<ReturnType<typeof clipMediaFixture>>['f'];
async function editor(f: ClipFixture, firstCanvasId: string, owner: string) {
  const canvas = '/api/v1/canvases/' + firstCanvasId;
  const token = randomUUID();
  expect(await json(f.api(canvas + '/edit-lease', { action: 'acquire', token }, owner))).toEqual({
    granted: true,
  });
  const read = (path = '') => json(f.api(canvas + path, undefined, owner));
  const write = (path: string, body: unknown, method = 'POST') =>
    f.api(canvas + path, body, owner, method, { 'X-Canvas-Editor': token });
  const patch = (baseRevision: number, doc: CanvasDocument) =>
    json(write('', { requestId: randomUUID(), baseRevision, document: doc }, 'PATCH'));
  return { canvas, read, write, patch };
}

async function project() {
  const { f, worker } = await clipMediaFixture();
  const owner = f.owner.cookie;
  const { projectId, firstCanvasId } = await json(
    f.api('/api/v1/canvas-projects', { requestId: randomUUID(), name: '剪辑' }, owner),
    201,
  );
  const renders = () =>
    f.mediaCommands.filter((command) => command.operation === 'composition.render');
  const png = (await uploadSamples())[2]!;
  const assetId = await f.uploadOriginal(png.filename, png.contentType, png.bytes);
  return {
    f,
    worker,
    owner,
    projectId,
    firstCanvasId,
    renders,
    assetId,
    ...(await editor(f, firstCanvasId, owner)),
  };
}

it('renders two independent videos and recovers a frozen edit after deleting the clip and all its sources', async () => {
  const { f, worker, projectId, firstCanvasId, read, write, patch, renders, assetId } =
    await project();
  const unused = await f.material();
  const inputs: [CanvasRecord, string][] = [
    [node('photo', 'image', { assetId }), assetId],
    [node('alias', 'image', { materialId: unused }), assetId],
    [node('unused', 'image', { materialId: unused }), unused],
    [node('title', 'text', { content: '原文🎬' }), 'e4032010572b5b7b'],
  ];
  const segments = [
    photo,
    { ...photo, id: 'two', sourceId: 'alias', start: 0.4 },
    { ...caption, sourceId: 'title' },
  ];
  const firstDraft = draft(inputs, segments);
  await patch(0, firstDraft);
  const selected = await json(
    write('/nodes/alias/results', { requestId: randomUUID(), assetId, expectedOutputVersion: 0 }),
    201,
  );
  const usedInputs = [{ nodeId: 'alias', resultId: selected.currentResultId, outputVersion: 1 }];
  const start = (body: object) => json(write('/executions', body), 202);
  const firstRequest = render(1, 'v1');
  const first = await start(firstRequest);
  expect(first).toMatchObject({
    nodeId: 'cut',
    targetNodeId: 'v1',
    operation: 'clip.render',
    status: 'queued',
    outputs: [],
    usedInputs,
  });
  expect(await start(firstRequest)).toEqual(first);
  expect(
    await json(
      write('/executions', { ...firstRequest, parameters: { targetNodeId: 'different' } }),
      409,
    ),
  ).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
  expect(await json(write('/executions', render(1, 'v1')), 409)).toMatchObject({
    error: { code: 'CANVAS_NODE_EXISTS' },
  });
  await expect.poll(renders, { timeout: 7000 }).toHaveLength(1);
  expect(renders()[0]).toMatchObject({
    inputs: [{ assetId }],
    parameters: {
      aspectRatio: '5:4',
      items: [{ inputIndex: 0 }, { inputIndex: 0 }, { kind: 'subtitle', text: 'Title' }],
    },
  });
  expect((await read()).document).toEqual(firstDraft);
  await worker.handle(renders()[0]!, () => {});
  const firstPath = '/executions/' + first.executionId;
  await expect
    .poll(() => read(firstPath), { timeout: 7000 })
    .toMatchObject({ status: 'succeeded', outputs: [{ assetId: expect.any(String), index: 0 }] });
  const firstOutput = (await read(firstPath)).outputs[0];
  const saved = await read();
  const video = saved.document.records.at(-1);
  expect(video).toMatchObject({ id: 'v1', type: 'free-canvas-node', props: { nodeType: 'video' } });
  expect(saved.document).toEqual({ ...firstDraft, records: [...firstDraft.records, video] });
  expect(saved.revision).toBe(2);
  expect(await read('/nodes/cut/results')).toMatchObject({ outputVersion: 0, batches: [] });
  const revised = draft(inputs, segments, '1:1');
  await patch(2, { ...revised, records: [...revised.records, video] });
  const secondRequest = render(3, 'v2');
  const head = f.objects.head.getMockImplementation()!;
  const admitted = Promise.withResolvers<void>();
  // Hold the object HEAD so the canvas positions disappear before compute claims the source.
  f.objects.head.mockImplementation(async (key) => {
    if (key.includes(assetId)) await admitted.promise;
    return head(key);
  });
  const holders = async () =>
    (
      await f.pool.query(
        "SELECT asset_id,holder_id FROM mio_asset_holders WHERE holder_type='canvas_execution'",
      )
    ).rows;
  const second = await start(secondRequest);
  try {
    await patch(3, document([video]));
    expect(await holders()).toEqual([{ asset_id: assetId, holder_id: second.executionId }]);
    expect((await read('/executions')).items).toMatchObject([
      { executionId: second.executionId, nodeId: 'cut', targetNodeId: 'v2', outputs: [] },
      { executionId: first.executionId, status: 'succeeded', outputs: [firstOutput] },
    ]);
  } finally {
    admitted.resolve();
    f.objects.head.mockImplementation(head);
  }
  await expect.poll(renders, { timeout: 7000 }).toHaveLength(2);
  const command = renders()[1]!;
  expect(command).toMatchObject({ inputs: [{ assetId }], parameters: { aspectRatio: '1:1' } });
  const secondPath = '/executions/' + second.executionId;
  await expect
    .poll(() => read(secondPath), { timeout: 7000 })
    .toMatchObject({ status: 'running', usedInputs });
  expect(await holders()).toEqual([]);
  f.objects.head.mockImplementation(async (key) => {
    const meta = await head(key);
    return key.endsWith('/composition.mp4') ? { ...meta, etag: 'stale' } : meta;
  });
  await worker.handle(command, () => {});
  await expect
    .poll(() => read(secondPath), { timeout: 7000 })
    .toMatchObject({ canRecover: true, errorCode: 'MEDIA_FILE_MISMATCH', outputs: [] });
  expect((await read()).document).toEqual(document([video]));
  f.objects.head.mockImplementation(head);
  const recovery = { requestId: randomUUID() };
  const recover = () => json(write(secondPath + '/recover', recovery), 202);
  const receipt = await recover();
  expect(receipt).toMatchObject({ executionId: second.executionId, canRecover: false });
  await expect
    .poll(() => read(secondPath), { timeout: 7000 })
    .toMatchObject({ status: 'succeeded', outputs: [{ assetId: expect.any(String), index: 0 }] });
  expect(await recover()).toEqual(receipt);
  expect(await start(secondRequest)).toEqual(second);
  const secondOutput = (await read(secondPath)).outputs[0];
  expect(secondOutput.assetId).not.toBe(firstOutput.assetId);
  const final = await read();
  expect(final).toMatchObject({
    revision: 5,
    document: {
      records: [video, { id: 'v2', type: 'free-canvas-node', props: { nodeType: 'video' } }],
      businessBindings: [],
    },
  });
  expect(final.document.records[1].y).not.toBe(video.y);
  expect(renders()).toHaveLength(2);
  const history = (await read('/generation-history?mediaType=video')).items;
  expect(history).toHaveLength(2);
  for (const [index, output] of [firstOutput, secondOutput].entries()) {
    const targetNodeId = 'v' + (index + 1);
    const taskId = renders()[index]!.jobId;
    expect(await read('/nodes/' + targetNodeId + '/results')).toMatchObject({
      outputVersion: 1,
      currentResultId: output.resultId,
      batches: [{ usedInputs, outputs: [output] }],
    });
    expect(history).toContainEqual(
      expect.objectContaining({
        assetId: output.assetId,
        taskId,
        mediaType: 'video',
        displayName: expect.stringMatching(/^画布剪辑_\d{8}_\d+\.mp4$/),
        sourceSnapshot: {
          canvasTitle: '画布1',
          parameters: { baseRevision: index === 0 ? 1 : 3 },
          projectId,
          context: { type: 'canvas', id: firstCanvasId },
          nodeId: 'cut',
          operation: 'clip.render',
          targetNodeId,
          usedInputs,
        },
      }),
    );
    const { rows } = await f.pool.query(
      `SELECT raw_key,j.business_context->>'sourceLabel' AS source_label
        FROM mio_canvas_derivatives d JOIN mio_assets a ON a.id=d.asset_id
        JOIN mio_media_files m ON m.asset_id=a.id JOIN mio_media_jobs j ON j.id=m.job_id
        WHERE d.asset_id=$1 AND j.id=$2`,
      [output.assetId, taskId],
    );
    expect(rows).toEqual([{ raw_key: expect.any(String), source_label: '画布剪辑' }]);
    const dimensions = execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height',
        '-of',
        'csv=p=0',
        '-',
      ],
      { input: f.stored.get(rows[0].raw_key)!.bytes, timeout: 10000, encoding: 'utf8' },
    );
    expect(dimensions.trim()).toBe(index === 0 ? '900,720' : '720,720');
  }
}, 60000);

async function rejected(pending: Promise<Response>, status: number, code: string) {
  expect(await json(pending, status)).toMatchObject({ error: { code } });
}

it('rejects malformed requests, obsolete edits and unavailable sources before admitting any work', async () => {
  const { f, owner, canvas, firstCanvasId, patch, write, assetId, renders } = await project();
  const submit = (body: object) => write('/executions', body);
  await patch(0, draft([], []));
  const request = render(1, 'target');
  for (const invalid of [
    { parameters: {} },
    { parameters: { targetNodeId: 'cut' } },
    { parameters: { targetNodeId: 'bad/id' } },
    { parameters: { targetNodeId: 'target', expectedTargetOutputVersion: 0 } },
    { parameters: { targetNodeId: 'target', timeline: [] } },
    { timeline: [] },
    { expectedOutputVersion: 1 },
    { modelRef: 'onelink:model:' + randomUUID() },
    { expectedCapabilitiesVersion: 'v1' },
  ])
    await rejected(submit({ ...request, ...invalid }), 400, 'BODY_INVALID');
  await rejected(submit({ ...request, timeline: 'x'.repeat(8192) }), 413, 'BODY_TOO_LARGE');
  await rejected(f.api(canvas + '/executions', request, owner), 409, 'CANVAS_EDIT_LOST');
  await rejected(f.api(canvas + '/executions', request, f.other.cookie), 404, 'CANVAS_NOT_FOUND');
  await rejected(submit(render(0, 'target')), 409, 'REVISION_CONFLICT');
  await rejected(submit({ ...request, nodeId: 'absent' }), 404, 'NODE_NOT_FOUND');
  await rejected(submit(request), 409, 'COMPOSITION_MEDIA_REQUIRED');
  const image = node('photo', 'image', { assetId });
  await patch(1, draft([[image, assetId]], [caption]));
  await rejected(submit(render(2, 'target')), 409, 'COMPOSITION_MEDIA_REQUIRED');
  await rejected(submit({ ...render(2, 'target'), nodeId: 'photo' }), 400, 'BODY_INVALID');
  await rejected(submit(render(2, 'photo')), 409, 'CANVAS_NODE_EXISTS');
  const legacy = draft([[image, assetId]], [photo, { ...caption, text: '   ' }]);
  await rejected(
    write('', { requestId: randomUUID(), baseRevision: 2, document: legacy }, 'PATCH'),
    400,
    'BODY_INVALID',
  );
  await patch(2, draft([[image, assetId]], [photo, caption]));
  // A document saved before blank text was rejected must still fail at render admission.
  const restored = await f.pool.query(
    'UPDATE mio_canvases SET document=$2 WHERE id=$1 AND revision=3',
    [firstCanvasId, legacy],
  );
  expect(restored.rowCount).toBe(1);
  await rejected(submit(render(3, 'target')), 400, 'BODY_INVALID');
  const large = Array.from({ length: 24 }, (_, i) => ({
    ...caption,
    id: 'cue' + i,
    text: '字'.repeat(4000),
    start: i,
  }));
  await patch(3, draft([[image, assetId]], [photo, ...large]));
  await rejected(submit(render(4, 'target')), 413, 'CANVAS_EXECUTION_SNAPSHOT_TOO_LARGE');
  await patch(4, draft([[image, randomUUID()]], [photo]));
  await rejected(submit(render(5, 'target')), 409, 'UPSTREAM_RESULT_CHANGED');
  const title = node('title', 'text', { content: '原文🎬' });
  await patch(
    5,
    draft(
      [
        [image, assetId],
        [title, 'e4032010572b5b7b'],
      ],
      [photo, { ...caption, sourceId: 'title' }],
    ),
  );
  await json(
    write('/nodes/title/results', {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      text: '新版',
    }),
    201,
  );
  await rejected(submit(render(6, 'target')), 409, 'UPSTREAM_RESULT_CHANGED');
  await patch(
    6,
    draft(
      [
        [image, assetId],
        [title, 'e4032010572b5b7b'],
      ],
      [{ ...caption, sourceId: 'title' }],
    ),
  );
  await rejected(submit(render(7, 'target')), 409, 'COMPOSITION_MEDIA_REQUIRED');
  await patch(7, draft([[image, assetId]], [photo]));
  const jpeg = (await uploadSamples())[0]!;
  const newer = await f.uploadOriginal(jpeg.filename, jpeg.contentType, jpeg.bytes);
  await json(
    write('/nodes/photo/results', {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      assetId: newer,
    }),
    201,
  );
  await rejected(submit(render(8, 'target')), 409, 'UPSTREAM_RESULT_CHANGED');
  const materialId = await f.material();
  await json(
    write('/nodes/photo/results', {
      requestId: randomUUID(),
      expectedOutputVersion: 1,
      materialId,
    }),
    201,
  );
  await rejected(submit(render(8, 'target')), 409, 'CANVAS_VIDEO_MATERIAL_UNSUPPORTED');
  const direct = node('cert', 'image', { materialId });
  await patch(8, draft([[direct, materialId]], [{ ...photo, sourceId: 'cert' }]));
  await rejected(submit(render(9, 'target')), 409, 'CANVAS_VIDEO_MATERIAL_UNSUPPORTED');
  // Valid local coordinates can overflow when a grouped clip is flattened to a root-level video.
  const childAsset = await f.uploadOriginal(jpeg.filename, jpeg.contentType, jpeg.bytes);
  const grouped = draft(
    [[node('child', 'image', { assetId: childAsset }), childAsset]],
    [{ ...photo, sourceId: 'child' }],
  );
  await patch(9, {
    ...grouped,
    records: [
      { id: 'group', type: 'canvasGroup', x: 1e308, y: 0, props: {} },
      ...grouped.records.map((record) =>
        record.id === 'cut' && record.type === 'free-canvas-node'
          ? { ...record, x: 1e308, props: { ...record.props, parentId: 'group' } }
          : record,
      ),
    ],
  });
  await rejected(submit(render(10, 'target')), 400, 'BODY_INVALID');
  expect(renders()).toHaveLength(0);
  expect((await f.pool.query('SELECT id FROM mio_canvas_executions')).rows).toEqual([]);
  expect(
    (await f.pool.query("SELECT 1 FROM mio_asset_holders WHERE holder_type='canvas_execution'"))
      .rows,
  ).toEqual([]);
}, 45000);

it('rejects both direct and selected read-only assets after public import', async () => {
  const { f, patch, write, assetId, renders } = await project();
  await patch(0, document([node('direct', 'image', { assetId }), node('selected', 'image')]));
  await json(
    write('/nodes/selected/results', {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      assetId,
    }),
    201,
  );
  const { token } = await json(write('/share', { requestId: randomUUID(), enabled: true }, 'PUT'));
  const { operationId } = await json(
    f.api(
      '/api/v1/canvas-shares/' + token + '/imports',
      { requestId: randomUUID() },
      f.other.cookie,
    ),
    202,
  );
  const operation = () =>
    json(f.api('/api/v1/canvas-operations/' + operationId, undefined, f.other.cookie));
  await expect.poll(operation, { timeout: 7000 }).toMatchObject({ status: 'succeeded' });
  const recipient = await editor(f, (await operation()).result.canvasId, f.other.cookie);
  const imported = await recipient.read();
  expect(imported.nodeStates).toMatchObject([
    { nodeId: 'item-1', currentResult: null },
    { nodeId: 'item-2', currentResult: { assetId } },
  ]);
  const [direct, selected] = imported.document.records;
  expect(direct.props.assetId).toBe(assetId);
  for (const [revision, sourceId] of ['item-1', 'item-2'].entries()) {
    await recipient.patch(
      revision,
      draft(
        [
          [direct, assetId],
          [selected, assetId],
        ],
        [{ ...photo, sourceId }],
      ),
    );
    await rejected(
      recipient.write('/executions', render(revision + 1, 'target')),
      409,
      'CANVAS_GRANTED_MEDIA_READ_ONLY',
    );
  }
  expect((await recipient.read('/executions')).items).toEqual([]);
  expect(renders()).toHaveLength(0);
}, 45000);

it('leaves no empty card after a real worker rejection and preserves an ID claimed during render', async () => {
  const { f, worker, assetId, patch, write, read, renders } = await project();
  const bytes = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '0.5', '-f', 'wav', '-'],
    { timeout: 10000 },
  );
  const sound = await f.uploadOriginal('sample.wav', 'audio/wav', bytes);
  const overrun = draft(
    [[node('sound', 'audio', { assetId: sound }), sound]],
    [
      {
        id: 'audio',
        sourceId: 'sound',
        track: 'A1',
        type: 'audio',
        start: 0,
        duration: 1,
        offset: 1,
      },
    ],
  );
  await patch(0, overrun);
  const { executionId } = await json(write('/executions', render(1, 'empty')), 202);
  await expect.poll(renders, { timeout: 7000 }).toHaveLength(1);
  await worker.handle(renders()[0]!, () => {});
  const failed = '/executions/' + executionId;
  await expect
    .poll(() => read(failed), { timeout: 7000 })
    .toMatchObject({
      status: 'failed',
      errorCode: 'INPUT_INVALID',
      canRecover: false,
      outputs: [],
    });
  await rejected(
    write(failed + '/recover', { requestId: randomUUID() }),
    409,
    'EXECUTION_NOT_RECOVERABLE',
  );
  expect(await read()).toMatchObject({ revision: 1, document: overrun });
  expect((await read('/generation-history?mediaType=video')).items).toEqual([]);
  await patch(1, document());
  const restored = draft([[node('photo', 'image', { assetId }), assetId]], [photo]);
  await patch(2, restored);
  const pending = await json(write('/executions', render(3, 'claimed')), 202);
  await expect.poll(renders, { timeout: 7000 }).toHaveLength(2);
  const changed = {
    ...restored,
    records: [...restored.records, node('claimed', 'text', { content: '保留' })],
  };
  await patch(3, changed);
  await worker.handle(renders()[1]!, () => {});
  await expect
    .poll(() => read('/executions/' + pending.executionId), { timeout: 7000 })
    .toMatchObject({ status: 'failed', errorCode: 'CANVAS_MEDIA_TARGET_CHANGED', outputs: [] });
  expect((await read()).document).toEqual(changed);
  expect(await read('/nodes/claimed/results')).toMatchObject({ outputVersion: 0, batches: [] });
}, 45000);

it('bounds the aggregate current text before materializing even very short linked captions', async () => {
  const { assetId, patch, read, write, renders } = await project();
  const text = 'x'.repeat(240 * 1024);
  const inputs: [CanvasRecord, string][] = [[node('photo', 'image', { assetId }), assetId]];
  const segments: ClipSegment[] = [photo];
  for (let i = 0; i < 9; i++) {
    const sourceId = 'source' + i;
    // UTF-16 FNV-1a for this exact original. A stale key must not mask the size error.
    inputs.push([node(sourceId, 'text'), '3a3984dc745d2325']);
    segments.push({ ...caption, id: 'cue' + i, sourceId, start: i });
  }
  await patch(0, draft(inputs, segments));
  for (const [{ id }] of inputs.slice(1)) {
    await json(
      write('/nodes/' + id + '/results', {
        requestId: randomUUID(),
        expectedOutputVersion: 0,
        text,
      }),
      201,
    );
  }
  await rejected(
    write('/executions', render(1, 'oversized')),
    413,
    'CANVAS_EXECUTION_SNAPSHOT_TOO_LARGE',
  );
  expect((await read('/executions')).items).toEqual([]);
  expect(renders()).toHaveLength(0);
}, 45000);
