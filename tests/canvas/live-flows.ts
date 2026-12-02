import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import type { AssetConfig } from '../../src/assets/config.ts';
import type { ProviderService } from '../../src/providers/service.ts';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import type { ProbeApi, ProbeInputs, RecordEvent } from './live-environment.ts';

export interface NodeView {
  nodeId: string;
  currentResultId: string | null;
  outputVersion: number;
  usedInputs: { nodeId: string; resultId: string; outputVersion: number }[];
}

interface ImageExecutionView {
  executionId: string;
  status: string;
  displayPrompt: string | null;
  usedInputs: NodeView['usedInputs'];
  outputs: { index: number; resultId: string; assetId: string }[];
}

interface AssetResolution {
  assets: { assetId: string; available: boolean; originalUrl?: string; contentType?: string }[];
  materials: { materialId: string; available: boolean }[];
}

async function uploadProbeObject(
  api: ProbeApi,
  config: AssetConfig,
  filename: string,
  contentType: string,
  bytes: Uint8Array,
) {
  const created = await api.request<{
    assetId: string;
    uploadUrl: string;
    uploadHeaders?: Record<string, string>;
  }>('asset-upload', '/api/v1/assets/uploads', 201, 'POST', {
    filename,
    contentType,
    size: bytes.byteLength,
  });
  const target = privateCosUrl(created.uploadUrl, config);
  const upload = await fetch(target, {
    method: 'PUT',
    ...(created.uploadHeaders ? { headers: created.uploadHeaders } : {}),
    body: Buffer.from(bytes),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  assert(upload.ok, 'CANVAS_LIVE_COS_PUT');
  await api.request(
    'asset-complete',
    `/api/v1/assets/${created.assetId}/complete`,
    200,
    'POST',
    {},
  );
  return created.assetId;
}

function privateCosUrl(input: string, config: AssetConfig) {
  const target = new URL(input);
  assert(
    target.protocol === 'https:' &&
      !target.username &&
      !target.password &&
      !target.port &&
      target.hostname === `${config.bucket}.cos.${config.region}.myqcloud.com`,
    'CANVAS_LIVE_COS_TARGET',
  );
  return target;
}

async function readProbeDigest(input: string, config: AssetConfig) {
  const response = await fetch(privateCosUrl(input, config), {
    redirect: 'error',
    signal: AbortSignal.timeout(45_000),
  });
  assert(response.ok && response.body, 'CANVAS_LIVE_COS_GET');
  const reader = response.body.getReader();
  const checksum = createHash('sha256');
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      assert(length <= 32 * 1024 * 1024, 'CANVAS_LIVE_COS_SIZE');
      checksum.update(part.value);
    }
  } finally {
    await reader.cancel();
  }
  assert(length > 0, 'CANVAS_LIVE_COS_EMPTY');
  return { length, sha256: checksum.digest('hex') };
}

