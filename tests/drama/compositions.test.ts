import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MEDIA_PROFILE, MEDIA_VERSION, mediaObjectPrefix } from '@mio/compute-contracts';
import type { MediaCommand, MediaManifest, MediaProbe } from '@mio/compute-contracts';
import sharp from 'sharp';
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import type { CompositionFields } from '../../src/drama/composition-contracts.ts';
import type { EpisodeRow, ProjectRow, WorkspaceRow } from '../../src/drama/contracts.ts';
import type { TaskRow } from '../../src/drama/script-contracts.ts';
import { protocolResponse } from '../onelink/fixture.ts';
import { writeVideoProbeFixture } from '../support/video-probe-fixtures.ts';
import { openZip } from '../../src/drama/imports/zip.ts';
import type { ShotCandidateRow, ShotRow } from '../../src/drama/storyboard-contracts.ts';
import { transaction } from '../../src/generations/transaction.ts';
import { syncShotAudio } from '../../src/drama/shot-media.ts';
import { dramaFixture } from './fixture.ts';
import { prepareStoryboardMilestone } from './storyboard-milestone.ts';
import {
  emptyCharacterAudit,
  episodeOutlines,
  queueEpisodeBodies,
  scriptBlueprint,
} from './script-plan-fixture.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
let image: Buffer;
beforeAll(async () => {
  f = await dramaFixture({ imports: true, images: true, media: true, exports: true });
  image = await sharp({
    create: { width: 360, height: 640, channels: 3, background: '#333355' },
  })
    .png()
    .toBuffer();
}, 45000);
afterAll(async () => f?.close());

const request = () => ({ requestId: randomUUID() });
const projectPath = (id: string) => '/drama-projects/' + id;
const episodePath = (id: string) => '/drama-episodes/' + id;
const compositionPath = (id: string) => '/drama-compositions/' + id;
const exportPath = (episodeId: string) => episodePath(episodeId) + '/jianying-exports';
const api = (path: string, body?: unknown, method?: string, cookie = f.owner.cookie) =>
  f.api('/api/v1' + path, body, cookie, method);

type Composition = CompositionFields & { id: string; revision: number; episodeId: string };
type Export = {
  id: string;
  state: string;
  source: string;
  format: 'directory' | 'jypack';
  assetId: string | null;
  filename: string | null;
  errorCode: string | null;
};
type Content = {
  version: number;
  new_version: string;
  canvas_config: { width: number; height: number };
  materials: { videos: { duration: number; width: number; height: number; has_audio: boolean }[] };
  tracks: {
    type: string;
    segments: {
      source_timerange: { start: number; duration: number };
      clip: { scale: { x: number; y: number } };
    }[];
  }[];
};

async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json() as Promise<T>;
}

async function scene(aspectRatio = '16:9') {
  const project = await json<ProjectRow>(
    await api('/drama-projects', {
      ...request(),
      name: '工作区',
      aspectRatio,
      creationMode: 'dialogue',
      visualStyle: '水墨',
    }),
    201,
  );
  const episode = await json<EpisodeRow>(
    await api(projectPath(project.id) + '/episodes', {
      ...request(),
      episodeNumber: 1,
      title: '第 1 集',
    }),
    201,
  );
  return { project, episode };
}

async function shot(episodeId: string, durationSeconds = 4) {
  return json<ShotRow & { setRevision: number }>(
    await api(episodePath(episodeId) + '/shots', {
      ...request(),
      shotNumber: 1,
      description: '镜头',
      framing: '中景',
      cameraMotion: '固定机位',
      angle: '平视拍摄',
      composition: '中心构图',
      durationSeconds,
    }),
    201,
  );
}

async function currentEpisode(projectId: string, episodeId: string) {
  const { items } = await json<{ items: EpisodeRow[] }>(
    await api(projectPath(projectId) + '/episodes'),
  );
  return items.find(({ id }) => id === episodeId)!;
}

async function start(projectId: string, episodeId: string) {
  const episode = await currentEpisode(projectId, episodeId);
  return json<EpisodeRow>(
    await api(episodePath(episodeId) + '/start-edit', {
      ...request(),
      baseRevision: episode.revision,
    }),
  );
}

async function composition(episodeId: string, aspectRatio = '9:16') {
  return json<Composition>(
    await api(episodePath(episodeId) + '/compositions', {
      ...request(),
      name: '剪辑工程',
      aspectRatio,
      resolution: '720p',
    }),
    201,
  );
}

async function save(draft: Composition, fields: Partial<CompositionFields>) {
  return json<Composition>(
    await api(
      compositionPath(draft.id),
      { ...request(), baseRevision: draft.revision, ...fields },
      'PATCH',
    ),
  );
}

async function final(shot: ShotRow, assetId: string, mediaType: 'image' | 'video') {
  const path = '/drama-shots/' + shot.id;
  const candidate = await json<ShotCandidateRow & { revision: number }>(
    await api(path + '/candidates', {
      ...request(),
      baseRevision: shot.revision,
      assetId,
      mediaType,
      source: 'project_upload',
    }),
    201,
  );
  await json(
    await api(
      path + '/final',
      {
        ...request(),
        baseRevision: candidate.revision,
        mediaType,
        candidateId: candidate.id,
      },
      'PUT',
    ),
  );
}

async function observe(episodeId: string, id: string, expectedState = 'succeeded') {
  return vi.waitFor(
    async () => {
      const result = await json<Export>(await api(exportPath(episodeId) + '/' + id));
      expect(result.state).toBe(expectedState);
      return result;
    },
    { timeout: 8000, interval: 75 },
  );
}

async function resolve(projectId: string | undefined, assetId: string, cookie = f.owner.cookie) {
  const result = await json<{ assets: { available: boolean; downloadUrl?: string }[] }>(
    await api(
      '/assets/resolve',
      {
        assetIds: [assetId],
        ...(projectId === undefined ? {} : { dramaProjectId: projectId }),
      },
      'POST',
      cookie,
    ),
  );
  return result.assets[0]!;
}

function packageOutput(output: Export) {
  expect(output).toMatchObject({
    assetId: expect.any(String),
    filename: expect.stringMatching(/\.zip$/),
  });
  const zip = openZip(f.stored.get(`mio/raw/${output.assetId}/${output.assetId}`)!.bytes);
  const root = output.filename!.slice(0, -4);
  return {
    read: (path: string) => zip.read(root + '/' + path),
    content: JSON.parse(zip.read(root + '/draft_content.json').toString()) as Content,
    meta: JSON.parse(zip.read(root + '/draft_meta_info.json').toString()) as unknown,
  };
}

async function publishMedia(command: MediaCommand, probe?: MediaProbe) {
  const prefix = mediaObjectPrefix(command.jobId, command.attemptId);
  const file = (name: string, bytes: Buffer) => {
    const key = prefix + name;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const etag = 'fixture-' + sha256;
    f.stored.set(key, { bytes, sha256, etag });
    return { key, etag, sha256, sizeBytes: bytes.length };
  };
  const manifest: MediaManifest = {
    version: MEDIA_VERSION,
    profile: MEDIA_PROFILE,
    jobId: command.jobId,
    attemptId: command.attemptId,
    operation: command.operation,
    data: probe === undefined ? {} : { probe },
    files:
      probe === undefined
        ? [
            {
              ...file('composition.mp4', Buffer.from('composed fixture')),
              name: 'composition.mp4',
              role: 'primary',
              contentType: 'video/mp4',
            },
          ]
        : [],
  };
  await f.receiveMedia({
    version: MEDIA_VERSION,
    type: 'media.result',
    messageId: randomUUID(),
    commandId: command.messageId,
    jobId: command.jobId,
    attemptId: command.attemptId,
    attempt: command.attempt,
    state: 'succeeded',
    manifest: file('manifest.json', Buffer.from(JSON.stringify(manifest))),
  });
}

