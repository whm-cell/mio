import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { createExecution, preflightVideoExecution } from '../../src/canvas/execution-store.ts';
import { startCanvasMediaExecutions } from '../../src/canvas/media-worker.ts';
import { readExecutionSources } from '../../src/canvas/prepare-execution.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { transaction } from '../../src/generations/transaction.ts';
import { decodeVideoCreateRequest } from '../../src/generations/video/contracts.ts';
import { createVideoRunner } from '../../src/generations/video/runner.ts';
import { createVideoGenerationService } from '../../src/generations/video/service.ts';
import { VideoGenerationStore } from '../../src/generations/video/store.ts';
import { VideoSubmissionReceipts } from '../../src/generations/video/submission-receipts.ts';
import { createMaterialUpstream } from '../../src/integrations/onelink/materials.ts';
import { createVideoProtocol } from '../../src/integrations/onelink/video/index.ts';
import { createMaterialService } from '../../src/materials/service.ts';
import { createMaterialStore } from '../../src/materials/store.ts';
import type { VideoAdmissionSnapshot } from '../../src/providers/contracts.ts';
import type { ProviderService } from '../../src/providers/service.ts';
import { libraryFixture } from '../asset-library/fixture.ts';
import { envelope } from '../materials/fixture.ts';
import { document, node, serveCanvas } from './fixture.ts';

const modelId = 'doubao-seedance-2-0';
const editModelId = 'happyhorse-1.1-video-edit';
const modelRef = 'onelink:model:00000000-0000-4000-8000-000000000011';
const editModelRef = 'onelink:model:00000000-0000-4000-8000-000000000012';
const capabilities = 'canvas-fixture-capabilities';
const linkedText = '画面 <参考>&留白';
const modelText = '<mio_material name="words">画面 &lt;参考&gt;&amp;留白</mio_material>';
const supplierAssetId = 'asset-20261130000000-Cnvas';
const supplierGroupId = 'group-20261130000000-Cnvas';

