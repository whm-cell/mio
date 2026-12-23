import { createHash, randomUUID } from 'node:crypto';
import { MEDIA_PROFILE, MEDIA_VERSION, mediaObjectPrefix } from '@mio/compute-contracts';
import type { MediaCommand, MediaManifest, MediaResult } from '@mio/compute-contracts';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { CompositionFields } from '../../src/drama/composition-contracts.ts';
import { CompositionMediaStore } from '../../src/drama/composition-media.ts';
import type { EpisodeRow, ProjectRow } from '../../src/drama/contracts.ts';
import { syncDramaReferences } from '../../src/drama/references.ts';
import type { DramaMedia } from '../../src/drama/shot-media-contracts.ts';
import { dramaFixture } from './fixture.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
let media: DramaMedia | undefined;
const stepRender = CompositionMediaStore.prototype.round;
beforeAll(async () => {
  vi.spyOn(CompositionMediaStore.prototype, 'round').mockImplementation(async (port) => {
    media = port;
  });
  f = await dramaFixture({ imports: true, media: true });
  await vi.waitFor(() => expect(media).toBeDefined());
}, 45000);
afterAll(async () => f?.close());

const call = (
  path: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
  cookie = f.owner.cookie,
) => f.api('/api/v1' + path, body, cookie, method);
const request = () => ({ requestId: randomUUID() });
const renders = (id: string) => `/drama-compositions/${id}/renders`;
type Composition = CompositionFields & { id: string; revision: number };
type Render = {
  id: string;
  version: number;
  assetId: string | null;
  state: string;
  errorCode: string | null;
};
type Waveform = {
  jobId: string;
  state: string;
  peaks: number[] | null;
  durationSeconds: number | null;
  errorCode: string | null;
};

async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json() as Promise<T>;
}

async function scene() {
  const project = await json<ProjectRow>(
    await call('/drama-projects', {
      ...request(),
      name: '渲染工程',
      aspectRatio: '16:9',
      creationMode: 'dialogue',
      visualStyle: '水墨',
    }),
    201,
  );
  const episode = await json<EpisodeRow>(
    await call(`/drama-projects/${project.id}/episodes`, {
      ...request(),
      episodeNumber: 1,
      title: '第一集',
    }),
    201,
  );
  await json(
    await call(`/drama-episodes/${episode.id}/shots`, {
      ...request(),
      shotNumber: 1,
      description: '画面起始',
      framing: '中景',
      cameraMotion: '固定机位',
      angle: '平视拍摄',
      composition: '中心构图',
      durationSeconds: 4,
    }),
    201,
  );
  const current = (
    await f.pool.query<{ revision: number }>(
      'SELECT revision FROM mio_drama_episodes WHERE id=$1',
      [episode.id],
    )
  ).rows[0]!;
  await json(
    await call(`/drama-episodes/${episode.id}/start-edit`, {
      ...request(),
      baseRevision: current.revision,
    }),
  );
  return { project, episode };
}

const newComposition = async (episode: EpisodeRow) =>
  json<Composition>(
    await call(`/drama-episodes/${episode.id}/compositions`, {
      ...request(),
      name: '竖屏片',
      aspectRatio: '9:16',
      resolution: '720p',
    }),
    201,
  );

const save = async (composition: Composition, fields: Partial<CompositionFields>) =>
  json<Composition>(
    await call(
      `/drama-compositions/${composition.id}`,
      { ...request(), baseRevision: composition.revision, ...fields },
      'PATCH',
    ),
  );

async function draft(episode: EpisodeRow, assetId: string) {
  const composition = await newComposition(episode);
  return save(composition, {
    timeline: [
      {
        kind: 'video',
        track: 0,
        assetId,
        startSeconds: 0,
        durationSeconds: 2,
        sourceStartSeconds: 0,
        hasAudio: false,
        visualTransform: { x: 0, y: 0, scale: 1, rotation: 0, fit: 'contain' },
      },
      {
        kind: 'audio',
        track: 0,
        assetId,
        startSeconds: 0,
        durationSeconds: 2,
        volume: 0,
        muted: false,
      },
      { kind: 'subtitle', track: 0, startSeconds: 0, durationSeconds: 2, text: '保留字幕' },
    ],
    trackSettings: [{ kind: 'audio', index: 0, volume: 0, hidden: false }],
    subtitleStyle: { outline: 0, margin: 0 },
  });
}

async function advance() {
  await stepRender.call(f.dramaStore.compositionMedia, media!);
}