async function renderDraft(draft: Composition) {
  const path = compositionPath(draft.id) + '/renders';
  const offset = f.mediaCommands.length;
  const render = await json<{ id: string; version: number }>(
    await api(path, {
      ...request(),
      baseRevision: draft.revision,
    }),
    202,
  );
  const command = await vi.waitFor(
    () => {
      const command = f.mediaCommands
        .slice(offset)
        .find(({ operation }) => operation === 'composition.render');
      expect(command).toBeDefined();
      return command!;
    },
    { timeout: 7000 },
  );
  await publishMedia(command);
  const ready = await vi.waitFor(
    async () => {
      const result = await json<{ state: string; assetId: string }>(
        await api(path + '/' + render.id),
      );
      expect(result.state).toBe('succeeded');
      return result;
    },
    { timeout: 8000 },
  );
  await f.settleAutoDerivatives(ready.assetId);
  return { ...render, ...ready, command };
}

const silentVideo: MediaProbe = {
  durationSeconds: 4,
  format: 'mp4',
  hasVideo: true,
  hasAudio: false,
  width: 320,
  height: 180,
  rotation: 0,
  sampleAspectRatio: '1:1',
  videoCodec: 'h264',
  audioCodec: null,
  sampleRate: null,
  channels: null,
  fps: 30,
  sourceRanges: { video: { start: 0, end: 4 }, audio: null },
};

function inspectPlayableOriginal(path: string): MediaProbe {
  const parsed = JSON.parse(
    execFileSync(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration,format_name:stream=codec_type,codec_name,start_time,duration,width,height,sample_rate,channels',
        '-of',
        'json',
        path,
      ],
      { encoding: 'utf8' },
    ),
  ) as {
    format: { duration: string; format_name: string };
    streams: {
      codec_type: string;
      codec_name: string;
      start_time?: string;
      duration: string;
      width?: number;
      height?: number;
      sample_rate?: string;
      channels?: number;
    }[];
  };
  const video = parsed.streams.find(({ codec_type }) => codec_type === 'video');
  const audio = parsed.streams.find(({ codec_type }) => codec_type === 'audio');
  function range(stream: typeof video) {
    if (stream === undefined) return null;
    const start = Number(stream.start_time ?? 0);
    return { start, end: start + Number(stream.duration) };
  }
  return {
    ...silentVideo,
    durationSeconds: Number(parsed.format.duration),
    format: parsed.format.format_name,
    hasVideo: video !== undefined,
    hasAudio: audio !== undefined,
    width: video?.width ?? null,
    height: video?.height ?? null,
    videoCodec: video?.codec_name ?? null,
    audioCodec: audio?.codec_name ?? null,
    sampleRate: audio?.sample_rate === undefined ? null : Number(audio.sample_rate),
    channels: audio?.channels ?? null,
    fps: video === undefined ? null : 24,
    sourceRanges: { video: range(video), audio: range(audio) },
  };
}

async function probeFor(assetId: string, offset = 0) {
  return vi.waitFor(
    () => {
      const probe = f.mediaCommands
        .slice(offset)
        .find(
          ({ operation, inputs }) => operation === 'media.probe' && inputs[0]?.assetId === assetId,
        );
      expect(probe).toBeDefined();
      return probe!;
    },
    { timeout: 7000 },
  );
}

async function copyProject(project: ProjectRow) {
  const operation = await json<{ id: string; projectId: string }>(
    await api(projectPath(project.id) + '/copies', {
      ...request(),
      baseRevision: project.revision,
    }),
    202,
  );
  await vi.waitFor(async () => {
    expect(await json(await api('/drama-operations/' + operation.id))).toMatchObject({
      state: 'succeeded',
    });
  });
  const { items: episodes } = await json<{ items: EpisodeRow[] }>(
    await api(projectPath(operation.projectId) + '/episodes'),
  );
  return { projectId: operation.projectId, episode: episodes[0]! };
}

it('enters editing only with a current shot, supports empty drafts and checks revision, request, and owner', async () => {
  const { project, episode } = await scene();
  const path = episodePath(episode.id);
  expect(
    await json(await api(path + '/start-edit', { ...request(), baseRevision: 1 }), 409),
  ).toMatchObject({ error: { code: 'STORYBOARD_REQUIRED' } });
  expect(
    await json(await api(path + '/compositions', { ...request(), name: '等待' }), 409),
  ).toMatchObject({ error: { code: 'EDITING_REQUIRED' } });
  await shot(episode.id);
  const current = await currentEpisode(project.id, episode.id);
  const edit = { ...request(), baseRevision: current.revision };
  expect(
    await json(await api(path + '/start-edit', edit, 'POST', f.other.cookie), 404),
  ).toMatchObject({ error: { code: 'EPISODE_NOT_FOUND' } });
  const editing = await json<EpisodeRow>(await api(path + '/start-edit', edit));
  expect(editing.status).toBe('editing');
  expect(await json(await api(path + '/start-edit', edit))).toEqual(editing);
  expect(await json(await api(path + '/start-edit', { ...request(), baseRevision: 1 }))).toEqual(
    editing,
  );
  const draft = await composition(episode.id);
  expect(draft).toMatchObject({
    aspectRatio: '9:16',
    revision: 1,
    timeline: [],
    libraryAssetIds: [],
  });
  expect(
    await json(await api(compositionPath(draft.id), undefined, 'GET', f.other.cookie), 404),
  ).toMatchObject({ error: { code: 'COMPOSITION_NOT_FOUND' } });
  expect(
    await json(
      await api(
        compositionPath(draft.id),
        { ...request(), baseRevision: 2, name: '旧写入' },
        'PATCH',
      ),
      409,
    ),
  ).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
  for (const aspectRatio of ['4:3', '5:4', '21:9']) {
    await json(
      await api(
        compositionPath(draft.id),
        { ...request(), baseRevision: draft.revision, aspectRatio },
        'PATCH',
      ),
      400,
    );
  }
  const idempotent = { ...request(), baseRevision: 1, name: '' };
  const changed = await json<Composition>(
    await api(compositionPath(draft.id), idempotent, 'PATCH'),
  );
  expect(changed).toMatchObject({ revision: 2, name: '' });
  expect(await json(await api(compositionPath(draft.id), idempotent, 'PATCH'))).toEqual(changed);
  expect(
    await json(await api(compositionPath(draft.id), { ...idempotent, name: '变更' }, 'PATCH'), 409),
  ).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
  const edited = await json<EpisodeRow>(
    await api(path, { baseRevision: editing.revision, status: 'edited' }, 'PATCH'),
  );
  expect(edited.status).toBe('edited');
  expect(await json(await api(path + '/start-edit', { ...request(), baseRevision: 1 }))).toEqual(
    edited,
  );
});

