import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { MEDIA_PROFILE } from '@mio/compute-contracts';
import type { MediaProbe } from '@mio/compute-contracts';
import { afterEach, expect, it, vi } from 'vitest';
import type { MediaBusinessRequest } from '../../src/compute/media/model.ts';
import type { DramaMedia } from '../../src/drama/shot-media-contracts.ts';
import type { DramaVideos, ShotVideoTaskRow } from '../../src/drama/shot-video-contracts.ts';
import { ShotVideoResults } from '../../src/drama/shot-video-results.ts';
import { ShotVideoRunner } from '../../src/drama/shot-video-runner.ts';
import type { ShotVideoStore } from '../../src/drama/shot-videos.ts';
import type { VideoBusinessCreateRequest } from '../../src/generations/video/business.ts';
import type { VideoJobView } from '../../src/generations/video/contracts.ts';

type MediaJob = NonNullable<Awaited<ReturnType<DramaMedia['findForBusiness']>>>;
const ownerId = 'storyboard-owner';
const originalAssetId = randomUUID();
const generatedAssetId = randomUUID();
const croppedAssetId = randomUUID();

function reportedProbe(videoEnd: number, hasAudio = false): MediaProbe {
  return {
    durationSeconds: Math.max(videoEnd, 7),
    format: 'mov,mp4',
    hasVideo: true,
    hasAudio,
    width: 2160,
    height: 3840,
    rotation: 0,
    sampleAspectRatio: '1:1',
    videoCodec: 'h264',
    audioCodec: hasAudio ? 'aac' : null,
    sampleRate: hasAudio ? 48000 : null,
    channels: hasAudio ? 1 : null,
    fps: 24,
    sourceRanges: {
      video: { start: 0, end: videoEnd },
      audio: hasAudio ? { start: 0, end: 7 } : null,
    },
  };
}

function setup(hasAudio = false) {
  const shotId = randomUUID();
  const jobId = randomUUID();
  const postprocessRequestId = randomUUID();
  const projectId = randomUUID();
  const request: VideoBusinessCreateRequest = {
    requestId: randomUUID(),
    modelRef: 'seedance',
    expectedCapabilitiesVersion: '1',
    parameters: { mode: 'video_ref', durationSeconds: 7, prompt: '', generateAudio: false },
    providerPrompt: '超清',
    history: {
      context: { projectId, contextType: 'drama_shot', contextId: shotId },
      sourceLabel: '镜头视频超清',
      sourceSnapshot: {},
      outputKind: 'edit',
      publish: false,
    },
  };
  const output: ShotVideoTaskRow['output'][number][] = [
    { shotId, jobId, status: 'processing', candidateIds: [], errorCode: null },
  ];
  const task: Pick<
    ShotVideoTaskRow,
    'id' | 'ownerId' | 'projectId' | 'action' | 'input' | 'output'
  > = {
    id: randomUUID(),
    ownerId,
    projectId,
    action: 'shot_video',
    input: {
      episodeId: randomUUID(),
      setId: randomUUID(),
      preflight: null,
      targets: [{ shotId, revision: 4, request }],
      edit: {
        assetId: originalAssetId,
        key: 'original',
        requestId: randomUUID(),
        postprocessRequestId,
        ratios: ['9:16'],
        durations: [7, 8],
        source: { durationSeconds: 7, postprocess: hasAudio ? 'audio.remux' : null },
      },
    },
    output,
  };
  const video = {
    id: jobId,
    state: 'completed',
    outputs: [
      {
        index: 0,
        status: 'registered',
        assetId: generatedAssetId,
        durationSeconds: 7,
        hasAudio: false,
      },
    ],
  } as VideoJobView;
  const session = Object.assign(new EventEmitter(), {
    release: vi.fn(),
    query: async (sql: string) => ({
      rows: sql.includes('pg_try_advisory_lock')
        ? [{ locked: true }]
        : sql.includes('pg_advisory_unlock')
          ? [{ unlocked: true }]
          : [task],
    }),
  });
  const store = {
    storyboard: {
      db: {
        pool: { query: async () => ({ rows: [{ id: task.id }] }), connect: async () => session },
      },
    },
  } as unknown as ShotVideoStore;
  const submitVideo = vi.fn();
  const getVideo = vi.fn(async () => video);
  const videos = { get: getVideo, createForBusiness: submitVideo } as Pick<
    DramaVideos,
    'get' | 'createForBusiness'
  > as DramaVideos;
  const mediaJobs = new Map<string, MediaJob>();
  const createMedia = vi.fn(async (_actor: unknown, item: MediaBusinessRequest) => {
    const job: MediaJob = {
      jobId: randomUUID(),
      operation: item.operation,
      requestId: item.requestId,
      profile: MEDIA_PROFILE,
      inputs: [...item.inputs],
      parameters: item.parameters,
      status: 'accepted',
      attempt: 1,
      stage: null,
      progress: 0,
      errorCode: null,
      cancelRequested: false,
      data: {},
      outputs: [],
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
    };
    mediaJobs.set(item.requestId, job);
    return { job, created: true };
  });
  const media = {
    createForBusiness: createMedia,
    findForBusiness: async (_actor: unknown, id: string) => mediaJobs.get(id) ?? null,
  } as Pick<DramaMedia, 'createForBusiness' | 'findForBusiness'> as DramaMedia;
  const save = vi
    .spyOn(ShotVideoResults.prototype, 'save')
    .mockImplementation(async (_session, _task, index, value) => {
      output[index] = value;
    });
  const attach = vi.spyOn(ShotVideoResults.prototype, 'finish').mockResolvedValue(undefined);
  const runner = new ShotVideoRunner(
    store,
    () => videos,
    () => media,
  );
  return {
    runner,
    request,
    jobId,
    postprocessRequestId,
    video,
    mediaJobs,
    createMedia,
    attach,
    save,
    submitVideo,
  };
}

