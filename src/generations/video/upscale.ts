import type { MediaProbe } from '@mio/compute-contracts';
import { HttpError } from '@mio/foundation/errors';
import type { createMediaService } from '../../compute/media/service.ts';
import type { MediaBusinessRequest } from '../../compute/media/model.ts';
import type { VideoAdmissionSnapshot, VideoRouteConfig } from '../../providers/contracts.ts';
import type {
  VideoCreateRequest,
  VideoRequestParameters,
  VideoSceneRequest,
  SubtitleRemovalRegion,
} from './contracts.ts';
import {
  VideoInputRejected,
  type VideoExecution,
  type VideoMaterializedOutput,
} from './execution.ts';

export type UpscaleMedia = Pick<
  ReturnType<typeof createMediaService>,
  'createForBusiness' | 'sourceProbes' | 'findForBusiness'
> &
  Partial<Pick<ReturnType<typeof createMediaService>, 'recoverForBusiness'>>;

export function upscaleTarget(sceneKey: string): '1080p' | '4k' | undefined {
  if (sceneKey === 'video.smart_upscale_1080p') return '1080p';
  if (sceneKey === 'video.smart_upscale_4k') return '4k';
  return undefined;
}

function isUpscaleDuration(seconds: number, referenceDurations: readonly number[]) {
  return (
    Number.isInteger(seconds) &&
    seconds > 0 &&
    (!referenceDurations.length || referenceDurations.includes(seconds))
  );
}

function parseUpscaleRatio(value: string) {
  if (value === 'adaptive') return value;
  const parts = value.split(':');
  if (parts.length !== 2) return;
  const left = Number(parts[0]);
  const right = Number(parts[1]);
  if (Number.isFinite(left) && left > 0 && Number.isFinite(right) && right > 0) return left / right;
}

export function planUpscaleRoute(
  route: VideoRouteConfig,
  targetResolution: ReturnType<typeof upscaleTarget>,
) {
  const { parameters, supportedModes } = route.paramSpec;
  if (!targetResolution || !parameters || parameters.maxVideos < 1 || parameters.maxInputs < 1)
    return;
  const mode = (['video_edit', 'video_ref'] as const).find((m) => supportedModes.includes(m));
  if (!mode) return;
  const resolution = parameters.resolutions.find((r) => r.toLowerCase() === targetResolution);
  if (!resolution) return;
  const { ratios, durations, referenceDurations } = parameters;
  const needsRatio = ratios.length > 0;
  const needsDuration = durations.length > 0;
  if (needsRatio && !ratios.some((value) => parseUpscaleRatio(value) !== undefined)) return;
  if (needsDuration && !durations.some((seconds) => isUpscaleDuration(seconds, referenceDurations)))
    return;
  return {
    mode,
    resolution,
    preserveAudioNatively: parameters.audioSettings.includes('origin'),
    needsRatio,
    needsDuration,
  } as const;
}

export function planVideoSceneRoute(route: VideoRouteConfig, sceneKey: string) {
  if (sceneKey !== 'video.subtitle_remove') return planUpscaleRoute(route, upscaleTarget(sceneKey));
  const { parameters, supportedModes } = route.paramSpec;
  // Only the HappyHorse editor encodes audio_setting. It keeps the source ratio and duration.
  if (
    route.driver !== 'happyhorse-videos' ||
    !parameters ||
    !supportedModes.includes('video_edit') ||
    !parameters.audioSettings.includes('origin') ||
    parameters.maxVideos < 1 ||
    parameters.maxInputs < 1
  )
    return;
  const resolution =
    parameters.resolutions.find((value) => value.toLowerCase() === '1080p') ??
    parameters.resolutions[0];
  if (parameters.requiresResolution && resolution === undefined) return;
  return {
    mode: 'video_edit',
    resolution,
    preserveAudioNatively: true,
    needsRatio: false,
    needsDuration: false,
  } as const;
}

