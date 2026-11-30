import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { crc32 } from 'node:zlib';
import { digest, downloadAsset, waitForState } from './drama-live-http.ts';
import type { Evidence } from './drama-live-http.ts';
import { optionalStep } from './drama-live-workflow.ts';
import type { WorkflowContext, WorkflowOutput } from './drama-live-workflow.ts';

const MEDIA_WAIT = 180_000;
const CLIP_SECONDS = 2;

type Draft = {
  id: string;
  revision: number;
  timeline: Array<{ kind: string; assetId?: string }>;
  libraryAssetIds: string[];
};
type Render = {
  id: string;
  version: number;
  assetId: string | null;
  state: string;
  errorCode: string | null;
};
type Export = {
  id: string;
  assetId: string | null;
  filename: string;
  source: string;
  state: string;
  errorCode: string | null;
};
type MediaProbe = {
  streams: { codec_type: string; codec_name: string; width?: number; height?: number }[];
  format: { duration: string };
};

export async function makeFixture(directory: string, record: Evidence) {
  const path = join(directory, 'source-wide-with-audio.mp4');
  execFileSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-n',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=24',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=880:sample_rate=48000',
      '-t',
      '4',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-movflags',
      '+faststart',
      path,
    ],
    { timeout: 20_000, stdio: 'ignore' },
  );
  const bytes = await readFile(path);
  const media = inspectMedia(path);
  assert(
    media.video?.width === 640 && media.video.height === 360 && media.audio?.codec_name === 'aac',
    'DRAMA_PROBE_FIXTURE_MEDIA_INVALID',
  );
  record('local-fixture', {
    source: 'ffmpeg-testsrc2-sine',
    sha256: digest(bytes),
    ...media,
  });
  return bytes;
}

function inspectMedia(filename: string) {
  const bytes = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,codec_name,width,height:format=duration',
      '-of',
      'json',
      filename,
    ],
    { timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const result = JSON.parse(bytes.toString('utf8')) as MediaProbe;
  return {
    video: result.streams.find(({ codec_type }) => codec_type === 'video'),
    audio: result.streams.find(({ codec_type }) => codec_type === 'audio'),
    durationSeconds: Number(result.format.duration),
  };
}

function meanVolume(filename: string) {
  const result = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostats',
      '-i',
      filename,
      '-map',
      '0:a:0',
      '-af',
      'volumedetect',
      '-f',
      'null',
      '-',
    ],
    { timeout: 20_000, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' },
  );
  const match = result.stderr?.match(/mean_volume: (-?\d+(?:\.\d+)?) dB/);
  assert(result.status === 0 && match, 'DRAMA_PROBE_RENDER_AUDIO_LEVEL_UNAVAILABLE');
  return Number(match[1]);
}