it('retains unplaced shelf media and occupied tracks through real U1 deletion, purge fixture, reload, and independent composition copy', async () => {
  const { project, episode } = await scene();
  await shot(episode.id);
  await start(project.id, episode.id);
  const shelf = await f.uploadOriginal('仅素材箱.png', 'image/png', image);
  const onTrack = await f.uploadOriginal('时间轴素材.png', 'image/png', image);
  const { historyId } = await f.history(shelf);
  const foreign = await f.uploadOriginal('他人.png', 'image/png', image, f.other);
  let draft = await composition(episode.id);
  expect(
    await json(
      await api(
        compositionPath(draft.id),
        {
          ...request(),
          baseRevision: draft.revision,
          libraryAssetIds: [foreign],
        },
        'PATCH',
      ),
      404,
    ),
  ).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
  draft = await save(draft, { libraryAssetIds: [shelf] });
  expect(draft.timeline).toEqual([]);
  expect(
    await json(
      await api(exportPath(episode.id), {
        ...request(),
        compositionId: draft.id,
      }),
      409,
    ),
  ).toMatchObject({ error: { code: 'JIANYING_MEDIA_REQUIRED' } });
  draft = await save(draft, {
    timeline: [
      {
        assetId: onTrack,
        kind: 'image',
        startSeconds: 0,
        durationSeconds: 2,
        track: 0,
        hidden: false,
        visualTransform: { x: 0, y: 0, scale: 1, rotation: 0, fit: 'cover' },
      },
    ],
    trackSettings: [{ kind: 'video', index: 0, hidden: false, locked: false, volume: 0 }],
    subtitleStyle: { outline: 0, margin: 0 },
  });
  await json(await api('/asset-history/deletions', { historyIds: [historyId], ...request() }));
  // Recreate the post-purge state in this isolated database; public U3 cleanup is outside this branch.
  await transaction(f.pool, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      "SELECT recycle_batch_id AS id FROM mio_asset_history WHERE id=$1 AND state='recycled'",
      [historyId],
    );
    const batchId = rows[0]!.id;
    await client.query("UPDATE mio_asset_history SET state='purged',asset_id=NULL WHERE id=$1", [
      historyId,
    ]);
    await client.query("UPDATE mio_recycle_batches SET state='purged' WHERE id=$1", [batchId]);
    await client.query('DELETE FROM mio_recycle_members WHERE owner_id=$1 AND batch_id=$2', [
      f.owner.userId,
      batchId,
    ]);
    await client.query(
      "DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='recycle_batch' AND holder_id=$2",
      [f.owner.userId, batchId],
    );
  });
  await f.reload();
  expect(await json(await api(compositionPath(draft.id)))).toEqual(draft);
  for (const id of [shelf, onTrack])
    expect(await resolve(project.id, id)).toMatchObject({ available: true });
  const copyInput = { ...request(), baseRevision: draft.revision, name: '' };
  const copied = await json<Composition>(
    await api(compositionPath(draft.id) + '/copies', copyInput),
    201,
  );
  expect(await json(await api(compositionPath(draft.id) + '/copies', copyInput), 201)).toEqual(
    copied,
  );
  expect(copied).toMatchObject({
    revision: 1,
    name: '',
    timeline: draft.timeline,
    libraryAssetIds: [shelf],
  });
  const deletion = { ...request(), baseRevision: draft.revision };
  await json(await api(compositionPath(draft.id), deletion, 'DELETE'));
  await json(await api(compositionPath(draft.id), deletion, 'DELETE'));
  const { rows } = await f.pool.query<{ holder_id: string; asset_id: string }>(
    'SELECT holder_id,asset_id FROM mio_asset_holders WHERE holder_type=$1 AND holder_id LIKE $2 ORDER BY asset_id',
    ['drama_project:' + project.id, '%/composition/%'],
  );
  expect(rows.map(({ holder_id }) => holder_id)).toEqual([
    `episode/${episode.id}/composition/${copied.id}`,
    `episode/${episode.id}/composition/${copied.id}`,
  ]);
  expect(new Set(rows.map(({ asset_id }) => asset_id))).toEqual(new Set([shelf, onTrack]));
  for (const id of [shelf, onTrack])
    expect(await resolve(project.id, id)).toMatchObject({ available: true });

  const { projectId: targetProjectId, episode: target } = await copyProject(project);
  expect(target).toMatchObject({ status: 'editing' });
  expect(target.id).not.toBe(episode.id);
  const { items: drafts } = await json<{ items: Composition[] }>(
    await api(episodePath(target.id) + '/compositions'),
  );
  expect(drafts).toHaveLength(1);
  expect(drafts[0]).toMatchObject({
    episodeId: target.id,
    revision: 1,
    timeline: copied.timeline,
    libraryAssetIds: [shelf],
  });
  expect(drafts[0]!.id).not.toBe(copied.id);
  for (const id of [shelf, onTrack])
    expect(await resolve(targetProjectId, id)).toMatchObject({ available: true });
});