async function nextCommand(operation: MediaCommand['operation'], offset: number) {
  await vi.waitFor(
    () =>
      expect(f.mediaCommands.slice(offset).filter((c) => c.operation === operation)).toHaveLength(
        1,
      ),
    { timeout: 5000 },
  );
  return f.mediaCommands.slice(offset).find((c) => c.operation === operation)!;
}

function object(key: string, text: string) {
  const bytes = Buffer.from(text);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const etag = `fixture-${sha256}`;
  f.stored.set(key, { bytes, sha256, etag });
  return { key, etag, sha256, sizeBytes: bytes.length };
}

function eventBase(command: MediaCommand) {
  return {
    version: MEDIA_VERSION,
    type: 'media.result',
    messageId: randomUUID(),
    commandId: command.messageId,
    jobId: command.jobId,
    attemptId: command.attemptId,
    attempt: command.attempt,
  } as const;
}

async function workerSuccess(command: MediaCommand) {
  const prefix = mediaObjectPrefix(command.jobId, command.attemptId);
  const name = 'composition.mp4';
  const manifest: MediaManifest = {
    version: MEDIA_VERSION,
    profile: MEDIA_PROFILE,
    jobId: command.jobId,
    attemptId: command.attemptId,
    operation: command.operation,
    ...(command.operation === 'audio.waveform'
      ? {
          files: [],
          data: {
            waveform: [0, 0.25, 0.8],
            probe: {
              durationSeconds: 2,
              format: 'mp4',
              hasVideo: true,
              hasAudio: true,
              width: 320,
              height: 180,
              rotation: 0,
              sampleAspectRatio: '1:1',
              videoCodec: 'h264',
              audioCodec: 'aac',
              sampleRate: 48000,
              channels: 2,
              fps: 30,
            },
          },
        }
      : {
          files: [
            {
              ...object(prefix + name, `accepted MP4 receipt for ${command.jobId}`),
              name,
              role: 'primary',
              contentType: 'video/mp4',
            },
            {
              ...object(prefix + 'poster.jpg', `accepted JPEG receipt for ${command.jobId}`),
              name: 'poster.jpg',
              role: 'poster',
              contentType: 'image/jpeg',
            },
          ],
          data: {},
        }),
  };
  const completed: MediaResult = {
    ...eventBase(command),
    state: 'succeeded',
    manifest: object(prefix + 'manifest.json', JSON.stringify(manifest)),
  };
  await f.receiveMedia(completed);
  return completed;
}