export function videoSceneRequest<T extends VideoSceneRequest>(
  input: T,
  snapshot: VideoAdmissionSnapshot,
): VideoCreateRequest & { sceneKey: T['sceneKey'] } {
  const spec = snapshot.route.paramSpec.parameters!;
  const plan = planVideoSceneRoute(snapshot.route, input.sceneKey)!;
  return {
    requestId: input.requestId,
    sceneKey: input.sceneKey,
    modelRef: snapshot.modelRef,
    expectedCapabilitiesVersion: snapshot.capabilitiesVersion,
    parameters: {
      mode: plan.mode,
      prompt: '',
      ...(plan.resolution === undefined ? {} : { resolution: plan.resolution }),
      references: [
        { assetId: input.parameters.sourceAssetId, mediaType: 'video', role: 'reference_video' },
      ],
      ...(plan.preserveAudioNatively
        ? { audioSetting: 'origin' }
        : spec.generateAudio
          ? { generateAudio: false }
          : {}),
      ...(spec.watermark ? { watermark: snapshot.defaultVideoWatermark } : {}),
    },
  };
}

export function subtitleRemovalPrompt(
  { x, y, width, height }: SubtitleRemovalRegion = { x: 0, y: 0.65, width: 1, height: 0.35 },
) {
  const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
  return `指定区域（横向 ${percent(x)}〜${percent(x + width)}，纵向 ${percent(y)}〜${percent(y + height)}）。仅清除指定区域内随对白出现的字幕主体、描边、阴影及发光效果，以周边真实画面填补遮挡。保留区域外所有画面、片名、角标、招牌、人物面部、口型、动作及无字幕帧原貌，保持原始音轨和时长。`;
}

export function upscalePrompt(resolution: string) {
  return `将参考视频超清修复至 ${resolution.toUpperCase()}。保留原画面内容、运镜、构图、主体与节奏，只提升清晰度、纹理与边缘锐度，消除压缩噪点。`;
}

export function selectUpscaleDuration(
  durations: readonly number[],
  durationSeconds: number,
  referenceDurations: readonly number[] = [],
) {
  let maximum = 0;
  let covering = Infinity;
  for (const seconds of durations) {
    if (!isUpscaleDuration(seconds, referenceDurations)) continue;
    maximum = Math.max(maximum, seconds);
    if (seconds >= durationSeconds) covering = Math.min(covering, seconds);
  }
  // Always cover the full source if possible. Only the last legal slot gets measurement slack.
  if (Number.isFinite(covering)) return covering;
  if (maximum > 0 && durationSeconds <= maximum + 0.01) return maximum;
}

function selectUpscaleRatio(ratios: readonly string[], width: number, height: number) {
  let ratio: string | undefined;
  let delta = Infinity;
  for (const value of ratios) {
    const parsed = parseUpscaleRatio(value);
    if (parsed === 'adaptive') return value;
    if (parsed === undefined) continue;
    const difference = Math.abs(width / height - parsed);
    if (difference < delta) {
      ratio = value;
      delta = difference;
    }
  }
  return ratio;
}

export function selectUpscaleFormat(
  ratios: readonly string[] | undefined,
  durations: readonly number[] | undefined,
  width: number,
  height: number,
  durationSeconds: number,
  referenceDurations?: readonly number[],
) {
  const format: Pick<VideoRequestParameters, 'ratio' | 'durationSeconds'> = {};
  if (ratios) {
    const ratio = selectUpscaleRatio(ratios, width, height);
    if (!ratio) throw new VideoInputRejected('当前模型没有可用的视频超清画幅');
    format.ratio = ratio;
  }
  if (durations) {
    const seconds = selectUpscaleDuration(durations, durationSeconds, referenceDurations);
    if (seconds === undefined) return;
    format.durationSeconds = seconds;
  }
  return format;
}

export function videoSeconds(probe: MediaProbe | undefined) {
  const range = probe?.sourceRanges?.video;
  if (probe?.hasVideo && range && range.end > range.start)
    return Number((range.end - range.start).toFixed(6));
}

export function isAtUpscaleTarget(width: number, height: number, is4k: boolean) {
  return (
    Math.min(width, height) >= (is4k ? 2160 : 1080) ||
    Math.max(width, height) >= (is4k ? 3840 : 1920)
  );
}

