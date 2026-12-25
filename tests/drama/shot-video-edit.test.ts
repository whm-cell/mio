import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { MEDIA_PROFILE, MEDIA_VERSION, mediaObjectPrefix } from '@mio/compute-contracts';
import type { MediaCommand, MediaProbe } from '@mio/compute-contracts';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  customVideoAdmission,
  customVideoCapabilities,
} from '../../src/custom-providers/bridge/video.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import { CustomProviderStore } from '../../src/custom-providers/storage/index.ts';
import { writeCustomProviderPolicy } from '../../src/custom-providers/storage/policy.ts';
import { createVideoGenerationService } from '../../src/generations/video/service.ts';
import { VideoGenerationStore } from '../../src/generations/video/store.ts';
import { SEEDANCE_ARK_V25_MODEL_ID } from '../../src/generations/video/contracts.ts';
import { ShotVideoRunner } from '../../src/drama/shot-video-runner.ts';
import type { ShotRow } from '../../src/drama/storyboard-contracts.ts';
import { dramaFixture } from './fixture.ts';
import { nativeShotVideoFixture } from './shot-video-generation-fixture.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
// Each scenario gets fresh accounts and a separate media command queue. Close
// the app after the native video port and bindings registered by stage().
beforeEach(async () => {
  f = await dramaFixture({ imports: true, media: true });
  onTestFinished(f.close);
}, 45_000);

type EditTask = {
  id: string;
  state: string;
  errorCode: string | null;
  output: { jobId: string; candidateIds: string[] }[];
};
const requestId = () => ({ requestId: randomUUID() });
const shotPath = (id: string) => `/api/v1/drama-shots/${id}`;
const mp4 = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');

async function json<T>(response: Response, code = 200) {
  expect(response.status, await response.clone().text()).toBe(code);
  return (await response.json()) as T;
}

async function stage(options: Parameters<typeof nativeShotVideoFixture>[1] = {}) {
  const native = await nativeShotVideoFixture(f, { owner: f.owner, ...options, integrated: true });
  onTestFinished(native.close);
  const sceneKey =
    native.rawModelId === 'happyhorse-1.0-video-edit'
      ? 'video.smart_upscale_1080p'
      : 'video.smart_upscale_4k';
  await f.pool.query('INSERT INTO mio_provider_scene_bindings(scene_key,enabled) VALUES($1,true)', [
    sceneKey,
  ]);
  onTestFinished(async () => {
    await f.pool.query('DELETE FROM mio_provider_scene_bindings WHERE scene_key=$1', [sceneKey]);
  });
  await f.pool.query(
    'INSERT INTO mio_provider_scene_binding_models(scene_key,priority,raw_model_id) VALUES($1,0,$2)',
    [sceneKey, native.rawModelId],
  );
  return shotWithFinal(native);
}

async function shotWithFinal(native: Awaited<ReturnType<typeof nativeShotVideoFixture>>) {
  const ownerId = native.owner.userId;
  const project = await f.dramaStore.projects.create(ownerId, {
    ...requestId(),
    name: '二次编辑',
    description: '',
    coverAssetId: null,
    narratorVoiceRef: null,
    aspectRatio: '16:9',
    creationMode: 'dialogue',
    visualStyle: '水墨',
    language: 'zh',
    notes: '',
  });
  const episode = await f.dramaStore.episodes.create(ownerId, project.id, {
    ...requestId(),
    episodeNumber: 1,
    summary: '',
    title: '验证单集',
  });
  const first = await json<ShotRow>(
    await f.api(
      `/api/v1/drama-episodes/${episode.id}/shots`,
      {
        ...requestId(),
        shotNumber: 1,
        description: '有字幕的原视频',
        durationSeconds: 4,
        framing: '中景',
        cameraMotion: '固定机位',
        angle: '平视拍摄',
        composition: '中心构图',
      },
      native.owner.cookie,
    ),
    201,
  );
  const source = await f.uploadOriginal('源镜头.mp4', 'video/mp4', mp4, native.owner);
  const editor = f.dramaStore.storyboardEditor;
  const candidate = await editor.addCandidate(ownerId, first.id, {
    ...requestId(),
    baseRevision: first.revision,
    assetId: source,
    mediaType: 'video',
    source: 'project_upload',
  });
  await editor.final(ownerId, first.id, {
    ...requestId(),
    baseRevision: candidate.revision,
    candidateId: candidate.id,
    mediaType: 'video',
  });
  const current = () => f.dramaStore.storyboards.findShot(f.pool, ownerId, first.id);
  const shot = await current();
  const path = `${shotPath(shot.id)}/candidate-edits`;
  const submit = (input: unknown) => f.api(path, input, native.owner.cookie);
  const edit = {
    ...requestId(),
    baseRevision: shot.revision,
    candidateId: candidate.id,
  };
  const subtitle = {
    ...edit,
    mode: 'subtitle_remove',
    modelRef: native.modelRef,
    expectedCapabilitiesVersion: native.capabilitiesVersion,
  };
  const observe = async (task: Pick<EditTask, 'id'>) =>
    json<EditTask>(
      await f.api(
        `/api/v1/drama-projects/${project.id}/tasks/${task.id}`,
        undefined,
        native.owner.cookie,
      ),
    );
  return {
    native,
    project,
    episode,
    ownerId,
    shot,
    source,
    candidate,
    path,
    submit,
    edit,
    subtitle,
    current,
    observe,
  };
}

