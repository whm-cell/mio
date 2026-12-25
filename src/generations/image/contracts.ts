import type { ImageInput } from './routes.ts';

export * from './routes.ts';
export { GEMINI_IMAGE_MODELS, GEMINI_IMAGE_SUBMIT_PATH, geminiImageLimits } from './gemini.ts';
export {
  GPT_IMAGE_2_ASPECT_RATIOS,
  GPT_IMAGE_2_RESOLUTION_MAP,
  GPT_IMAGE_2_SIZE_TIERS,
  assertGptImage2MatrixEntry,
  assertGptImage2ResolutionMap,
} from './gpt-image-2-matrix.ts';

export const SMART_UPSCALE_SIZES = ['2K', '3K', '4K'] as const;
export type SmartUpscaleSize = (typeof SMART_UPSCALE_SIZES)[number];

export function isSmartUpscaleSize(value: unknown): value is SmartUpscaleSize {
  return SMART_UPSCALE_SIZES.some((size) => value === size);
}

const uuidText = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const uuid = new RegExp(`^${uuidText}$`);
const imageKey = new RegExp(`^([0-9]|1[0-5])-(${uuidText})\\.(png|jpeg|webp)$`);

export function imageOutputIndex(jobId: string, key: string, contentType: string): number | null {
  const prefix = `mio/derived/${jobId}/images/`;
  if (!key.startsWith(prefix)) return null;
  // The index remains part of the logical output identity for partial
  // results; the UUID is the physical file identity for each write attempt.
  const match = imageKey.exec(key.slice(prefix.length));
  return match && contentType === `image/${match[3]}` ? Number(match[1]) : null;
}

export function imageOutputKey(
  jobId: string,
  index: number,
  fileId: string,
  format: string,
): string {
  if (
    !uuid.test(jobId) ||
    !uuid.test(fileId) ||
    !Number.isInteger(index) ||
    index < 0 ||
    index > 15 ||
    !['png', 'jpeg', 'webp'].includes(format)
  )
    throw new Error('IMAGE_OUTPUT_INVALID');
  return `mio/derived/${jobId}/images/${index}-${fileId}.${format}`;
}

export const IMAGE_MAX_MESSAGE_BYTES = 160_000;
export const IMAGE_USER_QUOTA = 32;
export const IMAGE_GLOBAL_QUOTA = 1000;

export const IMAGE_MAX_REFERENCE_BYTES = 16 * 1024 * 1024;
export const IMAGE_MAX_TOTAL_REFERENCE_BYTES = 32 * 1024 * 1024;

/** Count occurrences, including a mask that also appears as a reference, for encoding costs. */
export function diagnoseImageReferenceBudget(input: ImageInput): string | null {
  const images = input.images ?? (input.image ? [input.image] : []);
  const references = input.mask ? [...images, input.mask] : images;
  let total = 0;
  for (const reference of references) {
    if (reference.sizeBytes > IMAGE_MAX_REFERENCE_BYTES)
      return '单张参考图或蒙版不能超过 16 MiB，请压缩后重试';
    total += reference.sizeBytes;
    if (total > IMAGE_MAX_TOTAL_REFERENCE_BYTES)
      return '参考图和蒙版合计不能超过 32 MiB，请减少或压缩图片';
  }
  return null;
}
