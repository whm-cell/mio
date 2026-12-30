import { mediaTemplateSeeds } from './media-protocols.ts';
import {
  IMAGE_INPUT_TYPES,
  SAMPLE_INPUT_TYPES,
  legacyVideoInputs,
} from '../assets/media-formats.ts';
import type { Pool } from 'pg';
import {
  KLING_EXPAND_QUERY_PATH,
  KLING_EXPAND_SUBMIT_PATH,
} from '../generations/image/contracts.ts';
import {
  checkProviderOperations,
  providerOperationCheck,
  upgradeProviderOperationSQL,
} from '../providers/operation-schema.ts';

const SEEDREAM_5_LITE_RESOLUTION_MAP = {
  '2K': {
    '1:1': '2048x2048',
    '4:3': '2304x1728',
    '3:4': '1728x2304',
    '16:9': '2848x1600',
    '9:16': '1600x2848',
    '3:2': '2496x1664',
    '2:3': '1664x2496',
    '21:9': '3136x1344',
  },
  '3K': {
    '1:1': '3072x3072',
    '4:3': '3456x2592',
    '3:4': '2592x3456',
    '16:9': '4096x2304',
    '9:16': '2304x4096',
    '3:2': '3744x2496',
    '2:3': '2496x3744',
    '21:9': '4704x2016',
  },
  '4K': {
    '1:1': '4096x4096',
    '4:3': '4704x3520',
    '3:4': '3520x4704',
    '16:9': '5504x3040',
    '9:16': '3040x5504',
    '3:2': '4992x3328',
    '2:3': '3328x4992',
    '21:9': '6240x2656',
  },
} as const;

const SEEDREAM_5_PRO_RESOLUTION_MAP = {
  '1K': {
    '1:1': '1024x1024',
    '4:3': '1152x864',
    '3:4': '864x1152',
    '16:9': '1424x800',
    '9:16': '800x1424',
    '3:2': '1248x832',
    '2:3': '832x1248',
    '21:9': '1568x672',
  },
  '1.5K': {
    '1:1': '1536x1536',
    '4:3': '1792x1344',
    '3:4': '1344x1792',
    '16:9': '2048x1152',
    '9:16': '1152x2048',
    '3:2': '1872x1248',
    '2:3': '1248x1872',
    '21:9': '2352x1008',
  },
  '2K': {
    '1:1': '2048x2048',
    '4:3': '2368x1776',
    '3:4': '1776x2368',
    '16:9': '2816x1584',
    '9:16': '1584x2816',
    '3:2': '2496x1664',
    '2:3': '1664x2496',
    '21:9': '3136x1344',
  },
} as const;

const GPT_IMAGE_2_RESOLUTION_MAP = {
  '1K': {
    '1:1': '1024x1024',
    '4:3': '1152x864',
    '3:4': '864x1152',
    '16:9': '1280x720',
    '9:16': '720x1280',
    '3:2': '1248x832',
    '2:3': '832x1248',
    '21:9': '1568x672',
  },
  '2K': {
    '1:1': '2048x2048',
    '4:3': '2048x1536',
    '3:4': '1536x2048',
    '16:9': '2560x1440',
    '9:16': '1440x2560',
    '3:2': '2496x1664',
    '2:3': '1664x2496',
    '21:9': '3136x1344',
  },
  '3K': {
    '1:1': '2560x2560',
    '4:3': '3072x2304',
    '3:4': '2304x3072',
    '16:9': '3072x1728',
    '9:16': '1728x3072',
    '3:2': '3072x2048',
    '2:3': '2048x3072',
    '21:9': '3072x1312',
  },
  '4K': {
    '1:1': '2880x2880',
    '4:3': '3200x2400',
    '3:4': '2400x3200',
    '16:9': '3840x2160',
    '9:16': '2160x3840',
    '3:2': '3456x2304',
    '2:3': '2304x3456',
    '21:9': '3840x1648',
  },
} as const;

const COMMON_IMAGE_RATIOS = ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'] as const;

const klingOmniReferenceLimit = 10;
const klingOmniDescription = `适用于 Kling Omni 专属端点，支持 1K/2K 分辨率和最多 ${klingOmniReferenceLimit} 张有序参考图（image_list）`;