export async function prepareVideoScene(media: UpscaleMedia, row: VideoExecution) {
  const { command, owner_id: ownerId } = row;
  const upscale = command.upscale!;
  const { assetId } = command.inputSnapshot[0]!;
  const { key, etag } = command.inputObjects![assetId]!;
  const requestId = upscale.probeId;
  const subtitleRemoval = command.request.sceneKey === 'video.subtitle_remove';
  const result = (
    await media.sourceProbes(ownerId, [{ assetId, key, requestId, subtitleRemoval }])
  )[0]!;
  if (result.state === null) {
    try {
      await media.createForBusiness(
        { userId: ownerId },
        {
          operation: 'media.probe',
          requestId,
          inputs: [{ assetId }],
          parameters: {
            sourceRanges: true,
            ...(subtitleRemoval ? { subtitleRemoval: true } : {}),
          },
        },
        { output: null },
      );
    } catch (error) {
      if (error instanceof HttpError && (error.status === 429 || error.status === 503))
        return false;
      throw error;
    }
    return false;
  }
  if (subtitleRemoval && result.state === 'reconciling') {
    await media.findForBusiness({ userId: ownerId }, requestId);
    return false;
  }
  if (
    result.state === 'accepted' ||
    result.state === 'queued' ||
    result.state === 'running' ||
    result.state === 'reconciling'
  )
    return false;
  const probe = result.probe;
  const durationSeconds = videoSeconds(probe ?? undefined);
  if (!probe || !durationSeconds || result.etag !== etag || !probe.width || !probe.height)
    throw new VideoInputRejected(
      '无法读取原视频的有效画面、尺寸或时长',
      'VIDEO_UPSCALE_SOURCE_INVALID',
    );
  const { width, height, hasAudio } = probe;
  const sceneKey = command.request.sceneKey!;
  if (sceneKey === 'video.subtitle_remove' && durationSeconds < 3 - 0.01)
    throw new VideoInputRejected(
      '去字幕需要至少 3 秒的有效画面',
      'VIDEO_UPSCALE_DURATION_UNSUPPORTED',
    );
  const target = upscaleTarget(sceneKey);
  const { route } = row.route_snapshot;
  const plan = planVideoSceneRoute(route, sceneKey);
  if (!plan)
    throw new VideoInputRejected(
      sceneKey === 'video.subtitle_remove'
        ? '绑定的模型不支持视频编辑和原声保留'
        : '绑定的模型不支持该清晰度或视频超清能力',
      'SCENE_MODEL_CAPABILITY_MISMATCH',
    );
  if (target && isAtUpscaleTarget(width, height, target === '4k'))
    throw new VideoInputRejected('原视频已达到目标清晰度', 'VIDEO_UPSCALE_ALREADY_AT_TARGET');
  const { ratios, durations, referenceDurations } = route.paramSpec.parameters!;
  const format = selectUpscaleFormat(
    plan.needsRatio ? ratios : undefined,
    plan.needsDuration ? durations : undefined,
    width,
    height,
    durationSeconds,
    referenceDurations,
  );
  if (!format)
    throw new VideoInputRejected(
      '没有可覆盖原视频时长的生成档位',
      'VIDEO_UPSCALE_DURATION_UNSUPPORTED',
    );
  Object.assign(command.request.parameters, format);
  upscale.source = { durationSeconds, hasAudio };
  if (subtitleRemoval && durationSeconds > 15 + 0.01) {
    // yuv420p cannot reproduce odd display dimensions. Refuse before paying for slices.
    if (width % 2 || height % 2)
      throw new VideoInputRejected('原视频显示宽高须为偶数', 'VIDEO_UPSCALE_SOURCE_INVALID');
    const fps = probe.fps && probe.fps > 8 ? Math.max(9, Math.min(60, Math.round(probe.fps))) : 24;
    return {
      durationSeconds,
      hasAudio,
      width,
      height,
      start: probe.sourceRanges!.video!.start,
      fps,
    };
  }
  return true;
}

