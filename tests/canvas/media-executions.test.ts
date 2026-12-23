import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { MEDIA_PROFILE, MEDIA_VERSION, mediaObjectPrefix } from '@mio/compute-contracts';
import type { MediaCommand, MediaManifest, MediaResult } from '@mio/compute-contracts';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { AudioJobView } from '../../src/audio/contracts.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { startCanvasDerivatives } from '../../src/canvas/derivatives.ts';
import type { CanvasMediaPorts } from '../../src/canvas/media-worker.ts';
import { startCanvasMediaExecutions } from '../../src/canvas/media-worker.ts';
import { createMediaService } from '../../src/compute/media/service.ts';
import { MediaStore } from '../../src/compute/media/store.ts';
import { ComputeBroker } from '../../src/integrations/rabbitmq.ts';
import { decodeBusinessVideo } from '../../src/generations/video/business.ts';
import type { VideoBusinessCreateRequest } from '../../src/generations/video/business.ts';
import type { VideoJobView } from '../../src/generations/video/contracts.ts';
import { MaterialError } from '../../src/materials/contracts.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { withAudioWorkbench } from '../creation-sessions/audio-workbench.ts';
import { libraryFixture } from '../asset-library/fixture.ts';
import { document, node, serveCanvas } from './fixture.ts';

const link = (fromId: string, toId: string, order: number, role = 'reference') => ({
  id: fromId + ':' + toId,
  fromId,
  toId,
  order,
  enabled: true,
  role,
});

type VideoPort = NonNullable<CanvasMediaPorts['video']>;
type AudioPort = NonNullable<CanvasMediaPorts['audio']>;
const modelRef = 'onelink:model:' + randomUUID();

