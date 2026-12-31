import type { VideoRequestParameters } from '../../../generations/video/contracts.ts';
import type { CertifiedVideoMaterial } from '../../../generations/video/business.ts';
import {
  defaultVideoGenerateAudio,
  KLING_OMNI_MODEL,
  KLING_AVATAR_MODEL,
  KLING_AVATAR_PATH,
  KLING_OMNI_SUBMIT_PATH,
  VIDU_Q2_MODEL,
  WAN_SUBMIT_PATH,
} from '../../../generations/video/driver-capabilities.ts';
import type { VideoRouteConfig } from '../../../providers/contracts.ts';
import { happyhorsePrompt } from './happyhorse-prompt.ts';
import { parseVideoMediaUrl } from './shared.ts';

interface Submission {
  path: string;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

function reference(refs: Record<string, string>, assetId: string): string {
  const value = refs[assetId];
  if (!parseVideoMediaUrl(value)) throw new Error('VIDEO_INPUT_INVALID');
  return value!;
}

function ark(
  model: string,
  input: VideoRequestParameters,
  refs: Record<string, string>,
  materials: readonly CertifiedVideoMaterial[],
): Record<string, unknown> {
  const content: Record<string, unknown>[] = [{ type: 'text', text: input.prompt }];
  for (const [frame, role] of [
    [input.firstFrame, 'first_frame'],
    [input.lastFrame, 'last_frame'],
  ] as const) {
    if (frame)
      content.push({ type: 'image_url', image_url: { url: reference(refs, frame.assetId) }, role });
  }
  const certified = new Map(
    materials.map((material) => [material.index, material.upstreamAssetId]),
  );
  for (const [index, ref] of (input.references ?? []).entries()) {
    const media = ref.mediaType ?? 'image';
    const upstreamAssetId = certified.get(index);
    if (upstreamAssetId === null) throw new Error('VIDEO_MATERIAL_NOT_READY');
    content.push({
      type: media + '_url',
      [media + '_url']: {
        url:
          upstreamAssetId === undefined
            ? reference(refs, ref.assetId)
            : 'asset://' + upstreamAssetId,
      },
      role: 'reference_' + media,
    });
  }
  return {
    model,
    content,
    ...(input.ratio !== undefined ? { ratio: input.ratio } : {}),
    ...(input.durationSeconds !== undefined ? { duration: input.durationSeconds } : {}),
    ...(input.resolution !== undefined ? { resolution: input.resolution.toLowerCase() } : {}),
    ...(input.generateAudio !== undefined ? { generate_audio: input.generateAudio } : {}),
    ...(input.watermark !== undefined ? { watermark: input.watermark } : {}),
  };
}

function kling(
  route: VideoRouteConfig,
  model: string,
  input: VideoRequestParameters,
  refs: Record<string, string>,
  providerKind: 'onelink' | 'custom',
): Submission {
  if (providerKind === 'onelink' && model === KLING_AVATAR_MODEL) {
    const voice = input.references?.[0];
    if (
      route.submitPath !== KLING_AVATAR_PATH ||
      input.mode !== 'avatar' ||
      !input.firstFrame ||
      voice?.mediaType !== 'audio'
    )
      throw new Error('VIDEO_INPUT_INVALID');
    return {
      path: KLING_AVATAR_PATH,
      body: {
        image: reference(refs, input.firstFrame.assetId),
        sound_file: reference(refs, voice.assetId),
        mode: 'std',
        prompt: input.prompt,
      },
    };
  }
  const audioDefault = defaultVideoGenerateAudio('kling-videos', model, providerKind);
  const nativeAudio = input.generateAudio ?? audioDefault;
  const audio = nativeAudio ? 'native' : 'off';
  const includeAudio =
    providerKind === 'custom' ? input.generateAudio !== undefined : audioDefault !== undefined;
  if (
    providerKind === 'custom'
      ? route.submitPath === '/videos/omni-video'
      : model === KLING_OMNI_MODEL
  ) {
    const contents: Record<string, unknown>[] = [{ type: 'prompt', text: input.prompt }];
    if (input.firstFrame)
      contents.push({ type: 'first_frame', url: reference(refs, input.firstFrame.assetId) });
    if (input.lastFrame)
      contents.push({ type: 'last_frame', url: reference(refs, input.lastFrame.assetId) });
    let image = 0;
    for (const ref of input.references ?? []) {
      if (ref.mediaType === 'video')
        contents.push({ type: 'feature_video', url: reference(refs, ref.assetId), id: 'video_1' });
      else
        contents.push({
          type: 'refer_image',
          url: reference(refs, ref.assetId),
          id: 'image_' + ++image,
        });
    }
    return {
      path: providerKind === 'custom' ? route.submitPath : KLING_OMNI_SUBMIT_PATH,
      body: {
        model_name: model,
        contents,
        settings: {
          ...(input.durationSeconds !== undefined ? { duration: input.durationSeconds } : {}),
          ...(input.ratio !== undefined ? { aspect_ratio: input.ratio } : {}),
          ...(input.resolution !== undefined ? { resolution: input.resolution.toLowerCase() } : {}),
          ...(includeAudio ? { audio } : {}),
        },
      },
    };
  }
  const path =
    (providerKind === 'custom' ? '/videos/' : '/kling/v1/videos/') +
    (input.mode === 'text_to_video' ? 'text2video' : 'image2video');
  return {
    path,
    body: {
      model_name: model,
      prompt: input.prompt,
      mode: input.mode === 'text_to_video' ? 'pro' : 'std',
      ...(input.durationSeconds !== undefined ? { duration: String(input.durationSeconds) } : {}),
      ...(input.ratio !== undefined ? { aspect_ratio: input.ratio } : {}),
      ...(input.resolution !== undefined ? { resolution: input.resolution.toLowerCase() } : {}),
      ...(input.firstFrame ? { image: reference(refs, input.firstFrame.assetId) } : {}),
      ...(input.lastFrame ? { image_tail: reference(refs, input.lastFrame.assetId) } : {}),
      ...(!includeAudio
        ? {}
        : {
            sound: nativeAudio ? 'on' : 'off',
            settings: { audio },
          }),
    },
  };
}

function vidu(
  model: string,
  input: VideoRequestParameters,
  refs: Record<string, string>,
  providerKind: 'onelink' | 'custom',
): Submission {
  const kind =
    input.mode === 'text_to_video'
      ? 'text2video'
      : input.mode === 'start_end'
        ? 'start-end2video'
        : input.mode === 'reference_subjects'
          ? 'reference2video'
          : 'img2video';
  const images = [input.firstFrame, input.lastFrame].flatMap((frame) =>
    frame ? [reference(refs, frame.assetId)] : [],
  );
  const isQ2 = providerKind === 'onelink' && model === VIDU_Q2_MODEL;
  return {
    path: (providerKind === 'custom' ? '/' : '/vidu/ent/v2/') + kind,
    body: {
      model,
      prompt: input.prompt,
      ...(input.durationSeconds !== undefined ? { duration: input.durationSeconds } : {}),
      ...(input.generateAudio !== undefined ? { audio: input.generateAudio } : {}),
      ...(input.ratio !== undefined && input.mode === 'text_to_video'
        ? { aspect_ratio: input.ratio }
        : {}),
      ...(!isQ2 && input.resolution !== undefined
        ? { resolution: input.resolution.toLowerCase() }
        : {}),
      ...(!isQ2 && input.watermark !== undefined ? { watermark: input.watermark } : {}),
      ...(!isQ2 && input.offPeak !== undefined ? { off_peak: input.offPeak } : {}),
      ...(images.length ? { images } : {}),
      ...(input.subjects
        ? {
            subjects: input.subjects.map((subject) => ({
              name: subject.name,
              images: subject.images.map((image) => reference(refs, image.assetId)),
            })),
          }
        : {}),
    },
  };
}

function veo(
  model: string,
  input: VideoRequestParameters,
  refs: Record<string, string>,
  providerKind: 'onelink' | 'custom',
): Submission {
  const referenceImages = input.subjects?.flatMap((subject) =>
    subject.images.map((image) => ({
      imageUrl: reference(refs, image.assetId),
      referenceType: 'asset',
    })),
  );
  return {
    path:
      (providerKind === 'custom' ? '/models/' : '/v1beta/models/') +
      encodeURIComponent(model) +
      ':predictLongRunning',
    body: {
      instances: [
        {
          prompt: input.prompt,
          ...(input.firstFrame
            ? { image: { imageUrl: reference(refs, input.firstFrame.assetId) } }
            : {}),
          ...(input.lastFrame
            ? { lastFrame: { imageUrl: reference(refs, input.lastFrame.assetId) } }
            : {}),
          ...(referenceImages ? { referenceImages } : {}),
        },
      ],
      parameters: {
        numberOfVideos: 1,
        ...(input.ratio !== undefined ? { aspectRatio: input.ratio } : {}),
        ...(input.durationSeconds !== undefined ? { durationSeconds: input.durationSeconds } : {}),
        ...(input.resolution !== undefined ? { resolution: input.resolution.toLowerCase() } : {}),
      },
    },
  };
}

function wanxiang(
  model: string,
  input: VideoRequestParameters,
  refs: Record<string, string>,
): Submission {
  const media: { type: string; url: string }[] = [];
  if (input.firstFrame)
    media.push({ type: 'first_frame', url: reference(refs, input.firstFrame.assetId) });
  if (input.lastFrame)
    media.push({ type: 'last_frame', url: reference(refs, input.lastFrame.assetId) });
  for (const ref of input.references ?? [])
    media.push({
      type: `reference_${ref.mediaType ?? 'image'}`,
      url: reference(refs, ref.assetId),
    });
  return {
    path: WAN_SUBMIT_PATH,
    headers: { 'X-DashScope-Async': 'enable' },
    body: {
      model,
      input: {
        ...(input.prompt ? { prompt: input.prompt } : {}),
        ...(media.length ? { media } : {}),
      },
      parameters: {
        ...(input.durationSeconds !== undefined ? { duration: input.durationSeconds } : {}),
        ...(input.resolution !== undefined ? { resolution: input.resolution.toUpperCase() } : {}),
        ...(input.ratio !== undefined ? { ratio: input.ratio } : {}),
        ...(input.generateAudio !== undefined ? { audio: input.generateAudio } : {}),
        ...(input.watermark !== undefined ? { watermark: input.watermark } : {}),
      },
    },
  };
}

function happyhorse(
  model: string,
  input: VideoRequestParameters,
  refs: Record<string, string>,
): Submission {
  if (
    (input.mode === 'first_frame' && input.ratio !== undefined) ||
    (input.mode === 'video_edit' &&
      (input.ratio !== undefined || input.durationSeconds !== undefined))
  )
    throw new Error('VIDEO_INPUT_INVALID');
  const media: Record<string, unknown>[] = [];
  if (input.firstFrame)
    media.push({ type: 'first_frame', url: reference(refs, input.firstFrame.assetId) });
  for (const ref of input.references ?? [])
    media.push({
      type: ref.mediaType === 'video' ? 'video' : 'reference_image',
      url: reference(refs, ref.assetId),
    });
  for (const subject of input.subjects ?? [])
    for (const image of subject.images)
      media.push({ type: 'reference_image', url: reference(refs, image.assetId) });
  return {
    path: '/happyhorse/v1/services/aigc/video-generation/video-synthesis',
    headers: { 'X-DashScope-Async': 'enable' },
    body: {
      model,
      input: { prompt: happyhorsePrompt(input), ...(media.length ? { media } : {}) },
      parameters: {
        ...(input.mode !== 'video_edit' && input.durationSeconds !== undefined
          ? { duration: input.durationSeconds }
          : {}),
        ...(['text_to_video', 'reference_subjects'].includes(input.mode) &&
        input.ratio !== undefined
          ? { ratio: input.ratio }
          : {}),
        ...(input.resolution !== undefined ? { resolution: input.resolution.toUpperCase() } : {}),
        ...(input.watermark !== undefined ? { watermark: input.watermark } : {}),
        ...(input.audioSetting !== undefined ? { audio_setting: input.audioSetting } : {}),
      },
    },
  };
}

export function videoSubmission(
  route: VideoRouteConfig,
  model: string,
  input: VideoRequestParameters,
  refs: Record<string, string>,
  materials: readonly CertifiedVideoMaterial[],
  providerKind: 'onelink' | 'custom' = 'onelink',
): Submission {
  if (route.driver === 'volcengine-ark-videos')
    return { path: route.submitPath, body: ark(model, input, refs, materials) };
  if (route.driver === 'kling-videos') return kling(route, model, input, refs, providerKind);
  if (route.driver === 'vidu-videos') return vidu(model, input, refs, providerKind);
  if (route.driver === 'veo-videos') return veo(model, input, refs, providerKind);
  if (route.driver === 'wanxiang-videos') return wanxiang(model, input, refs);
  return happyhorse(model, input, refs);
}