export async function createProbeCanvas(api: ProbeApi, record: RecordEvent) {
  const project = await api.request<{ projectId: string; firstCanvasId: string }>(
    'canvas-project',
    '/api/v1/canvas-projects',
    201,
    'POST',
    { requestId: randomUUID(), name: 'Canvas live probe' },
  );
  const canvasId = project.firstCanvasId;
  record('canvas-context', { projectId: project.projectId, canvasId });
  const canvas = '/api/v1/canvases/' + canvasId;
  const document = {
    schemaVersion: 1,
    engine: 'xyflow',
    engineVersion: '12.11.2',
    records: [
      { id: 'text', type: 'free-canvas-node', x: 0, y: 0, props: { nodeType: 'text' } },
      { id: 'audio', type: 'free-canvas-node', x: 320, y: 280, props: { nodeType: 'audio' } },
      { id: 'video', type: 'free-canvas-node', x: 960, y: 280, props: { nodeType: 'video' } },
      { id: 'image', type: 'free-canvas-node', x: 320, y: 0, props: { nodeType: 'image' } },
      { id: 'reference', type: 'free-canvas-node', x: 640, y: 0, props: { nodeType: 'image' } },
      { id: 'material', type: 'free-canvas-node', x: 0, y: 280, props: { nodeType: 'image' } },
    ],
    businessBindings: [
      { id: 'prompt', fromId: 'text', toId: 'image', role: 'prompt', order: 0, enabled: true },
      { id: 'voice-text', fromId: 'text', toId: 'audio', role: 'prompt', order: 0, enabled: true },
      { id: 'video-text', fromId: 'text', toId: 'video', role: 'prompt', order: 0, enabled: true },
      {
        id: 'video-image',
        fromId: 'image',
        toId: 'video',
        role: 'reference',
        order: 1,
        enabled: true,
      },
      {
        id: 'video-audio',
        fromId: 'audio',
        toId: 'video',
        role: 'reference',
        order: 2,
        enabled: true,
      },
      {
        id: 'reuse',
        fromId: 'image',
        toId: 'reference',
        role: 'reference',
        order: 0,
        enabled: true,
      },
    ],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
  const { revision } = await api.request<{ revision: number }>(
    'canvas-save',
    canvas,
    200,
    'PATCH',
    { requestId: randomUUID(), baseRevision: 0, document },
  );
  const text = 'A simple blue square on white paper.';
  const textResult = await api.request<NodeView>(
    'hand-authored-text',
    canvas + '/nodes/text/results',
    201,
    'POST',
    { requestId: randomUUID(), expectedOutputVersion: 0, text },
  );
  return { ...project, canvas, document, revision, text, textResult };
}

export async function runStableImageFlow(
  api: ProbeApi,
  graph: Awaited<ReturnType<typeof createProbeCanvas>>,
  model: Awaited<ReturnType<ProviderService['listImageModels']>>[number],
  record: RecordEvent,
) {
  const { firstCanvasId: canvasId, canvas, revision, text, textResult } = graph;
  const expectedInput = [
    {
      nodeId: 'text',
      resultId: textResult.currentResultId,
      outputVersion: textResult.outputVersion,
    },
  ];
  const command = {
    requestId: randomUUID(),
    nodeId: 'image',
    baseRevision: revision,
    expectedOutputVersion: 0,
    operation: 'image.generate',
    modelRef: model.modelRef,
    parameters: {
      ...(model.requiresAsync ? { async: true } : {}),
      ...(model.allowExplicitN ? { n: 1 } : {}),
    },
  };
  record('execution-intent', {
    canvasId,
    requestId: command.requestId,
    nodeId: command.nodeId,
    operation: command.operation,
  });
  const pending = await api.request<ImageExecutionView>(
    'image-admit',
    canvas + '/executions',
    202,
    'POST',
    command,
    true,
  );
  record('execution-accepted', {
    canvasId,
    requestId: command.requestId,
    executionId: pending.executionId,
  });
  assert.deepEqual(pending.usedInputs, expectedInput, 'CANVAS_LIVE_IMAGE_FROZEN_INPUT');
  assert(pending.displayPrompt === text, 'CANVAS_LIVE_IMAGE_PROMPT');
  const expires = Date.now() + 360_000;
  let completed = pending;
  while (completed.status === 'queued' || completed.status === 'running') {
    assert(Date.now() < expires, 'CANVAS_LIVE_IMAGE_TIMEOUT');
    await delay(2000);
    completed = await api.request<ImageExecutionView>(
      'image-status',
      canvas + '/executions/' + pending.executionId,
      200,
      'GET',
      undefined,
      true,
    );
  }
  record('image-observed', {
    executionId: completed.executionId,
    status: completed.status,
    outputs: completed.outputs.length,
  });
  assert(
    completed.status === 'succeeded' && completed.outputs.length === 1,
    'CANVAS_LIVE_IMAGE_RESULT',
  );
  const replayed = await api.request<ImageExecutionView>(
    'image-idempotent-replay',
    canvas + '/executions',
    202,
    'POST',
    command,
    true,
  );
  assert(replayed.executionId === completed.executionId, 'CANVAS_LIVE_IMAGE_REPLAY_IDENTITY');
  record('image-replayed', { executionId: completed.executionId, sameExecution: true });
  return completed.outputs[0]!;
}

export async function checkImageSelection(
  api: ProbeApi,
  config: AssetConfig,
  graph: ProbeGraph,
  generated: ImageExecutionView['outputs'][number] | undefined,
  record: RecordEvent,
) {
  const { canvas, firstCanvasId: canvasId } = graph;
  const image = canvas + '/nodes/image';
  const initial = await api.request<NodeView>('image-selection-state', image + '/results', 200);
  let source = generated;
  let outputVersion = initial.outputVersion;
  if (!source) {
    const pixels = Buffer.alloc(192 * 128 * 3);
    for (let offset = 0; offset < pixels.length; offset += 3) {
      pixels[offset] = (offset / 3) % 192 < 96 ? 200 : 30;
      pixels[offset + 1] = 70;
      pixels[offset + 2] = 220 - pixels[offset]!;
    }
    const fixture = await sharp(pixels, { raw: { width: 192, height: 128, channels: 3 } })
      .png()
      .toBuffer();
    const assetId = await uploadProbeObject(
      api,
      config,
      'canvas-live-upload.png',
      'image/png',
      fixture,
    );
    const bound = await api.request<NodeView>(
      'bind-uploaded-image',
      image + '/results',
      201,
      'POST',
      {
        requestId: randomUUID(),
        expectedOutputVersion: outputVersion,
        assetId,
      },
    );
    assert(bound.currentResultId, 'CANVAS_LIVE_UPLOADED_RESULT');
    source = { index: 0, assetId, resultId: bound.currentResultId };
    outputVersion = bound.outputVersion;
  }
  const firstDigest = await readCanvasAsset(api, config, canvasId, source.assetId);
  const manualBytes = await sharp({
    create: { width: 160, height: 160, channels: 3, background: '#b8c9db' },
  })
    .png()
    .toBuffer();
  const manualAsset = await uploadProbeObject(
    api,
    config,
    'canvas-live-reference.png',
    'image/png',
    manualBytes,
  );
  const manual = await api.request<NodeView>(
    'image-manual-alternative',
    image + '/results',
    201,
    'POST',
    {
      requestId: randomUUID(),
      expectedOutputVersion: outputVersion,
      assetId: manualAsset,
    },
  );
  const selected = await api.request<NodeView>(
    'select-source-image',
    image + '/current-result',
    200,
    'PUT',
    {
      requestId: randomUUID(),
      expectedOutputVersion: manual.outputVersion,
      resultId: source.resultId,
    },
  );
  assert(
    selected.currentResultId === source.resultId && selected.outputVersion > manual.outputVersion,
    'CANVAS_LIVE_IMAGE_SELECTION',
  );
  await api.request(
    'reuse-image-in-downstream-node',
    canvas + '/nodes/reference/results',
    201,
    'POST',
    {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      assetId: source.assetId,
    },
  );
  const reopened = await api.request<{ nodeStates: NodeView[] }>('canvas-reopen', canvas, 200);
  assert(
    reopened.nodeStates.some(
      (node) => node.nodeId === 'image' && node.currentResultId === source.resultId,
    ),
    'CANVAS_LIVE_REOPEN_SELECTION',
  );
  const secondDigest = await readCanvasAsset(api, config, canvasId, source.assetId);
  assert.deepEqual(secondDigest, firstDigest, 'CANVAS_LIVE_COS_REOPEN_DIGEST');
  record('image-reopen', {
    source: generated ? 'supplier-generated' : 'probe-upload',
    bytes: secondDigest.length,
    sha256: secondDigest.sha256,
    downstreamBound: true,
    sourceAssetId: source.assetId,
  });
  return source;
}

export async function checkMaterialSelection(
  api: ProbeApi,
  graph: ProbeGraph,
  materialId: string | undefined,
  record: RecordEvent,
) {
  assert(materialId, 'CANVAS_LIVE_MATERIAL_UNAVAILABLE');
  await api.request(
    'select-existing-material',
    graph.canvas + '/nodes/material/results',
    201,
    'POST',
    {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      materialId,
    },
  );
  await api.request('material-canvas-reopen', graph.canvas, 200);
  const resolution = await api.request<AssetResolution>(
    'resolve-material-on-reopen',
    '/api/v1/assets/resolve',
    200,
    'POST',
    { canvasId: graph.firstCanvasId, assetIds: [], materialIds: [materialId] },
  );
  assert(
    resolution.materials.some((item) => item.materialId === materialId && item.available),
    'CANVAS_LIVE_MATERIAL_REOPEN',
  );
  record('material-reopened', { bound: true });
}

async function readCanvasAsset(
  api: ProbeApi,
  config: AssetConfig,
  canvasId: string,
  assetId: string,
) {
  const resolution = await api.request<AssetResolution>(
    'resolve-private-object',
    '/api/v1/assets/resolve',
    200,
    'POST',
    { canvasId, assetIds: [assetId] },
  );
  const view = resolution.assets.find((item) => item.assetId === assetId);
  assert(view?.available && view.originalUrl, 'CANVAS_LIVE_ASSET_RESOLVE');
  return readProbeDigest(view.originalUrl, config);
}

async function textWindow(media: Pool, ownerId: string, dshHome: string) {
  assert(
    dshHome === process.env.DSH_HOME && realpathSync(dshHome) === dshHome,
    'CANVAS_LIVE_DSH_HOME',
  );
  const hash = createHash('sha256');
  let sessionFiles = 0;
  for (const root of ['sessions', 'sessions-zstd']) {
    const directory = join(dshHome, root);
    let files;
    try {
      files = await readdir(directory, { withFileTypes: true, recursive: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    assert(
      files.every((file) => !file.isSymbolicLink()),
      'CANVAS_LIVE_DSH_UNEXPECTED_LINK',
    );
    const names = files
      .filter((file) => file.isFile())
      .map((file) => join(file.parentPath, file.name))
      .sort();
    sessionFiles += names.length;
    for (const name of names)
      hash
        .update(name.slice(dshHome.length))
        .update('\0')
        .update(await readFile(name))
        .update('\0');
  }
  const { rows } = await media.query<{ image_jobs: number; u1_history: number }>(
    `SELECT
       (SELECT count(*)::int FROM mio_image_jobs WHERE owner_id=$1) AS image_jobs,
       (SELECT count(*)::int FROM mio_asset_history WHERE owner_id=$1) AS u1_history`,
    [ownerId],
  );
  return {
    sessionFiles,
    sessionSha256: hash.digest('hex'),
    imageJobs: rows[0]!.image_jobs,
    u1History: rows[0]!.u1_history,
  };
}

export async function observeTextWindow<T>(
  media: Pool,
  ownerId: string,
  dshHome: string,
  record: RecordEvent,
  execute: () => Promise<T>,
) {
  const before = await textWindow(media, ownerId, dshHome);
  record('text-window-before', before);
  try {
    return await execute();
  } catch (error) {
    record('text-window-execution', { observed: 'failed' });
    throw error;
  } finally {
    const after = await textWindow(media, ownerId, dshHome);
    record('text-window-after', {
      ...after,
      imageJobsDelta: after.imageJobs - before.imageJobs,
      u1HistoryDelta: after.u1History - before.u1History,
      sameSessionDigest: after.sessionSha256 === before.sessionSha256,
    });
    assert.deepEqual(after, before, 'CANVAS_LIVE_TEXT_SIDE_EFFECT');
  }
}

interface TextExecutionView {
  executionId: string;
  status: string;
  outputs: { index: number; resultId: string; text: string }[];
}

export async function runTextExecution(
  api: ProbeApi,
  canvas: string,
  revision: number,
  outputVersion: number,
  modelRef: string,
  record: RecordEvent,
) {
  const command = {
    requestId: randomUUID(),
    nodeId: 'text',
    baseRevision: revision,
    expectedOutputVersion: outputVersion,
    operation: 'text.generate',
    modelRef,
    parameters: { prompt: 'Return one short sentence describing a blue square on white paper.' },
  };
  record('execution-intent', {
    requestId: command.requestId,
    nodeId: command.nodeId,
    operation: command.operation,
  });
  const pending = await api.request<TextExecutionView>(
    'text-admit',
    canvas + '/executions',
    202,
    'POST',
    command,
    true,
  );
  record('execution-accepted', {
    canvasId: canvas.slice('/api/v1/canvases/'.length),
    requestId: command.requestId,
    executionId: pending.executionId,
  });
  const deadline = Date.now() + 120_000;
  let observed = pending;
  while (observed.status === 'queued' || observed.status === 'running') {
    assert(Date.now() < deadline, 'CANVAS_LIVE_TEXT_TIMEOUT');
    await delay(1000);
    observed = await api.request<TextExecutionView>(
      'text-status',
      canvas + '/executions/' + pending.executionId,
      200,
      'GET',
      undefined,
      true,
    );
  }
  const output = observed.outputs[0];
  record('text-observed', {
    executionId: observed.executionId,
    status: observed.status,
    outputs: observed.outputs.length,
  });
  assert(
    observed.status === 'succeeded' &&
      observed.outputs.length === 1 &&
      typeof output?.text === 'string' &&
      output.text.trim().length > 0,
    'CANVAS_LIVE_TEXT_RESULT',
  );
  const replay = await api.request<TextExecutionView>(
    'text-idempotent-replay',
    canvas + '/executions',
    202,
    'POST',
    command,
    true,
  );
  assert(replay.executionId === observed.executionId, 'CANVAS_LIVE_TEXT_REPLAY_IDENTITY');
  return output;
}

type ProbeGraph = Awaited<ReturnType<typeof createProbeCanvas>>;

async function canvasExecution(
  api: ProbeApi,
  canvas: string,
  nodeId: string,
  operation: string,
  command: Record<string, unknown>,
  record: RecordEvent,
  intervalMs = 1500,
) {
  const current = await api.request<{ revision: number; nodeStates: NodeView[] }>(
    'execution-current-state',
    canvas,
    200,
  );
  const node = current.nodeStates.find((item) => item.nodeId === nodeId);
  assert(node, 'CANVAS_LIVE_NODE_MISSING');
  const body = {
    requestId: randomUUID(),
    nodeId,
    baseRevision: current.revision,
    expectedOutputVersion: node.outputVersion,
    operation,
    ...command,
  };
  record('execution-intent', {
    canvasId: canvas.slice('/api/v1/canvases/'.length),
    requestId: body.requestId,
    nodeId,
    operation,
  });
  const pending = await api.request<ImageExecutionView>(
    operation + '-admit',
    canvas + '/executions',
    202,
    'POST',
    body,
    true,
  );
  record('execution-accepted', {
    canvasId: canvas.slice('/api/v1/canvases/'.length),
    requestId: body.requestId,
    executionId: pending.executionId,
  });
  const limit = Date.now() + 480_000;
  let result = pending;
  while (result.status === 'queued' || result.status === 'running') {
    assert(Date.now() < limit, 'CANVAS_LIVE_EXECUTION_TIMEOUT');
    await delay(intervalMs);
    result = await api.request<ImageExecutionView>(
      operation + '-status',
      canvas + '/executions/' + result.executionId,
      200,
      'GET',
      undefined,
      true,
    );
  }
  record('execution-observed', {
    operation,
    status: result.status,
    executionId: result.executionId,
    outputs: result.outputs.length,
  });
  assert(
    result.status === 'succeeded' && result.outputs.length === 1,
    'CANVAS_LIVE_EXECUTION_RESULT',
  );
  const replay = await api.request<ImageExecutionView>(
    operation + '-replay',
    canvas + '/executions',
    202,
    'POST',
    body,
    true,
  );
  assert(replay.executionId === result.executionId, 'CANVAS_LIVE_EXECUTION_REPLAY_IDENTITY');
  return result;
}

export async function runAudio(
  api: ProbeApi,
  graph: ProbeGraph,
  inputs: ProbeInputs,
  record: RecordEvent,
) {
  const result = await canvasExecution(
    api,
    graph.canvas,
    'audio',
    'audio.generate',
    {
      modelRef: inputs.speech.modelRef,
      parameters: { voiceRef: inputs.voice.voiceRef, parameters: { format: 'mp3' } },
    },
    record,
  );
  assert(
    result.usedInputs.length === 1 && result.usedInputs[0]?.nodeId === 'text',
    'CANVAS_LIVE_AUDIO_TEXT_BINDING',
  );
  const assetId = result.outputs[0]!.assetId;
  const transcript = await api.request<{
    assets: { assetId: string; available: boolean; transcript: string | null }[];
  }>('audio-resolve-transcript', '/api/v1/assets/resolve', 200, 'POST', {
    canvasId: graph.firstCanvasId,
    assetIds: [assetId],
  });
  assert(
    transcript.assets.some(
      (item) => item.assetId === assetId && item.available && item.transcript === graph.text,
    ),
    'CANVAS_LIVE_AUDIO_TRANSCRIPT',
  );
  record('audio', { transcript: true, assetId });
  return assetId;
}

export async function runVideo(
  api: ProbeApi,
  graph: ProbeGraph,
  inputs: ProbeInputs,
  hasImage: boolean,
  hasAudio: boolean,
  record: RecordEvent,
) {
  if (!inputs.videoModelRef) {
    record('video-configuration', { available: false, reason: 'no-current-private-route' });
    throw new Error('CANVAS_LIVE_VIDEO_ROUTE_UNAVAILABLE');
  }
  const capabilities = await api.request<{
    available: boolean;
    capabilitiesVersion: string;
    unavailableReason: string | null;
  }>('video-capabilities', '/api/v1/compute/video-capabilities/' + inputs.videoModelRef, 200);
  if (!capabilities.available) {
    record('video-configuration', { available: false, reason: capabilities.unavailableReason });
    throw new Error('CANVAS_LIVE_VIDEO_ROUTE_UNAVAILABLE');
  }
  const full = hasImage && hasAudio;
  if (!full) {
    const state = await api.request<{ revision: number }>('video-save-state', graph.canvas, 200);
    const document = {
      ...graph.document,
      businessBindings: graph.document.businessBindings.map((binding) =>
        binding.id === 'video-image' || binding.id === 'video-audio'
          ? { ...binding, enabled: false }
          : binding,
      ),
    };
    await api.request('video-save-text-only', graph.canvas, 200, 'PATCH', {
      requestId: randomUUID(),
      baseRevision: state.revision,
      document,
    });
  }
  const result = await canvasExecution(
    api,
    graph.canvas,
    'video',
    'video.generate',
    {
      modelRef: inputs.videoModelRef,
      expectedCapabilitiesVersion: capabilities.capabilitiesVersion,
      parameters: {
        mode: full ? 'full' : 'text_to_video',
        resolution: '480p',
        durationSeconds: 4,
        generateAudio: false,
      },
    },
    record,
    2500,
  );
  assert.deepEqual(
    result.usedInputs.map(({ nodeId }) => nodeId),
    full ? ['text', 'image', 'audio'] : ['text'],
    'CANVAS_LIVE_VIDEO_FROZEN_ORDER',
  );
  record('video', {
    mode: full ? 'full' : 'text_to_video',
    frozenInputs: result.usedInputs.length,
  });
  return result.outputs[0]!.assetId;
}

export async function seedVideo(
  api: ProbeApi,
  config: AssetConfig,
  graph: ProbeGraph,
  directory: string,
) {
  const path = join(directory, 'video.mp4');
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=320x240:r=12',
      '-t',
      '7',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      path,
    ],
    { timeout: 30_000, stdio: 'ignore' },
  );
  const assetId = await uploadProbeObject(
    api,
    config,
    'canvas-live-video.mp4',
    'video/mp4',
    await readFile(path),
  );
  const current = await api.request<NodeView>(
    'video-source-state',
    graph.canvas + '/nodes/video/results',
    200,
  );
  await api.request('video-source-binding', graph.canvas + '/nodes/video/results', 201, 'POST', {
    requestId: randomUUID(),
    expectedOutputVersion: current.outputVersion,
    assetId,
  });
  return assetId;
}

export async function runVideoEdits(
  api: ProbeApi,
  config: AssetConfig,
  graph: ProbeGraph,
  record: RecordEvent,
) {
  const sourceUrl = graph.canvas + '/nodes/video/results';
  const source = await api.request<NodeView>('video-edit-source', sourceUrl, 200);
  const frame = await canvasExecution(
    api,
    graph.canvas,
    'video',
    'video.extract_frame',
    { parameters: { timestampSeconds: 1, targetNodeId: 'frame' } },
    record,
  );
  const trim = await canvasExecution(
    api,
    graph.canvas,
    'video',
    'video.trim',
    { parameters: { startSeconds: 0, endSeconds: 2, targetNodeId: 'trim' } },
    record,
  );
  const still = await api.request<NodeView>('video-edit-source-reopen', sourceUrl, 200);
  assert(
    source.currentResultId === still.currentResultId &&
      source.outputVersion === still.outputVersion,
    'CANVAS_LIVE_EDIT_SOURCE_MUTATED',
  );
  for (const [id, output] of [
    ['frame', frame.outputs[0]!],
    ['trim', trim.outputs[0]!],
  ] as const) {
    const target = await api.request<NodeView>(
      'video-edit-target-' + id,
      graph.canvas + '/nodes/' + id + '/results',
      200,
    );
    assert(target.currentResultId === output.resultId, 'CANVAS_LIVE_EDIT_TARGET_ATOMICITY');
    const digest = await readCanvasAsset(api, config, graph.firstCanvasId, output.assetId);
    record('video-edit-asset', { target: id, bytes: digest.length, sha256: digest.sha256 });
  }
  return { frame: frame.outputs[0]!.assetId, trim: trim.outputs[0]!.assetId };
}

export async function checkHls(
  api: ProbeApi,
  config: AssetConfig,
  graph: ProbeGraph,
  assetId: string,
  record: RecordEvent,
) {
  const limit = Date.now() + 120_000;
  let hls: string | undefined;
  while (!hls) {
    const resolved = await api.request<{ assets: { assetId: string; hlsUrl?: string }[] }>(
      'canvas-hls-resolve',
      '/api/v1/assets/resolve',
      200,
      'POST',
      { canvasId: graph.firstCanvasId, assetIds: [assetId] },
    );
    hls = resolved.assets.find((asset) => asset.assetId === assetId)?.hlsUrl;
    if (!hls) {
      assert(Date.now() < limit, 'CANVAS_LIVE_HLS_TIMEOUT');
      await delay(2000);
    }
  }
  const firstUri = (playlist: string) =>
    playlist.split(/\r?\n/).find((line) => line && !line.startsWith('#'));
  const child = firstUri(await api.playlist(hls));
  assert(child, 'CANVAS_LIVE_HLS_CHILD');
  const segment = firstUri(await api.playlist(child));
  assert(segment, 'CANVAS_LIVE_HLS_SEGMENT');
  const digest = await readProbeDigest(segment, config);
  record('hls', { fetchedPrivateSegment: true, bytes: digest.length, sha256: digest.sha256 });
}

export async function runImageTransform(
  api: ProbeApi,
  config: AssetConfig,
  graph: ProbeGraph,
  source: ImageExecutionView['outputs'][number],
  record: RecordEvent,
) {
  const resolution = await api.request<AssetResolution>(
    'resolve-transform-source',
    '/api/v1/assets/resolve',
    200,
    'POST',
    { canvasId: graph.firstCanvasId, assetIds: [source.assetId] },
  );
  const url = resolution.assets.find(
    (asset) => asset.assetId === source.assetId && asset.available,
  )?.originalUrl;
  assert(url, 'CANVAS_LIVE_TRANSFORM_SOURCE');
  const response = await fetch(privateCosUrl(url, config), {
    redirect: 'error',
    signal: AbortSignal.timeout(45_000),
  });
  assert(response.ok && response.body, 'CANVAS_LIVE_TRANSFORM_SOURCE');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      assert(length <= 32 * 1024 * 1024, 'CANVAS_LIVE_COS_SIZE');
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = await sharp(Buffer.concat(chunks))
    .resize(160, 160, { fit: 'cover' })
    .flop()
    .png()
    .toBuffer();
  const assetId = await uploadProbeObject(api, config, 'canvas-live-edit.png', 'image/png', bytes);
  const transformed = await canvasExecution(
    api,
    graph.canvas,
    'image',
    'image.transform',
    { parameters: { sourceAssetId: source.assetId, assetId } },
    record,
  );
  assert(
    transformed.outputs[0]?.assetId === assetId && transformed.displayPrompt === null,
    'CANVAS_LIVE_TRANSFORM_RESULT',
  );
  const visible = await api.request<NodeView>(
    'transformed-selection',
    graph.canvas + '/nodes/image/results',
    200,
  );
  assert(
    visible.currentResultId === transformed.outputs[0]?.resultId,
    'CANVAS_LIVE_TRANSFORM_RESULT',
  );
  const digest = await readCanvasAsset(api, config, graph.firstCanvasId, assetId);
  assert(
    digest.sha256 === createHash('sha256').update(bytes).digest('hex'),
    'CANVAS_LIVE_TRANSFORM_DIGEST',
  );
  await api.request(
    'restore-source-image',
    graph.canvas + '/nodes/image/current-result',
    200,
    'PUT',
    {
      requestId: randomUUID(),
      expectedOutputVersion: visible.outputVersion,
      resultId: source.resultId,
    },
  );
  record('image-transform', {
    bytes: digest.length,
    sha256: digest.sha256,
    displayPromptNull: true,
    outputAssetId: assetId,
  });
  return assetId;
}
