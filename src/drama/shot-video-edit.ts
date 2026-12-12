import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import type { MediaBusinessContext, MediaBusinessRequest } from '../compute/media/model.ts';
import type { VideoBusinessCreateRequest } from '../generations/video/business.ts';
import {
  SEEDANCE_ARK_V2_MODEL_IDS,
  SEEDANCE_ARK_V25_MODEL_ID,
} from '../generations/video/contracts.ts';
import type { VideoJobView } from '../generations/video/contracts.ts';
import { DramaError } from './contracts.ts';
import { retryableAdmission } from './media-dispatch.ts';
import type { DramaMedia } from './shot-media-contracts.ts';
import type {
  DramaVideos,
  ShotVideoEditInput,
  ShotVideoEditPlan,
  ShotVideoPlan,
} from './shot-video-contracts.ts';
import type { ShotRow } from './storyboard-contracts.ts';
import { shotHistoryContext } from './storyboard-references.ts';

const seedanceEditModels = new Set<string>([
  ...SEEDANCE_ARK_V2_MODEL_IDS,
  SEEDANCE_ARK_V25_MODEL_ID,
]);
const measureTolerance = 0.01;

export async function planShotVideoEdit(
  ownerId: string,
  shot: ShotRow,
  input: ShotVideoEditInput,
  asset: Pick<ShotVideoEditPlan, 'assetId' | 'key'>,
  videos: DramaVideos,
) {
  const desired = input.mode === 'upscale' ? input.resolution : '1080p';
  const mode = desired === '4k' ? 'video_ref' : 'video_edit';
  const unsupported = () =>
    new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VIDEO_EDIT_ROUTE_UNSUPPORTED');
  const route = await videos
    .editAdmissionForBusiness(
      { userId: ownerId },
      input.modelRef,
      input.expectedCapabilitiesVersion,
      mode,
    )
    .catch((error: unknown) => {
      if (error instanceof HttpError && error.code === 'VIDEO_MODE_UNSUPPORTED')
        throw unsupported();
      throw error;
    });
  const spec = route.parameters;
  const resolution = spec.resolutions.find((value) => value.toLowerCase() === desired);
  const durations = spec.durations.filter(
    (value) =>
      value <= 15 && (!spec.referenceDurations.length || spec.referenceDurations.includes(value)),
  );
  if (
    resolution === undefined ||
    spec.maxVideos < 1 ||
    spec.maxInputs < 1 ||
    (mode === 'video_edit'
      ? route.driver !== 'happyhorse-videos' || !spec.audioSettings.includes('origin')
      : route.providerKind !== 'onelink' ||
        route.vendor !== 'volcengine' ||
        route.driver !== 'volcengine-ark-videos' ||
        !seedanceEditModels.has(route.modelId) ||
        !spec.generateAudio ||
        !durations.length ||
        !spec.ratios.length)
  )
    throw unsupported();

  const sourceLabel = input.mode === 'upscale' ? '镜头视频超清' : '镜头视频去字幕';
  const providerPrompt =
    input.mode === 'upscale'
      ? `将参考视频超清修复至 ${desired.toUpperCase()}。保留原画面内容、运镜、构图、主体与节奏，只提升清晰度、纹理与边缘锐度，消除压缩噪点。`
      : subtitleRemovalPrompt(input.region);
  const request: VideoBusinessCreateRequest = {
    requestId: createId(),
    modelRef: input.modelRef,
    expectedCapabilitiesVersion: input.expectedCapabilitiesVersion,
    parameters: {
      mode,
      resolution,
      prompt: '',
      references: [{ assetId: asset.assetId, mediaType: 'video', role: 'reference_video' }],
      ...(mode === 'video_edit' ? { audioSetting: 'origin' } : { generateAudio: false }),
    },
    providerPrompt,
    history: {
      context: shotHistoryContext(shot.projectId, shot.id),
      sourceLabel,
      outputKind: 'edit',
      sourceSnapshot: {
        episodeId: shot.episodeId,
        shotNumber: shot.shotNumber,
        sourceCandidateId: input.candidateId,
        sourceAssetId: asset.assetId,
        editMode: input.mode,
        resolution: desired,
        ...(input.mode === 'subtitle_remove' && input.region !== undefined
          ? { region: input.region }
          : {}),
      },
    },
  };
  const edit: ShotVideoEditPlan = {
    assetId: asset.assetId,
    key: asset.key,
    requestId: createId(),
    postprocessRequestId: createId(),
    ratios: spec.ratios,
    durations,
  };
  return { request, edit };
}

function subtitleRemovalPrompt(
  region: Extract<ShotVideoEditInput, { mode: 'subtitle_remove' }>['region'],
) {
  const base =
    '去除参考视频画面中的字幕、标题、贴字和其它叠加文字。以周边真实画面填补遮挡，保持纹理、光照、透视、运镜及其余画面元素连续，保留原始音轨和时长。';
  if (!region) return base;
  const { x, y, width, height } = region;
  const percent = (value: number) => `${Math.round(Math.min(1, value) * 100)}%`;
  return `${base}\n优先处理框选区域（横向 ${percent(x)}〜${percent(x + width)}，纵向 ${percent(y)}〜${percent(y + height)}）；框外若有其它字幕也一并清除。`;
}

function closestRatio(ratios: readonly string[], width: number, height: number) {
  let best: string | undefined = ratios.find((ratio) => ratio === 'adaptive');
  let delta = Infinity;
  for (const ratio of ratios) {
    const [left, right] = ratio.split(':').map(Number);
    const difference = Math.abs(width / height - left! / right!);
    if (difference < delta) {
      best = ratio;
      delta = difference;
    }
  }
  return best;
}