async function nextMedia(
  s: Awaited<ReturnType<typeof stage>>,
  operation: MediaCommand['operation'],
  assetId?: string,
) {
  return vi.waitFor(
    async () => {
      await s.native.advance();
      const item = f.mediaCommands.find(
        (command) =>
          command.operation === operation &&
          (assetId === undefined || command.inputs.some(({ assetId: input }) => input === assetId)),
      );
      expect(item).toBeDefined();
      return item!;
    },
    { timeout: 14_000, interval: 75 },
  );
}

function mediaResult(command: MediaCommand) {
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

async function publishMedia(command: MediaCommand, probe?: MediaProbe, scenes?: number[]) {
  const prefix = mediaObjectPrefix(command.jobId, command.attemptId);
  const name = command.operation === 'video.trim' ? 'trim.mp4' : 'remux.mp4';
  const file = (name: string, bytes: Buffer) => {
    const key = prefix + name;
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const etag = sha256;
    f.stored.set(key, { bytes, sha256, etag });
    return { key, sha256, etag, sizeBytes: bytes.length };
  };
  const manifest = file(
    'manifest.json',
    Buffer.from(
      JSON.stringify({
        version: MEDIA_VERSION,
        profile: MEDIA_PROFILE,
        jobId: command.jobId,
        attemptId: command.attemptId,
        operation: command.operation,
        data: probe ? { probe } : scenes ? { scenes } : {},
        files:
          probe || scenes
            ? []
            : [
                {
                  ...file(name, mp4),
                  name,
                  role: 'primary',
                  contentType: 'video/mp4',
                },
              ],
      }),
    ),
  );
  await f.receiveMedia({
    ...mediaResult(command),
    state: 'succeeded',
    manifest,
  });
}

const probe = (seconds: number, hasAudio = true): MediaProbe => ({
  durationSeconds: seconds,
  format: 'mov,mp4',
  hasVideo: true,
  hasAudio,
  width: 480,
  height: 854,
  rotation: 0,
  sampleAspectRatio: '1:1',
  videoCodec: 'h264',
  audioCodec: hasAudio ? 'aac' : null,
  sampleRate: hasAudio ? 48000 : null,
  channels: hasAudio ? 1 : null,
  fps: 30,
  sourceRanges: {
    video: { start: 0, end: seconds },
    audio: hasAudio ? { start: 0, end: seconds } : null,
  },
});

async function settle(
  { native, observe }: Awaited<ReturnType<typeof stage>>,
  task: EditTask,
  state: string,
) {
  return vi.waitFor(
    async () => {
      await native.advance();
      const current = await observe(task);
      expect(current.state).toBe(state);
      return current;
    },
    { timeout: 14_000, interval: 75 },
  );
}

async function publishRenderedProbe(
  s: Awaited<ReturnType<typeof stage>>,
  task: EditTask,
  duration: number,
  hasAudio = false,
) {
  const first = f.mediaCommands.length;
  const command = await vi.waitFor(
    async () => {
      await s.native.advance();
      const pending = f.mediaCommands
        .slice(first)
        .find(({ operation }) => operation === 'media.probe');
      expect(pending).toBeDefined();
      return pending!;
    },
    { timeout: 14_000, interval: 75 },
  );
  const jobId = (await s.observe(task)).output[0]!.jobId;
  const native = await s.native.native.get(s.native.actor, jobId);
  expect(native.outputs.filter(({ status }) => status === 'registered')).toEqual([]);
  await publishMedia(command, probe(duration, hasAudio));
  return command.inputs[0]!.assetId;
}

it('follows a recovered subtitle parent and adds one edited shot candidate', async () => {
  const s = await stage({ modelId: 'happyhorse-1.0-video-edit' });
  s.native.responses.push('succeeded', 'failed', 'succeeded');
  let next = f.mediaCommands.length;
  const task = await json<EditTask>(await s.submit(s.subtitle), 202);
  const pump = async (state: 'failed' | 'succeeded') => {
    for (let step = 0; step < 140; step++) {
      await f.pool.query(
        `UPDATE mio_video_executions e SET next_query_at=now() FROM mio_video_jobs j
         WHERE e.job_id=j.id AND j.owner_id=$1 AND e.phase IN ('ready','materializing')
           AND (j.parent_job_id IS NOT NULL OR NOT EXISTS(
             SELECT 1 FROM mio_video_jobs c JOIN mio_video_executions ce ON ce.job_id=c.id
             WHERE c.parent_job_id=j.id AND ce.phase<>'done'))`,
        [s.ownerId],
      );
      await s.native.advance();
      for (const command of f.mediaCommands.slice(next)) {
        next++;
        if (command.operation === 'scenes.detect') await publishMedia(command, undefined, [12]);
        else if (command.operation === 'media.probe') {
          const input = command.inputs[0]!;
          const child = input.key.startsWith('mio/derived/video/');
          await publishMedia(command, probe(child ? 12 : 24, !child));
        } else await publishMedia(command);
      }
      await s.native.runner.round();
      const current = await s.observe(task);
      if (current.state === state) return current;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error('subtitle edit did not settle');
  };
  const failed = await pump('failed');
  expect(failed.output).toMatchObject([{ candidateIds: [] }]);
  expect(JSON.stringify(failed)).not.toMatch(/recovery|chunks|childJobId|estimatedCost/);
  await s.native.native.recover(s.native.actor, failed.output[0]!.jobId);
  const done = await pump('succeeded');
  expect(done.output[0]!.candidateIds).toHaveLength(1);
  expect(JSON.stringify(done)).not.toMatch(/recovery|chunks|childJobId|estimatedCost/);
  await s.native.runner.round();
  expect((await s.observe(task)).output).toEqual(done.output);
  expect(s.native.submissions).toHaveLength(3);
  expect((await s.current()).finalVideoCandidateId).toBe(s.candidate.id);
}, 30_000);

it('submits native 1080p edits for a held candidate, isolates the region and preserves the final choice', async () => {
  const s = await stage({ modelId: 'happyhorse-1.0-video-edit' });
  const base = s.subtitle;
  for (const conflicting of [
    { modelRef: null },
    { modelRef: base.modelRef },
    { expectedCapabilitiesVersion: null },
    { expectedCapabilitiesVersion: base.expectedCapabilitiesVersion },
    { sceneKey: 'video.smart_upscale_1080p' },
    { region: {} },
  ]) {
    expect(
      await json(
        await s.submit({ ...s.edit, mode: 'upscale', resolution: '1080p', ...conflicting }),
        400,
      ),
    ).toMatchObject({ error: { code: 'BODY_INVALID' } });
  }
  expect(await json(await s.submit({ ...s.edit, mode: 'subtitle_remove' }), 400)).toMatchObject({
    error: { code: 'BODY_INVALID' },
  });
  const invalid = await s.submit({ ...base, region: { x: 0.9, y: 0.8, width: 0.2, height: 0.1 } });
  expect(invalid.status).toBe(400);
  expect(await json(await f.api(s.path, base, f.other.cookie), 404)).toMatchObject({
    error: { code: 'SHOT_NOT_FOUND' },
  });
  expect(await json(await s.submit({ ...base, candidateId: randomUUID() }), 404)).toMatchObject({
    error: { code: 'CANDIDATE_NOT_FOUND' },
  });
  expect(
    await json(await s.submit({ ...base, baseRevision: s.edit.baseRevision - 1 }), 409),
  ).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
  const input = { ...base, region: { x: 0.1, y: 0.8, width: 0.7, height: 0.15 } };
  const task = await json<EditTask>(await s.submit(input), 202);
  const sourceProbe = await nextMedia(s, 'media.probe', s.source);
  expect(s.native.submissions).toHaveLength(0);
  await publishMedia(sourceProbe, probe(4.25));
  await publishRenderedProbe(s, task, 4.25, true);
  const done = await settle(s, task, 'succeeded');
  const [candidateId] = done.output[0]!.candidateIds;
  expect(s.native.submissions).toHaveLength(1);
  expect(s.native.submissions[0]).toMatchObject({
    input: {
      prompt: expect.stringContaining('横向 10.0%〜80.0%'),
      media: [{ type: 'video', url: expect.stringContaining(s.source) }],
    },
    parameters: { resolution: '1080P', audio_setting: 'origin' },
  });
  expect(s.native.submissions[0]?.parameters).not.toHaveProperty('duration');
  expect(s.native.submissions[0]?.parameters).not.toHaveProperty('ratio');
  expect(
    await json(await f.api(`${shotPath(s.shot.id)}/candidates`, undefined, s.native.owner.cookie)),
  ).toMatchObject({
    items: expect.arrayContaining([
      expect.objectContaining({
        id: candidateId,
        source: 'edited',
        displayPrompt: null,
        generation: null,
      }),
    ]),
  });
  expect((await s.current()).finalVideoCandidateId).toBe(s.candidate.id);
  expect(await json(await s.submit(input), 202)).toMatchObject({ id: task.id });
  const upscaleInput = {
    ...s.edit,
    ...requestId(),
    baseRevision: (await s.current()).revision,
    mode: 'upscale',
    resolution: '1080p',
  };
  const upscale = await json<EditTask>(await s.submit(upscaleInput), 202);
  expect(upscale).toMatchObject({ modelRef: null, sceneKey: 'video.smart_upscale_1080p' });
  expect((await settle(s, upscale, 'succeeded')).output[0]?.candidateIds).toHaveLength(1);
  expect(await json(await s.submit(upscaleInput), 202)).toMatchObject({ id: upscale.id });
  expect(s.native.submissions).toHaveLength(2);
  expect(s.native.submissions[1]).toMatchObject({
    input: { prompt: expect.stringContaining('超清修复至 1080P') },
    parameters: { resolution: '1080P', audio_setting: 'origin' },
  });
  expect(
    f.mediaCommands.filter(
      ({ operation, inputs }) => operation === 'media.probe' && inputs[0]?.assetId === s.source,
    ),
  ).toHaveLength(1);
  expect((await s.current()).finalVideoCandidateId).toBe(s.candidate.id);
  await checkSameLevel1080p(await shotWithFinal(s.native));
}, 28_000);

async function checkSameLevel1080p(s: Awaited<ReturnType<typeof stage>>) {
  const submitted = s.native.submissions.length;
  const task = await json<EditTask>(
    await s.submit({ ...s.edit, mode: 'upscale', resolution: '1080p' }),
    202,
  );
  await publishMedia(await nextMedia(s, 'media.probe', s.source), {
    ...probe(4),
    width: 1080,
    height: 1440,
  });
  expect(await settle(s, task, 'failed')).toMatchObject({
    errorCode: 'VIDEO_UPSCALE_ALREADY_AT_TARGET',
    output: [{ candidateIds: [] }],
  });
  expect(s.native.submissions).toHaveLength(submitted);
  const subtitle = await json<EditTask>(await s.submit({ ...s.subtitle, ...requestId() }), 202);
  await publishRenderedProbe(s, subtitle, 4, true);
  expect((await settle(s, subtitle, 'succeeded')).output[0]?.candidateIds).toHaveLength(1);
  expect(s.native.submissions).toHaveLength(submitted + 1);
  expect((await s.current()).finalVideoCandidateId).toBe(s.candidate.id);
}

async function rejectCustomSeedanceEdit(s: Awaited<ReturnType<typeof stage>>) {
  const custom = new CustomProviderStore(f.pool, {
    masterKeyId: 'shot-video-edit',
    masterKey: randomBytes(32),
  });
  await writeCustomProviderPolicy(f.pool, {
    enabled: true,
    expectedRevision: 0,
    updatedBy: 'shot-video-edit',
  });
  const card = await custom.createProvider(s.ownerId, {
    displayName: 'Ark relay',
    baseUrl: 'https://relay.example.com/v1',
    authMode: 'bearer',
    defaultProtocol: 'openai-chat',
    apiKey: 'synthetic-video-key',
  });
  const { model } = await custom.createModel(s.ownerId, card.id, {
    rawModelId: 'doubao-seedance-2.0',
    usage: 'video',
    driver: 'volcengine-ark-videos',
    operation: 'video.generate',
    submitPath: '/contents/generations/tasks',
  });
  const videos = createVideoGenerationService(
    new VideoGenerationStore(f.pool),
    () => ({
      videoAdmission: (actor, ref) => customVideoAdmission(custom, actor.userId, ref, true),
      videoCapabilities: (actor, ref) => customVideoCapabilities(custom, actor.userId, ref, true),
    }),
    { signal: new AbortController().signal, wake: vi.fn() },
  );
  onTestFinished(videos.close);
  onTestFinished(f.installDramaVideoPort(videos));
  const { modelRef } = model;
  const caps = await videos.capabilities(s.native.actor, modelRef);
  expect(caps.modes.find(({ mode }) => mode === 'video_ref')).toMatchObject({
    supported: true,
    parameters: { resolutions: expect.arrayContaining(['4k']), generateAudio: true },
  });
  const input = {
    ...s.edit,
    mode: 'upscale',
    resolution: '4k',
    modelRef,
    expectedCapabilitiesVersion: caps.capabilitiesVersion,
  };
  expect(await json(await s.submit(input), 400)).toMatchObject({
    error: { code: 'BODY_INVALID' },
  });
  const tasks = await f.pool.query(
    'SELECT id FROM mio_drama_tasks WHERE owner_id=$1 AND request_id=$2',
    [s.ownerId, input.requestId],
  );
  expect(tasks.rowCount).toBe(0);
  await s.native.advance();
  expect(s.native.submissions).toHaveLength(0);
}

it('rejects a custom Ark namesake, restores 4K aspect and audio, and retires native and queued video_ref outputs', async () => {
  const s = await stage({ durationOptions: [7, 8, 10] });
  await rejectCustomSeedanceEdit(s);
  const pauseDispatch = f.installDramaVideoPort(s.native.native);
  const task = await json<EditTask>(
    await s.submit({ ...s.edit, mode: 'upscale', resolution: '4k' }),
    202,
  );
  expect(task).toMatchObject({ modelRef: null, sceneKey: 'video.smart_upscale_4k' });
  await publishMedia(await nextMedia(s, 'media.probe', s.source), probe(7.75));
  await publishRenderedProbe(s, task, 7.7);
  const remux = await nextMedia(s, 'audio.remux', s.source);
  expect(s.native.submissions[0]).toMatchObject({
    resolution: '4k',
    ratio: 'adaptive',
    duration: 8,
    generate_audio: false,
    content: [
      { type: 'text', text: expect.stringContaining('4K') },
      { type: 'video_url', video_url: { url: expect.stringContaining(s.source) } },
    ],
  });
  expect(remux.parameters).toEqual({ sourceDurationSeconds: 7.7 });
  expect(await s.observe(task)).toMatchObject({ state: 'running', output: [{ candidateIds: [] }] });
  const historyQuery = () =>
    f.pool.query<{ asset_id: string; producer_kind: string; display_prompt: string | null }>(
      'SELECT asset_id,producer_kind,display_prompt FROM mio_asset_history WHERE project_id=$1',
      [s.project.id],
    );
  await f.receiveMedia({
    ...mediaResult(remux),
    state: 'reconciling',
    errorCode: 'PROCESS_UNKNOWN',
  });
  const jobId = (await s.observe(task)).output[0]!.jobId;
  await f.pool.query(
    "UPDATE mio_video_executions SET next_query_at=now() WHERE job_id=$1 AND phase='materializing'",
    [jobId],
  );
  await s.native.advance();
  expect(await s.native.native.get(s.native.actor, jobId)).toMatchObject({
    state: 'materializing',
  });
  expect(await s.observe(task)).toMatchObject({
    state: 'running',
    output: [{ jobId, status: 'processing', candidateIds: [] }],
  });
  expect((await historyQuery()).rows).toEqual([]);
  await publishMedia(remux);
  const done = await settle(s, task, 'succeeded');
  const [id] = done.output[0]!.candidateIds;
  const {
    rows: [output],
  } = await f.pool.query<{ asset_id: string }>(
    'SELECT asset_id FROM mio_drama_shot_candidates WHERE id=$1',
    [id],
  );
  expect(output?.asset_id).not.toBe(remux.inputs[0]!.assetId);
  expect((await historyQuery()).rows).toEqual([
    { asset_id: output!.asset_id, producer_kind: 'video', display_prompt: null },
  ]);
  const history = await json(
    await f.api(shotPath(s.shot.id) + '/generation-history', undefined, s.native.owner.cookie),
  );
  expect(history).toMatchObject({
    items: [{ assetId: output!.asset_id, displayPrompt: null }],
  });
  expect(JSON.stringify(history)).not.toContain('超清修复至');
  expect(s.native.submissions).toHaveLength(1);
  expect(
    f.mediaCommands.filter(
      ({ operation, inputs }) => operation === 'audio.remux' && inputs[1]?.assetId === s.source,
    ),
  ).toHaveLength(1);
  expect((await s.current()).finalVideoCandidateId).toBe(s.candidate.id);
  // A verified remux schedules its own derivatives. Close those independent inputs first.
  const derivatives = await vi.waitFor(
    () => {
      const jobs = f.mediaCommands.filter(
        (command) =>
          command.operation === 'video.derivatives' &&
          command.inputs[0]!.assetId === output!.asset_id,
      );
      expect(jobs).toHaveLength(2);
      return jobs;
    },
    { timeout: 5000 },
  );
  for (const job of derivatives) await f.receiveMedia({ ...mediaResult(job), state: 'cancelled' });
  await purgeEditedVideo(s, output!.asset_id);
  pauseDispatch();
  for (const state of ['succeeded', 'failed', 'conflicted'] as const)
    await checkQueuedEdit(await shotWithFinal(s.native), state);
  f.installDramaVideoPort(s.native.native);
  await checkFailedRemux(await shotWithFinal(s.native));
}, 26_000);

async function holders(ownerId: string, assetId: string) {
  const { rows } = await f.pool.query<{ holder_type: string }>(
    'SELECT holder_type FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=$2 ORDER BY holder_type',
    [ownerId, assetId],
  );
  return rows.map((row) => row.holder_type);
}

async function purgeEditedVideo(s: Awaited<ReturnType<typeof stage>>, assetId: string) {
  const { ownerId, project, native } = s;
  const storage = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  expect(await holders(ownerId, assetId)).toEqual(['drama_project:' + project.id, 'history']);
  const { revision } = await f.dramaStore.projects.get(ownerId, project.id);
  await f.dramaStore.projects.purge(ownerId, project.id, {
    ...requestId(),
    baseRevision: revision,
  });
  const { usedBytes, objectCount } = await storage.usage(ownerId);
  expect(objectCount).toBe(1);
  expect(usedBytes).toBeGreaterThan(0);
  const history = await f.pool.query<{ id: string }>(
    'SELECT id FROM mio_asset_history WHERE owner_id=$1 AND asset_id=$2',
    [ownerId, assetId],
  );
  await json(
    await f.api(
      '/api/v1/asset-history/deletions',
      {
        ...requestId(),
        historyIds: [history.rows[0]!.id],
      },
      native.owner.cookie,
    ),
  );
  expect(await storage.usage(ownerId)).toMatchObject({ usedBytes, objectCount });
  expect(
    await json(await f.api('/api/v1/recycle-bin/empty', requestId(), native.owner.cookie)),
  ).toEqual({ purgedBatchCount: 1 });
  expect(await storage.usage(ownerId)).toMatchObject({ usedBytes: 0, objectCount: 0 });
}

async function checkQueuedEdit(
  s: Awaited<ReturnType<typeof stage>>,
  state: 'succeeded' | 'failed' | 'conflicted',
) {
  const { ownerId, native } = s;
  const runner = new ShotVideoRunner(
    f.dramaStore.shotVideos,
    () => native.native,
    () => f.dramaMedia,
  );
  const receipt = await f.dramaStore.shotVideos.create(
    ownerId,
    { shotId: s.shot.id },
    { ...s.edit, mode: 'upscale', resolution: '4k' },
    {
      ...native.native,
      async planUpscaleForBusiness(...args) {
        const scene = await native.native.planUpscaleForBusiness(...args);
        return {
          ...scene,
          modelRef: native.modelRef,
          expectedCapabilitiesVersion: native.capabilitiesVersion,
        };
      },
    },
  );
  // Before native upscale, queued edits owned their probes and published only at shot settlement.
  await f.pool.query(
    `UPDATE mio_drama_tasks t SET scene_key=NULL, model_ref=$3, input=jsonb_set(t.input #- '{targets,0,request,sceneKey}',
        '{edit}', jsonb_build_object('assetId',a.id,'key',a.raw_key,'requestId',gen_random_uuid(),
          'postprocessRequestId',gen_random_uuid(),'ratios',ARRAY['adaptive'],'durations',ARRAY[7]))
        FROM mio_assets a WHERE t.id=$1 AND t.state='pending' AND a.id=$2`,
    [receipt.id, s.source, native.modelRef],
  );
  await runner.round();
  await publishMedia(await nextMedia(s, 'media.probe', s.source), probe(7, false));
  await runner.round();
  const jobId = (await s.observe(receipt)).output[0]!.jobId;
  await native.advanceNative();
  await native.advanceNative();
  const {
    rows: [result],
  } = await f.pool.query<{ asset_id: string }>(
    `SELECT o.asset_id FROM mio_video_jobs j JOIN mio_video_outputs o ON o.job_id=j.id
       WHERE j.id=$1 AND j.state='completed' AND j.command#>>'{history,publish}'='false'`,
    [jobId],
  );
  expect(result).toBeDefined();
  const assetId = result!.asset_id;
  const storage = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  await storage.reconcileOwner(ownerId);
  expect(await holders(ownerId, assetId)).toEqual(['video_output']);
  await runner.round();
  const outputProbe = await nextMedia(s, 'media.probe', assetId);
  await f.receiveMedia({
    ...mediaResult(outputProbe),
    state: 'reconciling',
    errorCode: 'PROCESS_UNKNOWN',
  });
  await runner.round();
  expect((await s.observe(receipt)).state).toBe('unknown');
  await storage.reconcileOwner(ownerId);
  expect(await holders(ownerId, assetId)).toEqual(['media:input', 'video_output']);
  if (state === 'conflicted') {
    const { revision } = await f.dramaStore.projects.get(ownerId, s.project.id);
    await f.dramaStore.projects.archive(ownerId, s.project.id, revision);
  }
  if (state === 'failed')
    await f.receiveMedia({
      ...mediaResult(outputProbe),
      state: 'failed',
      errorCode: 'INPUT_INVALID',
    });
  else await publishMedia(outputProbe, probe(7, false));
  await runner.round();
  const done = await s.observe(receipt);
  expect(done.state).toBe(state);
  if (state === 'succeeded') {
    expect(done.output[0]!.candidateIds).toHaveLength(1);
    await purgeEditedVideo(s, assetId);
  } else {
    expect(done.output[0]!.candidateIds).toEqual([]);
    expect(await holders(ownerId, assetId)).toEqual([]);
    const { revision } = await f.dramaStore.projects.get(ownerId, s.project.id);
    await f.dramaStore.projects.purge(ownerId, s.project.id, {
      ...requestId(),
      baseRevision: revision,
    });
    expect(await storage.usage(ownerId)).toMatchObject({ usedBytes: 0, objectCount: 0 });
  }
}

async function checkFailedRemux(s: Awaited<ReturnType<typeof stage>>) {
  const submitted = s.native.submissions.length;
  const input = { ...s.edit, mode: 'upscale', resolution: '4k' };
  const task = await json<EditTask>(await s.submit(input), 202);
  await publishMedia(await nextMedia(s, 'media.probe', s.source), probe(7.75));
  const staged = await publishRenderedProbe(s, task, 8);
  const remux = await nextMedia(s, 'audio.remux', s.source);
  await f.receiveMedia({
    ...mediaResult(remux),
    state: 'failed',
    errorCode: 'INPUT_INVALID',
  });
  expect(await settle(s, task, 'failed')).toMatchObject({
    errorCode: 'VIDEO_UPSCALE_POSTPROCESS_FAILED',
    output: [{ candidateIds: [] }],
  });
  expect(await json(await s.submit(input), 202)).toMatchObject({ id: task.id });
  expect(s.native.submissions).toHaveLength(submitted + 1);
  const history = await f.pool.query('SELECT id FROM mio_asset_history WHERE project_id=$1', [
    s.project.id,
  ]);
  expect(history.rowCount).toBe(0);
  expect(await holders(s.ownerId, staged)).toEqual([]);
  expect((await s.current()).finalVideoCandidateId).toBe(s.candidate.id);
}

it('preserves the source length with silent and exact-slot video and rejects unsupported durations before submit', async () => {
  const s = await stage({ owner: f.owner, durationOptions: [7, 8] });
  const input = { ...s.edit, mode: 'upscale', resolution: '4k' };
  const task = await json<EditTask>(await s.submit(input), 202);
  await publishMedia(await nextMedia(s, 'media.probe', s.source), probe(7.75, false));
  await publishRenderedProbe(s, task, 8);
  const trim = await nextMedia(s, 'video.trim');
  expect(trim.parameters).toEqual({ startSeconds: 0, endSeconds: 7.75 });
  expect(s.native.submissions[0]).toMatchObject({ duration: 8, generate_audio: false });
  expect(await s.observe(task)).toMatchObject({ state: 'running', output: [{ candidateIds: [] }] });
  await publishMedia(trim);
  expect((await settle(s, task, 'succeeded')).output[0]?.candidateIds).toHaveLength(1);

  for (const [source, errorCode] of [
    [probe(7, false), null],
    [probe(8.25, false), 'VIDEO_UPSCALE_DURATION_UNSUPPORTED'],
    [probe(1.85, false), null],
    [{ ...probe(7, false), height: 3840 }, 'VIDEO_UPSCALE_ALREADY_AT_TARGET'],
  ] as const) {
    const assetId = await f.uploadOriginal(
      `无声源片-${source.durationSeconds}-${source.height}.mp4`,
      'video/mp4',
      mp4,
      s.native.owner,
    );
    const candidate = await f.dramaStore.storyboardEditor.addCandidate(s.ownerId, s.shot.id, {
      ...requestId(),
      baseRevision: (await s.current()).revision,
      assetId,
      mediaType: 'video',
      source: 'project_upload',
    });
    const edit = await json<EditTask>(
      await s.submit({
        ...input,
        ...requestId(),
        baseRevision: candidate.revision,
        candidateId: candidate.id,
      }),
      202,
    );
    await publishMedia(await nextMedia(s, 'media.probe', assetId), source);
    const rendered =
      errorCode === null ? await publishRenderedProbe(s, edit, source.durationSeconds) : null;
    const result = await settle(s, edit, errorCode === null ? 'succeeded' : 'failed');
    if (errorCode !== null) {
      expect(result).toMatchObject({
        errorCode,
        output: [{ candidateIds: [] }],
      });
    } else {
      expect(result.output[0]?.candidateIds).toHaveLength(1);
      const { rows } = await f.pool.query(
        'SELECT asset_id,producer_kind FROM mio_asset_history WHERE project_id=$1 AND asset_id=$2',
        [s.project.id, rendered],
      );
      expect(rows).toEqual([{ asset_id: rendered, producer_kind: 'video' }]);
    }
  }
  expect(s.native.submissions.map(({ duration }) => duration)).toEqual([8, 7, 7]);
  expect(f.mediaCommands.filter(({ operation }) => operation === 'video.trim')).toHaveLength(1);
  expect((await s.current()).finalVideoCandidateId).toBe(s.candidate.id);
}, 40_000);

it('rejects unavailable 4K and short originals before provider traffic and keeps a lost supplier receipt unknown', async () => {
  const unavailable = await stage({ modelId: SEEDANCE_ARK_V25_MODEL_ID, owner: f.other });
  expect(
    await json(
      await unavailable.submit({ ...unavailable.edit, mode: 'upscale', resolution: '4k' }),
      409,
    ),
  ).toMatchObject({ error: { code: 'SCENE_MODEL_CAPABILITY_MISMATCH' } });
  expect(unavailable.native.submissions).toHaveLength(0);
  await unavailable.native.close();

  const s = await stage({ modelId: 'happyhorse-1.0-video-edit' });
  const input = s.subtitle;
  const task = await json<EditTask>(await s.submit(input), 202);
  await publishMedia(await nextMedia(s, 'media.probe', s.source), probe(2.85));
  expect(await settle(s, task, 'failed')).toMatchObject({
    errorCode: 'SHOT_VIDEO_EDIT_DURATION_UNSUPPORTED',
    output: [{ candidateIds: [] }],
  });
  expect(s.native.submissions).toHaveLength(0);
  const longSource = await f.uploadOriginal('完整源片.mp4', 'video/mp4', mp4, s.native.owner);
  const candidate = await f.dramaStore.storyboardEditor.addCandidate(s.ownerId, s.shot.id, {
    ...requestId(),
    baseRevision: (await s.current()).revision,
    assetId: longSource,
    mediaType: 'video',
    source: 'project_upload',
  });
  s.native.responses.push('unknown');
  const same = {
    ...input,
    ...requestId(),
    candidateId: candidate.id,
    baseRevision: candidate.revision,
  };
  const unknown = await json<EditTask>(await s.submit(same), 202);
  const pins = async () =>
    (
      await f.pool.query(
        'SELECT asset_id FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2 AND holder_id LIKE $3',
        [
          s.ownerId,
          'drama_project:' + s.project.id,
          `episode/%/shot-candidate/${s.shot.id}/task/${unknown.id}`,
        ],
      )
    ).rows;
  expect(await pins()).toEqual([{ asset_id: longSource }]);
  await publishMedia(await nextMedia(s, 'media.probe', longSource), probe(4));
  expect(await settle(s, unknown, 'unknown')).toMatchObject({ output: [{ candidateIds: [] }] });
  expect(await json(await s.submit(same), 202)).toMatchObject({ id: unknown.id });
  await s.native.advance();
  expect(await pins()).toEqual([{ asset_id: longSource }]);
  expect(s.native.submissions).toHaveLength(1);
  expect((await s.current()).finalVideoCandidateId).toBe(s.candidate.id);
}, 30_000);