const imageRouteTemplatesSeedEntries = [
  {
    template_key: 'seedream-5',
    label: '火山 Seedream 5.0 Lite 同步多图模板',
    description: '适用于火山方舟同步出图协议，支持 2K/3K/4K 比例映射与最多 14 张参考图',
    operation: 'image.generate',
    vendor: 'volcengine',
    driver: 'volcengine-ark-images',
    sort_order: 10,
    route_template: {
      providerType: 'onelink',
      operation: 'image.generate',
      vendor: 'volcengine',
      driver: 'volcengine-ark-images',
      classification: 'image',
      submitPath: '/volc/api/v3/images/generations',
      sourceKind: 'protocol-reference',
      source: 'OneLink 火山方舟图像生成接入指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        supportedOperations: ['generate'],
        requiresAsync: false,
        maxN: 4,
        allowExplicitN: true,
        allowedSizes: ['2K', '3K', '4K'],
        resolutionSizeMap: SEEDREAM_5_LITE_RESOLUTION_MAP,
        allowCustomDimensions: false,
        maxReferenceImages: 14,
        allowGenerateReferences: true,
        allowMaskPng: false,
        allowOutpaintGeometry: false,
        allowedQualities: [],
        allowedBackgrounds: [],
        allowedModerations: [],
        allowedOutputFormats: [],
        allowOutputCompression: false,
        allowUserField: false,
        allowedAspectRatios: [...COMMON_IMAGE_RATIOS],
        allowWatermarkOverride: true,
        async: null,
      },
      requestDefaults: {
        defaultSize: '2K',
        watermark: false,
      },
      outputSpec: {
        fixedOutputFormat: null,
      },
    },
    ui_hints: {
      recommendedSizes: ['2K', '3K', '4K'],
      recommendedAspectRatios: [...COMMON_IMAGE_RATIOS],
      recommendedOutputFormats: [],
    },
  },
  {
    template_key: 'kling-standard',
    label: '可灵 Kling 标准异步生图模板',
    description: '适用于 Kling 标准异步端点，支持 1K/2K 分辨率、比例与单参考图',
    operation: 'image.generate',
    vendor: 'kling',
    driver: 'kling-images',
    sort_order: 20,
    route_template: {
      providerType: 'onelink',
      operation: 'image.generate',
      vendor: 'kling',
      driver: 'kling-images',
      classification: 'image',
      submitPath: '/kling/v1/images/generations',
      queryPathTemplate: '/kling/v1/images/generations/{task_id}',
      sourceKind: 'protocol-reference',
      source: 'OneLink Kling 系列模型接入指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        supportedOperations: ['generate'],
        requiresAsync: true,
        maxN: 4,
        allowExplicitN: true,
        allowedSizes: ['1K', '2K'],
        allowCustomDimensions: false,
        maxReferenceImages: 1,
        allowGenerateReferences: true,
        allowMaskPng: false,
        allowOutpaintGeometry: false,
        allowedQualities: [],
        allowedBackgrounds: [],
        allowedModerations: [],
        allowedOutputFormats: [],
        allowOutputCompression: false,
        allowUserField: false,
        allowedAspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'],
        allowWatermarkOverride: false,
        async: {
          operations: ['generate'],
          maxQueries: 120,
          maxAgeSeconds: 600,
        },
      },
      requestDefaults: {
        defaultSize: '1K',
        referenceFormat: 'image',
      },
      outputSpec: {
        fixedOutputFormat: null,
      },
    },
    ui_hints: {
      recommendedSizes: ['1K', '2K'],
      recommendedAspectRatios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'],
      recommendedOutputFormats: [],
    },
  },
  {
    template_key: 'kling-omni',
    label: '可灵 Kling Omni 异步模板',
    description: klingOmniDescription,
    operation: 'image.generate',
    vendor: 'kling',
    driver: 'kling-images',
    sort_order: 30,
    route_template: {
      providerType: 'onelink',
      operation: 'image.generate',
      vendor: 'kling',
      driver: 'kling-images',
      classification: 'image',
      submitPath: '/kling/v1/images/omni-image',
      queryPathTemplate: '/kling/v1/images/omni-image/{task_id}',
      sourceKind: 'protocol-reference',
      source: 'OneLink Kling Omni 模型接入指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        supportedOperations: ['generate'],
        requiresAsync: true,
        maxN: 1,
        allowExplicitN: true,
        allowedSizes: ['1K', '2K'],
        allowCustomDimensions: false,
        maxReferenceImages: klingOmniReferenceLimit,
        allowGenerateReferences: true,
        allowMaskPng: false,
        allowOutpaintGeometry: false,
        allowedQualities: [],
        allowedBackgrounds: [],
        allowedModerations: [],
        allowedOutputFormats: [],
        allowOutputCompression: false,
        allowUserField: false,
        allowedAspectRatios: ['auto', '16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'],
        allowWatermarkOverride: false,
        async: {
          operations: ['generate'],
          maxQueries: 120,
          maxAgeSeconds: 600,
        },
      },
      requestDefaults: {
        defaultSize: '1K',
        referenceFormat: 'image_list',
      },
      outputSpec: {
        fixedOutputFormat: null,
      },
    },
    ui_hints: {
      recommendedSizes: ['1K', '2K'],
      recommendedAspectRatios: ['auto', '16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'],
      recommendedOutputFormats: [],
    },
  },
  {
    template_key: 'vidu-async',
    label: '生数 Vidu 异步生图模板',
    description: '适用于 Vidu 异步端点，支持 1080p/2K/4K 分辨率、8 种画幅比例并省略显式 n',
    operation: 'image.generate',
    vendor: 'vidu',
    driver: 'vidu-images',
    sort_order: 40,
    route_template: {
      providerType: 'onelink',
      operation: 'image.generate',
      vendor: 'vidu',
      driver: 'vidu-images',
      classification: 'image',
      submitPath: '/vidu/ent/v2/reference2image',
      queryPathTemplate: '/vidu/ent/v2/tasks/{task_id}/creations',
      sourceKind: 'protocol-reference',
      source: 'OneLink Vidu 系列模型接入指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        supportedOperations: ['generate'],
        requiresAsync: true,
        maxN: 1,
        allowExplicitN: false,
        allowedSizes: ['1080p', '2K', '4K'],
        allowCustomDimensions: false,
        maxReferenceImages: 7,
        allowGenerateReferences: true,
        allowMaskPng: false,
        allowOutpaintGeometry: false,
        allowedQualities: [],
        allowedBackgrounds: [],
        allowedModerations: [],
        allowedOutputFormats: [],
        allowOutputCompression: false,
        allowUserField: false,
        allowedAspectRatios: [...COMMON_IMAGE_RATIOS],
        allowWatermarkOverride: false,
        async: {
          operations: ['generate'],
          maxQueries: 120,
          maxAgeSeconds: 600,
        },
      },
      requestDefaults: {
        defaultSize: '1080p',
      },
      outputSpec: {
        fixedOutputFormat: null,
      },
    },
    ui_hints: {
      recommendedSizes: ['1080p', '2K', '4K'],
      recommendedAspectRatios: [...COMMON_IMAGE_RATIOS],
      recommendedOutputFormats: [],
    },
  },
  {
    template_key: 'openai-images',
    label: 'OpenAI GPT-Image 2 系列同步生图模板',
    description:
      '适用于 GPT-Image 2 / 2.5 / 2.6 的 /v1/images/generations 与 /v1/images/edits，支持 1K–4K 比例映射与多图编辑',
    operation: 'image.generate',
    vendor: 'openai',
    driver: 'openai-images',
    sort_order: 50,
    route_template: {
      providerType: 'onelink',
      operation: 'image.generate',
      vendor: 'openai',
      driver: 'openai-images',
      classification: 'image',
      submitPath: '/v1/images/generations',
      editPath: '/v1/images/edits',
      sourceKind: 'protocol-reference',
      source: 'OneLink OpenAI GPT-Image 2 兼容接口指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        supportedOperations: ['generate', 'edit'],
        requiresAsync: false,
        maxN: 10,
        allowExplicitN: true,
        allowedSizes: ['1K', '2K', '3K', '4K'],
        resolutionSizeMap: GPT_IMAGE_2_RESOLUTION_MAP,
        allowCustomDimensions: false,
        maxReferenceImages: 16,
        allowGenerateReferences: false,
        allowMaskPng: false,
        allowOutpaintGeometry: false,
        allowedQualities: [],
        allowedBackgrounds: [],
        allowedModerations: [],
        allowedOutputFormats: [],
        allowOutputCompression: false,
        allowUserField: false,
        allowedAspectRatios: [...COMMON_IMAGE_RATIOS],
        allowWatermarkOverride: false,
        async: null,
      },
      requestDefaults: {
        defaultSize: '2K',
      },
      outputSpec: {
        fixedOutputFormat: null,
      },
    },
    ui_hints: {
      recommendedSizes: ['1K', '2K', '3K', '4K'],
      recommendedAspectRatios: [...COMMON_IMAGE_RATIOS],
      recommendedOutputFormats: [],
    },
  },
];

const seedream5ProTemplateSeedEntry = {
  template_key: 'seedream-5-pro',
  label: '火山 Seedream 5.0 Pro 同步单图模板',
  description: '适用于 doubao-seedream-5-0-pro，支持 1K/1.5K/2K 比例映射与最多 10 张参考图',
  operation: 'image.generate',
  vendor: 'volcengine',
  driver: 'volcengine-ark-images',
  sort_order: 15,
  route_template: {
    providerType: 'onelink',
    operation: 'image.generate',
    vendor: 'volcengine',
    driver: 'volcengine-ark-images',
    classification: 'image',
    submitPath: '/volc/api/v3/images/generations',
    sourceKind: 'protocol-reference',
    source: 'OneLink 火山方舟 Seedream 5.0 Pro 接入指南',
    sourceVersion: '2026-12',
    enabled: true,
    paramSpec: {
      supportedOperations: ['generate'],
      requiresAsync: false,
      maxN: 1,
      allowExplicitN: true,
      allowedSizes: ['1K', '1.5K', '2K'],
      resolutionSizeMap: SEEDREAM_5_PRO_RESOLUTION_MAP,
      allowCustomDimensions: false,
      maxReferenceImages: 10,
      allowGenerateReferences: true,
      allowMaskPng: false,
      allowOutpaintGeometry: false,
      allowedQualities: [],
      allowedBackgrounds: [],
      allowedModerations: [],
      allowedOutputFormats: [],
      allowOutputCompression: false,
      allowUserField: false,
      allowedAspectRatios: [...COMMON_IMAGE_RATIOS],
      allowWatermarkOverride: true,
      async: null,
    },
    requestDefaults: {
      defaultSize: '2K',
      watermark: false,
    },
    outputSpec: {
      fixedOutputFormat: null,
    },
  },
  ui_hints: {
    recommendedSizes: ['1K', '1.5K', '2K'],
    recommendedAspectRatios: [...COMMON_IMAGE_RATIOS],
    recommendedOutputFormats: [],
  },
};