export function finishUpscalePlan(
  source: { durationSeconds: number; hasAudio: boolean },
  output: MediaProbe | undefined,
  audioSetting?: string,
) {
  const seconds = videoSeconds(output);
  if (!seconds || !output?.width || !output.height || (!source.hasAudio && output.hasAudio)) return;
  const delta = Number((seconds - source.durationSeconds).toFixed(6));
  if (delta < -0.3) return;
  if (source.hasAudio && !(audioSetting === 'origin' && output.hasAudio && delta <= 0.2))
    return {
      operation: 'audio.remux',
      durationSeconds: Math.min(source.durationSeconds, seconds),
    } as const;
  if (delta > 0.2)
    return { operation: 'video.trim', durationSeconds: source.durationSeconds } as const;
  return { operation: 'direct', durationSeconds: seconds } as const;
}

export async function resultMedia(
  media: UpscaleMedia,
  userId: string,
  request: MediaBusinessRequest,
  subtitle?: { subtitleParentId: string } | { settleInvalidManifest: true },
) {
  const actor = { userId };
  let job = await media.findForBusiness(actor, request.requestId);
  if (!job) {
    try {
      job = (
        await media.createForBusiness(
          actor,
          request,
          request.operation === 'media.probe' || request.operation === 'scenes.detect'
            ? { output: null }
            : {
                output: { role: 'primary' },
                publish: false,
                ...subtitle,
              },
        )
      ).job;
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      if (error.status === 429 || error.status === 503) return null;
      return 'failed';
    }
  }
  if (job.status === 'succeeded') return job;
  // A reconciling attempt may still receive its verified result. Never enqueue a replacement.
  return job.status === 'failed' || job.status === 'cancelled' ? 'failed' : null;
}

// A durable private asset and two stable media request IDs survive claim loss.
// Only the final asset is ever registered in the video job's public output list.
export async function finishUpscale(
  media: UpscaleMedia,
  row: VideoExecution,
  staged: VideoMaterializedOutput,
) {
  const { outputProbeId, postprocessId, source } = row.command.upscale!;
  const subtitleRemoval = row.command.request.sceneKey === 'video.subtitle_remove';
  const output = { assetId: staged.assetId };
  const probe = await resultMedia(media, row.owner_id, {
    operation: 'media.probe',
    requestId: outputProbeId,
    inputs: [output],
    parameters: {
      sourceRanges: true,
      ...(subtitleRemoval ? { subtitleRemoval: true } : {}),
    },
  });
  if (probe === null) return null;
  const plan =
    probe !== 'failed' &&
    finishUpscalePlan(source!, probe.data.probe, row.command.request.parameters.audioSetting);
  if (!plan) return 'VIDEO_UPSCALE_OUTPUT_INVALID';
  const { durationSeconds } = plan;
  const durationMs = Math.round(durationSeconds * 1000);
  if (row.parent_job_id || plan.operation === 'direct')
    return { ...staged, durationMs, hasAudio: source!.hasAudio };
  const processed = await resultMedia(
    media,
    row.owner_id,
    plan.operation === 'audio.remux'
      ? {
          operation: 'audio.remux',
          requestId: postprocessId,
          inputs: [output, { assetId: row.command.inputSnapshot[0]!.assetId }],
          parameters: {
            sourceDurationSeconds: durationSeconds,
            ...(subtitleRemoval ? { subtitleRemoval: true } : {}),
          },
        }
      : {
          operation: 'video.trim',
          requestId: postprocessId,
          inputs: [output],
          parameters: { startSeconds: 0, endSeconds: durationSeconds },
        },
    subtitleRemoval && plan.operation === 'video.trim'
      ? { settleInvalidManifest: true }
      : undefined,
  );
  if (processed === null) return null;
  const file = processed !== 'failed' && processed.outputs[0];
  if (!file) return 'VIDEO_UPSCALE_POSTPROCESS_FAILED';
  return {
    index: staged.index,
    mediaJobId: processed.jobId,
    assetId: file.assetId,
    contentType: file.contentType,
    sizeBytes: file.sizeBytes,
    width: staged.width,
    height: staged.height,
    durationMs,
    hasAudio: source!.hasAudio,
  };
}
