export const GEMINI_IMAGE_SUBMIT_PATH = '/v1beta/models/{model}:generateContent';

const standardRatios = [
  '1:1',
  '2:3',
  '3:2',
  '3:4',
  '4:3',
  '4:5',
  '5:4',
  '9:16',
  '16:9',
  '21:9',
] as const;

// Protocol ceilings only. A published OneLink declaration may allow a narrower subset.
const limits = {
  'gemini-2.5-flash-image': {
    maxReferenceImages: 3,
    allowedSizes: ['1K'],
    allowedAspectRatios: standardRatios,
  },
  'gemini-3-pro-image-preview': {
    maxReferenceImages: 14,
    allowedSizes: ['1K', '2K', '4K'],
    allowedAspectRatios: standardRatios,
  },
  'gemini-3.1-flash-image-preview': {
    maxReferenceImages: 14,
    allowedSizes: ['512', '1K', '2K', '4K'],
    allowedAspectRatios: [...standardRatios, '1:4', '4:1', '1:8', '8:1'],
  },
} as const;

export const GEMINI_IMAGE_MODELS = Object.freeze(Object.keys(limits));

export function geminiImageLimits(modelId: string):
  | {
      readonly maxReferenceImages: number;
      readonly allowedSizes: readonly string[];
      readonly allowedAspectRatios: readonly string[];
    }
  | undefined {
  return Object.hasOwn(limits, modelId) ? limits[modelId as keyof typeof limits] : undefined;
}