it('exports exact direct and composition original bytes, preserving auto portrait, ZIP privacy, and no producer history', async () => {
  const { project, episode } = await scene('9:16');
  const firstShot = await shot(episode.id);
  const portrait = await f.uploadOriginal('原件竖图.png', 'image/png', image);
  const shelf = await f.uploadOriginal('不在轨道.png', 'image/png', image);
  await final(firstShot, portrait, 'image');
  const direct = await json<Export>(await api(exportPath(episode.id), request()), 202);
  const boardZip = packageOutput(await observe(episode.id, direct.id));
  expect(boardZip.content.canvas_config).toMatchObject({ width: 1080, height: 1920 });
  expect(boardZip.read(`Resources/${portrait}.png`)).toEqual(image);
  await start(project.id, episode.id);
  let draft = await composition(episode.id, 'auto');
  draft = await save(draft, {
    libraryAssetIds: [shelf],
    timeline: [
      {
        kind: 'image',
        assetId: portrait,
        startSeconds: 0,
        track: 0,
        durationSeconds: 2,
        visualTransform: { x: 0, y: 0, scale: 1, rotation: 0, fit: 'cover' },
        hidden: false,
      },
    ],
  });
  const input = { ...request(), compositionId: draft.id, baseRevision: draft.revision };
  const accepted = await json<Export>(await api(exportPath(episode.id), input), 202);
  const ready = await observe(episode.id, accepted.id);
  const editorZip = packageOutput(ready);
  expect(editorZip.content).toMatchObject({
    version: 360000,
    new_version: '114.0.0',
    canvas_config: { width: 720, height: 1280 },
  });
  expect(editorZip.content.tracks[0]!.segments[0]!.clip.scale).toEqual({ x: 1, y: 1 });
  expect(editorZip.meta).toBeTypeOf('object');
  expect(editorZip.read(`Resources/${portrait}.png`)).toEqual(image);
  expect(() => editorZip.read(`Resources/${shelf}.png`)).toThrow();
  expect(await json(await api(exportPath(episode.id), input), 202)).toEqual(ready);
  const assetId = ready.assetId!;
  expect(await resolve(project.id, assetId)).toMatchObject({
    available: true,
    downloadUrl: expect.stringContaining('/mio/raw/'),
  });
  expect(await resolve(undefined, assetId)).toMatchObject({ available: false });
  const another = await scene();
  expect(await resolve(another.project.id, assetId)).toMatchObject({ available: false });
  expect(await resolve(project.id, assetId, f.other.cookie)).toMatchObject({ available: false });
  await json(await api('/assets/' + assetId), 404);
  await json(await api('/assets/' + assetId + '/complete', {}), 404);
  await json(await api(exportPath(another.episode.id) + '/' + ready.id), 404);
  const { rows } = await f.pool.query(
    'SELECT id FROM mio_asset_history WHERE asset_id=ANY($1::uuid[])',
    [[assetId, direct.id]],
  );
  expect(rows).toEqual([]);

  const first = await renderDraft(draft);
  expect(first.command.parameters).toMatchObject({ aspectRatio: 'auto' });
  const video = await f.uploadOriginal(
    '带原声的横版.mp4',
    'video/mp4',
    Buffer.from('wide audiovisual fixture'),
  );
  draft = await save(draft, {
    aspectRatio: '9:16',
    timeline: [
      {
        kind: 'video',
        assetId: video,
        track: 0,
        startSeconds: 0,
        durationSeconds: 2,
        hasAudio: false,
      },
      {
        kind: 'audio',
        assetId: video,
        track: 0,
        startSeconds: 0,
        durationSeconds: 2,
        sourceStartSeconds: 0,
        volume: 0,
        muted: false,
      },
    ],
  });
  const second = await renderDraft(draft);
  expect(second.command.inputs).toHaveLength(1);
  expect(second.command.parameters).toMatchObject({
    aspectRatio: '9:16',
    items: [
      { kind: 'video', inputIndex: 0, muted: true },
      { kind: 'audio', inputIndex: 0, sourceStartSeconds: 0, volume: 0, muted: false },
    ],
  });
  expect(second.assetId).not.toBe(first.assetId);
  expect(await json(await api(projectPath(project.id) + '/overview'))).toMatchObject({
    media: {
      films: [
        { version: 2, assetId: second.assetId },
        { version: 1, assetId: first.assetId },
      ],
    },
  });
  expect(
    (
      await f.pool.query('SELECT asset_id FROM mio_asset_history WHERE asset_id=ANY($1::uuid[])', [
        [first.assetId, second.assetId],
      ])
    ).rowCount,
  ).toBe(2);

  draft = await save(draft, { libraryAssetIds: [shelf, first.assetId] });
  const { projectId: targetProjectId, episode: targetEpisode } = await copyProject(project);
  const { items: targetDrafts } = await json<{ items: Composition[] }>(
    await api(episodePath(targetEpisode.id) + '/compositions'),
  );
  expect(targetDrafts).toHaveLength(1);
  const targetDraft = targetDrafts[0]!;
  expect(targetDraft).toMatchObject({
    episodeId: targetEpisode.id,
    revision: 1,
    timeline: draft.timeline,
    libraryAssetIds: [shelf, first.assetId],
  });
  expect(await json(await api(projectPath(targetProjectId) + '/overview'))).toMatchObject({
    media: { films: [], shots: [{ imageAssetId: portrait }] },
  });
  for (const id of [portrait, shelf, video, first.assetId]) {
    expect(await resolve(targetProjectId, id)).toMatchObject({ available: true });
  }
  for (const id of [second.assetId, direct.id, ready.id]) {
    expect(await resolve(targetProjectId, id)).toMatchObject({ available: false });
  }
  await json(await api(compositionPath(targetDraft.id) + '/renders/' + first.id), 404);
  await json(await api(exportPath(targetEpisode.id) + '/' + ready.id), 404);

  await json(await api(projectPath(project.id), { baseRevision: project.revision }, 'DELETE'));
  expect(await observe(episode.id, ready.id)).toEqual(ready);
  for (const render of [first, second]) {
    expect(
      await json(await api(compositionPath(draft.id) + '/renders/' + render.id)),
    ).toMatchObject({ state: 'succeeded', assetId: render.assetId });
    expect(await resolve(project.id, render.assetId)).toMatchObject({ available: true });
  }
  expect(await resolve(project.id, ready.assetId!)).toMatchObject({ available: true });
  const actualHolds = (
    await f.pool.query<{ holder_id: string; asset_id: string }>(
      `SELECT holder_id,asset_id FROM mio_asset_holders WHERE holder_type=$1
      AND asset_id=ANY($2::uuid[]) ORDER BY holder_id`,
      ['drama_project:' + targetProjectId, [first.assetId, second.assetId, direct.id, ready.id]],
    )
  ).rows;
  expect(actualHolds).toEqual([
    {
      holder_id: `episode/${targetEpisode.id}/composition/${targetDraft.id}`,
      asset_id: first.assetId,
    },
  ]);
  expect(
    (
      await f.pool.query(
        'SELECT asset_id FROM mio_asset_history WHERE asset_id=ANY($1::uuid[]) ORDER BY asset_id',
        [[first.assetId, second.assetId, direct.id, ready.id]],
      )
    ).rows,
  ).toEqual([first.assetId, second.assetId].sort().map((asset_id) => ({ asset_id })));
});