afterEach(() => vi.restoreAllMocks());

it.each([6, 6.69, 6.7, 6.95, 7, 7.2, 7.21, 8])(
  'checks the first video stream at %s seconds on a 7-second silent route',
  async (duration) => {
    const s = setup();
    await s.runner.round();
    expect(s.createMedia).toHaveBeenCalledExactlyOnceWith(
      { userId: ownerId },
      {
        requestId: s.request.requestId,
        operation: 'media.probe',
        parameters: { sourceRanges: true },
        inputs: [{ assetId: generatedAssetId }],
      },
      { output: null },
    );
    expect(s.attach).not.toHaveBeenCalled();
    const probeJob = s.mediaJobs.get(s.request.requestId)!;
    s.mediaJobs.set(s.request.requestId, {
      ...probeJob,
      status: 'succeeded',
      data: { probe: reportedProbe(duration) },
    });
    await s.runner.round();
    if (duration < 6.7) {
      expect(s.attach).not.toHaveBeenCalled();
      expect(s.save.mock.lastCall?.[3]).toMatchObject({
        status: 'failed',
        candidateIds: [],
        errorCode: 'SHOT_VIDEO_EDIT_OUTPUT_INVALID',
      });
      expect(s.createMedia).toHaveBeenCalledTimes(1);
    } else if (duration <= 7.2) {
      expect(s.attach.mock.lastCall?.[5].outputs[0]).toMatchObject({
        assetId: generatedAssetId,
        durationSeconds: duration,
      });
      expect(s.attach.mock.lastCall?.[6]).toBe(true);
      expect(s.createMedia).toHaveBeenCalledTimes(1);
    } else {
      expect(s.attach).not.toHaveBeenCalled();
      expect(s.createMedia.mock.lastCall?.[1]).toMatchObject({
        requestId: s.postprocessRequestId,
        operation: 'video.trim',
        parameters: { startSeconds: 0, endSeconds: 7 },
        inputs: [{ assetId: generatedAssetId }],
      });
      const trim = s.mediaJobs.get(s.postprocessRequestId)!;
      s.mediaJobs.set(s.postprocessRequestId, { ...trim, status: 'reconciling' });
      await s.runner.round();
      expect(s.save.mock.lastCall?.[3]).toMatchObject({
        status: 'unknown',
        candidateIds: [],
        jobId: s.jobId,
        errorCode: 'SHOT_VIDEO_EDIT_MEDIA_UNKNOWN',
      });
      s.mediaJobs.set(s.postprocessRequestId, {
        ...trim,
        status: 'succeeded',
        outputs: [
          {
            role: 'primary',
            assetId: croppedAssetId,
            name: 'trim.mp4',
            sizeBytes: 123,
            contentType: 'video/mp4',
          },
        ],
      });
      await s.runner.round();
      expect(s.attach.mock.lastCall?.[5].outputs[0]?.assetId).toBe(croppedAssetId);
      expect(s.attach.mock.lastCall?.[6]).toBe(false);
      expect(s.createMedia).toHaveBeenCalledTimes(2);
    }
    expect(s.submitVideo).not.toHaveBeenCalled();
  },
);

it('reopens the same probe receipt and refuses new audio on a silent original', async () => {
  const s = setup();
  await s.runner.round();
  const probeJob = s.mediaJobs.get(s.request.requestId)!;
  s.mediaJobs.set(s.request.requestId, { ...probeJob, status: 'reconciling' });
  await s.runner.round();
  expect(s.save.mock.lastCall?.[3]).toMatchObject({
    status: 'unknown',
    jobId: s.jobId,
    errorCode: 'SHOT_VIDEO_EDIT_MEDIA_UNKNOWN',
  });
  s.mediaJobs.set(s.request.requestId, {
    ...probeJob,
    status: 'succeeded',
    data: { probe: reportedProbe(7, true) },
  });
  await s.runner.round();
  expect(s.save.mock.lastCall?.[3]).toMatchObject({
    status: 'failed',
    errorCode: 'SHOT_VIDEO_EDIT_OUTPUT_INVALID',
  });
  expect(s.attach).not.toHaveBeenCalled();
  expect(s.createMedia).toHaveBeenCalledTimes(1);
  expect(s.submitVideo).not.toHaveBeenCalled();
});

it('remuxes an already queued voiced edit within the measured video stream', async () => {
  const s = setup(true);
  await s.runner.round();
  const probeJob = s.mediaJobs.get(s.request.requestId)!;
  s.mediaJobs.set(s.request.requestId, {
    ...probeJob,
    status: 'succeeded',
    data: { probe: reportedProbe(6.95) },
  });
  await s.runner.round();
  expect(s.createMedia.mock.lastCall?.[1]).toEqual({
    requestId: s.postprocessRequestId,
    operation: 'audio.remux',
    inputs: [{ assetId: generatedAssetId }, { assetId: originalAssetId }],
    parameters: { sourceDurationSeconds: 6.95 },
  });
  expect(s.attach).not.toHaveBeenCalled();
  expect(s.submitVideo).not.toHaveBeenCalled();
});