const imageResolutionMatrixUpgradeSeedJson = JSON.stringify([
  ...imageRouteTemplatesSeedEntries,
  seedream5ProTemplateSeedEntry,
]).replaceAll("'", "''");

const seedream5ProSeedJson = JSON.stringify([seedream5ProTemplateSeedEntry]).replaceAll("'", "''");

const initialRouteTemplatesSeedJson = JSON.stringify([
  ...imageRouteTemplatesSeedEntries,
  {
    template_key: 'kling-expand',
    label: '可灵 Kling 原生扩图异步模板',
    description: '适用于可灵原生扩图端点，使用单张参考图和四边扩展像素',
    operation: 'image.generate',
    vendor: 'kling',
    driver: 'kling-images',
    sort_order: 35,
    route_template: {
      providerType: 'onelink',
      operation: 'image.generate',
      vendor: 'kling',
      driver: 'kling-images',
      classification: 'image',
      submitPath: KLING_EXPAND_SUBMIT_PATH,
      queryPathTemplate: KLING_EXPAND_QUERY_PATH,
      sourceKind: 'protocol-reference',
      source: 'OneLink Kling 原生扩图协议',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        supportedOperations: ['outpaint'],
        requiresAsync: true,
        maxN: 1,
        allowExplicitN: true,
        allowedSizes: null,
        allowCustomDimensions: false,
        maxReferenceImages: 1,
        allowGenerateReferences: false,
        allowMaskPng: false,
        allowOutpaintGeometry: true,
        allowedQualities: [],
        allowedBackgrounds: [],
        allowedModerations: [],
        allowedOutputFormats: [],
        allowedAspectRatios: [],
        allowWatermarkOverride: false,
        async: {
          operations: ['outpaint'],
          maxQueries: 120,
          maxAgeSeconds: 600,
        },
      },
      requestDefaults: { referenceFormat: 'image' },
      outputSpec: { fixedOutputFormat: null },
    },
    ui_hints: {},
  },
  {
    template_key: 'openai-chat',
    label: 'OpenAI 兼容文本/多模态对话模板',
    description: '适用于 /v1/chat/completions 协议，可开启视觉图片输入能力',
    operation: 'chat',
    vendor: 'openai',
    driver: 'openai-chat',
    sort_order: 60,
    route_template: {
      providerType: 'onelink',
      operation: 'chat',
      vendor: 'openai',
      driver: 'openai-chat',
      classification: 'chat',
      submitPath: '/v1/chat/completions',
      sourceKind: 'protocol-reference',
      source: 'OneLink Chat Completions 接入规范',
      sourceVersion: '2026-11',
      enabled: true,
      capabilityMetadata: {
        inputModalities: ['text'],
      },
    },
    ui_hints: {
      recommendedSizes: [],
      recommendedAspectRatios: [],
      recommendedOutputFormats: [],
    },
  },
  {
    template_key: 'anthropic-messages',
    label: 'Anthropic Messages 对话模板',
    description: '适用于 /v1/messages 原生对话协议，默认支持图文多模态输入',
    operation: 'chat',
    vendor: 'anthropic',
    driver: 'anthropic-messages',
    sort_order: 70,
    route_template: {
      providerType: 'onelink',
      operation: 'chat',
      vendor: 'anthropic',
      driver: 'anthropic-messages',
      classification: 'chat',
      submitPath: '/v1/messages',
      sourceKind: 'protocol-reference',
      source: 'OneLink Anthropic Messages 接入规范',
      sourceVersion: '2026-11',
      enabled: true,
      capabilityMetadata: {
        inputModalities: ['text', 'image'],
      },
    },
    ui_hints: {
      recommendedSizes: [],
      recommendedAspectRatios: [],
      recommendedOutputFormats: [],
    },
  },
]).replaceAll("'", "''");