async function nativeCanvasFixture(materialType: 'image' | 'video' = 'image') {
  const f = await libraryFixture();
  await f.pool.query(generationSchemaSQL);
  const providerConfigId = randomUUID();
  const snapshot = (reference: string): VideoAdmissionSnapshot => {
    const model = reference === editModelRef ? editModelId : modelId;
    const declaration = legacyVideoRouteEntries([model])[0]!;
    return {
      providerConfigId,
      credentialVersion: 1,
      credential: { cipherFormat: 1, masterKeyId: '', nonce: '', ciphertext: '', authTag: '' },
      modelRef: reference,
      modelId: model,
      modelKey: model,
      vendor: declaration.vendor,
      profile: declaration.driver,
      route: { ...declaration, requestDefaults: {}, outputSpec: {} },
      defaultVideoWatermark: false,
      providerRevision: 1,
      catalogVersion: 1,
      adaptationVersion: 1,
      capabilitiesVersion: capabilities,
    };
  };
  const providers = {
    videoAdmission: async (_actor: unknown, reference: string) => ({
      available: true,
      supportedModes: snapshot(reference).route.paramSpec.supportedModes,
      capabilitiesVersion: capabilities,
      snapshot: () => snapshot(reference),
    }),
    snapshotVideo: async (_actor: unknown, reference: string) => snapshot(reference),
    openImageSnapshot: () => 'fixture-key',
    resolveImageTaskCredential: async () => 'fixture-key',
    recordVerification: async () => {},
  } as unknown as ProviderService;
  let upstreamStatus = 'Active';
  let upstreamType = materialType;
  const read = vi.fn<typeof fetch>(async (url, options) => {
    if (new URL(String(url)).pathname === '/v1/key/suppliers')
      return Response.json({
        asset_supplier_id: '33',
        only_suppliers: { [modelId]: ['33'], [editModelId]: ['33'] },
      });
    const action = new URL(String(url)).searchParams.get('Action')!;
    if (action === 'GetAssetGroup') {
      expect(String(options?.body)).toContain(supplierGroupId);
      return envelope(action, { Id: supplierGroupId, Name: '认证组' });
    }
    expect(action).toBe('GetAsset');
    expect(String(options?.body)).toContain(supplierAssetId);
    if (upstreamStatus === 'offline') throw new TypeError('fixture network interruption');
    return envelope(action, {
      Id: supplierAssetId,
      GroupId: supplierGroupId,
      AssetType: upstreamType === 'video' ? 'Video' : 'Image',
      Name: '认证素材',
      Status: upstreamStatus,
    });
  });
  const materials = createMaterialService(
    await createMaterialStore(f.database.url),
    { snapshotAccount: async () => snapshot(modelRef), openAccountSnapshot: () => 'fixture-key' },
    createMaterialUpstream(read),
  );
  onTestFinished(() => materials.close());
  const store = new VideoGenerationStore(f.pool);
  const executor = store.executorStore();
  await executor.startExecutor(() => {});
  onTestFinished(() => executor.close());
  const stop = new AbortController();
  const native = createVideoGenerationService(
    store,
    () => providers,
    { signal: stop.signal, wake: () => {} },
    async (_owner, inputs) =>
      Object.fromEntries(inputs.map(({ assetId }) => [assetId, { key: assetId, etag: 'fixture' }])),
    materials,
  );
  onTestFinished(() => native.close());
  const directory = await mkdtemp(join(tmpdir(), 'mio-canvas-video-business-'));
  const receipts = new VideoSubmissionReceipts(directory);
  onTestFinished(async () => {
    stop.abort();
    await receipts.close();
    await rm(directory, { recursive: true, force: true });
  });
  const transport = vi.fn<typeof fetch>(async (url, options) => {
    const edit = new URL(String(url)).pathname.includes('/happyhorse/');
    const id = edit ? 'fixture-edit' : 'fixture-video';
    if (options?.method === 'POST')
      return Response.json(edit ? { output: { task_id: id } } : { id });
    expect(options?.method).toBe('GET');
    expect(new URL(String(url)).pathname).toMatch(new RegExp(id + '$'));
    return Response.json(
      edit
        ? {
            output: {
              task_id: id,
              task_status: 'SUCCEEDED',
              video_url: 'https://cdn.invalid/edit.mp4',
            },
          }
        : { id, status: 'succeeded', content: { video_url: 'https://cdn.invalid/video.mp4' } },
    );
  });
  let storageAvailable = true;
  const run = createVideoRunner(
    executor,
    () => providers,
    async (_job, _url, index) => {
      if (!storageAvailable) throw new Error('VIDEO_STORAGE_UNAVAILABLE');
      const assetId = randomUUID();
      return {
        index,
        assetId,
        key: 'mio/derived/video/' + assetId + '.mp4',
        etag: 'fixture',
        sha256: createHash('sha256').update(assetId).digest('hex'),
        sizeBytes: 42,
        contentType: 'video/mp4',
        width: 64,
        height: 64,
        durationMs: 4000,
        hasAudio: false,
      };
    },
    stop.signal,
    {
      protocol: createVideoProtocol,
      transport,
      materials,
      materialUrl: async (_ownerId, source, signal) => {
        signal.throwIfAborted();
        return `https://cos.invalid/${source.rawKey}?signed`;
      },
      references: async ({ command }) =>
        Object.fromEntries(
          command.inputSnapshot.map(({ assetId }) => [assetId, 'https://cos.invalid/' + assetId]),
        ),
    },
    receipts,
  );
  const groupId = randomUUID();
  const materialId = randomUUID();
  const sourceAssetId = await f.asset(f.ownerId);
  await f.pool.query(
    `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,
      group_type,name,auth_status,state)
     VALUES($1,$2,'onelink',$3,'real','认证组','verified','ready')`,
    [groupId, f.ownerId, providerConfigId],
  );
  const groupBindingId = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_material_group_bindings(
      id,owner_id,provider_type,group_id,supplier_id,upstream_group_id,state)
     VALUES($1,$2,'onelink',$3,'33',$4,'ready')`,
    [groupBindingId, f.ownerId, groupId, supplierGroupId],
  );
  await f.pool.query(
    `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,asset_type,
       name,state,upstream_status,registration_credential_version)
     VALUES($1,$2,'onelink',$3,$4,$5,'认证素材','active','Active',1)`,
    [materialId, f.ownerId, groupId, sourceAssetId, materialType],
  );
  await f.pool.query(
    `INSERT INTO mio_material_asset_bindings(
      id,owner_id,provider_type,material_id,group_binding_id,supplier_id,
      upstream_asset_id,upstream_status,state)
     VALUES($1,$2,'onelink',$3,$4,'33',$5,'Active','active')`,
    [randomUUID(), f.ownerId, materialId, groupBindingId, supplierAssetId],
  );
  const ports = { video: native };
  const api = await serveCanvas(
    f.database.url,
    f.actor,
    f.otherId,
    false,
    f,
    undefined,
    undefined,
    undefined,
    {
      ports,
      start: false,
    },
  );
  const { projectId, firstCanvasId } = await api.project();
  const path = 'canvases/' + firstCanvasId;
  const link = (fromId: string, toId: string, order = 0, role = 'reference') => ({
    id: fromId + ':' + toId,
    fromId,
    toId,
    order,
    enabled: true,
    role,
  });
  expect(
    (
      await api.request(path, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: {
          ...document([
            node('cert', materialType),
            node('ordinary', 'image'),
            node('voice', 'audio'),
            node('words', 'text'),
            node('video', 'video', {
              textSourceIds: ['words'],
              referenceInputs: [
                { sourceId: 'ordinary', slot: 0 },
                { sourceId: 'cert', slot: 1 },
                { sourceId: 'voice', slot: 2 },
              ],
            }),
            node('textOnly', 'video', { textSourceIds: ['words'] }),
            node('edit', 'video'),
            node('legacy', 'video'),
            node('mismatch', 'video'),
          ]),
          businessBindings: [
            link('voice', 'video', 2),
            link('cert', 'video', 1),
            link('words', 'video', 0, 'prompt'),
            link('ordinary', 'video'),
            link('words', 'textOnly', 0, 'prompt'),
            link('video', 'edit'),
            link('words', 'edit', 0, 'prompt'),
          ],
        },
      })
    ).status,
  ).toBe(200);
  const ordinaryId = await f.asset();
  const voiceId = await f.asset(f.ownerId, 'audio/mpeg');
  async function choose(nodeId: string, input: object) {
    const response = await api.request(path + '/nodes/' + nodeId + '/results', 'POST', {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      ...input,
    });
    expect(response.status).toBe(201);
    return {
      nodeId,
      resultId: (await response.json()).currentResultId as string,
      outputVersion: 1,
    };
  }
  const words = await choose('words', { text: linkedText });
  const ordinary = await choose('ordinary', { assetId: ordinaryId });
  const cert = await choose('cert', { materialId });
  const voice = await choose('voice', { assetId: voiceId });
  const executionURL = path + '/executions';
  return {
    ...f,
    api,
    path,
    executionURL,
    projectId,
    firstCanvasId,
    native,
    ports,
    read,
    transport,
    materialId,
    materials,
    ordinaryId,
    voiceId,
    words,
    ordinary,
    cert,
    voice,
    setUpstreamType: (type: 'image' | 'video') => {
      upstreamType = type;
    },
    setUpstreamStatus: (status: string) => {
      upstreamStatus = status;
    },
    setStorageAvailable(available: boolean) {
      storageAvailable = available;
    },
    async advanceVideo() {
      await f.pool.query(
        "UPDATE mio_video_executions SET next_query_at=now()-interval '1 millisecond' WHERE phase IN ('ready','waiting','materializing')",
      );
      const work = await executor.claim();
      if (!work) throw new Error('expected native execution');
      await run(work);
    },
  };
}

it.each([
  ['  作品涉及版权，\n请更换素材  ', '作品涉及版权， 请更换素材'],
  ['拒绝 fixture-key', null],
])(
  'persists a safe video failure on both private canvas reads after reopening %#',
  async (raw, expected) => {
    const f = await nativeCanvasFixture();
    f.transport.mockResolvedValueOnce(Response.json({ error: { message: raw } }, { status: 400 }));
    const response = await f.api.request(f.executionURL, 'POST', {
      requestId: randomUUID(),
      nodeId: 'textOnly',
      operation: 'video.generate',
      baseRevision: 1,
      expectedOutputVersion: 0,
      modelRef,
      expectedCapabilitiesVersion: capabilities,
      parameters: { mode: 'full' },
    });
    expect(response.status).toBe(202);
    const { executionId } = await response.json();
    const worker = startCanvasMediaExecutions(f.api.store, f.ports);
    const expectedFailure = {
      executionId,
      status: 'failed',
      errorCode: 'VIDEO_REJECTED',
      errorMessage: expected,
    };
    const detail = f.executionURL + '/' + executionId;
    try {
      await expect
        .poll(async () => (await f.native.findByRequest(f.actor, executionId))?.state, {
          timeout: 6000,
        })
        .toBe('accepted');
      await f.advanceVideo();
      await expect
        .poll(async () => (await f.api.request(detail)).json(), { timeout: 6000 })
        .toMatchObject(expectedFailure);
    } finally {
      await worker.close();
    }
    const reopened = await serveCanvas(f.database.url, f.actor, f.otherId, false);
    expect(await (await reopened.request(detail)).json()).toMatchObject(expectedFailure);
    expect((await (await reopened.request(f.executionURL)).json()).items).toMatchObject([
      expectedFailure,
    ]);
    expect((await reopened.request(detail, 'GET', undefined, 'bob')).status).toBe(404);
    expect(f.transport).toHaveBeenCalledOnce();
  },
);

it.each([{}, { references: [] }])(
  'admits full mode with only linked text and sends a text-only Ark payload for %j',
  async (parameters) => {
    const f = await nativeCanvasFixture();
    const response = await f.api.request(f.executionURL, 'POST', {
      requestId: randomUUID(),
      nodeId: 'textOnly',
      operation: 'video.generate',
      baseRevision: 1,
      expectedOutputVersion: 0,
      modelRef,
      expectedCapabilitiesVersion: capabilities,
      parameters: { mode: 'full', ...parameters },
    });
    expect(response.status).toBe(202);
    const queued = await response.json();
    expect(queued).toMatchObject({
      status: 'queued',
      displayPrompt: linkedText,
      usedInputs: [f.words],
    });
    const worker = startCanvasMediaExecutions(f.api.store, f.ports);
    onTestFinished(() => worker.close());
    await expect
      .poll(async () => (await f.native.findByRequest(f.actor, queued.executionId))?.state, {
        timeout: 6000,
      })
      .toBe('accepted');
    await f.advanceVideo();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.transport).toHaveBeenCalledOnce();
    const [url, options] = f.transport.mock.calls[0]!;
    expect(new URL(String(url)).pathname).toBe('/volc/api/v3/contents/generations/tasks');
    expect(options?.method).toBe('POST');
    expect(JSON.parse(String(options?.body))).toEqual({
      model: modelId,
      content: [{ type: 'text', text: modelText }],
      watermark: false,
    });
  },
);

it('excludes the displayed video from full mode and keeps explicit, linked and nested inputs', async () => {
  const f = await nativeCanvasFixture();
  const displayed = await f.asset(f.ownerId, 'video/mp4');
  const nested = await f.asset();
  const explicit = await f.asset();
  const saved = await f.api.request(f.path, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 1,
    document: {
      ...document([
        node('ordinary', 'image'),
        node('plain', 'video', { assetId: displayed }),
        node('mixed', 'video', { assetId: displayed, attached: { assetId: nested } }),
      ]),
      businessBindings: [
        {
          id: 'link',
          fromId: 'ordinary',
          toId: 'mixed',
          role: 'reference',
          order: 0,
          enabled: true,
        },
      ],
    },
  });
  expect(saved.status, await saved.clone().text()).toBe(200);
  const prompt = '海面上的月光';
  const generate = async (nodeId: string, parameters: object) => {
    const response = await f.api.request(f.executionURL, 'POST', {
      requestId: randomUUID(),
      nodeId,
      operation: 'video.generate',
      baseRevision: 2,
      expectedOutputVersion: 0,
      modelRef,
      expectedCapabilitiesVersion: capabilities,
      parameters: { mode: 'full', prompt, ...parameters },
    });
    expect(response.status, await response.clone().text()).toBe(202);
    const { executionId } = await response.json();
    const { rows } = await f.pool.query('SELECT prepared FROM mio_canvas_executions WHERE id=$1', [
      executionId,
    ]);
    const { prepared } = rows[0];
    expect(prepared.operation).toBe('video.generate');
    return prepared;
  };
  const plain = await generate('plain', {});
  expect(plain.inputAssetIds).toEqual([]);
  expect(plain.request.parameters).toEqual({ mode: 'full', prompt });

  const mixed = await generate('mixed', {
    references: [{ assetId: explicit, mediaType: 'image' }],
  });
  expect(mixed.inputAssetIds).toEqual([explicit, f.ordinaryId, nested]);
  expect(mixed.request.parameters.references).toEqual([
    { assetId: explicit, mediaType: 'image' },
    { assetId: f.ordinaryId, mediaType: 'image' },
    { assetId: nested, mediaType: 'image' },
  ]);
});

it('explains a blank video prompt without a linked text node while retaining BODY_INVALID', async () => {
  const f = await nativeCanvasFixture();
  const response = await f.api.request(f.executionURL, 'POST', {
    requestId: randomUUID(),
    nodeId: 'legacy',
    operation: 'video.generate',
    baseRevision: 1,
    expectedOutputVersion: 0,
    modelRef,
    expectedCapabilitiesVersion: capabilities,
    parameters: { mode: 'text_to_video', prompt: '   ' },
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: { code: 'BODY_INVALID', message: '请填写视频提示词或连接包含文本的上游节点' },
  });
  expect(f.transport).not.toHaveBeenCalled();
});

it('reports the wrapped prompt length at synchronous admission and at Seedance dispatch', async () => {
  const f = await nativeCanvasFixture();
  const submit = async (length: number, prompt?: string) => {
    // Generated text can be larger than the 8 KiB manual result request body.
    await f.pool.query("UPDATE mio_canvas_results SET text_body=repeat('字',$2) WHERE id=$1", [
      f.words.resultId,
      length,
    ]);
    return f.api.request(f.executionURL, 'POST', {
      requestId: randomUUID(),
      nodeId: 'textOnly',
      operation: 'video.generate',
      baseRevision: 1,
      expectedOutputVersion: 0,
      modelRef,
      expectedCapabilitiesVersion: capabilities,
      parameters: { mode: 'text_to_video', prompt },
    });
  };
  // The 25 authored characters, two newlines and the words envelope add 69 code points.
  for (const [source, total] of [
    [5393, 5462],
    [6668, 6737],
  ] as const) {
    const response = await submit(source, '景'.repeat(25));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: {
        code: 'VIDEO_INPUT_INVALID',
        message: `视频提示词共 ${total} 字，超出单次最高 5000 字上限（当前所选模型上限可能更低，请精简后重试）`,
        requestId: response.headers.get('x-request-id'),
      },
    });
  }
  const tooLarge = await submit(700000);
  expect(tooLarge.status).toBe(413);
  expect(await tooLarge.json()).toMatchObject({
    error: {
      code: 'CANVAS_EXECUTION_SNAPSHOT_TOO_LARGE',
      message: '关联的上游文本总大小超出 2MB 上限，请减少连线或精简文本',
    },
  });
  expect((await f.pool.query('SELECT id FROM mio_canvas_executions')).rows).toEqual([]);
  const accepted = await submit(3500);
  expect(accepted.status).toBe(202);
  const { executionId } = await accepted.json();
  const worker = startCanvasMediaExecutions(f.api.store, f.ports);
  try {
    await expect
      .poll(async () => (await f.api.request(f.executionURL + '/' + executionId)).json(), {
        timeout: 6000,
      })
      .toMatchObject({
        status: 'failed',
        errorCode: 'VIDEO_INPUT_INVALID',
        errorMessage: '视频提示词共 3542 字，超出当前模型 3000 字上限，请精简后重试',
      });
  } finally {
    await worker.close();
  }
  expect(f.transport).not.toHaveBeenCalled();
});

it('omits immutable video source text during admission and rechecks source identity, presence, size and grants', async () => {
  const f = await nativeCanvasFixture();
  const input = {
    requestId: randomUUID(),
    nodeId: 'video',
    operation: 'video.generate',
    baseRevision: 1,
    expectedOutputVersion: 0,
    modelRef,
    expectedCapabilitiesVersion: capabilities,
    parameters: { mode: 'full', prompt: '画布视频', generateAudio: false },
  } as const;
  const canvasId = f.firstCanvasId;
  const preflight = await preflightVideoExecution(
    f.api.store,
    f.ownerId,
    canvasId,
    input,
    f.native,
  );
  const sources = await readExecutionSources(
    f.pool,
    f.ownerId,
    canvasId,
    input.nodeId,
    true,
    false,
  );
  expect(
    sources.map(({ nodeId, resultId, outputVersion }) => ({ nodeId, resultId, outputVersion })),
  ).toEqual(preflight.usedInputs);
  expect(sources.every(({ text }) => text === null)).toBe(true);
  const assetId = await f.asset(f.otherId);
  await f.pool.query(
    'INSERT INTO mio_canvas_granted_assets(owner_id,canvas_id,asset_id,source_owner_id) VALUES($1,$2,$3,$4)',
    [f.ownerId, canvasId, assetId, f.otherId],
  );
  const replaceResult = (text: boolean) => `
    WITH replacement AS (
      INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,${text ? 'text_body' : 'granted_asset_id'})
        SELECT gen_random_uuid(),owner_id,canvas_id,node_id,batch_id,1,${text ? "repeat('x',2097153)" : '$4::uuid'}
        FROM mio_canvas_results WHERE owner_id=$1 AND canvas_id=$2 AND id=$3 RETURNING id,node_id
    )
    UPDATE mio_canvas_nodes n SET current_result_id=r.id,output_version=output_version+1
      FROM replacement r WHERE n.owner_id=$1 AND n.canvas_id=$2 AND n.node_id=r.node_id`;
  for (const [code, status, mutation, values] of [
    [
      'UPSTREAM_RESULT_CHANGED',
      409,
      'UPDATE mio_canvas_nodes SET output_version=output_version+1 WHERE owner_id=$1 AND canvas_id=$2 AND node_id=$3',
      ['words'],
    ],
    [
      'UPSTREAM_RESULT_REQUIRED',
      409,
      'UPDATE mio_canvas_nodes SET current_result_id=NULL WHERE owner_id=$1 AND canvas_id=$2 AND node_id=$3',
      ['words'],
    ],
    ['CANVAS_EXECUTION_SNAPSHOT_TOO_LARGE', 413, replaceResult(true), [f.words.resultId]],
    ['CANVAS_GRANTED_MEDIA_READ_ONLY', 409, replaceResult(false), [f.ordinary.resultId, assetId]],
  ] as const) {
    await expect(
      transaction(f.api.store.pool, async (client) => {
        await client.query(mutation, [f.ownerId, canvasId, ...values]);
        return createExecution(
          f.api.store,
          client,
          f.ownerId,
          canvasId,
          input,
          () => true,
          undefined,
          undefined,
          preflight,
        );
      }),
    ).rejects.toMatchObject({ status, code });
  }
  expect((await f.pool.query('SELECT id FROM mio_canvas_executions')).rows).toEqual([]);
});

async function verifyCertifiedCanvasVideo(materialType: 'image' | 'video') {
  const f = await nativeCanvasFixture(materialType);
  const prompt = '  白鸽掠过湖面 <近景>  ';
  const displayPrompt = prompt + '\n\n' + linkedText;
  const body = {
    requestId: randomUUID(),
    nodeId: 'video',
    operation: 'video.generate',
    baseRevision: 1,
    expectedOutputVersion: 0,
    modelRef,
    expectedCapabilitiesVersion: capabilities,
    parameters: { mode: 'full', prompt, generateAudio: false },
  };
  const post = (input: unknown = body, cookie = 'alice') =>
    f.api.request(f.executionURL, 'POST', input, cookie);
  const view = async (id: string) => (await f.api.request(f.executionURL + '/' + id)).json();
  expect((await post(body, 'bob')).status).toBe(404);
  expect(
    (await post({ ...body, parameters: { ...body.parameters, references: [null] } })).status,
  ).toBe(400);
  expect(f.read).not.toHaveBeenCalled();
  const unlockRefresh = () =>
    f.pool.query(
      `UPDATE mio_material_asset_bindings SET next_query_at=clock_timestamp()-interval '1 second'
       WHERE owner_id=$1 AND material_id=$2`,
      [f.ownerId, f.materialId],
    );
  f.setUpstreamStatus('Rejected');
  await unlockRefresh();
  await expect(f.materials.refresh(f.actor, f.materialId)).resolves.toMatchObject({
    state: 'rejected',
  });
  const rejected = await post();
  expect(rejected.status).toBe(409);
  expect((await rejected.json()).error.code).toBe('MATERIAL_NOT_ACTIVE');
  f.setUpstreamStatus('Active');
  await unlockRefresh();
  await expect(f.materials.refresh(f.actor, f.materialId)).resolves.toMatchObject({
    state: 'active',
  });
  f.setUpstreamStatus('offline');
  await unlockRefresh();
  await expect(f.materials.refresh(f.actor, f.materialId)).rejects.toMatchObject({
    status: 503,
    code: 'UPSTREAM_RESULT_UNKNOWN',
  });
  expect((await f.pool.query('SELECT id FROM mio_canvas_executions')).rows).toEqual([]);
  expect((await f.pool.query('SELECT request_id FROM mio_material_references')).rows).toEqual([]);
  f.setUpstreamStatus('Active');
  const queued = await post();
  expect(queued.status).toBe(202);
  const first = await queued.json();
  const reservation = async (requestId: string) =>
    (
      await f.pool.query(
        'SELECT state,input_index,material_id,asset_type FROM mio_material_references WHERE request_id=$1',
        [requestId],
      )
    ).rows;
  expect(await reservation(first.executionId)).toEqual([
    { state: 'reserved', input_index: 1, material_id: f.materialId, asset_type: materialType },
  ]);
  const currentMaterial = await f.pool.query<{ revision: number }>(
    'SELECT revision FROM mio_materials WHERE owner_id=$1 AND id=$2',
    [f.ownerId, f.materialId],
  );
  await expect(
    f.materials.remove(
      f.actor,
      'material',
      f.materialId,
      randomUUID(),
      currentMaterial.rows[0]!.revision,
      'local',
    ),
  ).rejects.toMatchObject({
    status: 409,
    code: 'RESOURCE_IN_USE',
  });
  await f.pool.query(
    materialType === 'video'
      ? "UPDATE mio_materials SET asset_type='image' WHERE id=$1"
      : "UPDATE mio_materials SET state='rejected' WHERE id=$1",
    [f.materialId],
  );
  const worker = startCanvasMediaExecutions(f.api.store, f.ports);
  onTestFinished(() => worker.close());
  await expect
    .poll(async () => (await view(first.executionId)).status, { timeout: 6000 })
    .toBe('failed');
  expect((await view(first.executionId)).errorCode).toBe('MATERIAL_NOT_ACTIVE');
  expect(await reservation(first.executionId)).toEqual([
    { state: 'released', input_index: 1, material_id: f.materialId, asset_type: materialType },
  ]);
  expect(f.transport).not.toHaveBeenCalled();
  expect(await f.native.findByRequest(f.actor, first.executionId)).toBeNull();
  await f.pool.query("UPDATE mio_materials SET state='active',asset_type=$2 WHERE id=$1", [
    f.materialId,
    materialType,
  ]);

  const updated = await f.api.request(f.path + '/nodes/cert/results', 'POST', {
    requestId: randomUUID(),
    expectedOutputVersion: 1,
    materialId: f.materialId,
  });
  expect(updated.status).toBe(201);
  const latestResultId = (await updated.json()).currentResultId as string;
  expect(latestResultId).not.toBe(f.cert.resultId);

  const acceptedBody = { ...body, requestId: randomUUID() };
  const accepted = await (await post(acceptedBody)).json();
  expect(accepted).toMatchObject({
    status: 'queued',
    displayPrompt,
    usedInputs: [
      f.words,
      f.ordinary,
      { nodeId: 'cert', resultId: latestResultId, outputVersion: 2 },
      f.voice,
    ],
  });
  await expect
    .poll(async () => (await f.native.findByRequest(f.actor, accepted.executionId))?.state, {
      timeout: 6000,
    })
    .toBe('accepted');
  const callsBeforeReplay = f.read.mock.calls.length;
  expect(await (await post(acceptedBody)).json()).toEqual(accepted);
  expect(f.read).toHaveBeenCalledTimes(callsBeforeReplay);
  expect(await reservation(accepted.executionId)).toEqual([
    { state: 'attached', input_index: 1, material_id: f.materialId, asset_type: materialType },
  ]);
  const admittedJob = await f.native.findByRequest(f.actor, accepted.executionId);
  await worker.close();
  await f.pool.query(
    'UPDATE mio_canvas_executions SET downstream_id=NULL,run_after=now() WHERE id=$1',
    [accepted.executionId],
  );
  const replayBusiness = vi.spyOn(f.native, 'createForBusiness');
  f.setStorageAvailable(false);
  const restarted = startCanvasMediaExecutions(f.api.store, f.ports);
  onTestFinished(() => restarted.close());
  await expect
    .poll(
      async () =>
        (
          await f.pool.query('SELECT downstream_id FROM mio_canvas_executions WHERE id=$1', [
            accepted.executionId,
          ])
        ).rows[0]?.downstream_id,
      { timeout: 6000 },
    )
    .toBe(admittedJob?.id);
  expect(replayBusiness).toHaveBeenCalledOnce();
  expect(replayBusiness.mock.calls[0]?.[2].materials).toEqual([]);
  replayBusiness.mockRestore();
  expect(f.read).toHaveBeenCalledTimes(callsBeforeReplay);
  for (let attempt = 0; attempt < 4; attempt++) {
    const phase = (
      await f.pool.query<{ phase: string }>(
        'SELECT phase FROM mio_video_executions WHERE job_id=$1',
        [admittedJob?.id],
      )
    ).rows[0]?.phase;
    if (phase !== 'ready' && phase !== 'waiting' && phase !== 'materializing') break;
    await f.advanceVideo();
  }
  await expect
    .poll(async () => (await view(accepted.executionId)).canRecover, { timeout: 6000 })
    .toBe(true);
  expect((await f.pool.query('SELECT id FROM mio_asset_history')).rows).toEqual([]);
  const recovery = { requestId: randomUUID() };
  const recover = () =>
    f.api.request(f.executionURL + '/' + accepted.executionId + '/recover', 'POST', recovery);
  f.setStorageAvailable(true);
  const recoveryResponse = await recover();
  expect(recoveryResponse.status).toBe(202);
  const recoveryReceipt = await recoveryResponse.json();
  await expect
    .poll(async () => (await f.native.findByRequest(f.actor, accepted.executionId))?.state, {
      timeout: 6000,
    })
    .toBe('materializing');
  await f.advanceVideo();
  await expect
    .poll(async () => (await view(accepted.executionId)).status, { timeout: 6000 })
    .toBe('succeeded');
  expect(await (await recover()).json()).toEqual(recoveryReceipt);
  const wire = JSON.parse(String(f.transport.mock.calls[0]![1]?.body));
  expect(wire).toMatchObject({
    generate_audio: false,
    content: [
      { type: 'text', text: (prompt + '\n\n' + modelText).trim() },
      {
        type: 'image_url',
        image_url: { url: 'https://cos.invalid/' + f.ordinaryId },
        role: 'reference_image',
      },
      {
        type: materialType + '_url',
        [materialType + '_url']: { url: 'asset://' + supplierAssetId },
        role: 'reference_' + materialType,
      },
      {
        type: 'audio_url',
        audio_url: { url: 'https://cos.invalid/' + f.voiceId },
        role: 'reference_audio',
      },
    ],
  });
  const editPrompt = '仅修改片段色调';
  const edit = await (
    await post({
      ...body,
      requestId: randomUUID(),
      nodeId: 'edit',
      modelRef: editModelRef,
      parameters: { mode: 'video_edit', prompt: editPrompt },
    })
  ).json();
  expect(edit).toMatchObject({ status: 'queued', displayPrompt: null });
  await expect
    .poll(async () => (await f.native.findByRequest(f.actor, edit.executionId))?.state, {
      timeout: 6000,
    })
    .toBe('accepted');
  await f.advanceVideo();
  await f.advanceVideo();
  await expect
    .poll(async () => (await view(edit.executionId)).status, { timeout: 6000 })
    .toBe('succeeded');
  expect(JSON.parse(String(f.transport.mock.calls[2]![1]?.body)).input.prompt).toContain(
    editPrompt + '\n\n' + modelText,
  );

  const history = (
    await f.pool.query(
      'SELECT context_type,context_id,project_id,source_snapshot,display_prompt,output_index FROM mio_asset_history ORDER BY history_seq',
    )
  ).rows;
  const source = {
    context_type: 'canvas',
    context_id: f.firstCanvasId,
    project_id: f.projectId,
    output_index: 0,
  };
  const snapshot = { context: { type: 'canvas', id: f.firstCanvasId }, projectId: f.projectId };
  expect(history).toMatchObject([
    {
      ...source,
      display_prompt: displayPrompt,
      source_snapshot: { ...snapshot, nodeId: 'video', usedInputs: accepted.usedInputs },
    },
    {
      ...source,
      display_prompt: null,
      source_snapshot: { ...snapshot, nodeId: 'edit', usedInputs: edit.usedInputs },
    },
  ]);
  expect(history).toHaveLength(2);
  expect(history[0].source_snapshot.parameters).toMatchObject({
    mode: 'full',
    generateAudio: false,
  });
  expect(history[1].source_snapshot.parameters).toMatchObject({ mode: 'video_edit' });
  for (const { source_snapshot } of history) {
    for (const field of [
      'prompt',
      'references',
      'firstFrame',
      'lastFrame',
      'subjects',
      'shots',
      'multiframeSegments',
    ])
      expect(source_snapshot.parameters).not.toHaveProperty(field);
  }
  const durable = (
    await f.pool.query('SELECT prepared FROM mio_canvas_executions WHERE id=$1', [
      accepted.executionId,
    ])
  ).rows[0]?.prepared;
  expect(durable.request.parameters.references).toEqual([
    { assetId: f.ordinaryId, mediaType: 'image' },
    { materialId: f.materialId },
    { assetId: f.voiceId, mediaType: 'audio' },
  ]);
  const surfaces = JSON.stringify([
    durable,
    history,
    accepted,
    await view(accepted.executionId),
    await (await f.api.request(f.path)).json(),
    await f.native.findByRequest(f.actor, accepted.executionId),
  ]);
  for (const internal of [supplierGroupId, supplierAssetId, 'upstreamAssetId', 'supplier_asset_id'])
    expect(surfaces).not.toContain(internal);
  expect(JSON.stringify([accepted, history, await view(accepted.executionId)])).not.toContain(
    'mio_material',
  );
  expect(f.transport.mock.calls.map(([, options]) => options?.method)).toEqual([
    'POST',
    'GET',
    'POST',
    'GET',
  ]);
}

it.each(['image', 'video'] as const)(
  'verifies certified %s references before admission, releases stale reservations, and publishes only public history',
  verifyCertifiedCanvasVideo,
  30000,
);

it('rejects projecting a bound image node after a real material refresh observes video', async () => {
  const f = await nativeCanvasFixture();
  f.setUpstreamType('video');
  await expect(f.materials.refresh(f.actor, f.materialId)).resolves.toMatchObject({
    assetType: 'video',
    state: 'active',
  });
  const rejected = await f.api.request(f.executionURL, 'POST', {
    requestId: randomUUID(),
    nodeId: 'video',
    operation: 'video.generate',
    baseRevision: 1,
    expectedOutputVersion: 0,
    modelRef,
    expectedCapabilitiesVersion: capabilities,
    parameters: { mode: 'full', prompt: 'keep the linked material type' },
  });
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  expect(
    f.read.mock.calls
      .map(([url]) => new URL(String(url)).searchParams.get('Action'))
      .filter((action): action is string => action !== null),
  ).toEqual(['GetAssetGroup', 'GetAsset']);
  expect((await f.pool.query('SELECT id FROM mio_canvas_executions')).rows).toEqual([]);
  expect((await f.pool.query('SELECT material_id FROM mio_material_references')).rows).toEqual([]);
  expect(f.transport).not.toHaveBeenCalled();
});

it('matches a lost native video receipt by hash and rejects another request with the same key', async () => {
  const f = await nativeCanvasFixture();
  const parameters = { mode: 'text_to_video', prompt: '旧受理继续恢复' };
  async function enqueue(nodeId: string) {
    const pending = await f.api.request(f.executionURL, 'POST', {
      requestId: randomUUID(),
      nodeId,
      operation: 'video.generate',
      baseRevision: 1,
      expectedOutputVersion: 0,
      modelRef,
      expectedCapabilitiesVersion: capabilities,
      parameters,
    });
    expect(pending.status).toBe(202);
    return (await pending.json()).executionId as string;
  }
  const executionId = await enqueue('legacy');
  const mismatchId = await enqueue('mismatch');
  const request = decodeVideoCreateRequest({
    requestId: executionId,
    modelRef,
    expectedCapabilitiesVersion: capabilities,
    parameters,
  });
  await f.pool.query('UPDATE mio_canvas_executions SET prepared=$2 WHERE id=$1', [
    executionId,
    JSON.stringify({
      operation: 'video.generate',
      requestJson: JSON.stringify(request),
      displayPrompt: parameters.prompt,
      inputAssetIds: [],
    }),
  ]);
  const { job } = await f.native.create(f.actor, request);
  await f.native.create(f.actor, {
    ...request,
    requestId: mismatchId,
    parameters: { ...request.parameters, prompt: '同键不同输入' },
  });
  const oldAdmission = vi.spyOn(f.native, 'create');
  const newAdmission = vi.spyOn(f.native, 'createForBusiness');
  const worker = startCanvasMediaExecutions(f.api.store, f.ports);
  onTestFinished(() => worker.close());
  await f.advanceVideo();
  await f.advanceVideo();
  const view = async (id: string) => (await f.api.request(f.executionURL + '/' + id)).json();
  await expect
    .poll(async () => (await view(executionId)).status, { timeout: 6000 })
    .toBe('succeeded');
  await expect.poll(async () => (await view(mismatchId)).status, { timeout: 6000 }).toBe('failed');
  expect(await view(mismatchId)).toMatchObject({ errorCode: 'REQUEST_CONFLICT', outputs: [] });
  expect(oldAdmission).toHaveBeenCalledOnce();
  expect(newAdmission).toHaveBeenCalledOnce();
  expect(
    (await f.pool.query('SELECT id,context_id,display_prompt FROM mio_asset_history')).rows,
  ).toMatchObject([{ context_id: null, display_prompt: parameters.prompt }]);
  expect(
    (
      await f.pool.query('SELECT downstream_id FROM mio_canvas_executions WHERE id=$1', [
        executionId,
      ])
    ).rows,
  ).toEqual([{ downstream_id: job.id }]);
  expect(f.transport.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET']);
});