it('takes a published script through selected media, rendering and both playable native Jianying exports', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'mio-jianying-native-'));
  onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const videoPath = writeVideoProbeFixture(scratch, 'mp4');
  function speechFile(name: string, frequency: number) {
    const path = join(scratch, name);
    execFileSync('ffmpeg', [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=${frequency}:sample_rate=16000:duration=0.75`,
      '-c:a',
      'pcm_s16le',
      path,
    ]);
    return path;
  }
  const latestPath = speechFile('current.wav', 600);
  const oldPath = speechFile('older.wav', 420);
  const [videoBytes, latestBytes, oldBytes] = await Promise.all(
    [videoPath, latestPath, oldPath].map((path) => readFile(path)),
  );
  const { projectId, episode, finalShot: first } = await prepareStoryboardMilestone(f, 2);
  const project = await json<ProjectRow>(await api(projectPath(projectId)));
  const voiceRef = await f.voice();
  await json(
    await api(
      projectPath(project.id),
      { baseRevision: project.revision, narratorVoiceRef: voiceRef },
      'PATCH',
    ),
  );
  const line = '向前走，别回头。';
  const spoken = await json<ShotRow>(
    await api(
      `/drama-shots/${first.id}`,
      {
        ...request(),
        baseRevision: first.revision,
        dialogues: [{ speaker: '旁白', text: line, speed: 1.2 }],
      },
      'PATCH',
    ),
  );
  const video = await f.uploadOriginal('实测镜头.mp4', 'video/mp4', videoBytes!);
  await final(spoken, video, 'video');
  const latest = await f.uploadOriginal('新配音.wav', 'audio/wav', latestBytes!);
  const old = await f.uploadOriginal('旧配音.wav', 'audio/wav', oldBytes!);
  const owner = f.owner.userId;
  await f.dramaStore.storyboards.db.write(owner, async (client) => {
    const inputs = [
      {
        assetId: old,
        text: line,
        voiceRef,
        speed: 1.2,
        dialogueSpeed: 1.2,
        time: '2026-06-01T00:00:00Z',
      },
      {
        assetId: latest,
        text: line,
        voiceRef,
        speed: 1.2,
        dialogueSpeed: 1.2,
        time: '2026-06-01T00:00:01Z',
      },
      {
        assetId: old,
        text: '旧台词。',
        voiceRef,
        speed: 1.2,
        dialogueSpeed: 1.2,
        time: '2026-06-01T00:00:02Z',
      },
      {
        assetId: old,
        text: line,
        voiceRef: randomUUID(),
        speed: 1.2,
        dialogueSpeed: 1.2,
        time: '2026-06-01T00:00:03Z',
      },
      {
        assetId: old,
        text: line,
        voiceRef,
        speed: 0.8,
        dialogueSpeed: 1.2,
        time: '2026-06-01T00:00:04Z',
      },
    ];
    for (const clip of inputs) {
      const taskId = randomUUID();
      await client.query(
        `INSERT INTO mio_drama_tasks(id,owner_id,project_id,request_id,base_revision,action,item_id,state,
          model_ref,template_version,snapshot,credential_snapshot,input,created_at)
         VALUES($1,$2,$3,$1,1,'shot_audio',$4,'succeeded','fixture','drama.shot_audio@v1','{}','{}','{}',$5)`,
        [taskId, owner, project.id, first.id, clip.time],
      );
      await client.query(
        `INSERT INTO mio_drama_shot_audio_clips(owner_id,project_id,shot_id,asset_id,task_id,
          output_index,dialogue_index,voice_ref,transcript,duration_ms,speed,dialogue_speed)
         VALUES($1,$2,$3,$4,$5,0,0,$6,$7,600,$8,$9)`,
        [
          owner,
          project.id,
          first.id,
          clip.assetId,
          taskId,
          clip.voiceRef,
          clip.text,
          clip.speed,
          clip.dialogueSpeed,
        ],
      );
    }
    await syncShotAudio(client, owner, spoken);
  });

  const directInput = { ...request(), format: 'jypack' };
  const admitted = await json<Export>(await api(exportPath(episode.id), directInput), 202);
  expect(admitted).toMatchObject({ source: 'storyboard', format: 'jypack' });
  const mediaSources = [
    { id: video, path: videoPath, bytes: videoBytes! },
    { id: latest, path: latestPath, bytes: latestBytes! },
    { id: old, path: oldPath, bytes: oldBytes! },
  ] as const;
  for (const { id, path } of mediaSources.slice(0, 2)) {
    await publishMedia(await probeFor(id), inspectPlayableOriginal(path));
  }
  const direct = await observe(episode.id, admitted.id);
  expect(await json(await api(exportPath(episode.id), directInput), 202)).toEqual(direct);
  expect(await resolve(project.id, direct.assetId!)).toMatchObject({
    available: true,
    downloadUrl: expect.stringContaining(direct.assetId!),
  });
  expect(await resolve(project.id, direct.assetId!, f.other.cookie)).toMatchObject({
    available: false,
  });

  await start(project.id, episode.id);
  const draft = await save(await composition(episode.id), {
    trackSettings: [
      { kind: 'video', index: 0, isMain: true, excludeGaps: false },
      { kind: 'audio', index: 0, isMain: false, excludeGaps: true },
    ],
    subtitleStyle: {
      fontFamily: 'Microsoft YaHei',
      outline: 6,
      outlineOn: false,
      positionX: 0,
      positionY: 75,
      textAlign: 'left',
    },
    timeline: [
      { kind: 'video', assetId: video, track: 0, startSeconds: 0, durationSeconds: 1.25 },
      { kind: 'audio', assetId: old, track: 0, startSeconds: 0.25, durationSeconds: 0.5 },
      {
        kind: 'subtitle',
        track: 0,
        startSeconds: 0.25,
        durationSeconds: 0.75,
        text: '编辑工程保留的字幕。',
        style: { positionY: 0, textAlign: 'right' },
      },
    ],
  });
  await f.reload();
  expect(await json(await api(compositionPath(draft.id)))).toEqual(draft);
  const rendered = await renderDraft(draft);
  expect(rendered).toMatchObject({
    state: 'succeeded',
    command: {
      parameters: {
        tracks: [
          { kind: 'video', index: 0 },
          { kind: 'audio', index: 0 },
          { kind: 'subtitle', index: 0 },
        ],
        items: expect.arrayContaining([
          expect.objectContaining({ kind: 'audio', startSeconds: 0.25 }),
          expect.objectContaining({
            kind: 'subtitle',
            style: { font: 'sans', outline: 0, positionX: 0, positionY: 0, textAlign: 'right' },
          }),
        ]),
      },
    },
  });
  expect(JSON.stringify(rendered.command.parameters)).not.toMatch(
    /isMain|excludeGaps|fontFamily|outlineOn/u,
  );
  expect(await resolve(project.id, rendered.assetId)).toMatchObject({ available: true });
  const enabledOutline = await save(draft, {
    subtitleStyle: { ...draft.subtitleStyle, outlineOn: true },
  });
  expect(enabledOutline).toMatchObject({
    revision: draft.revision + 1,
    subtitleStyle: { outline: 6, outlineOn: true },
  });
  const requested = await json<Export>(
    await api(exportPath(episode.id), {
      ...request(),
      format: 'jypack',
      compositionId: enabledOutline.id,
      baseRevision: enabledOutline.revision,
    }),
    202,
  );
  await publishMedia(await probeFor(old), inspectPlayableOriginal(oldPath));
  const saved = await observe(episode.id, requested.id);
  expect(saved).toMatchObject({ source: 'composition', format: 'jypack' });
  expect(await resolve(project.id, saved.assetId!)).toMatchObject({
    available: true,
    downloadUrl: expect.stringContaining(saved.assetId!),
  });

  const evidence = process.env.MIO_JIANYING_FIXTURE_OUTPUT;
  if (evidence) await mkdir(evidence, { recursive: true });
  for (const { output, voice, excluded, caption, audioStart } of [
    { output: direct, voice: latest, excluded: old, caption: line, audioStart: 0 },
    {
      output: saved,
      voice: old,
      excluded: latest,
      caption: '编辑工程保留的字幕。',
      audioStart: 250_000,
    },
  ]) {
    const bytes = f.stored.get(`mio/raw/${output.assetId}/${output.assetId}`)!.bytes;
    const outer = openZip(bytes);
    const root = output.filename!.slice(0, -4);
    const nativeBytes = outer.read(`${root}/${root.replace(/_剪映工程包$/u, '')}.jypack`);
    const inner = openZip(nativeBytes);
    const content = inner.read('draft_content.json');
    expect(inner.read('draft_info.json')).toEqual(content);
    expect(inner.read('draft_settings').toString()).toContain('draft_create_time=');
    const registry = JSON.parse(inner.read('Timelines/project.json').toString()) as {
      main_timeline_id: string;
    };
    expect(inner.read(`Timelines/${registry.main_timeline_id}/draft_info.json`)).toEqual(content);
    expect(inner.read(`Timelines/${registry.main_timeline_id}/draft_content.json`)).toEqual(
      content,
    );
    expect(JSON.parse(inner.read('draft_meta_info.json').toString())).toMatchObject({
      tm_duration: 1_250_000,
    });
    const mediaRoot = '##_draftpath_placeholder_0E685133-18CE-45ED-8CB8-2904A212EC80_##/materials/';
    expect(JSON.parse(content.toString())).toMatchObject({
      id: registry.main_timeline_id,
      new_version: '185.0.0',
      duration: 1_250_000,
      materials: {
        videos: [{ path: mediaRoot + video + '.mp4', has_audio: true }],
        audios: [{ path: mediaRoot + voice + '.wav' }],
        texts: [expect.objectContaining({ base_content: expect.stringContaining(caption) })],
      },
      tracks: [
        { type: 'video', segments: [{ target_timerange: { start: 0, duration: 1_250_000 } }] },
        {
          type: 'audio',
          segments: [
            {
              target_timerange: {
                start: audioStart,
                duration: output.source === 'storyboard' ? 600_000 : 500_000,
              },
            },
          ],
        },
        { type: 'text', segments: [{ target_timerange: { start: audioStart } }] },
      ],
    });
    const nativeDraft = JSON.parse(content.toString());
    if (output.source === 'composition') {
      expect(nativeDraft.materials.texts[0]).toMatchObject({
        alignment: 2,
        border_width: 6 / 1080,
      });
      expect(nativeDraft.tracks[2].segments[0]).toMatchObject({
        clip: { transform: { x: -1, y: 1 } },
      });
    } else expect(nativeDraft.materials.texts[0]).toMatchObject({ alignment: 1 });
    expect(inner.read(`materials/${video}.mp4`)).toEqual(videoBytes);
    expect(inner.read(`materials/${voice}.wav`)).toEqual(
      mediaSources.find(({ id }) => id === voice)!.bytes,
    );
    expect(() => inner.read(`materials/${excluded}.wav`)).toThrow();
    expect(outer.read(`${root}/字幕.srt`).toString()).toContain(caption);
    expect(outer.read(`${root}/分镜清单.csv`).toString()).toContain(`materials/${video}.mp4`);
    expect(inner.read('字幕.srt')).toEqual(outer.read(`${root}/字幕.srt`));
    expect(inner.read('分镜清单.csv')).toEqual(outer.read(`${root}/分镜清单.csv`));
    expect(outer.read(`${root}/导入说明.txt`).toString()).toContain('导入草稿');
    if (evidence) {
      await writeFile(join(evidence, `${output.source}.zip`), bytes);
      await writeFile(join(evidence, `${output.source}.jypack`), nativeBytes);
    }
  }
}, 45_000);

it('reuses a verified probe for a 4-second silent final video on a 15-second shot and fails a composition source window beyond EOF', async () => {
  const { project, episode } = await scene();
  const firstShot = await shot(episode.id, 15);
  const bytes = Buffer.from('known private 4-second source through native transport fixture');
  const video = await f.uploadOriginal('无声定稿.mp4', 'video/mp4', bytes);
  // This source predates automatic derivative registration. The normal private probe path must fill its metadata.
  await final(firstShot, video, 'video');
  const direct = await json<Export>(await api(exportPath(episode.id), request()), 202);
  await publishMedia(await probeFor(video), silentVideo);
  const zip = packageOutput(await observe(episode.id, direct.id));
  expect(zip.read(`Resources/${video}.mp4`)).toEqual(bytes);
  expect(zip.content.materials.videos[0]).toMatchObject({
    duration: 4_000_000,
    width: 320,
    height: 180,
    has_audio: false,
  });
  expect(zip.content.tracks[0]!.segments[0]!.source_timerange).toEqual({
    start: 0,
    duration: 4_000_000,
  });
  await start(project.id, episode.id);
  let draft = await composition(episode.id);
  draft = await save(draft, {
    timeline: [{ kind: 'video', assetId: video, track: 0, startSeconds: 0, durationSeconds: 15 }],
  });
  const tooLong = await json<Export>(
    await api(exportPath(episode.id), {
      ...request(),
      compositionId: draft.id,
    }),
    202,
  );
  expect(await observe(episode.id, tooLong.id, 'failed')).toMatchObject({
    assetId: null,
    errorCode: 'JIANYING_SOURCE_WINDOW_INVALID',
  });
  expect(
    f.mediaCommands.filter(
      ({ operation, inputs }) => operation === 'media.probe' && inputs[0]?.assetId === video,
    ),
  ).toHaveLength(1);
});

it('preserves audio source-end intent and exports the exact source windows for newly placed and left-trimmed audio', async () => {
  const { project, episode } = await scene();
  await shot(episode.id);
  await start(project.id, episode.id);
  const assetId = await f.uploadOriginal('配音.mp3', 'audio/mpeg', Buffer.from('probe fixture'));
  const initial = await composition(episode.id);
  const first = {
    kind: 'audio',
    assetId,
    track: 0,
    startSeconds: 0.25,
    durationSeconds: 0.848,
    sourceStartSeconds: 0,
    useSourceEnd: true,
  } as const;
  const right = { ...first, startSeconds: 1.5, sourceStartSeconds: 0.125, durationSeconds: 0.723 };
  expect(
    (
      await api(
        compositionPath(initial.id),
        { ...request(), baseRevision: initial.revision, timeline: [{ ...first, kind: 'video' }] },
        'PATCH',
      )
    ).status,
  ).toBe(400);
  const draft = await save(initial, { timeline: [first, right] });
  expect(await json(await api(compositionPath(draft.id)))).toEqual(draft);
  expect(draft.timeline).toEqual([first, right]);

  const render = await renderDraft(draft);
  expect(render.command.parameters).toMatchObject({
    items: [
      { inputIndex: 0, startSeconds: 0.25, durationSeconds: 0.848, useSourceEnd: true },
      { inputIndex: 0, startSeconds: 1.5, sourceStartSeconds: 0.125, useSourceEnd: true },
    ],
  });
  for (const format of [undefined, 'jypack'] as const) {
    const accepted = await json<Export>(
      await api(exportPath(episode.id), {
        ...request(),
        compositionId: draft.id,
        ...(format ? { format } : {}),
      }),
      202,
    );
    if (!format)
      await publishMedia(await probeFor(assetId), {
        ...silentVideo,
        durationSeconds: 0.847531,
        format: 'mp3',
        hasVideo: false,
        hasAudio: true,
        width: null,
        height: null,
        videoCodec: null,
        audioCodec: 'mp3',
        sampleRate: 44100,
        channels: 1,
        fps: null,
        sourceRanges: { video: null, audio: { start: 0, end: 0.847531 } },
      });
    const outcome = await observe(episode.id, accepted.id);
    let content: Content;
    if (format) {
      const outer = openZip(f.stored.get(`mio/raw/${outcome.assetId}/${outcome.assetId}`)!.bytes);
      const folder = outcome.filename!.slice(0, -4);
      const inner = openZip(outer.read(`${folder}/${folder.replace(/_剪映工程包$/u, '')}.jypack`));
      content = JSON.parse(inner.read('draft_content.json').toString()) as Content;
    } else {
      content = packageOutput(outcome).content;
    }
    expect(content.tracks).toMatchObject([
      {
        type: 'audio',
        segments: [
          {
            source_timerange: { start: 0, duration: 847_531 },
            target_timerange: { start: 250_000, duration: 847_531 },
          },
          {
            source_timerange: { start: 125_000, duration: 722_531 },
            target_timerange: { start: 1_500_000, duration: 722_531 },
          },
        ],
      },
    ]);
  }
  const explicit = await save(draft, {
    timeline: [{ kind: 'audio', assetId, track: 0, startSeconds: 0.25, durationSeconds: 0.848 }],
  });
  const invalid = await json<Export>(
    await api(exportPath(episode.id), {
      ...request(),
      compositionId: explicit.id,
    }),
    202,
  );
  expect(await observe(episode.id, invalid.id, 'failed')).toMatchObject({
    assetId: null,
    errorCode: 'JIANYING_SOURCE_WINDOW_INVALID',
  });
});

it('matches the selected soundtrack range when the picture lasts four seconds and its audio lasts two', async () => {
  const { project, episode } = await scene();
  await shot(episode.id);
  await start(project.id, episode.id);
  const video = await f.uploadOriginal(
    '短音轨.mp4',
    'video/mp4',
    Buffer.from('4s picture with 2s audio source'),
  );
  let draft = await composition(episode.id);
  const visual = {
    kind: 'video' as const,
    assetId: video,
    track: 0,
    startSeconds: 0,
    durationSeconds: 4,
    hasAudio: false,
  };
  const audio = {
    kind: 'audio' as const,
    assetId: video,
    track: 0,
    startSeconds: 0,
    sourceStartSeconds: 0,
    volume: 0,
    muted: false,
  };
  draft = await save(draft, { timeline: [visual, { ...audio, durationSeconds: 4 }] });

  const hiddenProbe = await api('/compute/media', {
    ...request(),
    operation: 'media.probe',
    inputs: [{ assetId: video }],
    parameters: { sourceRanges: true },
  });
  expect(await json(hiddenProbe, 400)).toMatchObject({ error: { code: 'MEDIA_INPUT_INVALID' } });

  const rejected = await json<Export>(
    await api(exportPath(episode.id), {
      ...request(),
      compositionId: draft.id,
    }),
    202,
  );
  const command = await probeFor(video);
  expect(command.parameters).toEqual({ sourceRanges: true });
  await publishMedia(command, {
    ...silentVideo,
    hasAudio: true,
    audioCodec: 'aac',
    sampleRate: 48000,
    channels: 2,
    sourceRanges: { video: { start: 0, end: 4 }, audio: { start: 0, end: 2 } },
  });
  expect(await observe(episode.id, rejected.id, 'failed')).toMatchObject({
    errorCode: 'JIANYING_SOURCE_WINDOW_INVALID',
  });

  draft = await save(draft, { timeline: [visual, { ...audio, durationSeconds: 2 }] });
  const accepted = await json<Export>(
    await api(exportPath(episode.id), {
      ...request(),
      compositionId: draft.id,
    }),
    202,
  );
  const zip = packageOutput(await observe(episode.id, accepted.id));
  expect(
    zip.content.tracks.map((track) => ({
      type: track.type,
      duration: track.segments[0]!.source_timerange.duration,
    })),
  ).toEqual([
    { type: 'video', duration: 4_000_000 },
    { type: 'audio', duration: 2_000_000 },
  ]);
  expect(
    f.mediaCommands.filter(
      ({ operation, inputs }) => operation === 'media.probe' && inputs[0]?.assetId === video,
    ),
  ).toHaveLength(1);
});

it('lets a new export explicitly recover from a failed probe while the original request is stable', async () => {
  const { episode } = await scene();
  const firstShot = await shot(episode.id);
  const video = await f.uploadOriginal(
    '探测失败后重试.mp4',
    'video/mp4',
    Buffer.from('stable retry fixture'),
  );
  await final(firstShot, video, 'video');
  const input = request();
  const first = await json<Export>(await api(exportPath(episode.id), input), 202);
  const command = await probeFor(video);
  await f.receiveMedia({
    version: MEDIA_VERSION,
    type: 'media.result',
    messageId: randomUUID(),
    commandId: command.messageId,
    jobId: command.jobId,
    attemptId: command.attemptId,
    attempt: command.attempt,
    state: 'failed',
    errorCode: 'INPUT_INVALID',
  });
  const failed = await observe(episode.id, first.id, 'failed');
  expect(failed).toMatchObject({ errorCode: 'JIANYING_ASSET_UNAVAILABLE', assetId: null });
  expect(await json(await api(exportPath(episode.id), input), 202)).toEqual(failed);
  const offset = f.mediaCommands.length;
  const next = await json<Export>(await api(exportPath(episode.id), request()), 202);
  const nextCommand = await probeFor(video, offset);
  expect(nextCommand.jobId).not.toBe(command.jobId);
  await publishMedia(nextCommand, silentVideo);
  expect(await observe(episode.id, next.id)).toMatchObject({ assetId: expect.any(String) });
  expect(
    f.mediaCommands.filter(
      ({ operation, inputs }) => operation === 'media.probe' && inputs[0]?.assetId === video,
    ),
  ).toHaveLength(2);
});

it('isolates reconciling probes so later exports can progress and the old request can observe trusted bytes', async () => {
  const stuck = [];
  for (let index = 0; index < 4; index++) {
    const { episode } = await scene();
    const firstShot = await shot(episode.id);
    const video = await f.uploadOriginal(
      '未明状态.mp4',
      'video/mp4',
      Buffer.from('private reconciling source ' + index),
    );
    await final(firstShot, video, 'video');
    const input = request();
    const exportRow = await json<Export>(await api(exportPath(episode.id), input), 202);
    const command = await probeFor(video);
    // This is the native outbox's state after it exhausts recovery for a missing worker receipt.
    await f.pool.query("UPDATE mio_media_jobs SET state='reconciling' WHERE id=$1", [
      command.jobId,
    ]);
    expect(await observe(episode.id, exportRow.id, 'unknown')).toMatchObject({
      assetId: null,
      errorCode: 'JIANYING_PROBE_UNKNOWN',
    });
    stuck.push({ episode, video, exportRow, input, command });
  }
  const { episode, video, exportRow, input, command } = stuck[0]!;
  const offset = f.mediaCommands.length;
  const next = await json<Export>(await api(exportPath(episode.id), request()), 202);
  const later = await probeFor(video, offset);
  expect(later.jobId).not.toBe(command.jobId);
  await publishMedia(later, silentVideo);
  const completed = await observe(episode.id, next.id);
  const recovered = await observe(episode.id, exportRow.id);
  expect(recovered.assetId).not.toBe(completed.assetId);
  expect(await json(await api(exportPath(episode.id), input), 202)).toEqual(recovered);
  expect(
    f.mediaCommands.filter(
      ({ operation, inputs }) => operation === 'media.probe' && inputs[0]?.assetId === video,
    ),
  ).toHaveLength(2);
}, 20_000);

it('rejects a storyboard export with a declared oversized video before starting any native probe or object reads', async () => {
  const { episode } = await scene();
  const firstShot = await shot(episode.id);
  const video = await f.uploadOriginal('越界原件.mp4', 'video/mp4', Buffer.from('size-only test'));
  const { rows } = await f.pool.query<{ key: string }>(
    'UPDATE mio_assets SET size_bytes=$2 WHERE id=$1 RETURNING raw_key AS key',
    [video, 129 * 1024 * 1024],
  );
  const key = rows[0]!.key;
  await final(firstShot, video, 'video');
  const heads = f.objects.head.mock.calls.filter(([value]) => value === key).length;
  const gets = f.objects.readMedia.mock.calls.filter(([value]) => value === key).length;
  expect(await json(await api(exportPath(episode.id), request()), 413)).toMatchObject({
    error: { code: 'JIANYING_EXPORT_TOO_LARGE' },
  });
  expect(f.objects.head.mock.calls.filter(([value]) => value === key)).toHaveLength(heads);
  expect(f.objects.readMedia.mock.calls.filter(([value]) => value === key)).toHaveLength(gets);
  expect(
    f.mediaCommands.filter(
      ({ operation, inputs }) => operation === 'media.probe' && inputs[0]?.assetId === video,
    ),
  ).toEqual([]);
});

it('dispatches a frame through the production pool while the LLM and archive retain their locks', async () => {
  const { episode } = await scene();
  const imageShot = await shot(episode.id);
  await final(imageShot, await f.uploadOriginal('still.png', 'image/png', image), 'image');
  const frameScene = await scene();
  const videoShot = await shot(frameScene.episode.id);
  const videoId = await f.uploadOriginal(
    'frame-source.mp4',
    'video/mp4',
    Buffer.from('fixture video'),
  );
  const shotPath = '/drama-shots/' + videoShot.id;
  const video = await json<ShotCandidateRow & { revision: number }>(
    await api(shotPath + '/candidates', {
      ...request(),
      baseRevision: videoShot.revision,
      assetId: videoId,
      mediaType: 'video',
      source: 'project_upload',
    }),
    201,
  );
  const scriptProject = await scene();
  const scriptPath = projectPath(scriptProject.project.id) + '/script';
  const workspace = await json<WorkspaceRow>(
    await api(
      scriptPath + '/text',
      { ...request(), baseRevision: 1, text: '旅人乘船穿过山城。' },
      'PUT',
    ),
  );
  const { modelRef } = await f.chat();
  const modelEntered = Promise.withResolvers<void>();
  const modelRelease = Promise.withResolvers<void>();
  const archiveEntered = Promise.withResolvers<void>();
  const archiveRelease = Promise.withResolvers<void>();
  f.modelResponses.push(async (incoming) => {
    modelEntered.resolve();
    await modelRelease.promise;
    return protocolResponse(incoming, JSON.stringify(scriptBlueprint));
  });
  f.respond(emptyCharacterAudit);
  f.respond(JSON.stringify(episodeOutlines(1)));
  queueEpisodeBodies(f.modelResponses, 1);
  const put = f.archiveTransport.getMockImplementation()!;
  f.archiveTransport.mockImplementationOnce(async (key, bytes, digest) => {
    archiveEntered.resolve();
    await archiveRelease.promise;
    return put(key, bytes, digest);
  });

  const production = f.dramaStore.storyboards.db.pool;
  try {
    const admittedTask = await json<TaskRow>(
      await api(scriptPath + '/confirm', {
        ...request(),
        baseRevision: workspace.revision,
        modelRef,
        episodeCount: 1,
      }),
      202,
    );
    await modelEntered.promise;
    const admittedExport = await json<Export>(await api(exportPath(episode.id), request()), 202);
    await archiveEntered.promise;
    const locks = await f.pool.query(
      `SELECT pid FROM pg_locks
         WHERE locktype='advisory' AND granted AND classid=7401
           AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
           AND objid::bigint = ANY(ARRAY[
             hashtext($1)::bigint & 4294967295, hashtext($2)::bigint & 4294967295
           ])`,
      [admittedTask.id, admittedExport.id],
    );
    expect(new Set(locks.rows.map(({ pid }) => pid)).size).toBe(2);
    const frame = await json<{ jobId: string }>(
      await api(shotPath + '/frames', {
        ...request(),
        baseRevision: video.revision,
        candidateId: video.id,
        target: { timestampSeconds: 0 },
      }),
      202,
    );

    // A fully checked-out pool exposes the circular wait before its 5-second acquisition timeout.
    const command = await vi.waitFor(
      () => {
        expect(
          production.waitingCount,
          'dispatch is waiting for its own transaction connection',
        ).toBe(0);
        const found = f.mediaCommands.find(
          ({ operation, inputs }) =>
            operation === 'frames.extract' && inputs[0]?.assetId === videoId,
        );
        expect(found).toBeDefined();
        return found!;
      },
      { timeout: 2000, interval: 20 },
    );
    expect(
      (await f.pool.query('SELECT state FROM mio_drama_tasks WHERE id=$1', [frame.jobId])).rows,
    ).toEqual([{ state: 'running' }]);
    expect(
      (
        await f.pool.query(
          `SELECT state FROM mio_drama_tasks WHERE id=$1
           UNION ALL SELECT state FROM mio_drama_exports WHERE id=$2`,
          [admittedTask.id, admittedExport.id],
        )
      ).rows,
    ).toEqual([{ state: 'running' }, { state: 'running' }]);

    await f.receiveMedia({
      version: MEDIA_VERSION,
      type: 'media.result',
      messageId: randomUUID(),
      commandId: command.messageId,
      jobId: command.jobId,
      attemptId: command.attemptId,
      attempt: command.attempt,
      state: 'failed',
      errorCode: 'INPUT_INVALID',
    });
    f.drama.wake('dispatch');
    await vi.waitFor(async () => {
      expect(await json(await api(shotPath + '/frames/' + frame.jobId))).toMatchObject({
        state: 'failed',
        errorCode: 'INPUT_INVALID',
      });
    });
    modelRelease.resolve();
    archiveRelease.resolve();
    await vi.waitFor(async () => {
      expect(
        await json(await api(projectPath(scriptProject.project.id) + '/tasks/' + admittedTask.id)),
      ).toMatchObject({ state: 'succeeded' });
    });
    await observe(episode.id, admittedExport.id);
  } finally {
    modelRelease.resolve();
    archiveRelease.resolve();
  }
});

it('reclaims a private ZIP whose PUT crosses episode deletion, without publishing an asset or history', async () => {
  const { project, episode } = await scene();
  const firstShot = await shot(episode.id);
  await final(firstShot, await f.uploadOriginal('待迟到.png', 'image/png', image), 'image');
  const arrived = Promise.withResolvers<string>(),
    release = Promise.withResolvers<void>();
  const put = f.archiveTransport.getMockImplementation()!;
  f.archiveTransport.mockImplementationOnce(async (key, input, sha256) => {
    arrived.resolve(key);
    await release.promise;
    return put(key, input, sha256);
  });
  const pending = await json<Export>(await api(exportPath(episode.id), request()), 202);
  try {
    const key = await arrived.promise;
    const current = await currentEpisode(project.id, episode.id);
    await json(await api(episodePath(episode.id), { baseRevision: current.revision }, 'DELETE'));
    await json(await api(exportPath(episode.id) + '/' + pending.id), 404);
    release.resolve();
    await vi.waitFor(
      async () => {
        expect(f.stored.has(key)).toBe(false);
        expect(f.objects.delete).toHaveBeenCalledWith(key, expect.anything());
        expect(
          (await f.pool.query('SELECT id FROM mio_assets WHERE id=$1', [pending.id])).rows,
        ).toEqual([]);
        expect(
          (await f.pool.query('SELECT state FROM mio_asset_gc_objects WHERE object_key=$1', [key]))
            .rows,
        ).toEqual([{ state: 'deleted' }]);
      },
      { timeout: 8000 },
    );
  } finally {
    release.resolve();
  }
  expect(
    (await f.pool.query('SELECT id FROM mio_asset_history WHERE asset_id=$1', [pending.id])).rows,
  ).toEqual([]);
});

it('recovers a lost ZIP acknowledgement after reload from exactly one stored object', async () => {
  const { project, episode } = await scene();
  const firstShot = await shot(episode.id);
  await final(firstShot, await f.uploadOriginal('丢回执.png', 'image/png', image), 'image');
  const transport = f.archiveTransport.getMockImplementation()!;
  const originalHead = f.objects.head.getMockImplementation()!;
  let archiveKey = '';
  f.archiveTransport.mockImplementationOnce(async (key, input, sha256) => {
    archiveKey = key;
    await transport(key, input, sha256);
    throw new Error('injected lost upload receipt');
  });
  f.objects.head.mockImplementation(async (key) => {
    if (key === archiveKey) throw new Error('injected first observation loss');
    return originalHead(key);
  });
  const input = request();
  try {
    const admitted = await json<Export>(await api(exportPath(episode.id), input), 202);
    expect(await observe(episode.id, admitted.id, 'unknown')).toMatchObject({
      errorCode: 'JIANYING_EXPORT_RECEIPT_UNKNOWN',
      assetId: null,
    });
    f.objects.head.mockImplementation(originalHead);
    await f.reload();
    const ready = await observe(episode.id, admitted.id);
    expect(f.archiveTransport.mock.calls.filter(([key]) => key === archiveKey)).toHaveLength(1);
    expect(await json(await api(exportPath(episode.id), input), 202)).toEqual(ready);
    expect(await resolve(project.id, ready.assetId!)).toMatchObject({ available: true });
  } finally {
    f.objects.head.mockImplementation(originalHead);
  }
});

it('records manual composition saves independently of the project revision', async () => {
  const { project, episode } = await scene();
  await shot(episode.id);
  await start(project.id, episode.id);
  const draft = await composition(episode.id);
  await f.pool.query('UPDATE mio_drama_projects SET content_edited_at=NULL WHERE id=$1', [
    project.id,
  ]);
  await save(draft, { name: '调整剪辑' });
  expect(
    (
      await f.pool.query('SELECT revision,content_edited_at FROM mio_drama_projects WHERE id=$1', [
        project.id,
      ])
    ).rows,
  ).toEqual([{ revision: project.revision, content_edited_at: expect.any(Date) }]);
});