it('freezes exact narration and ordered typed video inputs, resumes only known audio and video jobs, and stops at certificate preflight failure', async () => {
  const f = await libraryFixture(true);
  const audioId = await f.asset(f.ownerId, 'audio/mpeg');
  const videoId = await f.asset(f.ownerId, 'video/mp4');
  const portrait = await f.asset();
  const lastFrame = await f.asset();
  const voice = randomUUID();
  const audioJobId = randomUUID();
  const videoJobId = randomUUID();
  const spoken = '  左右留白、中文和角括号 <台词>\n下一行  ';
  let audio: AudioJobView = {
    jobId: audioJobId,
    kind: 'tts',
    status: 'materializing',
    errorCode: 'AUDIO_STORAGE_PENDING',
    errorMessage: null,
    recordId: null,
    voiceRef: voice,
    text: spoken,
    parameters: null,
    recoverable: true,
    cancelRequested: false,
    assetIds: [],
    outputs: [],
  };
  const createAudio = vi.fn<AudioPort['create']>(async () => ({ created: true, job: audio }));
  const getAudio = vi.fn<AudioPort['get']>(async () => audio);
  const recoverAudio = vi.fn<AudioPort['recover']>(async () => {
    audio = {
      ...audio,
      status: 'ready',
      errorCode: null,
      recoverable: false,
      assetIds: [audioId],
      outputs: [{ index: 0, assetId: audioId, durationMs: 400, format: 'mp3' }],
    };
    return audio;
  });
  const jobs = new Map<string, VideoJobView>();
  const createVideo = vi.fn<VideoPort['createForBusiness']>(async (_actor, request) => {
    const key = request.parameters.mode === 'full' ? videoJobId : randomUUID();
    const output = request.parameters.mode === 'full';
    if (output)
      await f.history({
        producerKind: 'video',
        businessTaskId: key,
        assetId: videoId,
        mediaType: 'video',
        displayPrompt: spoken,
        context: request.history.context,
        sourceSnapshot: request.history.sourceSnapshot,
      });
    const job: VideoJobView = {
      id: key,
      requestId: request.requestId,
      modelRef: request.modelRef,
      mode: request.parameters.mode,
      state: output ? 'completed' : 'unknown',
      stage: 'done',
      createdAt: '',
      updatedAt: '',
      completedAt: null,
      effectiveParameters: decodeBusinessVideo(request).request.parameters,
      inputSnapshot: [],
      error: output ? null : { code: 'VIDEO_SUBMIT_UNKNOWN', message: null },
      outputs: output
        ? [
            {
              index: 0,
              assetId: videoId,
              mediaType: 'video',
              status: 'registered',
              errorCode: null,
              sizeBytes: 42,
              sha256: null,
              width: 64,
              height: 64,
              durationSeconds: 4,
              hasAudio: true,
            },
          ]
        : [],
      cancellation: { requested: false, supported: false, status: null },
      recovery: { available: false, reason: 'NO_RECOVERABLE_RESULT' },
    };
    jobs.set(key, job);
    return { created: true, job };
  });
  const recoverVideo = vi.fn<VideoPort['recover']>(async () => {
    throw new Error('must not resend');
  });
  const ports: CanvasMediaPorts = {
    video: {
      create: vi.fn(async () => {
        throw new Error('new execution used legacy admission');
      }),
      createForBusiness: createVideo,
      get: async (_actor, id) => jobs.get(id)!,
      recover: recoverVideo,
      preflightForBusiness: async () => {
        throw new MaterialError(HTTP_STATUS.CONFLICT, 'MATERIAL_NOT_ACTIVE', 'private diagnostic', {
          publicMessage: '请重新认证素材',
        });
      },
      reserveForBusiness: vi.fn(async () => {
        throw new Error('unverified reservation');
      }),
    },
    audio: { create: createAudio, get: getAudio, recover: recoverAudio },
  };
  const api = await serveCanvas(
    f.database.url,
    f.actor,
    f.otherId,
    true,
    f,
    undefined,
    undefined,
    undefined,
    { ports },
  );
  const { projectId, firstCanvasId } = await api.project();
  const canvas = 'canvases/' + firstCanvasId;
  const root = canvas + '/executions';
  const drawing = {
    ...document([
      node('text', 'text'),
      node('voice', 'audio'),
      node('emptyVoice', 'audio'),
      node('image', 'image'),
      node('video', 'video'),
      node('last', 'image'),
      node('first-last', 'video', {
        videoSourceIds: ['image'],
        referenceInputs: [{ sourceId: 'last', slot: 0 }],
      }),
      node('cert', 'image'),
      node('cert-video', 'video'),
    ]),
    businessBindings: [
      link('text', 'voice', 0, 'prompt'),
      link('voice', 'video', 2),
      link('image', 'video', 1),
      link('text', 'video', 0, 'prompt'),
      link('last', 'first-last', 0),
      link('image', 'first-last', 0),
      link('cert', 'cert-video', 0),
    ],
  };
  expect(
    (
      await api.request(canvas, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: drawing,
      })
    ).status,
  ).toBe(200);
  const result = async (nodeId: string, data: object) => {
    const response = await api.request(canvas + '/nodes/' + nodeId + '/results', 'POST', {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      ...data,
    });
    expect(response.status).toBe(201);
    return response.json();
  };
  const original = await result('text', { text: spoken });
  const image = await result('image', { assetId: portrait });
  await result('last', { assetId: lastFrame });
  const request = (nodeId: string, operation: string, parameters: object, extra: object = {}) => ({
    nodeId,
    operation,
    baseRevision: 1,
    expectedOutputVersion: 0,
    parameters,
    requestId: randomUUID(),
    modelRef,
    ...extra,
  });
  async function start(body: unknown) {
    const response = await api.request(root, 'POST', body);
    if (response.status !== 202) throw new Error(await response.text());
    return response.json();
  }
  const get = async (id: string) => (await api.request(root + '/' + id)).json();
  const empty = await api.request(
    root,
    'POST',
    request('emptyVoice', 'audio.generate', { voiceRef: voice, text: ' ' }),
  );
  expect(empty.status).toBe(400);
  expect(await empty.json()).toMatchObject({
    error: { code: 'BODY_INVALID', message: '请输入配音文案或连接包含文本的上游节点' },
  });
  expect(createAudio).not.toHaveBeenCalled();
  const narration = await start(
    request('voice', 'audio.generate', { voiceRef: voice, parameters: { format: 'mp3' } }),
  );
  await expect.poll(async () => (await get(narration.executionId)).canRecover).toBe(true);
  const recovery = { requestId: randomUUID() };
  const recover = () =>
    api.request(root + '/' + narration.executionId + '/recover', 'POST', recovery);
  expect((await recover()).status).toBe(202);
  await expect.poll(async () => (await get(narration.executionId)).status).toBe('succeeded');
  expect((await recover()).status).toBe(202);
  expect(createAudio).toHaveBeenCalledOnce();
  expect(recoverAudio).toHaveBeenCalledOnce();
  expect(getAudio).toHaveBeenCalledWith(expect.objectContaining({ userId: f.ownerId }), audioJobId);
  expect(createAudio.mock.calls[0]?.[1]).toMatchObject({
    requestId: narration.executionId,
    modelRef,
    voiceRef: voice,
    text: spoken,
    mode: 'standard',
  });
  const narrationResult = (await get(narration.executionId)).outputs[0];
  expect(narrationResult).toMatchObject({ assetId: audioId, transcript: spoken, index: 0 });

  const caps = { expectedCapabilitiesVersion: 'fixed-capabilities' };
  const videoRequest = request('video', 'video.generate', { mode: 'full' }, caps);
  const composed = await start(videoRequest);
  expect(await start(videoRequest)).toEqual(composed);
  await expect.poll(async () => (await get(composed.executionId)).status).toBe('succeeded');
  const first: VideoBusinessCreateRequest = createVideo.mock.calls[0]![1];
  expect(first).toMatchObject({
    requestId: composed.executionId,
    modelRef,
    ...caps,
    providerPrompt:
      '<mio_material name="text">  左右留白、中文和角括号 &lt;台词&gt;\n下一行  </mio_material>',
    history: {
      context: { projectId, contextType: 'canvas', contextId: firstCanvasId },
      sourceSnapshot: {
        projectId,
        context: { type: 'canvas', id: firstCanvasId },
        nodeId: 'video',
      },
    },
    parameters: {
      mode: 'full',
      prompt: spoken,
      references: [
        { assetId: portrait, mediaType: 'image' },
        { assetId: audioId, mediaType: 'audio' },
      ],
    },
  });
  const reopened = await get(composed.executionId);
  expect(reopened.usedInputs).toEqual([
    { nodeId: 'text', resultId: original.currentResultId, outputVersion: 1 },
    { nodeId: 'image', resultId: image.currentResultId, outputVersion: 1 },
    { nodeId: 'voice', resultId: narrationResult.resultId, outputVersion: 1 },
  ]);
  expect(reopened.displayPrompt).toBe(spoken);
  expect(reopened.outputs[0].assetId).toBe(videoId);
  expect(
    (await f.pool.query('SELECT asset_id FROM mio_canvas_derivatives WHERE asset_id=$1', [videoId]))
      .rowCount,
  ).toBe(1);
  expect(
    (await api.request(root + '/' + composed.executionId, 'GET', undefined, 'bob')).status,
  ).toBe(404);
  const page = await (await api.request(root)).json();
  expect(
    page.items.find(
      ({ executionId }: { executionId: string }) => executionId === narration.executionId,
    ).outputs[0],
  ).toEqual({ assetId: audioId, index: 0, resultId: narrationResult.resultId });

  const framed = await start(
    request('first-last', 'video.generate', { mode: 'start_end', prompt: '双帧' }, caps),
  );
  await expect.poll(async () => (await get(framed.executionId)).status).toBe('unknown');
  expect(createVideo.mock.calls[1]?.[1].parameters).toMatchObject({
    firstFrame: { assetId: portrait },
    lastFrame: { assetId: lastFrame },
  });
  expect(
    (
      await api.request(root + '/' + framed.executionId + '/recover', 'POST', {
        requestId: randomUUID(),
      })
    ).status,
  ).toBe(409);
  expect(createVideo).toHaveBeenCalledTimes(2);
  expect(recoverVideo).not.toHaveBeenCalled();

  const group = randomUUID();
  const materialId = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,
      upstream_scope,group_type,name,auth_status,state)
      VALUES($1,$2,'onelink',$3,'onelink-volc-ark','aigc','组','not_applicable','ready')`,
    [group, f.ownerId, randomUUID()],
  );
  await f.pool.query(
    `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,upstream_asset_id,
      asset_type,name,state,registration_credential_version)
      VALUES($1,$2,'onelink',$3,'fixture-remote-id','image','素材','active',1)`,
    [materialId, f.ownerId, group],
  );
  await result('cert', { materialId });
  const resolved = await (
    await api.request('assets/resolve', 'POST', {
      canvasId: firstCanvasId,
      assetIds: [],
      materialIds: [materialId],
    })
  ).json();
  expect(resolved.materials).toMatchObject([{ materialId, available: true }]);
  const blocked = await api.request(
    root,
    'POST',
    request('cert-video', 'video.generate', { mode: 'full', prompt: '认证素材' }, caps),
  );
  expect(blocked.status).toBe(409);
  expect((await blocked.json()).error).toEqual({
    code: 'MATERIAL_NOT_ACTIVE',
    message: '请重新认证素材',
    requestId: expect.any(String),
  });
  expect(createVideo).toHaveBeenCalledTimes(2);
  createAudio.mockResolvedValueOnce({
    created: true,
    job: {
      ...audio,
      jobId: randomUUID(),
      status: 'failed',
      errorCode: 'AUDIO_UPSTREAM_REJECTED',
      errorMessage: '音色不可用',
      assetIds: [],
      outputs: [],
    },
  });
  const refused = await start(
    request('voice', 'audio.generate', { voiceRef: voice }, { expectedOutputVersion: 1 }),
  );
  await expect
    .poll(() => get(refused.executionId))
    .toMatchObject({
      status: 'failed',
      errorCode: 'AUDIO_UPSTREAM_REJECTED',
      errorMessage: '音色不可用',
    });
  expect(
    (
      await f.pool.query(
        'SELECT producer_kind,display_prompt,transcript FROM mio_asset_history ORDER BY history_seq',
      )
    ).rows,
  ).toEqual([{ producer_kind: 'video', display_prompt: spoken, transcript: null }]);
});

it('settles confirmed native media into fresh topology, preserves a late manual selection, and serves canvas HLS privately', async () => {
  const f = await libraryFixture(true);
  const blobs = new Map<string, { bytes: Buffer; etag: string; sha256: string }>();
  const objects: AssetObjectStore = {
    ...f.objects,
    async head(key) {
      const blob = blobs.get(key);
      if (blob) return { size: blob.bytes.length, etag: blob.etag, sha256: blob.sha256 };
      const asset = (
        await f.pool.query<{ size_bytes: string }>(
          'SELECT size_bytes FROM mio_assets WHERE raw_key=$1',
          [key],
        )
      ).rows[0];
      if (!asset) throw Object.assign(new Error('Missing fixture object'), { statusCode: 404 });
      return { size: Number(asset.size_bytes), etag: 'frozen-source-etag' };
    },
    async readMedia(key, etag, size) {
      const item = blobs.get(key)!;
      expect([item.etag, item.bytes.length]).toEqual([etag, size]);
      return item.bytes;
    },
    hlsSegmentUrl: (key, expiry) => 'https://private.invalid/' + key + '?expires=' + expiry,
  };
  function put(key: string, value: string) {
    const bytes = Buffer.from(value);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const etag = 'etag-' + sha256;
    blobs.set(key, { bytes, sha256, etag });
    return { key, etag, sha256, sizeBytes: bytes.length };
  }
  let receive!: (event: MediaResult) => Promise<void>;
  const published: MediaCommand[] = [];
  const broker = vi.spyOn(ComputeBroker, 'connect').mockResolvedValue({
    onClose: () => {},
    consumeMedia: async (listener: typeof receive) => {
      receive = listener;
    },
    publishMedia: async (message: MediaCommand) => {
      if (message.type === 'media.request') published.push(message);
    },
    close: async () => {},
  } as unknown as ComputeBroker);
  const store = new MediaStore(new Pool({ connectionString: f.database.url }));
  const media = createMediaService(store, objects, {
    brokerURL: 'amqp://127.0.0.1/test-fixture',
    brokerUser: 'fixture',
    expectedResultUser: 'worker',
  });
  onTestFinished(() => broker.mockRestore());
  let lostReply = false;
  const create = vi.fn<typeof media.create>(async (actor, body) => {
    const value = await media.create(actor, body);
    if (value.job.operation === 'frames.extract' && !lostReply) {
      lostReply = true;
      throw new Error('lost native admission reply');
    }
    return value;
  });
  const ports = { media: { create, get: media.get, recover: media.recover } };
  const api = await serveCanvas(
    f.database.url,
    f.actor,
    f.otherId,
    true,
    { service: f.service, objects },
    undefined,
    undefined,
    undefined,
    { ports, start: false },
  );
  let worker = startCanvasMediaExecutions(api.store, ports);
  onTestFinished(async () => {
    await worker.close();
    await media.close();
  });
  const { firstCanvasId } = await api.project();
  const canvas = 'canvases/' + firstCanvasId;
  const root = canvas + '/executions';
  const initial = document([
    node('source', 'video'),
    node('keep-current', 'video', { textSourceIds: [] }),
  ]);
  const patch = (baseRevision: number, document: unknown) =>
    api.request(canvas, 'PATCH', { requestId: randomUUID(), baseRevision, document });
  expect((await patch(0, initial)).status).toBe(200);
  const originAsset = await f.asset(f.ownerId, 'video/mp4');
  const manualAsset = await f.asset(f.ownerId, 'video/mp4');
  const append = async (nodeId: string, assetId: string) => {
    const response = await api.request(`${canvas}/nodes/${nodeId}/results`, 'POST', {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      assetId,
    });
    expect(response.status).toBe(201);
    return response.json();
  };
  const sourceResult = await append('source', originAsset);
  const submit = (operation: string, parameters: object) =>
    api.request(root, 'POST', {
      operation,
      parameters,
      requestId: randomUUID(),
      expectedOutputVersion: 1,
      baseRevision: 1,
      nodeId: 'source',
    });
  const targetNodeId = 'no-edit';
  for (const [operation, parameters] of [
    ['video.extract_frame', { targetNodeId, timestampSeconds: -1 }],
    ['video.trim', { targetNodeId, startSeconds: 2, endSeconds: 1 }],
    ['video.trim', { targetNodeId, startSeconds: 2, endSeconds: 2 }],
  ] as const) {
    const response = await submit(operation, parameters);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  }
  const invalidSideEffects = await f.pool.query(
    `SELECT (SELECT count(*)::int FROM mio_canvas_executions) AS executions,
      (SELECT count(*)::int FROM mio_canvas_requests WHERE scope LIKE 'POST execution:%') AS receipts,
      (SELECT count(*)::int FROM mio_asset_holders WHERE holder_type='canvas_execution') AS input_holds,
      (SELECT count(*)::int FROM mio_media_jobs) AS media_jobs`,
  );
  expect(invalidSideEffects.rows[0]).toEqual({
    executions: 0,
    receipts: 0,
    input_holds: 0,
    media_jobs: 0,
  });
  expect(create).not.toHaveBeenCalled();
  expect(published).toHaveLength(0);

  const start = async (operation: string, parameters: object) => {
    const response = await submit(operation, parameters);
    if (response.status !== 202) throw new Error(await response.text());
    return response.json();
  };
  const frame = await start('video.extract_frame', {
    timestampSeconds: 0,
    targetNodeId: 'new-frame',
  });
  const trim = await start('video.trim', {
    startSeconds: 0,
    endSeconds: 1,
    targetNodeId: 'keep-current',
    expectedTargetOutputVersion: 0,
  });
  const get = async (id: string) => (await api.request(root + '/' + id)).json();
  await expect.poll(() => published.length, { timeout: 7000 }).toBe(2);
  const frameCommand = published.find(({ operation }) => operation === 'frames.extract')!;
  const trimCommand = published.find(({ operation }) => operation === 'video.trim')!;
  expect(frameCommand).toMatchObject({
    inputs: [{ assetId: originAsset }],
    parameters: { mode: 'timestamps', timestamps: [0] },
  });
  expect(trimCommand).toMatchObject({
    inputs: [{ assetId: originAsset }],
    parameters: { startSeconds: 0, endSeconds: 1 },
  });
  await worker.close();
  const manual = await append('keep-current', manualAsset);
  expect(
    (
      await patch(1, {
        ...initial,
        records: [...initial.records, node('unrelated', 'text')],
        viewport: { x: 800, y: 50, zoom: 0.5 },
      })
    ).status,
  ).toBe(200);
  await f.pool.query('UPDATE mio_canvas_executions SET run_after=now() WHERE id=ANY($1::uuid[])', [
    [frame.executionId, trim.executionId],
  ]);
  worker = startCanvasMediaExecutions(api.store, ports);

  async function produce(
    command: MediaCommand,
    entries: readonly [
      name: string,
      role: MediaManifest['files'][number]['role'],
      type: string,
      bytes: string,
    ][],
  ) {
    const prefix = mediaObjectPrefix(command.jobId, command.attemptId);
    const manifest: MediaManifest = {
      version: MEDIA_VERSION,
      jobId: command.jobId,
      attemptId: command.attemptId,
      profile: MEDIA_PROFILE,
      operation: command.operation,
      data: {},
      files: entries.map(([name, role, contentType, bytes]) => ({
        ...put(prefix + name, bytes),
        name,
        role,
        contentType,
      })),
    };
    const event: MediaResult = {
      version: MEDIA_VERSION,
      type: 'media.result',
      messageId: randomUUID(),
      commandId: command.messageId,
      jobId: command.jobId,
      attemptId: command.attemptId,
      attempt: command.attempt,
      state: 'succeeded',
      manifest: put(prefix + 'manifest.json', JSON.stringify(manifest)),
    };
    await receive(event);
  }
  await produce(frameCommand, [
    ['preview.jpg', 'preview', 'image/jpeg', 'internal derivative'],
    ['frame.jpg', 'frame', 'image/jpeg', 'verified frame from fixture'],
  ]);
  await produce(trimCommand, [
    ['trimmed.mp4', 'primary', 'video/mp4', 'verified trim from fixture'],
  ]);
  await expect
    .poll(async () => (await get(frame.executionId)).status, { timeout: 7000 })
    .toBe('succeeded');
  await expect.poll(async () => (await get(trim.executionId)).status).toBe('succeeded');
  expect(published).toHaveLength(2);
  expect(
    create.mock.calls.filter(
      ([, input]) => (input as { operation: string }).operation === 'frames.extract',
    ),
  ).toHaveLength(2);
  const frameView = await get(frame.executionId);
  const trimView = await get(trim.executionId);
  expect(frameView).toMatchObject({
    targetNodeId: 'new-frame',
    usedInputs: [{ nodeId: 'source', resultId: sourceResult.currentResultId, outputVersion: 1 }],
    outputs: [{ index: 1, assetId: expect.any(String) }],
  });
  const trimmed = trimView.outputs[0].assetId as string;
  const current = await (await api.request(canvas)).json();
  expect(current).toMatchObject({
    revision: 4,
    document: { viewport: { x: 800, y: 50, zoom: 0.5 } },
  });
  expect(current.document.records.map(({ id }: { id: string }) => id)).toEqual([
    'source',
    'keep-current',
    'unrelated',
    'new-frame',
  ]);
  expect(current.document.businessBindings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ fromId: 'source', toId: 'new-frame', enabled: true }),
      expect.objectContaining({ fromId: 'source', toId: 'keep-current', enabled: true }),
    ]),
  );
  expect(current.nodeStates).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        nodeId: 'source',
        currentResultId: sourceResult.currentResultId,
        outputVersion: 1,
      }),
      expect.objectContaining({
        nodeId: 'keep-current',
        currentResultId: manual.currentResultId,
        outputVersion: 1,
      }),
      expect.objectContaining({
        nodeId: 'new-frame',
        currentResultId: frameView.outputs[0].resultId,
      }),
    ]),
  );
  expect((await patch(4, current.document)).status).toBe(200);
  expect(
    (
      await f.pool.query(
        `SELECT asset_id,output_index,display_prompt FROM mio_asset_history WHERE producer_kind='compute.media' ORDER BY media_type`,
      )
    ).rows,
  ).toEqual([
    { asset_id: frameView.outputs[0].assetId, output_index: 1, display_prompt: null },
    { asset_id: trimmed, output_index: 0, display_prompt: null },
  ]);
  expect(
    (
      await f.pool.query(
        `SELECT asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2 AND asset_id=ANY($3::uuid[])`,
        [f.ownerId, 'canvas:' + firstCanvasId, [frameView.outputs[0].assetId, trimmed]],
      )
    ).rowCount,
  ).toBe(2);

  const derivatives = startCanvasDerivatives(api.store, media);
  onTestFinished(() => derivatives.close());
  await expect
    .poll(
      () =>
        published.some(
          (item) => item.operation === 'video.derivatives' && item.inputs[0]?.assetId === trimmed,
        ),
      { timeout: 7000 },
    )
    .toBe(true);
  const hls = published.find(
    (item) => item.operation === 'video.derivatives' && item.inputs[0]?.assetId === trimmed,
  )!;
  expect(hls.parameters).toEqual({ profile: 'canvas' });
  const m3u = 'application/vnd.apple.mpegurl';
  await produce(hls, [
    [
      'master.m3u8',
      'hls',
      m3u,
      '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=256000,RESOLUTION=480x270\nsub-720.m3u8\n',
    ],
    [
      'sub-720.m3u8',
      'hls',
      m3u,
      '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:6,\nseg-720-000.ts\n#EXT-X-ENDLIST\n',
    ],
    ['seg-720-000.ts', 'segment', 'video/mp2t', 'six-second private fixture segment'],
  ]);
  const resolved = await (
    await api.request('assets/resolve', 'POST', { canvasId: firstCanvasId, assetIds: [trimmed] })
  ).json();
  expect(resolved.assets[0].hlsUrl).toBe('/api/v1/compute/media/' + hls.jobId + '/hls');
  const master = await media.hls(f.actor, hls.jobId);
  const childId = master.trim().split('/').at(-1)!;
  expect(await media.hls(f.actor, hls.jobId, childId)).toContain(
    'https://private.invalid/' +
      mediaObjectPrefix(hls.jobId, hls.attemptId) +
      'seg-720-000.ts?expires=300',
  );
  await expect(media.hls({ ...f.actor, userId: f.otherId }, hls.jobId)).rejects.toMatchObject({
    status: 404,
    code: 'MEDIA_HLS_NOT_FOUND',
  });
  expect((await f.pool.query('SELECT id FROM mio_asset_history')).rowCount).toBe(2);
}, 25000);

it('rejects edit edges that form cycles or exceed the save limit without changing the graph', async () => {
  const f = await libraryFixture();
  const assetId = await f.asset(f.ownerId, 'video/mp4');
  const output = await f.asset(f.ownerId, 'video/mp4');
  type Port = NonNullable<CanvasMediaPorts['media']>;
  type Job = Awaited<ReturnType<Port['get']>>;
  const create = vi.fn<Port['create']>(async (_actor, body) => ({
    created: true,
    job: {
      jobId: randomUUID(),
      requestId: (body as { requestId: string }).requestId,
      operation: 'video.trim',
      profile: MEDIA_PROFILE,
      inputs: [{ assetId }],
      parameters: { startSeconds: 0, endSeconds: 1 },
      status: 'succeeded',
      attempt: 1,
      stage: null,
      progress: 1,
      errorCode: null,
      cancelRequested: false,
      data: {},
      outputs: [
        {
          assetId: output,
          name: 'trimmed.mp4',
          contentType: 'video/mp4',
          role: 'primary',
          sizeBytes: 42,
        },
      ],
      createdAt: '',
      updatedAt: '',
    } satisfies Job,
  }));
  const ports = { media: { create, get: vi.fn<Port['get']>(), recover: vi.fn<Port['recover']>() } };
  const api = await serveCanvas(
    f.database.url,
    f.actor,
    f.otherId,
    false,
    f,
    undefined,
    undefined,
    undefined,
    { ports },
  );
  const { firstCanvasId } = await api.project();
  const canvas = 'canvases/' + firstCanvasId;
  const original = {
    ...document(),
    records: [node('up', 'video', { memo: '' }), node('down', 'video')],
    businessBindings: [link('up', 'down', 0)],
  };
  const patch = { requestId: randomUUID(), baseRevision: 0, document: original };
  const padding = 2 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(patch)) - 1;
  original.records[0] = node('up', 'video', { memo: 'x'.repeat(padding) });
  expect((await api.request(canvas, 'PATCH', patch)).status).toBe(200);
  for (const id of ['up', 'down']) {
    expect(
      (
        await api.request(canvas + '/nodes/' + id + '/results', 'POST', {
          requestId: randomUUID(),
          expectedOutputVersion: 0,
          assetId,
        })
      ).status,
    ).toBe(201);
  }
  const submit = async (
    source: string,
    targetNodeId: string,
    expectedTargetOutputVersion?: number,
  ) => {
    const root = canvas + '/executions';
    const accepted = await api.request(root, 'POST', {
      requestId: randomUUID(),
      operation: 'video.trim',
      nodeId: source,
      baseRevision: 1,
      expectedOutputVersion: 1,
      parameters: { startSeconds: 0, endSeconds: 1, targetNodeId, expectedTargetOutputVersion },
    });
    expect(accepted.status).toBe(202);
    const { executionId } = await accepted.json();
    return async () => (await api.request(root + '/' + executionId)).json();
  };
  const cycle = await submit('down', 'up', 1);
  const over = await submit('up', 'new-video');
  await expect.poll(async () => (await cycle()).errorCode).toBe('CANVAS_MEDIA_EDGE_CYCLE');
  await expect.poll(async () => (await over()).errorCode).toBe('CANVAS_MEDIA_DOCUMENT_LIMIT');
  for (const failed of [cycle, over])
    expect(await failed()).toMatchObject({ status: 'failed', outputs: [] });

  const unchanged = await (await api.request(canvas)).json();
  expect(unchanged.document).toEqual(original);
  expect(unchanged.revision).toBe(1);
  expect(
    (
      await f.pool.query(
        'SELECT 1 FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=$2 AND holder_type=$3',
        [f.ownerId, output, 'canvas:' + firstCanvasId],
      )
    ).rowCount,
  ).toBe(0);
  const existing = await submit('up', 'down', 1);
  await expect.poll(async () => (await existing()).status).toBe('succeeded');
  const recovered = await (await api.request(canvas)).json();
  expect(recovered.document).toEqual(original);
  expect(recovered.revision).toBe(1);
  expect(
    recovered.nodeStates.find(({ nodeId }: { nodeId: string }) => nodeId === 'down'),
  ).toMatchObject({ outputVersion: 2, currentResult: { assetId: output } });
}, 12000);

it('rejects emotion tags in final narration before admission and publishes real audio history for literal braces', async () => {
  await withAudioWorkbench(async (f, gateway, { login, cookie }) => {
    const api = await serveCanvas(
      f.database.url,
      f.actor,
      f.otherId,
      false,
      f,
      undefined,
      undefined,
      undefined,
      { ports: { audio: f.audio } },
      undefined,
      { identity: login.auth.identity, cookie },
    );
    const { firstCanvasId } = await api.project();
    const canvas = 'canvases/' + firstCanvasId;
    const root = canvas + '/executions';
    const { modelRef, voiceRef } = f.audioInput;
    expect(
      (await f.call('/api/v1/audio/jobs', { ...f.audioInput, requestId: randomUUID() }, 'POST', ''))
        .status,
    ).toBe(401);
    expect(
      (await api.request(root, 'GET', undefined, (await login.register()).cookie)).status,
    ).toBe(404);
    const save = (baseRevision: number, linked: boolean) =>
      api.request(canvas, 'PATCH', {
        requestId: randomUUID(),
        baseRevision,
        document: {
          ...document([
            node('text', 'text'),
            node('voice', 'audio', { textSourceIds: linked ? ['text'] : [] }),
          ]),
          businessBindings: linked ? [link('text', 'voice', 0, 'prompt')] : [],
        },
      });
    expect((await save(0, true)).status).toBe(200);
    const select = (text: string, expectedOutputVersion: number) =>
      api.request(canvas + '/nodes/text/results', 'POST', {
        text,
        expectedOutputVersion,
        requestId: randomUUID(),
      });
    const execute = (text: string, baseRevision = 1, expectedOutputVersion = 0) =>
      api.request(root, 'POST', {
        requestId: randomUUID(),
        baseRevision,
        nodeId: 'voice',
        operation: 'audio.generate',
        expectedOutputVersion,
        modelRef,
        parameters: { voiceRef, text, parameters: { format: 'mp3', pitch: 0 } },
      });
    expect((await select('{happy}你好{/happy}', 0)).status).toBe(201);
    const blocked = async (text: string) => {
      const response = await execute(text);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'AUDIO_TEXT_MARKER_INVALID' } });
    };
    await blocked('来自连线');
    const line = '你好{变量}';
    expect((await select(line, 1)).status).toBe(201);
    for (const text of ['{happy}你好{/happy}{sad}再见{/sad}', '{/SAD}', '{fluent}', '{disgusted}'])
      await blocked(text);
    for (const text of ['{变量}', '{happy}你好{/happy}']) {
      const input = { ...f.audioInput, text };
      for (const response of [
        await f.call('/turns', { requestId: randomUUID(), kind: 'audio.generate', input }),
        await f.call('/api/v1/audio/jobs', { ...input, requestId: randomUUID() }),
      ]) {
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: { code: 'AUDIO_TEXT_MARKER_INVALID' },
        });
      }
    }
    expect((await f.pool.query('SELECT id FROM mio_canvas_executions')).rows).toEqual([]);
    expect((await f.providerPool.query('SELECT id FROM mio_audio_jobs')).rows).toEqual([]);
    expect(gateway).not.toHaveBeenCalled();
    expect((await select('甲(humming)乙', 2)).status).toBe(201);
    const unsupported = await execute('丙');
    expect(unsupported.status).toBe(202);
    const { executionId: rejected } = await unsupported.json();
    await expect
      .poll(async () => (await api.request(root + '/' + rejected)).json(), { timeout: 4500 })
      .toMatchObject({ status: 'failed', errorCode: 'AUDIO_TEXT_MARKER_INVALID' });
    expect(gateway).not.toHaveBeenCalled();
    expect((await f.providerPool.query('SELECT id FROM mio_audio_jobs')).rows).toEqual([]);
    expect((await select(line, 3)).status).toBe(201);
    const ready = async (response: Response) => {
      expect(response.status).toBe(202);
      const { executionId } = await response.json();
      await expect
        .poll(
          async () => {
            await f.deliver();
            return (await api.request(root + '/' + executionId)).json();
          },
          { timeout: 12000 },
        )
        .toMatchObject({ status: 'succeeded' });
      await f.deliver();
    };
    await ready(await execute(line));
    expect((await save(1, false)).status).toBe(200);
    expect((await execute(line, 1, 1)).status).toBe(409);
    await ready(await execute(line, 2, 1));
    const spoken = line + '\n\n' + line;
    expect(gateway.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).text)).toEqual([
      spoken,
      line,
    ]);
    expect(
      (
        await f.pool.query(
          'SELECT producer_kind,display_prompt,transcript FROM mio_asset_history ORDER BY history_seq',
        )
      ).rows,
    ).toEqual(
      [spoken, line].map((text) => ({
        producer_kind: 'audio',
        display_prompt: text,
        transcript: text,
      })),
    );
    const response = await f.call('/turns', {
      kind: 'audio.generate',
      requestId: randomUUID(),
      input: {
        ...f.audioInput,
        text: '你好再见',
        parameters: { format: 'mp3', pitch: 0, emotion: 'sad' },
      },
    });
    expect(response.status).toBe(202);
    const { turn } = await response.json();
    await expect
      .poll(async () => (await f.audio.get(f.actor, turn.taskId)).status, { timeout: 10000 })
      .toBe('ready');
    expect(gateway).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(gateway.mock.calls[2]![1]?.body))).toMatchObject({
      text: '你好再见',
      voice_setting: { emotion: 'sad', pitch: 0 },
    });

    // Frozen shape written by b4186ac6 before per-model marker checks on canvas.
    await api.stopMediaExecutions();
    const legacy = await execute('甲(humming)乙', 2, 2);
    expect(legacy.status).toBe(202);
    const { executionId } = await legacy.clone().json();
    const prepared = {
      operation: 'audio.generate',
      request: {
        requestId: executionId,
        modelRef,
        voiceRef,
        mode: 'standard',
        text: '甲(humming)乙',
        parameters: { format: 'mp3', pitch: 0 },
      },
    };
    const row = await f.pool.query(
      "UPDATE mio_canvas_executions SET prepared=$2 WHERE id=$1 AND status='queued' RETURNING id",
      [executionId, prepared],
    );
    expect(row.rowCount).toBe(1);
    const resumed = startCanvasMediaExecutions(api.store, { audio: f.audio });
    try {
      await ready(legacy);
      expect(gateway).toHaveBeenCalledTimes(4);
      expect(JSON.parse(String(gateway.mock.calls[3]![1]?.body)).text).toBe('甲(humming)乙');
    } finally {
      await resumed.close();
    }
  });
}, 90000);
