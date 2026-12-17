import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { MEDIA_PROFILE, MEDIA_VERSION, mediaObjectPrefix } from '@mio/compute-contracts';
import type { MediaCommand, MediaProbe } from '@mio/compute-contracts';
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import {
  customVideoAdmission,
  customVideoCapabilities,
} from '../../src/custom-providers/bridge/video.ts';
import { CustomProviderStore } from '../../src/custom-providers/storage/index.ts';
import { writeCustomProviderPolicy } from '../../src/custom-providers/storage/policy.ts';
import { createVideoGenerationService } from '../../src/generations/video/service.ts';
import { VideoGenerationStore } from '../../src/generations/video/store.ts';
import { SEEDANCE_ARK_V25_MODEL_ID } from '../../src/generations/video/contracts.ts';
import type { ShotRow } from '../../src/drama/storyboard-contracts.ts';
import { dramaFixture } from './fixture.ts';
import { nativeShotVideoFixture } from './shot-video-generation-fixture.ts';

let f: Awaited<ReturnType<typeof dramaFixture>>;
beforeAll(async () => {
  f = await dramaFixture({ imports: true, media: true });
}, 45_000);
afterAll(async () => f?.close());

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
  const native = await nativeShotVideoFixture(f, { ...options, integrated: true });
  onTestFinished(native.close);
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
    modelRef: native.modelRef,
    expectedCapabilitiesVersion: native.capabilitiesVersion,
  };
  const observe = async (task: EditTask) =>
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
    current,
    observe,
  };
}

async function nextMedia(operation: MediaCommand['operation'], assetId?: string) {
  return vi.waitFor(
    () => {
      const item = f.mediaCommands.find(
        (command) =>
          command.operation === operation &&
          (assetId === undefined || command.inputs.some(({ assetId: input }) => input === assetId)),
      );
      expect(item).toBeDefined();
      return item!;
    },
    { timeout: 7000 },
  );
}

async function publishMedia(command: MediaCommand, probe?: MediaProbe) {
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
        data: probe ? { probe } : {},
        files: probe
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
    version: MEDIA_VERSION,
    type: 'media.result',
    messageId: randomUUID(),
    commandId: command.messageId,
    jobId: command.jobId,
    attemptId: command.attemptId,
    attempt: command.attempt,
    state: 'succeeded',
    manifest,
  });
}