it('freezes portrait geometry and detached original audio, then retains independent rendered versions across archive', async () => {
  const { project, episode } = await scene();
  const source = await f.uploadOriginal('wide.mp4', 'video/mp4', Buffer.from('wide media fixture'));
  let composition = await draft(episode, source);
  const input = { ...request(), baseRevision: composition.revision };
  const first = await json<Render>(await call(renders(composition.id), input), 202);
  expect(first).toMatchObject({ version: 1, state: 'pending', assetId: null });
  const renderInputs = async () =>
    (
      await f.pool.query(
        'SELECT asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2 AND holder_id=$3',
        [
          f.owner.userId,
          'drama_project:' + project.id,
          `episode/${episode.id}/render/${first.id}/task/inputs`,
        ],
      )
    ).rows;
  expect(await renderInputs()).toEqual([{ asset_id: source }]);
  expect(await json(await call(renders(composition.id), input), 202)).toEqual(first);
  expect(
    await json(
      await call(renders(composition.id), { ...input, baseRevision: input.baseRevision + 1 }),
      409,
    ),
  ).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
  composition = await save(composition, { aspectRatio: '1:1', name: '方形成片' });
  let offset = f.mediaCommands.length;
  await advance();
  const firstNative = await nextCommand('composition.render', offset);
  expect(firstNative.inputs.map(({ assetId }) => assetId)).toEqual([source]);
  expect(firstNative.parameters).toMatchObject({
    aspectRatio: '9:16',
    resolution: '720p',
    durationSeconds: 2,
    tracks: expect.arrayContaining([{ kind: 'audio', index: 0, volume: 0, hidden: false }]),
    items: [
      {
        kind: 'video',
        inputIndex: 0,
        startSeconds: 0,
        sourceStartSeconds: 0,
        muted: true,
        transform: { x: 0, y: 0, fit: 'contain' },
      },
      { kind: 'audio', inputIndex: 0, volume: 0, muted: false },
      { kind: 'subtitle', text: '保留字幕', style: { outline: 0, margin: 0 } },
    ],
  });
  const firstReceipt = await workerSuccess(firstNative);
  await f.receiveMedia(firstReceipt);
  await advance();
  const savedOne = await json<Render>(await call(`${renders(composition.id)}/${first.id}`));
  expect(await renderInputs()).toEqual([]);
  expect(savedOne).toMatchObject({ version: 1, state: 'succeeded', assetId: expect.any(String) });

  const second = await json<Render>(
    await call(renders(composition.id), { ...request(), baseRevision: composition.revision }),
    202,
  );
  offset = f.mediaCommands.length;
  await advance();
  const secondNative = await nextCommand('composition.render', offset);
  expect(secondNative.parameters).toMatchObject({ aspectRatio: '1:1' });
  const queued = await json<Render>(
    await call(renders(composition.id), { ...request(), baseRevision: composition.revision }),
    202,
  );
  await json(
    await call(`/drama-projects/${project.id}`, { baseRevision: project.revision }, 'DELETE'),
  );
  await workerSuccess(secondNative);
  await advance();
  await advance();
  const savedTwo = await json<Render>(await call(`${renders(composition.id)}/${second.id}`));
  expect(savedTwo).toMatchObject({ version: 2, state: 'succeeded', assetId: expect.any(String) });
  expect(savedTwo.assetId).not.toBe(savedOne.assetId);
  expect(await json(await call(`${renders(composition.id)}/${queued.id}`))).toMatchObject({
    state: 'conflicted',
    errorCode: 'PROJECT_ARCHIVED',
  });
  expect(
    f.mediaCommands.slice(offset).filter((c) => c.operation === 'composition.render'),
  ).toHaveLength(1);
  const overview = await json<{ media: { films: { assetId: string }[] } }>(
    await call(`/drama-projects/${project.id}/overview`),
  );
  expect(overview.media.films.map(({ assetId }) => assetId)).toEqual([
    savedTwo.assetId,
    savedOne.assetId,
  ]);
  expect(
    await json(
      await call(`${renders(composition.id)}/${first.id}`, undefined, 'GET', f.other.cookie),
      404,
    ),
  ).toMatchObject({ error: { code: 'COMPOSITION_RENDER_NOT_FOUND' } });
  const rows = (
    await f.pool.query(
      `SELECT id,asset_id,producer_kind,business_task_id,display_prompt FROM mio_asset_history
     WHERE context_id=$1 ORDER BY history_seq`,
      [composition.id],
    )
  ).rows;
  expect(rows).toMatchObject([
    {
      asset_id: savedOne.assetId,
      producer_kind: 'compute.media',
      business_task_id: firstNative.jobId,
      display_prompt: null,
    },
    {
      asset_id: savedTwo.assetId,
      producer_kind: 'compute.media',
      business_task_id: secondNative.jobId,
      display_prompt: null,
    },
  ]);
  await json(await call('/asset-history/deletions', { ...request(), historyIds: [rows[0]!.id] }));
  expect(
    await json(
      await call('/assets/resolve', {
        assetIds: [savedOne.assetId, savedTwo.assetId],
        dramaProjectId: project.id,
      }),
    ),
  ).toMatchObject({
    assets: [
      { available: true, assetId: savedOne.assetId },
      { available: true, assetId: savedTwo.assetId },
    ],
  });
});

it('accepts native results after draft deletion, and keeps only history after episode deletion', async () => {
  const { project, episode } = await scene();
  const source = await f.uploadOriginal(
    'late.mp4',
    'video/mp4',
    Buffer.from('late source fixture'),
  );
  const composition = await draft(episode, source);
  const first = await json<Render>(
    await call(renders(composition.id), { ...request(), baseRevision: composition.revision }),
    202,
  );
  let offset = f.mediaCommands.length;
  await advance();
  const job = await nextCommand('composition.render', offset);
  await json(
    await call(
      `/drama-compositions/${composition.id}`,
      { ...request(), baseRevision: composition.revision },
      'DELETE',
    ),
  );
  await workerSuccess(job);
  await advance();
  expect(await json(await call(`${renders(composition.id)}/${first.id}`))).toMatchObject({
    state: 'succeeded',
    assetId: expect.any(String),
  });
  const next = await draft(episode, source);
  const second = await json<Render>(
    await call(renders(next.id), { ...request(), baseRevision: next.revision }),
    202,
  );
  offset = f.mediaCommands.length;
  await advance();
  const lateJob = await nextCommand('composition.render', offset);
  const current = (
    await f.pool.query<{ revision: number }>(
      'SELECT revision FROM mio_drama_episodes WHERE id=$1',
      [episode.id],
    )
  ).rows[0]!;
  await json(
    await call(`/drama-episodes/${episode.id}`, { baseRevision: current.revision }, 'DELETE'),
  );
  await workerSuccess(lateJob);
  await advance();
  expect(await json(await call(`${renders(next.id)}/${second.id}`), 404)).toMatchObject({
    error: { code: 'COMPOSITION_RENDER_NOT_FOUND' },
  });
  expect(
    (
      await f.pool.query(
        `SELECT context_id,source_deleted FROM mio_asset_history WHERE project_id=$1 ORDER BY history_seq`,
        [project.id],
      )
    ).rows,
  ).toEqual([
    { context_id: composition.id, source_deleted: true },
    { context_id: next.id, source_deleted: true },
  ]);
  expect(
    (
      await f.pool.query('SELECT id FROM mio_drama_composition_renders WHERE episode_id=$1', [
        episode.id,
      ])
    ).rows,
  ).toEqual([]);
  expect(
    (
      await f.pool.query('SELECT holder_id FROM mio_asset_holders WHERE holder_id LIKE $1', [
        `episode/${episode.id}/render/%`,
      ])
    ).rows,
  ).toEqual([]);
});

