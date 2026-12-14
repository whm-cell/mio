import { KLING_EXPAND_PATHS } from '../../generations/image/contracts.ts';
import type { ImageRouteConfig, ImageRouteParamSpec } from '../../generations/image/contracts.ts';

interface CustomImageTemplate extends ImageRouteConfig {
  readonly name: string;
  readonly operation: 'image.generate' | 'image.outpaint';
  readonly editPath: string | null;
  readonly queryPathTemplate: string | null;
}

const ratios = ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'] as const;

const openAiResolutions = {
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

const arkResolutions = {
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

const standardParameters = {
  supportedOperations: ['generate'],
  requiresAsync: false,
  maxN: 1,
  allowExplicitN: true,
  allowedSizes: null,
  allowCustomDimensions: false,
  maxReferenceImages: 0,
  allowGenerateReferences: false,
  allowMaskPng: false,
  allowOutpaintGeometry: false,
  allowedQualities: [],
  allowedBackgrounds: [],
  allowedModerations: [],
  allowedOutputFormats: [],
  allowOutputCompression: false,
  allowUserField: false,
  allowedAspectRatios: ratios,
  allowWatermarkOverride: false,
  async: null,
} as const satisfies ImageRouteParamSpec;

const asyncGenerate = { operations: ['generate'], maxQueries: 120, maxAgeSeconds: 600 } as const;
const endpointDefaults = {
  vendor: 'custom',
  editPath: null,
  queryPathTemplate: null,
  requiresAsync: false,
  outputSpec: { fixedOutputFormat: null },
} as const;

/** Protocol presets use paths relative to the card's versioned base URL. */
export const customImageTemplates: readonly CustomImageTemplate[] = [
  {
    ...endpointDefaults,
    name: 'OpenAI Images',
    driver: 'openai-images',
    operation: 'image.generate',
    submitPath: '/images/generations',
    editPath: '/images/edits',
    paramSpec: {
      ...standardParameters,
      supportedOperations: ['generate', 'edit', 'outpaint'],
      maxN: 10,
      allowedSizes: Object.keys(openAiResolutions),
      resolutionSizeMap: openAiResolutions,
      maxReferenceImages: 16,
      allowMaskPng: true,
      allowOutpaintGeometry: true,
    },
    requestDefaults: { defaultSize: '1K' },
  },
  {
    ...endpointDefaults,
    name: '火山方舟 Images',
    driver: 'volcengine-ark-images',
    operation: 'image.generate',
    submitPath: '/images/generations',
    paramSpec: {
      ...standardParameters,
      maxN: 15,
      allowedSizes: Object.keys(arkResolutions),
      resolutionSizeMap: arkResolutions,
      maxReferenceImages: 14,
      allowGenerateReferences: true,
      allowWatermarkOverride: true,
    },
    requestDefaults: { defaultSize: '2K', watermark: false },
  },
  {
    ...endpointDefaults,
    name: 'Vidu Images',
    driver: 'vidu-images',
    operation: 'image.generate',
    submitPath: '/reference2image',
    queryPathTemplate: '/tasks/{task_id}/creations',
    requiresAsync: true,
    paramSpec: {
      ...standardParameters,
      requiresAsync: true,
      allowExplicitN: false,
      allowedSizes: ['1080p', '2K', '4K'],
      maxReferenceImages: 7,
      allowGenerateReferences: true,
      async: asyncGenerate,
    },
    requestDefaults: { defaultSize: '1080p' },
  },
  {
    ...endpointDefaults,
    name: 'Kling Images',
    driver: 'kling-images',
    operation: 'image.generate',
    submitPath: '/images/generations',
    queryPathTemplate: '/images/generations/{task_id}',
    requiresAsync: true,
    paramSpec: {
      ...standardParameters,
      requiresAsync: true,
      maxN: 4,
      allowedSizes: ['1K', '2K'],
      maxReferenceImages: 1,
      allowGenerateReferences: true,
      async: asyncGenerate,
    },
    requestDefaults: { defaultSize: '1K', referenceFormat: 'image' },
  },
  {
    ...endpointDefaults,
    name: 'Kling 原生扩图',
    driver: 'kling-images',
    operation: 'image.outpaint',
    ...KLING_EXPAND_PATHS.custom,
    requiresAsync: true,
    paramSpec: {
      ...standardParameters,
      supportedOperations: ['outpaint'],
      requiresAsync: true,
      maxReferenceImages: 1,
      allowOutpaintGeometry: true,
      allowedAspectRatios: [],
      async: { ...asyncGenerate, operations: ['outpaint'] },
    },
    requestDefaults: { referenceFormat: 'image' },
  },
];

export function findCustomImageTemplate(driver: string, operation: string) {
  return customImageTemplates.find(
    (item) => item.driver === driver && item.operation === operation,
  );
}