const videoAndVoiceRouteTemplatesSeedJson = JSON.stringify([
  {
    template_key: 'video-seedance-ark',
    label: '火山 Seedance 2.0/2.5 全能视频模板',
    description: '适用于火山方舟视频异步协议，支持文生、首尾帧、视频参考与全能多模态参考',
    operation: 'video.generate',
    vendor: 'volcengine',
    driver: 'volcengine-ark-videos',
    sort_order: 80,
    route_template: {
      providerType: 'onelink',
      operation: 'video.generate',
      vendor: 'volcengine',
      driver: 'volcengine-ark-videos',
      classification: 'video',
      submitPath: '/volc/api/v3/contents/generations/tasks',
      queryPathTemplate: '/volc/api/v3/contents/generations/tasks/{task_id}',
      sourceKind: 'protocol-reference',
      source: 'OneLink 火山方舟视频生成接入指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        supportedModes: [
          'full',
          'text_to_video',
          'first_frame',
          'last_frame',
          'start_end',
          'video_ref',
        ],
        parameters: {
          ratios: ['16:9', '9:16', '4:3', '3:4', '1:1', '21:9', 'adaptive'],
          resolutions: ['480p', '720p', '1080p', '4k'],
          durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
          maxPromptCodepoints: 3000,
          maxImages: 9,
          maxVideos: 3,
          maxAudios: 3,
          maxInputs: 15,
          maxSubjects: 0,
          maxSubjectImages: 0,
          generateAudio: true,
          watermark: true,
          offPeak: false,
          audioSettings: [],
          requiresResolution: false,
          referenceAudioRequiresVisual: true,
          referenceDurations: [],
        },
      },
      requestDefaults: {},
      outputSpec: {},
      capabilityMetadata: {
        video: {
          modes: ['full', 'text_to_video', 'first_frame', 'last_frame', 'start_end', 'video_ref'],
          cancellation: { supported: false },
        },
      },
    },
    ui_hints: {},
  },
  {
    template_key: 'video-vega-ark',
    label: '火山 Vega 1.5 首尾帧视频模板',
    description: '适用于火山方舟兼容协议（Vega 系列），要求显式传分辨率',
    operation: 'video.generate',
    vendor: 'volcengine',
    driver: 'volcengine-ark-videos',
    sort_order: 85,
    route_template: {
      providerType: 'onelink',
      operation: 'video.generate',
      vendor: 'volcengine',
      driver: 'volcengine-ark-videos',
      classification: 'video',
      submitPath: '/volc/api/v3/contents/generations/tasks',
      queryPathTemplate: '/volc/api/v3/contents/generations/tasks/{task_id}',
      sourceKind: 'protocol-reference',
      source: 'OneLink Vega 视频生成接入指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        supportedModes: ['text_to_video', 'first_frame', 'start_end'],
        parameters: {
          ratios: ['16:9', '9:16', '4:3', '3:4', '1:1', '21:9', 'adaptive'],
          resolutions: ['480p', '720p', '1080p'],
          durations: [4, 5, 6, 7, 8, 9, 10, 11, 12],
          maxPromptCodepoints: 3000,
          maxImages: 2,
          maxVideos: 0,
          maxAudios: 0,
          maxInputs: 2,
          maxSubjects: 0,
          maxSubjectImages: 0,
          generateAudio: true,
          watermark: true,
          offPeak: false,
          audioSettings: [],
          requiresResolution: true,
          referenceAudioRequiresVisual: false,
          referenceDurations: [],
        },
      },
      requestDefaults: {},
      outputSpec: {},
      capabilityMetadata: {
        video: {
          modes: ['text_to_video', 'first_frame', 'start_end'],
          cancellation: { supported: false },
        },
      },
    },
    ui_hints: {},
  },
  {
    template_key: 'video-kling-standard',
    label: '可灵 Kling V3 标准视频模板',
    description: '适用于 Kling 标准文生、首帧与首尾帧视频协议，支持 5-15 秒原生音频',
    operation: 'video.generate',
    vendor: 'kling',
    driver: 'kling-videos',
    sort_order: 90,
    route_template: {
      providerType: 'onelink',
      operation: 'video.generate',
      vendor: 'kling',
      driver: 'kling-videos',
      classification: 'video',
      submitPath: '/kling/v1/videos/text2video',
      queryPathTemplate: '/kling/v1/videos/text2video/{task_id}',
      sourceKind: 'protocol-reference',
      source: 'OneLink Kling 视频生成接入指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        supportedModes: ['text_to_video', 'first_frame', 'start_end'],
        parameters: {
          ratios: ['16:9', '9:16', '4:3', '3:4', '1:1', '21:9'],
          resolutions: ['720p', '1080p'],
          durations: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
          maxPromptCodepoints: 2500,
          maxImages: 2,
          maxVideos: 0,
          maxAudios: 0,
          maxInputs: 2,
          maxSubjects: 0,
          maxSubjectImages: 0,
          generateAudio: true,
          watermark: false,
          offPeak: false,
          audioSettings: [],
          requiresResolution: false,
          referenceAudioRequiresVisual: false,
          referenceDurations: [],
        },
      },
      requestDefaults: {},
      outputSpec: {},
      capabilityMetadata: {
        video: {
          modes: ['text_to_video', 'first_frame', 'start_end'],
          cancellation: { supported: false },
        },
      },
    },
    ui_hints: {},
  },
  {
    template_key: 'video-kling-omni',
    label: '可灵 Kling Omni 视频模板',
    description: '适用于 Kling Omni 专属端点，支持首尾帧与单参考视频',
    operation: 'video.generate',
    vendor: 'kling',
    driver: 'kling-videos',
    sort_order: 95,
    route_template: {
      providerType: 'onelink',
      operation: 'video.generate',
      vendor: 'kling',
      driver: 'kling-videos',
      classification: 'video',
      submitPath: '/kling/v1/videos/omni-video',
      queryPathTemplate: '/kling/v1/videos/omni-video/{task_id}',
      sourceKind: 'protocol-reference',
      source: 'OneLink Kling Omni 视频接入指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        supportedModes: ['text_to_video', 'first_frame', 'start_end', 'video_ref'],
        parameters: {
          ratios: ['16:9', '9:16', '4:3', '3:4', '1:1', '21:9'],
          resolutions: ['720p', '1080p', '4k'],
          durations: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
          maxPromptCodepoints: 2500,
          maxImages: 2,
          maxVideos: 1,
          maxAudios: 0,
          maxInputs: 3,
          maxSubjects: 0,
          maxSubjectImages: 0,
          generateAudio: true,
          watermark: false,
          offPeak: false,
          audioSettings: [],
          requiresResolution: false,
          referenceAudioRequiresVisual: false,
          referenceDurations: [],
        },
      },
      requestDefaults: {},
      outputSpec: {},
      capabilityMetadata: {
        video: {
          modes: ['text_to_video', 'first_frame', 'start_end', 'video_ref'],
          cancellation: { supported: false },
        },
      },
    },
    ui_hints: {},
  },
  {
    template_key: 'video-vidu-q3',
    label: '生数 Vidu Q3 Pro 视频模板',
    description: '适用于 Vidu Q3 Pro 文生/首尾帧协议，支持 1-16 秒、原生音频与错峰',
    operation: 'video.generate',
    vendor: 'vidu',
    driver: 'vidu-videos',
    sort_order: 100,
    route_template: {
      providerType: 'onelink',
      operation: 'video.generate',
      vendor: 'vidu',
      driver: 'vidu-videos',
      classification: 'video',
      submitPath: '/vidu/ent/v2/text2video',
      queryPathTemplate: '/vidu/ent/v2/tasks/{task_id}/creations',
      sourceKind: 'protocol-reference',
      source: 'OneLink Vidu 视频生成接入指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        supportedModes: ['text_to_video', 'first_frame', 'start_end'],
        parameters: {
          ratios: ['16:9', '9:16', '4:3', '3:4', '1:1'],
          resolutions: ['540p', '720p', '1080p'],
          durations: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
          maxPromptCodepoints: 5000,
          maxImages: 2,
          maxVideos: 0,
          maxAudios: 0,
          maxInputs: 2,
          maxSubjects: 0,
          maxSubjectImages: 0,
          generateAudio: true,
          watermark: true,
          offPeak: true,
          audioSettings: [],
          requiresResolution: false,
          referenceAudioRequiresVisual: false,
          referenceDurations: [],
        },
      },
      requestDefaults: {},
      outputSpec: {},
      capabilityMetadata: {
        video: {
          modes: ['text_to_video', 'first_frame', 'start_end'],
          cancellation: { supported: false },
        },
      },
    },
    ui_hints: {},
  },
  {
    template_key: 'video-vidu-q2',
    label: '生数 Vidu Q2 主体参考视频模板',
    description: '适用于 Vidu Q2 文生与多主体参考生视频协议，支持 4/8 秒与最多 7 主体',
    operation: 'video.generate',
    vendor: 'vidu',
    driver: 'vidu-videos',
    sort_order: 105,
    route_template: {
      providerType: 'onelink',
      operation: 'video.generate',
      vendor: 'vidu',
      driver: 'vidu-videos',
      classification: 'video',
      submitPath: '/vidu/ent/v2/text2video',
      queryPathTemplate: '/vidu/ent/v2/tasks/{task_id}/creations',
      sourceKind: 'protocol-reference',
      source: 'OneLink Vidu Q2 视频生成接入指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        supportedModes: ['text_to_video', 'reference_subjects'],
        parameters: {
          ratios: ['16:9', '9:16', '4:3', '3:4', '1:1'],
          resolutions: [],
          durations: [4, 8],
          maxPromptCodepoints: 5000,
          maxImages: 7,
          maxVideos: 0,
          maxAudios: 0,
          maxInputs: 7,
          maxSubjects: 7,
          maxSubjectImages: 3,
          generateAudio: true,
          watermark: false,
          offPeak: false,
          audioSettings: [],
          requiresResolution: false,
          referenceAudioRequiresVisual: false,
          referenceDurations: [],
        },
      },
      requestDefaults: {},
      outputSpec: {},
      capabilityMetadata: {
        video: {
          modes: ['text_to_video', 'reference_subjects'],
          cancellation: { supported: false },
        },
      },
    },
    ui_hints: {},
  },
  {
    template_key: 'video-happyhorse',
    label: 'HappyHorse 1.0/1.1 视频模板',
    description: '适用于 HappyHorse 异步视频协议（按型号后缀选择 t2v/i2v/r2v/video-edit 模式）',
    operation: 'video.generate',
    vendor: 'happyhorse',
    driver: 'happyhorse-videos',
    sort_order: 110,
    route_template: {
      providerType: 'onelink',
      operation: 'video.generate',
      vendor: 'happyhorse',
      driver: 'happyhorse-videos',
      classification: 'video',
      submitPath: '/happyhorse/v1/services/aigc/video-generation/video-synthesis',
      queryPathTemplate: '/happyhorse/v1/tasks/{task_id}',
      sourceKind: 'protocol-reference',
      source: 'OneLink HappyHorse 视频生成接入指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        supportedModes: ['text_to_video'],
        parameters: {
          ratios: ['16:9', '9:16', '4:3', '3:4', '1:1', '21:9'],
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
        },
      },
      requestDefaults: {},
      outputSpec: {},
      capabilityMetadata: {
        video: {
          modes: ['text_to_video'],
          cancellation: { supported: false },
        },
      },
    },
    ui_hints: {},
  },
  {
    template_key: 'voice-minimax-list',
    label: 'MiniMax 音色目录查询模板',
    description: '适用于 MiniMax /minimax/v1/get_voice 系统音色与复刻音色目录拉取',
    operation: 'audio.voices.list',
    vendor: 'minimax',
    driver: 'minimax-voices',
    sort_order: 120,
    route_template: {
      providerType: 'onelink',
      operation: 'audio.voices.list',
      vendor: 'minimax',
      driver: 'minimax-voices',
      classification: 'voice',
      submitPath: '/minimax/v1/get_voice',
      sourceKind: 'protocol-reference',
      source: 'OneLink MiniMax 音色目录接入指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {},
      requestDefaults: {},
      outputSpec: {},
      capabilityMetadata: {},
    },
    ui_hints: {},
  },
  {
    template_key: 'voice-minimax-tts',
    label: 'MiniMax 语音合成 TTS 模板',
    description: '适用于 MiniMax speech-2.8 系列 /minimax/v1/t2a_v2 配音合成协议',
    operation: 'audio.tts',
    vendor: 'minimax',
    driver: 'minimax-tts',
    sort_order: 125,
    route_template: {
      providerType: 'onelink',
      operation: 'audio.tts',
      vendor: 'minimax',
      driver: 'minimax-tts',
      classification: 'voice',
      submitPath: '/minimax/v1/t2a_v2',
      sourceKind: 'protocol-reference',
      source: 'OneLink MiniMax TTS 接入指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        speed: { min: 0.5, max: 2, default: 1 },
        volume: { min: 0.01, max: 10, default: 1 },
        pitch: { min: -12, max: 12, default: 0 },
        formats: ['wav', 'mp3', 'flac'],
        defaultFormat: 'mp3',
        textMaxCodePoints: 10000,
        textMaxBytes: 81920,
        sampleMaxBytes: 20971520,
        sampleMinSeconds: 10,
        sampleMaxSeconds: 300,
      },
      requestDefaults: {},
      outputSpec: {},
      capabilityMetadata: {},
    },
    ui_hints: {},
  },
  {
    template_key: 'voice-minimax-clone',
    label: 'MiniMax 音色复刻模板',
    description: '适用于 MiniMax /minimax/v1/t2a_pro/voice_clone 音色复刻协议',
    operation: 'audio.clone',
    vendor: 'minimax',
    driver: 'minimax-clone',
    sort_order: 130,
    route_template: {
      providerType: 'onelink',
      operation: 'audio.clone',
      vendor: 'minimax',
      driver: 'minimax-clone',
      classification: 'voice',
      submitPath: '/minimax/v1/t2a_pro/voice_clone',
      sourceKind: 'protocol-reference',
      source: 'OneLink MiniMax 音色复刻接入指南',
      sourceVersion: '2026-12',
      enabled: true,
      paramSpec: {
        speed: { min: 0.5, max: 2, default: 1 },
        volume: { min: 0.01, max: 10, default: 1 },
        pitch: { min: -12, max: 12, default: 0 },
        formats: ['wav', 'mp3', 'flac'],
        defaultFormat: 'mp3',
        textMaxCodePoints: 10000,
        textMaxBytes: 81920,
        sampleMaxBytes: 20971520,
        sampleMinSeconds: 10,
        sampleMaxSeconds: 300,
      },
      requestDefaults: {},
      outputSpec: {},
      capabilityMetadata: {},
    },
    ui_hints: {},
  },
]).replaceAll("'", "''");