it('rebinds an unexpired upload to the draft while only automatic video inputs remain', async () => {
  const { project, episode } = await scene();
  const clip = 'leased composition clip';
  const { assetId, uploadUrl } = await json<{ assetId: string; uploadUrl: string }>(
    await call('/assets/uploads', {
      filename: 'clip.mp4',
      contentType: 'video/mp4',
      size: Buffer.byteLength(clip),
      uploadLease: true,
    }),
    201,
  );
  object(new URL(uploadUrl).pathname.slice(1), clip);
  const before = (await f.pool.query('SELECT statement_timestamp()::text AS at')).rows[0].at;
  const complete = () =>
    call('/assets/' + assetId + '/complete', {}).then((response) => json(response));
  const expiry = async () =>
    (
      await f.pool.query(
        `SELECT expires_at::text AS deadline,
      expires_at - interval '24 hours' BETWEEN $2::timestamptz AND statement_timestamp() AS timely
    FROM mio_assets WHERE id=$1`,
        [assetId, before],
      )
    ).rows[0];
  await complete();
  const original = await expiry();
  expect(original.timely).toBe(true);
  await complete();
  expect(await expiry()).toEqual(original);
  const holders = async () =>
    (
      await f.pool.query<{ holder_type: string }>(
        'SELECT holder_type FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=$2 ORDER BY holder_type',
        [f.owner.userId, assetId],
      )
    ).rows.map((row) => row.holder_type);
  await f.automaticCommands(assetId);
  expect(await holders()).toEqual(['media:input', 'media:input', 'upload_lease']);
  const library = { libraryAssetIds: [assetId] };
  const draft = await save(await newComposition(episode), library);
  const cleared = await save(draft, { libraryAssetIds: [] });
  expect(await holders()).toEqual(['media:input', 'media:input']);
  expect((await save(cleared, library)).libraryAssetIds).toEqual([assetId]);
  await f.settleAutoDerivatives(assetId);
  expect(await holders()).toEqual(['drama_project:' + project.id]);
});

