import { IMAGE_INPUT_TYPES, legacyVideoInputs } from '../assets/media-formats.ts';
import {
  GEMINI_IMAGE_MODELS,
  GEMINI_IMAGE_SUBMIT_PATH,
  geminiImageLimits,
} from '../generations/image/gemini.ts';
import {
  KLING_AVATAR_MODEL,
  KLING_AVATAR_PATH,
  WAN_VIDEO_MODELS,
  WAN_SUBMIT_PATH,
  WAN_QUERY_PATH,
  WAN_RATIOS,
  WAN_RESOLUTIONS,
  WAN_MODES,
} from '../generations/video/driver-capabilities.ts';
import type { VideoMode } from '../generations/video/contracts.ts';
import type { VideoParameterSpec } from '../providers/contracts.ts';

const defaults = {
  ratios: [],
  resolutions: [],
  durations: [],
  maxPromptCodepoints: 5000,
  maxImages: 0,
  maxInputs: 0,
  maxVideos: 0,
  maxAudios: 0,
  maxSubjects: 0,
  maxSubjectImages: 0,
  generateAudio: false,
  watermark: false,
  offPeak: false,
  audioSettings: [],
  requiresResolution: false,
  referenceAudioRequiresVisual: false,
  referenceDurations: [],
} satisfies VideoParameterSpec;

const horse = {
  ...defaults,
  maxPromptCodepoints: 3000,
  watermark: true,
  durations: Array.from({ length: 13 }, (_, i) => i + 3),
  resolutions: ['720p', '1080p'],
};

function video(options: {
  key: string;
  label: string;
  vendor: string;
  driver: string;
  submitPath: string;
  queryPath: string;
  models: readonly string[];
  modes: readonly VideoMode[];
  parameters: VideoParameterSpec;
  inputs: string[];
}) {
  const { key, label, vendor, driver, submitPath, queryPath, models, modes, parameters, inputs } =
    options;
  return {
    templateKey: key,
    label,
    modelIds: models,
    requiredInputs: inputs,
    supportedModes: modes,
    route: {
      providerType: 'onelink',
      operation: 'video.generate',
      classification: 'video',
      driver,
      vendor,
      submitPath,
      queryPathTemplate: queryPath,
      sourceKind: 'protocol-reference',
      source: 'OneLink ' + label + '接入文档',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        supportedModes: modes,
        parameters: { ...parameters, allowedInputMedia: legacyVideoInputs(parameters) },
      },
      requestDefaults: {},
      outputSpec: {},
      capabilityMetadata: { video: { modes, cancellation: { supported: false } } },
    },
  };
}