const probe = (seconds: number, hasAudio = true): MediaProbe => ({
  durationSeconds: seconds,
  format: 'mov,mp4',
  hasVideo: true,
  hasAudio,
  width: 1080,
  height: 1920,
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
) {
  const assetId = await vi.waitFor(
    async () => {
      await s.native.advance();
      const jobId = (await s.observe(task)).output[0]?.jobId;
      expect(jobId).toBeTruthy();
      const native = await s.native.native.get(s.native.actor, jobId!);
      const rendered = native.outputs.find(({ status }) => status === 'registered');
      expect(rendered?.assetId).toBeTruthy();
      return rendered!.assetId!;
    },
    { timeout: 14_000, interval: 75 },
  );
  await publishMedia(await nextMedia('media.probe', assetId), probe(duration, false));
  return assetId;
}

it('submits native 1080p edits for a held candidate, isolates the region and preserves the final choice', async () => {
  const s = await stage({ modelId: 'happyhorse-1.0-video-edit' });
  const base = { ...s.edit, mode: 'subtitle_remove' };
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
  const sourceProbe = await nextMedia('media.probe', s.source);
  expect(s.native.submissions).toHaveLength(0);
  await publishMedia(sourceProbe, probe(4.25));
  const done = await settle(s, task, 'succeeded');
  const [candidateId] = done.output[0]!.candidateIds;
  expect(s.native.submissions).toHaveLength(1);
  expect(s.native.submissions[0]).toMatchObject({
    input: {
      prompt: expect.stringContaining('横向 10%〜80%'),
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
  const upscale = await json<EditTask>(
    await s.submit({
      ...s.edit,
      ...requestId(),
      baseRevision: (await s.current()).revision,
      mode: 'upscale',
      resolution: '1080p',
    }),
    202,
  );
  expect((await settle(s, upscale, 'succeeded')).output[0]?.candidateIds).toHaveLength(1);
  expect(s.native.submissions[1]).toMatchObject({
    input: { prompt: expect.stringContaining('超清修复至 1080P') },
  });
  expect(
    f.mediaCommands.filter(
      ({ operation, inputs }) => operation === 'media.probe' && inputs[0]?.assetId === s.source,
    ),
  ).toHaveLength(1);
  expect((await s.current()).finalVideoCandidateId).toBe(s.candidate.id);
}, 28_000);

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
  expect(await json(await s.submit(input), 409)).toMatchObject({
    error: { code: 'SHOT_VIDEO_EDIT_ROUTE_UNSUPPORTED' },
  });
  const tasks = await f.pool.query(
    'SELECT id FROM mio_drama_tasks WHERE owner_id=$1 AND request_id=$2',
    [s.ownerId, input.requestId],
  );
  expect(tasks.rowCount).toBe(0);
  await s.native.advance();
  expect(s.native.submissions).toHaveLength(0);
}

it('rejects a custom Ark namesake and restores the source aspect and audio for a OneLink Seedance 4K edit', async () => {
  const s = await stage({ durationOptions: [7, 8, 10] });
  await rejectCustomSeedanceEdit(s);
  f.installDramaVideoPort(s.native.native);
  const task = await json<EditTask>(
    await s.submit({ ...s.edit, mode: 'upscale', resolution: '4k' }),
    202,
  );
  await publishMedia(await nextMedia('media.probe', s.source), probe(7.75));
  await publishRenderedProbe(s, task, 8);
  await vi.waitFor(
    async () => {
      await s.native.advance();
      expect(
        f.mediaCommands.some(
          (item) => item.operation === 'audio.remux' && item.inputs[1]?.assetId === s.source,
        ),
      ).toBe(true);
    },
    { timeout: 14_000, interval: 75 },
  );
  const remux = await nextMedia('audio.remux', s.source);
  expect(s.native.submissions[0]).toMatchObject({
    resolution: '4k',
    ratio: '9:16',
    duration: 8,
    generate_audio: false,
    content: [
      { type: 'text', text: expect.stringContaining('4K') },
      { type: 'video_url', video_url: { url: expect.stringContaining(s.source) } },
    ],
  });
  expect(remux.parameters).toEqual({ sourceDurationSeconds: 7.75 });
  expect(await s.observe(task)).toMatchObject({ state: 'running', output: [{ candidateIds: [] }] });
  const historyQuery = () =>
    f.pool.query<{ asset_id: string; producer_kind: string; display_prompt: string | null }>(
      'SELECT asset_id,producer_kind,display_prompt FROM mio_asset_history WHERE project_id=$1',
      [s.project.id],
    );
  expect((await historyQuery()).rows).toEqual([]);
  await f.pool.query("UPDATE mio_media_jobs SET state='reconciling' WHERE id=$1", [remux.jobId]);
  expect(await settle(s, task, 'unknown')).toMatchObject({
    errorCode: 'SHOT_VIDEO_EDIT_MEDIA_UNKNOWN',
    output: [{ candidateIds: [] }],
  });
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
    { asset_id: output!.asset_id, producer_kind: 'compute.media', display_prompt: null },
  ]);
  expect(s.native.submissions).toHaveLength(1);
  expect(
    f.mediaCommands.filter(
      ({ operation, inputs }) => operation === 'audio.remux' && inputs[1]?.assetId === s.source,
    ),
  ).toHaveLength(1);
  expect((await s.current()).finalVideoCandidateId).toBe(s.candidate.id);
}, 26_000);

it('preserves the source length with silent and exact-slot video and rejects unsupported durations before submit', async () => {
  const s = await stage({ owner: f.owner, durationOptions: [7, 8] });
  const input = { ...s.edit, mode: 'upscale', resolution: '4k' };
  const task = await json<EditTask>(await s.submit(input), 202);
  await publishMedia(await nextMedia('media.probe', s.source), probe(7.75, false));
  await publishRenderedProbe(s, task, 8);
  await vi.waitFor(
    async () => {
      await s.native.advance();
      expect(f.mediaCommands.some(({ operation }) => operation === 'video.trim')).toBe(true);
    },
    { timeout: 14_000, interval: 75 },
  );
  const trim = await nextMedia('video.trim');
  expect(trim.parameters).toEqual({ startSeconds: 0, endSeconds: 7.75 });
  expect(s.native.submissions[0]).toMatchObject({ duration: 8, generate_audio: false });
  expect(await s.observe(task)).toMatchObject({ state: 'running', output: [{ candidateIds: [] }] });
  await publishMedia(trim);
  expect((await settle(s, task, 'succeeded')).output[0]?.candidateIds).toHaveLength(1);

  for (const [seconds, state] of [
    [7, 'succeeded'],
    [8.25, 'failed'],
    [1.85, 'failed'],
  ] as const) {
    const assetId = await f.uploadOriginal(
      `无声源片-${seconds}.mp4`,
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
    await publishMedia(await nextMedia('media.probe', assetId), probe(seconds, false));
    const rendered = state === 'succeeded' ? await publishRenderedProbe(s, edit, 7) : null;
    const result = await settle(s, edit, state);
    if (state === 'failed') {
      expect(result).toMatchObject({
        errorCode: 'SHOT_VIDEO_EDIT_DURATION_UNSUPPORTED',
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
  expect(s.native.submissions.map(({ duration }) => duration)).toEqual([8, 7]);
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
  ).toMatchObject({ error: { code: 'SHOT_VIDEO_EDIT_ROUTE_UNSUPPORTED' } });
  expect(unavailable.native.submissions).toHaveLength(0);
  await unavailable.native.close();

  const s = await stage({ modelId: 'happyhorse-1.0-video-edit' });
  const input = { ...s.edit, mode: 'subtitle_remove' };
  const task = await json<EditTask>(await s.submit(input), 202);
  await publishMedia(await nextMedia('media.probe', s.source), probe(2.85));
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
  await publishMedia(await nextMedia('media.probe', longSource), probe(4));
  expect(await settle(s, unknown, 'unknown')).toMatchObject({ output: [{ candidateIds: [] }] });
  expect(await json(await s.submit(same), 202)).toMatchObject({ id: unknown.id });
  await s.native.advance();
  expect(s.native.submissions).toHaveLength(1);
  expect((await s.current()).finalVideoCandidateId).toBe(s.candidate.id);
}, 30_000);