it('returns waveform peaks and duration from the same private data-only job for currently held media', async () => {
  const { project, episode } = await scene();
  const video = await f.uploadOriginal(
    'voiced.mp4',
    'video/mp4',
    Buffer.from('fixture containing original audio'),
  );
  const silent = await f.uploadOriginal('silent.mp4', 'video/mp4', Buffer.from('no audio'));
  const foreign = await f.uploadOriginal(
    'foreign.mp4',
    'video/mp4',
    Buffer.from('elsewhere in the library'),
  );
  const image = await f.asset();
  const composition = await save(await newComposition(episode), {
    libraryAssetIds: [video, silent, image],
  });
  const wave = `/drama-projects/${project.id}/media-waveforms`;
  expect(await json(await call(wave, { ...request(), assetId: foreign }), 404)).toMatchObject({
    error: { code: 'ASSET_NOT_FOUND' },
  });
  expect(await json(await call(wave, { ...request(), assetId: image }), 400)).toMatchObject({
    error: { code: 'MEDIA_INPUT_INVALID' },
  });
  const input = { ...request(), assetId: video };
  let offset = f.mediaCommands.length;
  const admitted = await json<Waveform>(await call(wave, input), 202);
  expect(admitted).toMatchObject({ peaks: null, durationSeconds: null });
  const command = await nextCommand('audio.waveform', offset);
  expect(command.inputs.map(({ assetId }) => assetId)).toEqual([video]);
  expect(await json(await call(`/compute/media/${command.jobId}`), 404)).toMatchObject({
    error: { code: 'JOB_NOT_FOUND' },
  });
  await workerSuccess(command);
  const ready = await json<Waveform>(await call(wave, input));
  expect(ready).toMatchObject({
    jobId: admitted.jobId,
    state: 'succeeded',
    peaks: [0, 0.25, 0.8],
    durationSeconds: 2,
  });
  expect(await json(await call(wave, { ...input, assetId: foreign }), 409)).toMatchObject({
    error: { code: 'REQUEST_CONFLICT' },
  });
  expect(
    f.mediaCommands.slice(offset).filter((c) => c.operation === 'audio.waveform'),
  ).toHaveLength(1);
  expect(
    (await f.pool.query('SELECT id FROM mio_asset_history WHERE project_id=$1', [project.id])).rows,
  ).toEqual([]);
  expect(
    (await f.pool.query('SELECT asset_id FROM mio_media_files WHERE job_id=$1', [admitted.jobId]))
      .rows,
  ).toEqual([]);
  offset = f.mediaCommands.length;
  const unvoiced = { ...request(), assetId: silent };
  await json(await call(wave, unvoiced), 202);
  const failed = await nextCommand('audio.waveform', offset);
  await f.receiveMedia({ ...eventBase(failed), state: 'failed', errorCode: 'INPUT_INVALID' });
  expect(await json(await call(wave, unvoiced))).toMatchObject({
    state: 'failed',
    errorCode: 'INPUT_INVALID',
    peaks: null,
    durationSeconds: null,
  });
  offset = f.mediaCommands.length;
  const retry = await json<Waveform>(await call(wave, { ...request(), assetId: silent }), 202);
  expect(retry.jobId).not.toBe(failed.jobId);
  const retried = await nextCommand('audio.waveform', offset);
  expect(retried.jobId).toBe(retry.jobId);
  await workerSuccess(retried);
  expect(await json(await call(wave, unvoiced))).toMatchObject({
    jobId: failed.jobId,
    state: 'failed',
  });

  await save(composition, { libraryAssetIds: [] });
  await f.dramaStore.compositions.db.write(f.owner.userId, (client) =>
    syncDramaReferences(client, f.owner.userId, project.id, [
      {
        position: { kind: 'render', episodeId: episode.id, id: `${randomUUID()}/task/inputs` },
        assetIds: [video],
      },
    ]),
  );
  expect(await json(await call(wave, input), 404)).toMatchObject({
    error: { code: 'ASSET_NOT_FOUND' },
  });
});

it('reuses a completed waveform on refresh and only replays accepted requests after archive', async () => {
  const { project, episode } = await scene();
  const assetId = await f.uploadOriginal('clip.mp4', 'video/mp4', Buffer.from('clip with audio'));
  await save(await newComposition(episode), { libraryAssetIds: [assetId] });
  const wave = `/drama-projects/${project.id}/media-waveforms`;
  const input = { ...request(), assetId };
  const offset = f.mediaCommands.length;
  const admitted = await json<Waveform>(await call(wave, input), 202);
  await workerSuccess(await nextCommand('audio.waveform', offset));
  const ready = await json<Waveform>(await call(wave, input));
  expect(ready).toMatchObject({
    jobId: admitted.jobId,
    state: 'succeeded',
    peaks: [0, 0.25, 0.8],
    durationSeconds: 2,
  });
  const refresh = { ...request(), assetId };
  const afterSuccess = f.mediaCommands.length;
  expect(await json(await call(wave, refresh), 200)).toEqual(ready);
  await json(
    await call(`/drama-projects/${project.id}`, { baseRevision: project.revision }, 'DELETE'),
  );
  expect(await json(await call(wave, { ...request(), assetId }), 409)).toMatchObject({
    error: { code: 'PROJECT_ARCHIVED' },
  });
  expect(await json(await call(wave, input))).toEqual(ready);
  expect(await json(await call(wave, refresh))).toEqual(ready);
  expect(
    f.mediaCommands.slice(afterSuccess).filter((c) => c.operation === 'audio.waveform'),
  ).toHaveLength(0);
  expect(
    (
      await f.pool.query(
        `SELECT id FROM mio_media_jobs WHERE operation='audio.waveform' AND inputs->0->>'assetId'=$1`,
        [assetId],
      )
    ).rows,
  ).toEqual([{ id: ready.jobId }]);
});