const horsePaths = {
  vendor: 'happyhorse',
  driver: 'happyhorse-videos',
  submitPath: '/happyhorse/v1/services/aigc/video-generation/video-synthesis',
  queryPath: '/happyhorse/v1/tasks/{task_id}',
};
const definitions = [
  video({
    key: 'video-wanxiang-3',
    label: '万相 3.0 视频',
    vendor: 'wanxiang',
    driver: 'wanxiang-videos',
    submitPath: WAN_SUBMIT_PATH,
    queryPath: WAN_QUERY_PATH,
    models: WAN_VIDEO_MODELS,
    modes: WAN_MODES,
    parameters: {
      ...defaults,
      ratios: WAN_RATIOS,
      resolutions: WAN_RESOLUTIONS,
      durations: [-1, ...Array.from({ length: 29 }, (_, i) => i + 2)],
      maxImages: 10,
      maxVideos: 5,
      maxAudios: 5,
      maxInputs: 16,
      generateAudio: true,
      watermark: true,
    },
    inputs: [
      '文生使用提示词，首尾帧和混合参考互斥',
      '视频编辑或视频参考需输入视频，音视频各最多 15 秒',
    ],
  }),
  video({
    key: 'video-kling-avatar',
    label: '可灵数字人',
    vendor: 'kling',
    driver: 'kling-videos',
    submitPath: KLING_AVATAR_PATH,
    queryPath: KLING_AVATAR_PATH + '/{task_id}',
    models: [KLING_AVATAR_MODEL],
    modes: ['avatar'],
    parameters: {
      ...defaults,
      maxInputs: 2,
      maxImages: 1,
      maxAudios: 1,
      referenceAudioRequiresVisual: true,
    },
    inputs: ['1 张已授权人物图', '1 段已授权驱动音频'],
  }),
  ...GEMINI_IMAGE_MODELS.map((model) => {
    const limits = geminiImageLimits(model)!;
    const supportedModes = ['generate', 'edit'];
    return {
      templateKey: model.replaceAll('.', '-'),
      label: model + ' 生图与编辑',
      modelIds: [model],
      requiredInputs: ['提示词', '编辑时提供参考图'],
      supportedModes,
      route: {
        providerType: 'onelink',
        operation: 'image.generate',
        classification: 'image',
        vendor: 'google',
        driver: 'gemini-images',
        submitPath: GEMINI_IMAGE_SUBMIT_PATH,
        editPath: null,
        queryPathTemplate: null,
        sourceKind: 'protocol-reference',
        source: 'OneLink Gemini 原生生图接入指南',
        sourceVersion: '2026-12',
        enabled: true,
        paramSpec: {
          supportedOperations: supportedModes,
          requiresAsync: false,
          maxN: 1,
          allowExplicitN: true,
          ...limits,
          allowCustomDimensions: false,
          allowedInputImageTypes: IMAGE_INPUT_TYPES,
          allowGenerateReferences: true,
          allowMaskPng: false,
          allowOutpaintGeometry: false,
          allowedQualities: [],
          allowedBackgrounds: [],
          allowedModerations: [],
          allowedOutputFormats: [],
          allowOutputCompression: false,
          allowUserField: false,
          allowWatermarkOverride: false,
          async: null,
        },
        requestDefaults: { defaultSize: '1K' },
        outputSpec: { fixedOutputFormat: null },
      },
    };
  }),
  video({
    ...horsePaths,
    key: 'video-happyhorse-i2v',
    label: 'HappyHorse 首帧图生',
    models: ['happyhorse-1.0-i2v', 'happyhorse-1.1-i2v'],
    modes: ['first_frame'],
    parameters: { ...horse, maxImages: 1, maxInputs: 1 },
    inputs: ['一张首帧图片'],
  }),
  video({
    ...horsePaths,
    key: 'video-happyhorse-r2v',
    label: 'HappyHorse 主体参考',
    models: ['happyhorse-1.0-r2v', 'happyhorse-1.1-r2v'],
    modes: ['reference_subjects'],
    parameters: {
      ...horse,
      ratios: ['16:9', '9:16', '1:1', '4:3', '3:4', '4:5', '5:4'],
      maxImages: 9,
      maxInputs: 9,
      maxSubjects: 9,
      maxSubjectImages: 9,
    },
    inputs: ['至少一个主体及其参考图'],
  }),
  video({
    ...horsePaths,
    key: 'video-happyhorse-edit',
    label: 'HappyHorse 视频编辑',
    models: ['happyhorse-1.0-video-edit', 'happyhorse-1.1-video-edit'],
    modes: ['video_edit'],
    parameters: {
      ...horse,
      durations: [],
      maxImages: 5,
      maxInputs: 6,
      maxVideos: 1,
      audioSettings: ['auto', 'origin'],
    },
    inputs: ['一个视频，可附参考图'],
  }),
];

export const mediaTemplateSeeds = definitions.map(
  ({ templateKey, label, route, requiredInputs }, i) => ({
    template_key: templateKey,
    label,
    description: requiredInputs.join('。'),
    operation: route.operation,
    driver: route.driver,
    vendor: route.vendor,
    sort_order: 140 + i,
    route_template: route,
    ui_hints: {},
  }),
);

// Editor hints never publish a route or grant access to a provider.
export const mediaProtocols = [
  ...definitions.map(({ templateKey, modelIds, requiredInputs, supportedModes, route }) => ({
    templateKey,
    modelIds,
    requiredInputs,
    supportedModes,
    operation: route.operation,
    driver: route.driver,
    submitPath: route.submitPath,
    queryPathTemplate: route.queryPathTemplate,
    runtimeAvailable: true,
  })),
  {
    templateKey: 'video-happyhorse',
    modelIds: ['happyhorse-1.0-t2v', 'happyhorse-1.1-t2v'],
    requiredInputs: ['提示词'],
    supportedModes: ['text_to_video'],
    operation: 'video.generate',
    driver: horsePaths.driver,
    submitPath: horsePaths.submitPath,
    queryPathTemplate: horsePaths.queryPath,
    runtimeAvailable: true,
  },
];