const mediaSeedsJson = JSON.stringify(mediaTemplateSeeds).replaceAll("'", "''");

const legacyInputs = legacyVideoInputs({ maxImages: 1, maxVideos: 1, maxAudios: 1 });

/** Explicit migration only. Startup runs checkAdminSchema when MIO_ADMIN_ENABLED=true. */
export const adminSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_admin_accounts (
  id uuid PRIMARY KEY,
  username text COLLATE "C" NOT NULL UNIQUE
    CHECK (username ~ '^[A-Za-z0-9_.-]{3,64}$'),
  password_hash text NOT NULL
    CHECK (char_length(password_hash) BETWEEN 16 AND 1024),
  is_super_admin boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mio_admin_sessions (
  id uuid PRIMARY KEY,
  admin_id uuid NOT NULL REFERENCES mio_admin_accounts(id) ON DELETE CASCADE,
  token_digest text NOT NULL UNIQUE
    CHECK (char_length(token_digest) = 64),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mio_admin_sessions_admin_idx ON mio_admin_sessions(admin_id);
CREATE INDEX IF NOT EXISTS mio_admin_sessions_expires_idx ON mio_admin_sessions(expires_at);
CREATE TABLE IF NOT EXISTS mio_admin_probe_configs (
  provider_type text PRIMARY KEY DEFAULT 'onelink'
    CHECK (provider_type = 'onelink'),
  masked_hint text,
  key_version integer
    CHECK (key_version IS NULL OR key_version >= 1),
  cipher_format smallint
    CHECK (cipher_format IS NULL OR cipher_format = 1),
  master_key_id text,
  nonce bytea
    CHECK (nonce IS NULL OR octet_length(nonce) = 12),
  ciphertext bytea,
  auth_tag bytea
    CHECK (auth_tag IS NULL OR octet_length(auth_tag) = 16),
  last_probed_at timestamptz,
  last_probe_status text
    CHECK (last_probe_status IS NULL OR last_probe_status IN ('connected', 'failed')),
  last_probe_count integer
    CHECK (last_probe_count IS NULL OR last_probe_count >= 0),
  last_probe_error text,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (cipher_format IS NULL AND master_key_id IS NULL AND nonce IS NULL AND ciphertext IS NULL AND auth_tag IS NULL)
    OR (cipher_format = 1 AND master_key_id IS NOT NULL AND nonce IS NOT NULL AND ciphertext IS NOT NULL AND auth_tag IS NOT NULL AND key_version IS NOT NULL)
  )
);
CREATE TABLE IF NOT EXISTS mio_admin_catalog_models (
  provider_type text NOT NULL DEFAULT 'onelink'
    CHECK (provider_type = 'onelink'),
  raw_model_id text COLLATE "C" NOT NULL
    CHECK (octet_length(raw_model_id) BETWEEN 1 AND 256 AND raw_model_id !~ '[[:cntrl:]]'),
  supplier_metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(supplier_metadata) = 'object'),
  in_latest_probe boolean NOT NULL DEFAULT true,
  probe_seq integer NOT NULL DEFAULT 1
    CHECK (probe_seq >= 1),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_type, raw_model_id)
);
CREATE TABLE IF NOT EXISTS mio_admin_ignored_models (
  provider_type text NOT NULL DEFAULT 'onelink'
    CHECK (provider_type = 'onelink'),
  raw_model_id text COLLATE "C" NOT NULL
    CHECK (octet_length(raw_model_id) BETWEEN 1 AND 256 AND raw_model_id !~ '[[:cntrl:]]'),
  reason text
    CHECK (reason IS NULL OR char_length(reason) <= 500),
  ignored_by text,
  ignored_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_type, raw_model_id)
);
CREATE TABLE IF NOT EXISTS mio_admin_seed_history (
  seed_key text PRIMARY KEY
    CHECK (char_length(seed_key) BETWEEN 1 AND 128),
  applied_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mio_admin_route_templates (
  id uuid PRIMARY KEY,
  template_key text COLLATE "C" NOT NULL UNIQUE
    CHECK (template_key ~ '^[a-z0-9][a-z0-9_-]{1,63}$'),
  label text NOT NULL
    CHECK (char_length(btrim(label)) BETWEEN 1 AND 100),
  description text NOT NULL DEFAULT ''
    CHECK (char_length(description) <= 500),
  operation text NOT NULL
    CHECK (${providerOperationCheck}),
  vendor text NOT NULL
    CHECK (char_length(vendor) BETWEEN 1 AND 64 AND vendor ~ '^[a-z0-9-]+$'),
  driver text NOT NULL
    CHECK (char_length(driver) BETWEEN 1 AND 64 AND driver ~ '^[a-z0-9-]+$'),
  route_template jsonb NOT NULL
    CHECK (jsonb_typeof(route_template) = 'object'),
  ui_hints jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(ui_hints) = 'object'),
  sort_order integer NOT NULL DEFAULT 100,
  updated_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE mio_admin_route_templates
  DROP CONSTRAINT IF EXISTS mio_admin_route_templates_operation_v1_check;
${upgradeProviderOperationSQL('mio_admin_route_templates')}
CREATE TABLE IF NOT EXISTS mio_admin_audit_logs (
  id uuid PRIMARY KEY,
  actor_id text,
  actor_name text NOT NULL
    CHECK (char_length(btrim(actor_name)) BETWEEN 1 AND 128),
  action text NOT NULL
    CHECK (char_length(btrim(action)) BETWEEN 1 AND 64),
  target_id text,
  summary text
    CHECK (summary IS NULL OR char_length(summary) <= 500),
  before_state jsonb,
  after_state jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mio_admin_audit_logs_target_created_idx
  ON mio_admin_audit_logs(target_id, created_at DESC);
CREATE INDEX IF NOT EXISTS mio_admin_audit_logs_created_idx
  ON mio_admin_audit_logs (created_at DESC);
CREATE TABLE IF NOT EXISTS mio_admin_voice_sync_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL CHECK (scope IN ('catalog', 'previews', 'all')),
  status text NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed')),
  actor_id uuid NOT NULL,
  actor_name text NOT NULL,
  lease_until timestamptz NOT NULL,
  options jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(options) = 'object'),
  progress jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(progress) = 'object'),
  summary jsonb,
  error_code text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS mio_admin_voice_sync_running_idx
  ON mio_admin_voice_sync_jobs ((1)) WHERE status = 'running';
