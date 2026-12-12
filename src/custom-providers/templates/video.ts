import type { VideoParameterSpec, VideoRouteConfig } from '../../providers/contracts.ts';

interface CustomVideoTemplate extends VideoRouteConfig {
  readonly name: string;
  readonly operation: 'video.generate';
  readonly editPath: null;
}

const ratios = ['16:9', '9:16', '4:3', '3:4', '1:1', '21:9'];
const frames = ['text_to_video', 'first_frame', 'start_end'] as const;
// Protocol bounds already used by the existing encoders; model verification remains separate.
const parameters: VideoParameterSpec = {
  ratios,
  resolutions: ['720p', '1080p'],
  durations: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  maxPromptCodepoints: 3000,
  maxImages: 0,
  maxVideos: 0,
  maxAudios: 0,
  maxInputs: 0,
  maxSubjects: 0,
  maxSubjectImages: 0,
  generateAudio: false,
  watermark: false,
  offPeak: false,
  audioSettings: [],
  requiresResolution: false,
  referenceAudioRequiresVisual: false,
  referenceDurations: [],
};
const defaults = {
  operation: 'video.generate',
  vendor: 'custom',
  editPath: null,
  requestDefaults: {},
  outputSpec: {},
} as const;

/** Paths are relative to the card's versioned base URL. No model-name aliases or materials. */
export const customVideoTemplates: readonly CustomVideoTemplate[] = [
  {
    ...defaults,
    name: '火山方舟 Videos',
    driver: 'volcengine-ark-videos',
    submitPath: '/contents/generations/tasks',
    queryPathTemplate: '/contents/generations/tasks/{task_id}',
    paramSpec: {
      supportedModes: [
        'text_to_video',
        'first_frame',
        'last_frame',
        'start_end',
        'full',
        'video_ref',
      ],
      parameters: {
        ...parameters,
        ratios: [...ratios, 'adaptive'],
        resolutions: ['480p', '720p', '1080p', '4k'],
        durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        maxImages: 9,
        maxVideos: 3,
        maxAudios: 3,
        maxInputs: 15,
        generateAudio: true,
        watermark: true,
        referenceAudioRequiresVisual: true,
      },
    },
  },
  {
    ...defaults,
    name: 'Kling Videos',
    driver: 'kling-videos',
    submitPath: '/videos/text2video',
    queryPathTemplate: '/videos/text2video/{task_id}',
    paramSpec: {
      supportedModes: frames,
      parameters: {
        ...parameters,
        maxPromptCodepoints: 2500,
        durations: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
        maxImages: 2,
        maxInputs: 2,
        generateAudio: true,
      },
    },
  },
  {
    ...defaults,
    name: 'Kling Omni Videos',
    driver: 'kling-videos',
    submitPath: '/videos/omni-video',
    queryPathTemplate: '/videos/omni-video/{task_id}',
    paramSpec: {
      supportedModes: [...frames, 'video_ref'],
      parameters: {
        ...parameters,
        maxPromptCodepoints: 2500,
        resolutions: ['720p', '1080p', '4k'],
        maxImages: 2,
        maxVideos: 1,
        maxInputs: 3,
        generateAudio: true,
      },
    },
  },
  {
    ...defaults,
    name: 'Vidu Videos',
    driver: 'vidu-videos',
    submitPath: '/text2video',
    queryPathTemplate: '/tasks/{task_id}/creations',
    paramSpec: {
      supportedModes: [...frames, 'reference_subjects'],
      parameters: {
        ...parameters,
        maxPromptCodepoints: 5000,
        ratios: ratios.filter((ratio) => ratio !== '21:9'),
        resolutions: ['540p', '720p', '1080p'],
        durations: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
        maxImages: 7,
        maxInputs: 7,
        maxSubjects: 7,
        maxSubjectImages: 3,
        generateAudio: true,
        watermark: true,
        offPeak: true,
      },
    },
  },
  {
    ...defaults,
    name: 'Veo Videos',
    driver: 'veo-videos',
    submitPath: '/models/{model}:predictLongRunning',
    queryPathTemplate: '/operations/{task_id}',
    paramSpec: {
      supportedModes: [...frames, 'reference_subjects'],
      parameters: {
        ...parameters,
        ratios: ['16:9', '9:16'],
        resolutions: ['720p', '1080p', '4k'],
        durations: [4, 5, 6, 7, 8],
        maxImages: 3,
        maxInputs: 3,
        maxSubjects: 3,
        maxSubjectImages: 3,
      },
    },
  },
];

export function findCustomVideoTemplate(
  driver: string,
  operation: string,
  submitPath: string | null | undefined,
) {
  return customVideoTemplates.find(
    (item) =>
      item.driver === driver && item.operation === operation && item.submitPath === submitPath,
  );
}