function zipEntries(bytes: Buffer) {
  const end = bytes.length - 22;
  assert(end >= 0 && bytes.readUInt32LE(end) === 0x06054b50, 'DRAMA_PROBE_ZIP_END');
  const count = bytes.readUInt16LE(end + 10);
  const centralOffset = bytes.readUInt32LE(end + 16);
  const entries = new Map<string, Buffer>();
  let cursor = centralOffset;
  for (let index = 0; index < count; index += 1) {
    assert(
      cursor + 46 <= end && bytes.readUInt32LE(cursor) === 0x02014b50,
      'DRAMA_PROBE_ZIP_INDEX',
    );
    assert(bytes.readUInt16LE(cursor + 10) === 0, 'DRAMA_PROBE_ZIP_UNSUPPORTED_METHOD');
    const size = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const entry = bytes.readUInt32LE(cursor + 42);
    const filename = bytes.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    assert(
      filename.split('/').every((part) => Boolean(part) && part !== '..' && part !== '.') &&
        !filename.includes('\\') &&
        !entries.has(filename),
      'DRAMA_PROBE_ZIP_UNSAFE_FILENAME',
    );
    assert(
      entry + 30 <= centralOffset && bytes.readUInt32LE(entry) === 0x04034b50,
      'DRAMA_PROBE_ZIP_ENTRY',
    );
    const start = entry + 30 + bytes.readUInt16LE(entry + 26) + bytes.readUInt16LE(entry + 28);
    assert(start + size <= centralOffset, 'DRAMA_PROBE_ZIP_SIZE');
    const contents = bytes.subarray(start, start + size);
    assert(crc32(contents) === bytes.readUInt32LE(cursor + 16), 'DRAMA_PROBE_ZIP_CHECKSUM');
    entries.set(filename, contents);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  assert(cursor === end, 'DRAMA_PROBE_ZIP_DIRECTORY_SIZE');
  return entries;
}

type DraftMaterial = { id: string; path?: string; type?: string };
type DraftTrack = {
  type: string;
  segments: { material_id: string; volume?: number; extra_material_refs?: string[] }[];
};

function inspectArchive(
  filename: string,
  bytes: Buffer,
  assetId: string,
  sourceBytes: Buffer,
  source: string,
) {
  const entries = zipEntries(bytes);
  const root = basename(filename, '.zip');
  const content = entries.get(`${root}/draft_content.json`);
  const meta = entries.get(`${root}/draft_meta_info.json`);
  assert(content && meta, 'DRAMA_PROBE_ZIP_DRAFT_METADATA');
  const draft = JSON.parse(content.toString('utf8')) as {
    id: string;
    canvas_config: { width: number; height: number; ratio: string };
    materials: Record<string, DraftMaterial[]>;
    tracks: DraftTrack[];
  };
  const metadata = JSON.parse(meta.toString('utf8')) as { draft_id: string; draft_name: string };
  assert(
    metadata.draft_id === draft.id && metadata.draft_name === root,
    'DRAMA_PROBE_ZIP_DRAFT_ID',
  );
  const materials = Object.values(draft.materials).flat();
  const materialIds = new Set(materials.map(({ id }) => id));
  const resources = (draft.materials.videos ?? []).concat(draft.materials.audios ?? []);
  for (const { path } of resources) {
    if (path) assert(entries.has(`${root}/${path}`), 'DRAMA_PROBE_ZIP_MISSING_RESOURCE');
  }
  for (const track of draft.tracks) {
    for (const item of track.segments) {
      assert(materialIds.has(item.material_id), 'DRAMA_PROBE_ZIP_MATERIAL_REFERENCE');
      assert(
        (item.extra_material_refs ?? []).every((id) => materialIds.has(id)),
        'DRAMA_PROBE_ZIP_EXTRA_MATERIAL_REFERENCE',
      );
    }
  }
  const video = resources.find(({ path }) => path === `Resources/${assetId}.mp4`);
  assert(video?.path, 'DRAMA_PROBE_ZIP_SOURCE_VIDEO');
  const copied = entries.get(`${root}/${video.path}`);
  assert(copied?.equals(sourceBytes), 'DRAMA_PROBE_ZIP_SOURCE_BYTES');
  const tracks = draft.tracks.map(({ type }) => type);
  assert(tracks.includes('video'), 'DRAMA_PROBE_ZIP_VIDEO_TRACK');
  if (source === 'composition') {
    assert(
      draft.canvas_config.ratio === '9:16' &&
        tracks.includes('audio') &&
        tracks.includes('text') &&
        draft.tracks.find(({ type }) => type === 'video')?.segments[0]?.volume === 0 &&
        resources.some(({ type, path }) => type === 'video_original_sound' && path === video.path),
      'DRAMA_PROBE_ZIP_COMPOSITION_TRACKS',
    );
  }
  return {
    sha256: digest(bytes),
    size: bytes.length,
    entries: entries.size,
    contentSha256: digest(content),
    metaSha256: digest(meta),
    sourceVideoSha256: digest(sourceBytes),
    tracks,
    canvas: draft.canvas_config,
  };
}

async function exportDraft(
  context: WorkflowContext,
  input: WorkflowOutput,
  sourceBytes: Buffer,
  draft?: Draft,
) {
  const { api, directory, record } = context;
  const source = draft ? 'composition' : 'storyboard';
  const section = `/drama-episodes/${input.episodeId}/jianying-exports`;
  const requestId = randomUUID();
  const admitted = await api<Export>(
    `export-${source}`,
    section,
    {
      requestId,
      ...(draft ? { compositionId: draft.id, baseRevision: draft.revision } : {}),
    },
    'POST',
    202,
  );
  const result = await waitForState(
    () => api<Export>(`export-${source}`, `${section}/${admitted.id}`),
    MEDIA_WAIT,
  );
  assert(
    result.state === 'succeeded' && result.assetId,
    result.errorCode ?? 'DRAMA_PROBE_EXPORT_FAILED',
  );
  assert(result.source === source, 'DRAMA_PROBE_EXPORT_SOURCE');
  const bytes = await downloadAsset(
    api,
    input.projectId,
    result.assetId,
    record,
    `export-${source}`,
  );
  const path = join(directory, `jianying-${source}.zip`);
  await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
  const verified = inspectArchive(result.filename, bytes, input.sourceAssetId, sourceBytes, source);
  record('jianying-export', {
    source,
    requestId,
    exportId: result.id,
    assetId: result.assetId,
    path,
    ...verified,
  });
}

async function waveform(context: WorkflowContext, input: WorkflowOutput) {
  const { api, record } = context;
  const requestId = randomUUID();
  const path = `/drama-projects/${input.projectId}/media-waveforms`;
  const body = { requestId, assetId: input.sourceAssetId };
  type Wave = {
    state: string;
    jobId: string;
    durationSeconds: number;
    peaks: number[];
    errorCode: string | null;
  };
  const admitted = await api<Wave>('waveform-admit', path, body, 'POST', [200, 202]);
  const result =
    admitted.state === 'succeeded'
      ? admitted
      : await waitForState(
          () => api<Wave>('waveform-read', path, body, 'POST', [200, 202]),
          MEDIA_WAIT,
        );
  assert(
    result.state === 'succeeded' &&
      result.durationSeconds > 0 &&
      result.peaks.length > 0 &&
      result.peaks.some((peak) => peak > 0),
    result.errorCode ?? 'DRAMA_PROBE_WAVEFORM_MISSING',
  );
  record('waveform', {
    requestId,
    jobId: result.jobId,
    sourceAssetId: input.sourceAssetId,
    durationSeconds: result.durationSeconds,
    peaks: result.peaks,
  });
}

async function prepareDraft(context: WorkflowContext, input: WorkflowOutput) {
  const { api, record } = context;
  const project = `/drama-projects/${input.projectId}`;
  const path = `/drama-episodes/${input.episodeId}`;
  const { items } = await api<{ items: { id: string; revision: number }[] }>(
    'edit-read-episode',
    `${project}/episodes`,
  );
  const episode = items.find(({ id }) => input.episodeId === id);
  assert(episode, 'DRAMA_PROBE_EPISODE_MISSING');
  const editing = await api<{ status: string }>('start-edit', `${path}/start-edit`, {
    requestId: randomUUID(),
    baseRevision: episode.revision,
  });
  assert(editing.status === 'editing', 'DRAMA_PROBE_START_EDIT_STATE');
  const created = await api<Draft>(
    'create-composition',
    `${path}/compositions`,
    { requestId: randomUUID(), name: '竖屏验证', aspectRatio: '9:16', resolution: '720p' },
    'POST',
    201,
  );
  const clip = {
    track: 0,
    assetId: input.sourceAssetId,
    startSeconds: 0,
    sourceStartSeconds: 0,
    durationSeconds: CLIP_SECONDS,
  };
  const libraryAssetIds = [input.alternateAssetId, input.audioAssetId].filter(
    (value): value is string => Boolean(value),
  );
  const timeline = [
    {
      ...clip,
      kind: 'video',
      hasAudio: false,
      visualTransform: { x: 0, y: 0, scale: 1, rotation: 0, fit: 'contain' },
    },
    { ...clip, kind: 'audio', volume: 1, muted: false },
    {
      kind: 'subtitle',
      track: 0,
      startSeconds: 0,
      durationSeconds: CLIP_SECONDS,
      text: 'Bridge at dusk',
    },
  ];
  const composition = `/drama-compositions/${created.id}`;
  const saved = await api<Draft>(
    'save-composition',
    composition,
    {
      requestId: randomUUID(),
      baseRevision: created.revision,
      timeline,
      libraryAssetIds,
    },
    'PATCH',
  );
  const reopened = await api<Draft>('reopen-composition', composition);
  assert.deepEqual(reopened.timeline, saved.timeline);
  assert.deepEqual(reopened.libraryAssetIds, libraryAssetIds);
  for (const assetId of libraryAssetIds)
    await downloadAsset(api, input.projectId, assetId, record, 'reopen-material-library');
  record('composition-reopened', {
    compositionId: reopened.id,
    revision: reopened.revision,
    timeline: reopened.timeline,
    libraryAssetIds,
  });
  return reopened;
}

async function render(context: WorkflowContext, input: WorkflowOutput, draft: Draft) {
  const { api, directory, record } = context;
  const requestId = randomUUID();
  const path = `/drama-compositions/${draft.id}/renders`;
  const admitted = await api<Render>(
    'render-admit',
    path,
    { requestId, baseRevision: draft.revision },
    'POST',
    202,
  );
  const result = await waitForState(
    () => api<Render>('render-read', `${path}/${admitted.id}`),
    MEDIA_WAIT,
  );
  assert(
    result.state === 'succeeded' && result.assetId,
    result.errorCode ?? 'DRAMA_PROBE_RENDER_FAILED',
  );
  const bytes = await downloadAsset(api, input.projectId, result.assetId, record, 'render-read');
  const filename = join(directory, `render-${result.version}.mp4`);
  await writeFile(filename, bytes, { mode: 0o600, flag: 'wx' });
  const media = inspectMedia(filename);
  assert(
    media.video?.width === 720 &&
      media.video.height === 1280 &&
      media.audio?.codec_name === 'aac' &&
      Math.abs(media.durationSeconds - CLIP_SECONDS) < 0.15,
    'DRAMA_PROBE_RENDER_MEDIA_MISMATCH',
  );
  const audioMeanDb = meanVolume(filename);
  record('render-output', {
    renderId: result.id,
    assetId: result.assetId,
    requestId,
    version: result.version,
    sourceAssetId: input.sourceAssetId,
    audioMeanDb,
    ...media,
  });
  return { ...result, audioMeanDb };
}

async function renderVersions(context: WorkflowContext, input: WorkflowOutput, draft: Draft) {
  const { api, record } = context;
  const first = await optionalStep(record, 'render-first', () => render(context, input, draft));
  const secondDraft = await api<Draft>(
    'change-detached-track-volume',
    `/drama-compositions/${draft.id}`,
    {
      requestId: randomUUID(),
      baseRevision: draft.revision,
      timeline: draft.timeline.map((clip) =>
        clip.kind === 'audio' ? { ...clip, volume: 0.5 } : clip,
      ),
    },
    'PATCH',
  );
  const second = await optionalStep(record, 'render-second', () =>
    render(context, input, secondDraft),
  );
  assert(
    first?.assetId && second?.assetId && first.assetId !== second.assetId,
    'DRAMA_PROBE_RENDER_VERSIONS',
  );
  const { media } = await api<{ media: { films: { assetId: string }[] } }>(
    'render-overview',
    `/drama-projects/${input.projectId}/overview`,
  );
  const expectedIds = [second.assetId, first.assetId];
  assert.deepEqual(
    media.films.slice(0, 2).map(({ assetId }) => assetId),
    expectedIds,
  );
  const { items } = await api<{
    items: { historyId: string; assetId: string; displayPrompt: string | null }[];
  }>('render-history', '/asset-history?mediaType=video&limit=30');
  const history = items.filter(({ assetId }) => expectedIds.includes(assetId));
  assert.deepEqual(
    history.map(({ assetId }) => assetId),
    expectedIds,
  );
  assert(
    history.every(({ displayPrompt }) => displayPrompt === null),
    'DRAMA_PROBE_RENDER_HISTORY_PROMPT',
  );
  const difference = first.audioMeanDb - second.audioMeanDb;
  assert(difference > 4 && difference < 8, 'DRAMA_PROBE_DETACHED_VOLUME_MISMATCH');
  record('render-versions', {
    versions: [second.version, first.version],
    assetIds: expectedIds,
    historyIds: history.map(({ historyId }) => historyId),
    detachedLevelDifferenceDb: difference,
  });
}

export async function verifyEditing(context: WorkflowContext, input: WorkflowOutput) {
  const { api, directory, record } = context;
  const bytes = await downloadAsset(
    api,
    input.projectId,
    input.sourceAssetId,
    record,
    'edit-source',
  );
  const path = join(directory, 'edit-source.mp4');
  await writeFile(path, bytes, { mode: 0o600, flag: 'wx' });
  record('edit-source', {
    source: input.source,
    assetId: input.sourceAssetId,
    ...inspectMedia(path),
  });
  await optionalStep(record, 'jianying-storyboard', () => exportDraft(context, input, bytes));
  const draft = await prepareDraft(context, input);
  await optionalStep(record, 'waveform', () => waveform(context, input));
  await optionalStep(record, 'render-versions', () => renderVersions(context, input, draft));
  const current = await api<Draft>('composition-for-export', `/drama-compositions/${draft.id}`);
  await optionalStep(record, 'jianying-composition', () =>
    exportDraft(context, input, bytes, current),
  );
}