CREATE TABLE IF NOT EXISTS mio_admin_global_settings (
  setting_key text PRIMARY KEY
    CHECK (setting_key IN ('auth','creation_logs','storage','site_display','drama','material_auth')),
  value jsonb NOT NULL
    CHECK (jsonb_typeof(value) = 'object'),
  revision integer NOT NULL DEFAULT 1
    CHECK (revision >= 1),
  updated_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE mio_admin_global_settings DROP CONSTRAINT IF EXISTS mio_admin_global_settings_setting_key_check;
ALTER TABLE mio_admin_global_settings ADD CONSTRAINT mio_admin_global_settings_setting_key_check
  CHECK (setting_key IN ('auth','creation_logs','storage','site_display','drama','material_auth'));
CREATE TABLE IF NOT EXISTS mio_admin_onelink_sso_config (
  environment text PRIMARY KEY
    CHECK (environment ~ '^[A-Za-z0-9_.-]{1,32}$'),
  enabled boolean NOT NULL DEFAULT false,
  client_name text NOT NULL DEFAULT 'miioo'
    CHECK (char_length(client_name) BETWEEN 1 AND 50 AND client_name !~ '[[:space:][:cntrl:]]' AND client_name <> 'routerClientId'),
  client_id text NULL
    CHECK (client_id IS NULL OR (char_length(client_id) BETWEEN 1 AND 128 AND client_id !~ '[[:space:][:cntrl:]]' AND client_id <> 'routerClientId')),
  expected_client_id text NULL
    CHECK (expected_client_id IS NULL OR (char_length(expected_client_id) BETWEEN 1 AND 128 AND expected_client_id !~ '[[:space:][:cntrl:]]' AND expected_client_id <> 'routerClientId')),
  registration_status text NOT NULL DEFAULT 'unregistered'
    CHECK (registration_status IN ('unregistered', 'registered', 'trusted_existing')),
  registration_source text NULL
    CHECK (registration_source IS NULL OR registration_source IN ('register_200', 'register_362_trusted')),
  last_register_code integer NULL,
  last_register_trace_id text NULL
    CHECK (last_register_trace_id IS NULL OR char_length(last_register_trace_id) <= 128),
  last_register_message text NULL
    CHECK (last_register_message IS NULL OR char_length(last_register_message) <= 256),
  last_registered_at timestamptz NULL,
  revision integer NOT NULL DEFAULT 1
    CHECK (revision >= 1),
  updated_by text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM mio_admin_seed_history WHERE seed_key = 'route_templates_v1') THEN
    INSERT INTO mio_admin_route_templates (
      id, template_key, label, description, operation, vendor, driver, route_template, ui_hints, sort_order, updated_by
    )
    SELECT
      gen_random_uuid(),
      t.template_key,
      t.label,
      t.description,
      t.operation,
      t.vendor,
      t.driver,
      t.route_template,
      t.ui_hints,
      t.sort_order,
      'system-seed'
    FROM jsonb_to_recordset('${initialRouteTemplatesSeedJson}'::jsonb) AS t(
      template_key text,
      label text,
      description text,
      operation text,
      vendor text,
      driver text,
      sort_order integer,
      route_template jsonb,
      ui_hints jsonb
    )
    ON CONFLICT (template_key) DO NOTHING;
    INSERT INTO mio_admin_seed_history (seed_key) VALUES ('route_templates_v1');
  END IF;
  INSERT INTO mio_admin_seed_history (seed_key) VALUES ('image_async_query_budget_v1')
    ON CONFLICT DO NOTHING;
  IF FOUND THEN
    UPDATE mio_admin_route_templates
    SET route_template=jsonb_set(route_template,'{paramSpec,async,maxQueries}','120'::jsonb),
      updated_at=now()
    WHERE template_key IN ('kling-standard','kling-image','kling-omni','vidu-async')
      AND operation='image.generate' AND driver IN ('kling-images','vidu-images')
      AND route_template#>>'{paramSpec,async,maxQueries}'='8';
    IF to_regclass('mio_provider_model_routes') IS NOT NULL THEN
      UPDATE mio_provider_model_routes
      SET param_spec=jsonb_set(param_spec,'{async,maxQueries}','120'::jsonb),
        capability_metadata=jsonb_set(capability_metadata,'{image,async,maxQueries}','120'::jsonb,false),
        updated_at=now()
      WHERE operation='image.generate' AND driver IN ('kling-images','vidu-images')
        AND param_spec#>>'{async,maxQueries}'='8';
    END IF;
  END IF;
  INSERT INTO mio_admin_seed_history (seed_key) VALUES ('chat_template_clear_default_max_output_v1')
    ON CONFLICT DO NOTHING;
  IF FOUND THEN
    UPDATE mio_admin_route_templates
    SET route_template=route_template #- '{capabilityMetadata,maxOutputTokens}',
      updated_at=now()
    WHERE template_key IN ('openai-chat','anthropic-messages')
      AND operation='chat' AND updated_by='system-seed'
      AND route_template#>>'{capabilityMetadata,maxOutputTokens}'='4096';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mio_admin_seed_history WHERE seed_key = 'route_templates_video_voice_v1') THEN
    INSERT INTO mio_admin_route_templates (
      id, template_key, label, description, operation, vendor, driver, route_template, ui_hints, sort_order, updated_by
    )
    SELECT
      gen_random_uuid(),
      t.template_key,
      t.label,
      t.description,
      t.operation,
      t.vendor,
      t.driver,
      t.route_template,
      t.ui_hints,
      t.sort_order,
      'system-seed'
    FROM jsonb_to_recordset('${videoAndVoiceRouteTemplatesSeedJson}'::jsonb) AS t(
      template_key text,
      label text,
      description text,
      operation text,
      vendor text,
      driver text,
      sort_order integer,
      route_template jsonb,
      ui_hints jsonb
    )
    ON CONFLICT (template_key) DO NOTHING;
    INSERT INTO mio_admin_seed_history (seed_key) VALUES ('route_templates_video_voice_v1');
  END IF;
  INSERT INTO mio_admin_seed_history(seed_key) VALUES('media_wan_avatar_gemini_horse_v1')
  ON CONFLICT DO NOTHING;
  IF FOUND THEN
    INSERT INTO mio_admin_route_templates (
      id,template_key,label,description,operation,vendor,driver,route_template,ui_hints,sort_order,updated_by
    )
    SELECT gen_random_uuid(),t.template_key,t.label,t.description,t.operation,t.vendor,t.driver,
      t.route_template,t.ui_hints,t.sort_order,'system-seed'
    FROM jsonb_to_recordset('${mediaSeedsJson}'::jsonb) AS t(
      template_key text,label text,description text,operation text,vendor text,driver text,
      route_template jsonb,ui_hints jsonb,sort_order integer
    )
    ON CONFLICT (template_key) DO NOTHING;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mio_admin_seed_history WHERE seed_key = 'route_templates_image_resolution_matrix_v2') THEN
    UPDATE mio_admin_route_templates AS target
    SET
      label = src.label,
      description = src.description,
      route_template = src.route_template,
      ui_hints = src.ui_hints,
      sort_order = src.sort_order,
      updated_at = now()
    FROM jsonb_to_recordset('${imageResolutionMatrixUpgradeSeedJson}'::jsonb) AS src(
      template_key text,
      label text,
      description text,
      operation text,
      vendor text,
      driver text,
      sort_order integer,
      route_template jsonb,
      ui_hints jsonb
    )
    WHERE target.template_key = src.template_key
      AND target.operation = 'image.generate'
      AND target.updated_by = 'system-seed';

    INSERT INTO mio_admin_route_templates (
      id, template_key, label, description, operation, vendor, driver, route_template, ui_hints, sort_order, updated_by
    )
    SELECT
      gen_random_uuid(),
      t.template_key,
      t.label,
      t.description,
      t.operation,
      t.vendor,
      t.driver,
      t.route_template,
      t.ui_hints,
      t.sort_order,
      'system-seed'
    FROM jsonb_to_recordset('${seedream5ProSeedJson}'::jsonb) AS t(
      template_key text,
      label text,
      description text,
      operation text,
      vendor text,
      driver text,
      sort_order integer,
      route_template jsonb,
      ui_hints jsonb
    )
    WHERE NOT EXISTS (SELECT 1 FROM mio_admin_seed_history WHERE seed_key = 'route_templates_image_resolution_matrix_v1')
    ON CONFLICT (template_key) DO NOTHING;

    INSERT INTO mio_admin_seed_history (seed_key) VALUES ('route_templates_image_resolution_matrix_v2');
  END IF;
  INSERT INTO mio_admin_seed_history (seed_key) VALUES ('openai_1k_exact_16_9_v1')
    ON CONFLICT DO NOTHING;
  IF FOUND THEN
    UPDATE mio_admin_route_templates
    SET route_template=jsonb_set(
        jsonb_set(route_template,'{paramSpec,resolutionSizeMap,1K,16:9}','"1280x720"'::jsonb,false),
        '{paramSpec,resolutionSizeMap,1K,9:16}','"720x1280"'::jsonb,false
      ),
      updated_at=now()
    WHERE template_key='openai-images' AND operation='image.generate' AND updated_by='system-seed'
      AND route_template#>>'{paramSpec,resolutionSizeMap,1K,16:9}'='1408x800'
      AND route_template#>>'{paramSpec,resolutionSizeMap,1K,9:16}'='800x1408';
  END IF;
  INSERT INTO mio_admin_seed_history (seed_key) VALUES ('route_templates_image_protocol_cleanup_v1')
    ON CONFLICT DO NOTHING;
  IF FOUND THEN
    UPDATE mio_admin_route_templates
    SET route_template=jsonb_set(
        route_template,
        '{requestDefaults}',
        COALESCE(route_template->'requestDefaults','{}'::jsonb)
          - 'sequentialImageGeneration' - 'stream' - 'responseFormat',
        false
      ),
      updated_at=now()
    WHERE template_key IN ('seedream-5','seedream-5-pro','openai-images')
      AND operation='image.generate'
      AND updated_by='system-seed'
      AND route_template->'requestDefaults' ?| ARRAY['sequentialImageGeneration','stream','responseFormat'];
  END IF;
  INSERT INTO mio_admin_seed_history (seed_key) VALUES ('kling_omni_multi_reference_v1')
    ON CONFLICT DO NOTHING;
  IF FOUND THEN
    UPDATE mio_admin_route_templates
    SET route_template=jsonb_set(route_template,'{paramSpec,maxReferenceImages}','${klingOmniReferenceLimit}'::jsonb,false),
      description='${klingOmniDescription}',
      updated_at=now()
    WHERE template_key='kling-omni' AND operation='image.generate' AND updated_by='system-seed'
      AND route_template#>>'{requestDefaults,referenceFormat}'='image_list'
      AND route_template#>>'{paramSpec,maxReferenceImages}'='1';
  END IF;
  INSERT INTO mio_admin_seed_history (seed_key) VALUES ('route_template_input_formats_v1')
    ON CONFLICT DO NOTHING;
  IF FOUND THEN
    UPDATE mio_admin_route_templates
    SET route_template=jsonb_set(route_template,'{capabilityMetadata,allowedInputImageTypes}','${JSON.stringify(IMAGE_INPUT_TYPES)}'),updated_at=now()
    WHERE operation='chat' AND route_template#>'{capabilityMetadata,inputModalities}' ? 'image'
      AND route_template#>'{capabilityMetadata,allowedInputImageTypes}' IS NULL;
    UPDATE mio_admin_route_templates
    SET route_template=jsonb_set(route_template,'{paramSpec,allowedInputImageTypes}',
      CASE WHEN (route_template#>>'{paramSpec,allowGenerateReferences}')::boolean
        OR route_template#>'{paramSpec,supportedOperations}' ?| ARRAY['edit','outpaint']
        THEN '${JSON.stringify(IMAGE_INPUT_TYPES)}'::jsonb ELSE '[]'::jsonb END),updated_at=now()
    WHERE operation='image.generate' AND route_template#>'{paramSpec,allowedInputImageTypes}' IS NULL;
    UPDATE mio_admin_route_templates
    SET route_template=jsonb_set(route_template,'{paramSpec,parameters,allowedInputMedia}', jsonb_build_object(
      'image', CASE WHEN (route_template#>>'{paramSpec,parameters,maxImages}')::int > 0 THEN '${JSON.stringify(legacyInputs.image)}'::jsonb ELSE '[]'::jsonb END,
      'video', CASE WHEN (route_template#>>'{paramSpec,parameters,maxVideos}')::int > 0 THEN '${JSON.stringify(legacyInputs.video)}'::jsonb ELSE '[]'::jsonb END,
      'audio', CASE WHEN (route_template#>>'{paramSpec,parameters,maxAudios}')::int > 0 THEN '${JSON.stringify(legacyInputs.audio)}'::jsonb ELSE '[]'::jsonb END
    )),updated_at=now()
    WHERE operation='video.generate' AND route_template#>'{paramSpec,parameters}' IS NOT NULL
      AND route_template#>'{paramSpec,parameters,allowedInputMedia}' IS NULL;
    UPDATE mio_admin_route_templates
    SET route_template=jsonb_set(route_template,'{paramSpec,allowedSampleTypes}','${JSON.stringify(SAMPLE_INPUT_TYPES)}'),updated_at=now()
    WHERE operation='audio.clone' AND route_template#>'{paramSpec,allowedSampleTypes}' IS NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mio_admin_seed_history WHERE seed_key = 'catalog_backfill_v1') THEN
    IF to_regclass('mio_provider_catalog_models') IS NOT NULL THEN
      INSERT INTO mio_provider_catalog_models (
        provider_type, raw_model_id, supplier_metadata, user_visible, origin_source, created_at, updated_at
      )
      SELECT
        provider_type, raw_model_id, supplier_metadata, false, 'onelink-import', first_seen_at, last_seen_at
      FROM mio_admin_catalog_models
      ON CONFLICT (provider_type, raw_model_id) DO NOTHING;
    END IF;
    INSERT INTO mio_admin_seed_history (seed_key) VALUES ('catalog_backfill_v1');
  END IF;
  INSERT INTO mio_admin_seed_history (seed_key) VALUES ('volcengine_ark_independent_draw_max_n_v1')
    ON CONFLICT DO NOTHING;
  IF FOUND THEN
    UPDATE mio_admin_route_templates
    SET route_template=jsonb_set(route_template,'{paramSpec,maxN}','4'::jsonb,false),
      updated_at=now()
    WHERE template_key='seedream-5' AND operation='image.generate' AND driver='volcengine-ark-images'
      AND updated_by='system-seed' AND route_template#>>'{paramSpec,maxN}'='15';
    IF to_regclass('mio_provider_model_routes') IS NOT NULL THEN
      UPDATE mio_provider_model_routes
      SET param_spec=jsonb_set(param_spec,'{maxN}','4'::jsonb,false),
        capability_metadata=jsonb_set(capability_metadata,'{image,maxN}','4'::jsonb,false),
        updated_at=now()
      WHERE operation='image.generate' AND driver='volcengine-ark-images'
        AND param_spec#>>'{maxN}'='15';
    END IF;
  END IF;
END $$;
`;

export async function checkAdminSchema(pool: Pick<Pool, 'query'>): Promise<void> {
  await checkProviderOperations(pool, ['mio_admin_route_templates']);
  const settingCheck = await pool.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
     WHERE conrelid='mio_admin_global_settings'::regclass
       AND conname='mio_admin_global_settings_setting_key_check' AND convalidated`,
  );
  if (
    settingCheck.rows[0]?.definition !==
    "CHECK ((setting_key = ANY (ARRAY['auth'::text, 'creation_logs'::text, 'storage'::text, 'site_display'::text, 'drama'::text, 'material_auth'::text])))"
  )
    throw new Error('ADMIN_SCHEMA: global settings migration required');
  for (const [sql, types] of [
    [
      'SELECT id,username,password_hash,is_super_admin,created_at,updated_at FROM mio_admin_accounts LIMIT 0',
      [2950, 25, 25, 16, 1184, 1184],
    ],
    [
      'SELECT id,admin_id,token_digest,expires_at,created_at FROM mio_admin_sessions LIMIT 0',
      [2950, 2950, 25, 1184, 1184],
    ],
    [
      'SELECT provider_type,masked_hint,key_version,cipher_format,master_key_id,nonce,ciphertext,auth_tag,last_probed_at,last_probe_status,last_probe_count,last_probe_error,updated_by,updated_at FROM mio_admin_probe_configs LIMIT 0',
      [25, 25, 23, 21, 25, 17, 17, 17, 1184, 25, 23, 25, 25, 1184],
    ],
    [
      'SELECT provider_type,raw_model_id,supplier_metadata,in_latest_probe,probe_seq,first_seen_at,last_seen_at FROM mio_admin_catalog_models LIMIT 0',
      [25, 25, 3802, 16, 23, 1184, 1184],
    ],
    [
      'SELECT provider_type,raw_model_id,reason,ignored_by,ignored_at FROM mio_admin_ignored_models LIMIT 0',
      [25, 25, 25, 25, 1184],
    ],
    ['SELECT seed_key,applied_at FROM mio_admin_seed_history LIMIT 0', [25, 1184]],
    [
      'SELECT id,template_key,label,description,operation,vendor,driver,route_template,ui_hints,sort_order,updated_by,created_at,updated_at FROM mio_admin_route_templates LIMIT 0',
      [2950, 25, 25, 25, 25, 25, 25, 3802, 3802, 23, 25, 1184, 1184],
    ],
    [
      'SELECT id,actor_id,actor_name,action,target_id,summary,before_state,after_state,created_at FROM mio_admin_audit_logs LIMIT 0',
      [2950, 25, 25, 25, 25, 25, 3802, 3802, 1184],
    ],
    [
      'SELECT id,scope,status,actor_id,actor_name,lease_until,options,progress,summary,error_code,error_message,created_at,started_at,finished_at,updated_at FROM mio_admin_voice_sync_jobs LIMIT 0',
      [2950, 25, 25, 2950, 25, 1184, 3802, 3802, 3802, 25, 25, 1184, 1184, 1184, 1184],
    ],
    [
      'SELECT setting_key,value,revision,updated_by,created_at,updated_at FROM mio_admin_global_settings LIMIT 0',
      [25, 3802, 23, 25, 1184, 1184],
    ],
    [
      'SELECT environment,enabled,client_name,client_id,expected_client_id,registration_status,registration_source,last_register_code,last_register_trace_id,last_register_message,last_registered_at,revision,updated_by,created_at,updated_at FROM mio_admin_onelink_sso_config LIMIT 0',
      [25, 16, 25, 25, 25, 25, 25, 23, 25, 25, 1184, 23, 25, 1184, 1184],
    ],
  ] as const) {
    const result = await pool.query(sql);
    if (result.fields.some((field, index) => field.dataTypeID !== types[index]))
      throw new Error('ADMIN_SCHEMA: incompatible columns');
  }
}