export async function probeShotVideoEdit(
  media: DramaMedia,
  ownerId: string,
  plan: ShotVideoPlan,
): Promise<ShotVideoPlan | null> {
  const edit = plan.edit!;
  const { assetId, key, requestId } = edit;
  const target = plan.targets[0]!;
  const request = target.request!;
  const result = (await media.sourceProbes(ownerId, [{ assetId, key, requestId }]))[0]!;
  if (result.state === null) {
    await media.createForBusiness(
      { userId: ownerId },
      {
        operation: 'media.probe',
        requestId,
        inputs: [{ assetId }],
        parameters: { sourceRanges: true },
      },
      { output: null },
    );
    return null;
  }
  if (result.state === 'accepted' || result.state === 'queued' || result.state === 'running')
    return null;
  const { probe, etag } = result;
  if (!probe?.hasVideo || !probe.width || !probe.height || !probe.sourceRanges?.video || !etag)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VIDEO_EDIT_SOURCE_INVALID');
  const { video } = probe.sourceRanges;
  const durationSeconds = Number((video.end - video.start).toFixed(6));
  const ref = request.parameters.mode === 'video_ref';
  if (durationSeconds < (ref ? 2 : 3) - measureTolerance || durationSeconds > 15 + measureTolerance)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VIDEO_EDIT_DURATION_UNSUPPORTED');

  let parameters = request.parameters;
  let postprocess: NonNullable<ShotVideoEditPlan['source']>['postprocess'] = null;
  if (ref) {
    const sorted = [...edit.durations].sort((a, b) => a - b);
    const duration = sorted.find((value) => value >= durationSeconds);
    if (duration === undefined)
      throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VIDEO_EDIT_DURATION_UNSUPPORTED');
    const ratio = closestRatio(edit.ratios, probe.width, probe.height);
    if (ratio === undefined)
      throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VIDEO_EDIT_ROUTE_UNSUPPORTED');
    parameters = { ...parameters, durationSeconds: duration, ratio };
    if (probe.hasAudio) postprocess = 'audio.remux';
  }
  return {
    ...plan,
    edit: { ...edit, source: { durationSeconds, postprocess } },
    targets: [
      {
        ...target,
        request: {
          ...request,
          parameters,
          probedInput: { assetId, key, etag },
          history: ref ? { ...request.history, publish: false } : request.history,
        },
      },
    ],
  };
}

export async function finishShotVideoEdit(
  media: DramaMedia,
  ownerId: string,
  edit: ShotVideoEditPlan,
  request: VideoBusinessCreateRequest,
  video: VideoJobView,
) {
  const { source, assetId, postprocessRequestId } = edit;
  const inputs = video.outputs.filter((output) => output.status === 'registered');
  const [result] = inputs;
  if (!source || inputs.length !== 1 || !result?.assetId)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VIDEO_EDIT_OUTPUT_INVALID');
  const output = { assetId: result.assetId };
  // The private video request ID also identifies its single output probe in the media queue.
  const measured = await editMedia(
    media,
    ownerId,
    {
      operation: 'media.probe',
      requestId: request.requestId,
      inputs: [output],
      parameters: { sourceRanges: true },
    },
    { output: null },
  );
  if (!measured) return null;
  const probe = measured.data.probe;
  const range = probe?.sourceRanges?.video;
  const durationSeconds = range ? Number((range.end - range.start).toFixed(6)) : 0;
  const restoreAudio = source.postprocess === 'audio.remux';
  if (
    !probe?.hasVideo ||
    durationSeconds + 0.000001 < source.durationSeconds ||
    (!restoreAudio && probe.hasAudio)
  )
    throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VIDEO_EDIT_OUTPUT_INVALID');
  if (!restoreAudio && durationSeconds <= source.durationSeconds + 0.000001)
    return { ...video, outputs: [{ ...result, durationSeconds }] };

  const job = await editMedia(
    media,
    ownerId,
    restoreAudio
      ? {
          operation: 'audio.remux',
          requestId: postprocessRequestId,
          inputs: [output, { assetId }],
          parameters: { sourceDurationSeconds: source.durationSeconds },
        }
      : {
          operation: 'video.trim',
          requestId: postprocessRequestId,
          inputs: [output],
          parameters: { startSeconds: 0, endSeconds: source.durationSeconds },
        },
    {
      context: request.history.context,
      sourceLabel: request.history.sourceLabel,
      sourceSnapshot: request.history.sourceSnapshot,
      output: { role: 'primary' },
    },
  );
  if (!job) return null;
  const ready = job.outputs.find(({ role }) => role === 'primary');
  if (!ready) throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VIDEO_EDIT_OUTPUT_INVALID');
  return { ...video, outputs: [{ ...result, assetId: ready.assetId }] };
}

async function editMedia(
  media: DramaMedia,
  ownerId: string,
  request: MediaBusinessRequest,
  context: MediaBusinessContext,
) {
  const actor = { userId: ownerId };
  let job = await media.findForBusiness(actor, request.requestId);
  if (!job) {
    try {
      job = (await media.createForBusiness(actor, request, context)).job;
    } catch (error) {
      if (error instanceof HttpError && retryableAdmission(error)) return null;
      throw error;
    }
  }
  if (job.status === 'reconciling')
    throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VIDEO_EDIT_MEDIA_UNKNOWN');
  if (job.status === 'failed' || job.status === 'cancelled')
    throw new DramaError(HTTP_STATUS.CONFLICT, 'SHOT_VIDEO_EDIT_MEDIA_FAILED');
  return job.status === 'succeeded' ? job : null;
}
