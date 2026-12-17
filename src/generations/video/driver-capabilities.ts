import type { VideoDriver } from './contracts.ts';

export const WAN_VIDEO_MODELS: readonly string[] = ['wan3.0-video', 'wan3.0-video-prime'];
export const WAN_SUBMIT_PATH = '/wanxiang/v1/services/aigc/video-generation/video-synthesis';
export const WAN_QUERY_PATH = '/wanxiang/v1/tasks/{task_id}';
export const WAN_MODES = [
  'text_to_video',
  'first_frame',
  'start_end',
  'full',
  'video_ref',
  'video_edit',
] as const;
export const WAN_RATIOS: readonly string[] = [
  'adaptive',
  '21:9',
  '16:9',
  '4:3',
  '1:1',
  '3:4',
  '9:16',
];
export const WAN_RESOLUTIONS: readonly string[] = ['480p', '720p', '1080p'];
export const KLING_AVATAR_MODEL = 'video-kling-v3-avatar';
export const KLING_AVATAR_PATH = '/kling/v1/videos/avatar/image2video';
export const KLING_OMNI_MODEL = 'video-kling-v3-omni';
export const KLING_OMNI_SUBMIT_PATH = '/kling/v1/videos/omni-video';
export const KLING_TURBO_MODEL = 'kling-v2-5-turbo';
export const VIDU_Q2_MODEL = 'video-vidu-q2';

export function isVideoProtocolModelId(modelId: unknown): modelId is string {
  return typeof modelId === 'string' && /^[A-Za-z0-9._:-]{1,256}$/.test(modelId);
}

export function isCustomVideoProtocolModelId(modelId: unknown): modelId is string {
  return (
    typeof modelId === 'string' &&
    modelId.trim().length > 0 &&
    !modelId.includes('..') &&
    !/[\x00-\x1f\x7f-\x9f]/.test(modelId) &&
    !modelId.startsWith('/') &&
    !modelId.endsWith('/')
  );
}

/** The audio boolean the local encoder supplies when the request omits it. */
export function defaultVideoGenerateAudio(
  driver: VideoDriver,
  model: string,
  providerKind: 'onelink' | 'custom' = 'onelink',
): boolean | undefined {
  if (providerKind === 'custom') return;
  return driver === 'kling-videos' && model !== KLING_TURBO_MODEL && model !== KLING_AVATAR_MODEL
    ? true
    : undefined;
}
