import { IMAGE_INPUT_TYPES, isFormatList } from '../../assets/media-formats.ts';
import { GEMINI_IMAGE_SUBMIT_PATH, geminiImageLimits } from './gemini.ts';

export const IMAGE_OPERATIONS = ['generate', 'edit', 'outpaint'] as const;
export const IMAGE_MAX_PROMPT_CHARACTERS = 32_000;
export const IMAGE_MAX_MASKED_RESULTS = 8;
export const IMAGE_MAX_QUERIES = 200;

export function imagePromptWithinBudget(prompt: string): boolean {
  return prompt.length <= IMAGE_MAX_PROMPT_CHARACTERS && prompt.trim().length > 0;
}

/** Null accepts the input. An empty diagnostic rejects malformed protocol data privately. */
export function diagnoseImagePrompt(prompt: unknown): string | null {
  if (typeof prompt !== 'string') return '';
  if (imagePromptWithinBudget(prompt)) return null;
  return prompt.length > IMAGE_MAX_PROMPT_CHARACTERS && prompt.trim()
    ? `图片提示词共 ${prompt.length} 字，超出最高 ${IMAGE_MAX_PROMPT_CHARACTERS} 字上限，请精简后重试`
    : '请输入图片提示词';
}

export type ImageOperation = (typeof IMAGE_OPERATIONS)[number];

/** Admission placeholder only. Erasure always submits the frozen visual instruction. */
export const ERASE_EDIT_INSTRUCTION = '自然消除蒙版选区内的内容，根据周围环境补全背景。';
export const OUTPAINT_DEFAULT_INSTRUCTION = '自然延展画面，保持原图内容与风格。';

export const IMAGE_GEOMETRY_EDGES = ['left', 'top', 'right', 'bottom'] as const;
export type ImageGeometryEdge = (typeof IMAGE_GEOMETRY_EDGES)[number];

export interface ImageGeometry {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Immutable owner-scoped input snapshot retained by the generation task. */
export interface ImageAssetRef {
  assetId: string;
  key: string;
  sizeBytes: number;
  etag: string;
  contentType: (typeof IMAGE_INPUT_TYPES)[number];
}

export interface ImageRequestParameters {
  prompt: string;
  async?: boolean;
  operation?: ImageOperation;
  imageAssetId?: string;
  imageAssetIds?: string[];
  maskAssetId?: string;
  maskMode?: 'inpaint' | 'erase';
  geometry?: ImageGeometry;
  n?: number;
  background?: 'transparent' | 'opaque' | 'auto';
  moderation?: 'low' | 'auto';
  quality?: 'high' | 'medium' | 'low' | 'auto';
  size?: string;
  aspect_ratio?: string;
  output_format?: 'png' | 'jpeg' | 'webp';
  output_compression?: number;
  user?: string;
}

export interface ImageInput {
  model: string;
  prompt: string;
  async?: boolean;
  operation?: ImageOperation;
  image?: ImageAssetRef;
  images?: ImageAssetRef[];
  mask?: ImageAssetRef;
  input_fidelity?: 'high' | 'low';
  geometry?: ImageGeometry;
  n?: number;
  background?: 'transparent' | 'opaque' | 'auto';
  moderation?: 'low' | 'auto';
  quality?: 'high' | 'medium' | 'low' | 'auto';
  size?: string;
  aspect_ratio?: string;
  output_format?: 'png' | 'jpeg' | 'webp';
  output_compression?: number;
  user?: string;
}

export const WORKBENCH_IMAGE_PARAMETER_KEYS = [
  'prompt',
  'aspect_ratio',
  'size',
  'n',
  'imageAssetIds',
] as const;

export function projectWorkbenchImageParameters(
  input: ImageInput,
  imageAssetIds: readonly string[],
): Pick<ImageRequestParameters, (typeof WORKBENCH_IMAGE_PARAMETER_KEYS)[number]> {
  return {
    prompt: input.prompt,
    n: input.n ?? 1,
    ...(input.aspect_ratio !== undefined ? { aspect_ratio: input.aspect_ratio } : {}),
    ...(input.size !== undefined ? { size: input.size } : {}),
    ...(imageAssetIds.length > 0 ? { imageAssetIds: [...imageAssetIds] } : {}),
  };
}

export const IMAGE_DRIVERS = [
  'openai-images',
  'volcengine-ark-images',
  'vidu-images',
  'kling-images',
  'gemini-images',
] as const;
export type ImageDriver = (typeof IMAGE_DRIVERS)[number];
export type ImageProviderKind = 'onelink' | 'custom';

export function isImageDriver(value: unknown): value is ImageDriver {
  return typeof value === 'string' && IMAGE_DRIVERS.some((driver) => driver === value);
}

export const IMAGE_DRIVER_PATH_PREFIX = {
  'openai-images': '/v1/',
  'volcengine-ark-images': '/volc/',
  'vidu-images': '/vidu/',
  'kling-images': '/kling/',
  'gemini-images': '/v1beta/models/',
} as const satisfies Record<ImageDriver, string>;

const customKlingExpandPath = '/images/editing/expand';
export const KLING_EXPAND_SUBMIT_PATH = `/kling/v1${customKlingExpandPath}` as const;
export const KLING_EXPAND_QUERY_PATH = KLING_EXPAND_SUBMIT_PATH + '/{task_id}';
export const KLING_EXPAND_PATHS = {
  onelink: {
    submitPath: KLING_EXPAND_SUBMIT_PATH,
    queryPathTemplate: KLING_EXPAND_QUERY_PATH,
  },
  custom: {
    submitPath: customKlingExpandPath,
    queryPathTemplate: customKlingExpandPath + '/{task_id}',
  },
} as const;

export function isSafeRouteIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9-]{1,64}$/.test(value);
}

export interface ImageRouteAsyncSpec {
  readonly operations: readonly ImageOperation[];
  readonly maxQueries: number;
  readonly maxAgeSeconds: number;
}

export type ImageResolutionSizeMap = Readonly<Record<string, Readonly<Record<string, string>>>>;

export interface ImageRouteParamSpec {
  readonly supportedOperations: readonly ImageOperation[];
  readonly requiresAsync: boolean;
  readonly maxN: number;
  readonly allowExplicitN?: boolean;
  readonly allowedSizes: readonly string[] | null;
  readonly resolutionSizeMap?: ImageResolutionSizeMap | null;
  readonly allowCustomDimensions: boolean;
  readonly maxReferenceImages: number;
  /** Required on platform declarations. Custom templates have their own fixed protocol. */
  readonly allowedInputImageTypes?: readonly ImageAssetRef['contentType'][];
  readonly allowGenerateReferences: boolean;
  readonly allowMaskPng: boolean;
  readonly allowOutpaintGeometry: boolean;
  readonly allowedQualities: readonly ('high' | 'medium' | 'low' | 'auto')[];
  readonly allowedBackgrounds: readonly ('transparent' | 'opaque' | 'auto')[];
  readonly allowedModerations: readonly ('low' | 'auto')[];
  readonly allowedOutputFormats: readonly ('png' | 'jpeg' | 'webp')[];
  readonly allowOutputCompression?: boolean;
  readonly allowUserField?: boolean;
  readonly allowedAspectRatios: readonly string[];
  readonly allowWatermarkOverride: boolean;
  readonly async: ImageRouteAsyncSpec | null;
}

export type KlingReferenceFormat = 'image' | 'image_list';

export interface ImageRouteRequestDefaults {
  readonly watermark?: boolean | null;
  readonly sequentialImageGeneration?: 'disabled' | 'auto' | null;
  readonly responseFormat?: 'b64_json' | 'url' | null;
  readonly stream?: boolean | null;
  readonly defaultSize?: string | null;
  readonly referenceFormat?: KlingReferenceFormat | null;
}

export interface ImageRouteOutputSpec {
  readonly fixedOutputFormat: 'png' | 'jpeg' | 'webp' | null;
}

export interface ImageRouteConfig {
  readonly driver: ImageDriver;
  readonly vendor: string;
  readonly submitPath: string;
  readonly editPath?: string | null;
  readonly queryPathTemplate?: string | null;
  readonly requiresAsync: boolean;
  readonly effectiveWatermark?: boolean | null;
  readonly paramSpec: ImageRouteParamSpec;
  readonly requestDefaults: ImageRouteRequestDefaults;
  readonly outputSpec: ImageRouteOutputSpec;
}

const routePathPattern = /^\/[A-Za-z0-9._/{}-]+$/;
const uuidText = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}';
const uuidPattern = new RegExp(`^${uuidText}$`);
// frames.extract writes zero-based JPEGs for at most 256 frames.
const extractedFrameKeyPattern = new RegExp(
  `^mio/media/${uuidText}/${uuidText}/frame-(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\\.jpg$`,
);
const derivedImageKeyPattern = new RegExp(
  `^mio/derived/${uuidText}/images/(?:[0-9]|1[0-5])-${uuidText}\\.(png|jpeg|webp)$`,
);

const routeFields = new Set([
  'driver',
  'vendor',
  'submitPath',
  'editPath',
  'queryPathTemplate',
  'requiresAsync',
  'effectiveWatermark',
  'paramSpec',
  'requestDefaults',
  'outputSpec',
]);

const paramSpecFields = new Set([
  'supportedOperations',
  'requiresAsync',
  'maxN',
  'allowExplicitN',
  'allowedSizes',
  'resolutionSizeMap',
  'allowCustomDimensions',
  'maxReferenceImages',
  'allowedInputImageTypes',
  'allowGenerateReferences',
  'allowMaskPng',
  'allowOutpaintGeometry',
  'allowedQualities',
  'allowedBackgrounds',
  'allowedModerations',
  'allowedOutputFormats',
  'allowOutputCompression',
  'allowUserField',
  'allowedAspectRatios',
  'allowWatermarkOverride',
  'async',
]);

const requestDefaultFields = new Set([
  'watermark',
  'sequentialImageGeneration',
  'responseFormat',
  'stream',
  'defaultSize',
  'referenceFormat',
]);

export const IMAGE_INPUT_FIELDS = new Set([
  'model',
  'prompt',
  'async',
  'operation',
  'image',
  'images',
  'mask',
  'geometry',
  'n',
  'background',
  'moderation',
  'quality',
  'size',
  'aspect_ratio',
  'output_format',
  'output_compression',
  'user',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyFields(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

export function isValidImageRoutePath(
  path: unknown,
  driver: ImageDriver,
  template = false,
  providerKind: ImageProviderKind = 'onelink',
): path is string {
  if (driver === 'gemini-images')
    return providerKind === 'onelink' && !template && path === GEMINI_IMAGE_SUBMIT_PATH;
  if (typeof path !== 'string' || path.length < 2 || path.length > 256) return false;
  if (!routePathPattern.test(path) || path.includes('..') || path.includes('//')) return false;
  if (
    providerKind === 'custom'
      ? path.split('/').includes('.')
      : !path.startsWith(IMAGE_DRIVER_PATH_PREFIX[driver])
  )
    return false;
  if (!template) return !path.includes('{') && !path.includes('}');
  if (path.split('{task_id}').length !== 2) return false;
  const stripped = path.replaceAll('{task_id}', 'task');
  return !stripped.includes('{') && !stripped.includes('}');
}

function validEnumList(value: unknown, allowed: readonly string[]): boolean {
  return (
    Array.isArray(value) &&
    new Set(value).size === value.length &&
    value.every((item) => typeof item === 'string' && allowed.includes(item))
  );
}

function validTokenList(value: unknown, allowEmpty: boolean, maxItemLength = 64): boolean {
  return (
    Array.isArray(value) &&
    (allowEmpty || value.length > 0) &&
    value.length <= 32 &&
    new Set(value).size === value.length &&
    value.every(
      (item) =>
        typeof item === 'string' &&
        item.trim().length > 0 &&
        item.length <= maxItemLength &&
        !/[\x00-\x1f\x7f]/.test(item),
    )
  );
}

function validAsyncSpec(
  value: unknown,
  supportedOperations: readonly ImageOperation[],
): value is ImageRouteAsyncSpec {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (
    keys.length !== 3 ||
    !keys.every((key) => ['operations', 'maxQueries', 'maxAgeSeconds'].includes(key))
  )
    return false;
  return (
    Array.isArray(value.operations) &&
    value.operations.length > 0 &&
    new Set(value.operations).size === value.operations.length &&
    value.operations.every(
      (op) => typeof op === 'string' && supportedOperations.includes(op as ImageOperation),
    ) &&
    Number.isInteger(value.maxQueries) &&
    Number(value.maxQueries) >= 1 &&
    Number(value.maxQueries) <= IMAGE_MAX_QUERIES &&
    Number.isInteger(value.maxAgeSeconds) &&
    Number(value.maxAgeSeconds) >= 1 &&
    Number(value.maxAgeSeconds) <= 86_400
  );
}

function validResolutionPixelDimensions(size: unknown): size is string {
  if (typeof size !== 'string') return false;
  const match = /^([1-9]\d{1,4})x([1-9]\d{1,4})$/.exec(size);
  if (!match) return false;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return width >= 64 && width <= 16_384 && height >= 64 && height <= 16_384;
}

function validTokenKey(value: string, maxLength = 32): boolean {
  return (
    value.length >= 1 &&
    value.length <= maxLength &&
    value === value.trim() &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

function validResolutionSizeMap(
  value: unknown,
  driver: ImageDriver,
  allowedSizes: readonly string[] | null,
  allowedAspectRatios: readonly string[],
): value is ImageResolutionSizeMap {
  if (driver !== 'openai-images' && driver !== 'volcengine-ark-images') return false;
  if (!isRecord(value) || allowedSizes === null) return false;
  const tiers = Object.keys(value);
  if (tiers.length < 1 || tiers.length > 16) return false;
  const allRatios = new Set<string>();
  for (const tier of tiers) {
    if (!validTokenKey(tier) || tier === 'auto') return false;
    const ratiosObj = value[tier];
    if (!isRecord(ratiosObj)) return false;
    const ratios = Object.keys(ratiosObj);
    if (ratios.length < 1 || ratios.length > 16) return false;
    for (const ratio of ratios) {
      if (!validTokenKey(ratio) || !validResolutionPixelDimensions(ratiosObj[ratio])) return false;
      allRatios.add(ratio);
    }
  }
  const tierSet = new Set(tiers);
  if (!tiers.every((tier) => allowedSizes.includes(tier))) return false;
  if (!allowedSizes.every((size) => tierSet.has(size) || size === 'auto')) return false;
  return (
    allowedAspectRatios.length === allRatios.size &&
    allowedAspectRatios.every((ratio) => allRatios.has(ratio))
  );
}

function validParamSpec(
  value: unknown,
  driver: ImageDriver,
  editPath: unknown,
  queryPathTemplate: unknown,
  providerKind: ImageProviderKind,
): value is ImageRouteParamSpec {
  if (!isRecord(value) || !hasOnlyFields(value, paramSpecFields)) return false;
  if (
    !validEnumList(value.supportedOperations, IMAGE_OPERATIONS) ||
    typeof value.requiresAsync !== 'boolean' ||
    !Number.isInteger(value.maxN) ||
    Number(value.maxN) < 1 ||
    Number(value.maxN) > 16 ||
    (value.allowExplicitN !== undefined && typeof value.allowExplicitN !== 'boolean') ||
    (value.allowedSizes !== null && !validTokenList(value.allowedSizes, false)) ||
    typeof value.allowCustomDimensions !== 'boolean' ||
    !Number.isInteger(value.maxReferenceImages) ||
    Number(value.maxReferenceImages) < 0 ||
    Number(value.maxReferenceImages) > 16 ||
    typeof value.allowGenerateReferences !== 'boolean' ||
    typeof value.allowMaskPng !== 'boolean' ||
    typeof value.allowOutpaintGeometry !== 'boolean' ||
    !validEnumList(value.allowedQualities, ['high', 'medium', 'low', 'auto']) ||
    !validEnumList(value.allowedBackgrounds, ['transparent', 'opaque', 'auto']) ||
    !validEnumList(value.allowedModerations, ['low', 'auto']) ||
    !validEnumList(value.allowedOutputFormats, ['png', 'jpeg', 'webp']) ||
    (value.allowOutputCompression !== undefined &&
      typeof value.allowOutputCompression !== 'boolean') ||
    (value.allowUserField !== undefined && typeof value.allowUserField !== 'boolean') ||
    !validTokenList(value.allowedAspectRatios, true, 32) ||
    typeof value.allowWatermarkOverride !== 'boolean'
  )
    return false;

  const ops = value.supportedOperations as readonly ImageOperation[];
  const maxRef = Number(value.maxReferenceImages);
  const usesReferences =
    value.allowGenerateReferences || ops.includes('edit') || ops.includes('outpaint');
  if (usesReferences && maxRef < 1) return false;
  if (
    (providerKind === 'onelink' || value.allowedInputImageTypes !== undefined) &&
    !isFormatList(value.allowedInputImageTypes, IMAGE_INPUT_TYPES, usesReferences)
  )
    return false;
  if (ops.includes('outpaint') && !value.allowOutpaintGeometry) return false;
  if (
    driver === 'openai-images' &&
    (ops.includes('edit') || ops.includes('outpaint')) &&
    typeof editPath !== 'string'
  )
    return false;
  if (
    value.resolutionSizeMap !== undefined &&
    value.resolutionSizeMap !== null &&
    !validResolutionSizeMap(
      value.resolutionSizeMap,
      driver,
      value.allowedSizes as readonly string[] | null,
      value.allowedAspectRatios as readonly string[],
    )
  )
    return false;
  if (value.async !== null && !validAsyncSpec(value.async, ops)) return false;
  if (value.requiresAsync && (value.async === null || typeof queryPathTemplate !== 'string'))
    return false;
  return true;
}

function validRequestDefaults(value: unknown): value is ImageRouteRequestDefaults {
  if (!isRecord(value) || !hasOnlyFields(value, requestDefaultFields)) return false;
  return (
    (value.watermark === undefined ||
      value.watermark === null ||
      typeof value.watermark === 'boolean') &&
    (value.sequentialImageGeneration === undefined ||
      value.sequentialImageGeneration === null ||
      value.sequentialImageGeneration === 'disabled' ||
      value.sequentialImageGeneration === 'auto') &&
    (value.responseFormat === undefined ||
      value.responseFormat === null ||
      value.responseFormat === 'b64_json' ||
      value.responseFormat === 'url') &&
    (value.stream === undefined || value.stream === null || typeof value.stream === 'boolean') &&
    (value.defaultSize === undefined ||
      value.defaultSize === null ||
      (typeof value.defaultSize === 'string' &&
        value.defaultSize.trim().length > 0 &&
        value.defaultSize.length <= 64 &&
        !/[\x00-\x1f\x7f]/.test(value.defaultSize))) &&
    (value.referenceFormat === undefined ||
      value.referenceFormat === null ||
      value.referenceFormat === 'image' ||
      value.referenceFormat === 'image_list')
  );
}

function validDriverRequestDefaults(
  driver: ImageDriver,
  paramSpec: ImageRouteParamSpec,
  requestDefaults: ImageRouteRequestDefaults,
): boolean {
  if (
    typeof requestDefaults.defaultSize === 'string' &&
    paramSpec.allowedSizes !== null &&
    !paramSpec.allowedSizes.includes(requestDefaults.defaultSize) &&
    !(
      !paramSpec.resolutionSizeMap &&
      paramSpec.allowCustomDimensions &&
      validCustomImageDimensions(requestDefaults.defaultSize)
    )
  )
    return false;
  const format = requestDefaults.referenceFormat ?? null;
  if (driver !== 'kling-images') return format === null;
  if (paramSpec.maxReferenceImages > 0 && format === null) return false;
  if (format === 'image' && paramSpec.maxReferenceImages > 1) return false;
  return true;
}

function validOutputSpec(value: unknown): value is ImageRouteOutputSpec {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === 1 &&
    keys[0] === 'fixedOutputFormat' &&
    (value.fixedOutputFormat === null ||
      ['png', 'jpeg', 'webp'].includes(String(value.fixedOutputFormat)))
  );
}

export function isKlingExpandRoute(
  route: Pick<
    ImageRouteConfig,
    | 'driver'
    | 'submitPath'
    | 'editPath'
    | 'queryPathTemplate'
    | 'requiresAsync'
    | 'paramSpec'
    | 'requestDefaults'
  >,
  providerKind: ImageProviderKind = 'onelink',
): boolean {
  const { paramSpec, requestDefaults } = route;
  const paths = KLING_EXPAND_PATHS[providerKind];
  return (
    route.driver === 'kling-images' &&
    route.submitPath === paths.submitPath &&
    route.queryPathTemplate === paths.queryPathTemplate &&
    route.editPath == null &&
    route.requiresAsync &&
    paramSpec.requiresAsync &&
    paramSpec.supportedOperations.length === 1 &&
    paramSpec.supportedOperations[0] === 'outpaint' &&
    paramSpec.maxReferenceImages === 1 &&
    !paramSpec.allowGenerateReferences &&
    !paramSpec.allowMaskPng &&
    paramSpec.allowOutpaintGeometry &&
    validAsyncSpec(paramSpec.async, paramSpec.supportedOperations) &&
    requestDefaults.referenceFormat === 'image'
  );
}

export function validateImageRouteConfig(
  value: unknown,
  providerKind: ImageProviderKind = 'onelink',
  modelId?: string,
): value is ImageRouteConfig {
  if (!isRecord(value) || !hasOnlyFields(value, routeFields)) return false;
  if (!isImageDriver(value.driver) || !isSafeRouteIdentifier(value.vendor)) return false;
  if (
    providerKind === 'onelink' &&
    modelId !== undefined &&
    (value.driver === 'gemini-images') !== Boolean(geminiImageLimits(modelId))
  )
    return false;
  if (!isValidImageRoutePath(value.submitPath, value.driver, false, providerKind)) return false;
  if (
    value.editPath !== undefined &&
    value.editPath !== null &&
    !isValidImageRoutePath(value.editPath, value.driver, false, providerKind)
  )
    return false;
  if (
    value.queryPathTemplate !== undefined &&
    value.queryPathTemplate !== null &&
    !isValidImageRoutePath(value.queryPathTemplate, value.driver, true, providerKind)
  )
    return false;
  if (typeof value.requiresAsync !== 'boolean') return false;
  if (
    value.effectiveWatermark !== undefined &&
    value.effectiveWatermark !== null &&
    typeof value.effectiveWatermark !== 'boolean'
  )
    return false;
  if (
    !validParamSpec(
      value.paramSpec,
      value.driver,
      value.editPath,
      value.queryPathTemplate,
      providerKind,
    ) ||
    value.paramSpec.requiresAsync !== value.requiresAsync ||
    !validRequestDefaults(value.requestDefaults) ||
    !validDriverRequestDefaults(value.driver, value.paramSpec, value.requestDefaults) ||
    !validOutputSpec(value.outputSpec)
  )
    return false;
  const {
    driver,
    submitPath,
    editPath,
    queryPathTemplate,
    requiresAsync,
    paramSpec,
    requestDefaults,
  } = value;
  if (driver === 'gemini-images') {
    // A reusable template has no model yet. Validate the specific ceiling again on binding.
    const limit = geminiImageLimits(modelId ?? 'gemini-3.1-flash-image-preview');
    return Boolean(
      limit &&
      editPath == null &&
      queryPathTemplate == null &&
      !requiresAsync &&
      paramSpec.async === null &&
      paramSpec.supportedOperations.includes('generate') &&
      !paramSpec.allowOutpaintGeometry &&
      !paramSpec.allowMaskPng &&
      !paramSpec.allowWatermarkOverride &&
      value.effectiveWatermark == null &&
      !paramSpec.allowCustomDimensions &&
      !paramSpec.allowOutputCompression &&
      !paramSpec.allowUserField &&
      !paramSpec.allowedQualities.length &&
      !paramSpec.allowedBackgrounds.length &&
      !paramSpec.allowedModerations.length &&
      !paramSpec.allowedOutputFormats.length &&
      value.outputSpec.fixedOutputFormat === null &&
      Object.entries(requestDefaults).every(
        ([field, item]) => field === 'defaultSize' || item == null,
      ) &&
      (requestDefaults.defaultSize == null ||
        limit.allowedSizes.includes(requestDefaults.defaultSize)) &&
      paramSpec.maxN === 1 &&
      paramSpec.maxReferenceImages <= limit.maxReferenceImages &&
      (paramSpec.allowedSizes ?? []).every((size) => limit.allowedSizes.includes(size)) &&
      paramSpec.allowedAspectRatios.every((ratio) => limit.allowedAspectRatios.includes(ratio)),
    );
  }
  const expandPaths = KLING_EXPAND_PATHS[providerKind];
  if (
    driver === 'kling-images' &&
    (submitPath === expandPaths.submitPath ||
      queryPathTemplate === expandPaths.queryPathTemplate ||
      editPath === expandPaths.submitPath)
  )
    return isKlingExpandRoute(
      {
        driver,
        submitPath,
        editPath: editPath ?? null,
        queryPathTemplate: queryPathTemplate ?? null,
        requiresAsync,
        paramSpec,
        requestDefaults,
      },
      providerKind,
    );
  return paramSpec.supportedOperations.includes('generate');
}

export function isValidImageAssetObjectKey(
  assetId: string,
  key: string,
  contentType: string,
): boolean {
  if (!uuidPattern.test(assetId)) return false;
  if (!IMAGE_INPUT_TYPES.some((mime) => mime === contentType)) return false;
  const rawPrefix = `mio/raw/${assetId}/`;
  if (key.startsWith(rawPrefix)) {
    return uuidPattern.test(key.slice(rawPrefix.length));
  }
  if (contentType === 'image/jpeg' && extractedFrameKeyPattern.test(key)) return true;
  const derivedMatch = derivedImageKeyPattern.exec(key);
  return derivedMatch !== null && contentType === `image/${derivedMatch[1]}`;
}

function validImageAssetRef(value: unknown): value is ImageAssetRef {
  if (!isRecord(value) || Object.keys(value).length !== 5) return false;
  return (
    typeof value.assetId === 'string' &&
    typeof value.key === 'string' &&
    typeof value.contentType === 'string' &&
    isValidImageAssetObjectKey(value.assetId, value.key, value.contentType) &&
    Number.isSafeInteger(value.sizeBytes) &&
    Number(value.sizeBytes) > 0 &&
    typeof value.etag === 'string' &&
    value.etag.length > 0 &&
    value.etag.length <= 256 &&
    !/[\x00-\x1f\x7f]/.test(value.etag)
  );
}

function imageMargins(value: unknown) {
  if (!isRecord(value) || Object.keys(value).length !== IMAGE_GEOMETRY_EDGES.length) return;
  const margins = IMAGE_GEOMETRY_EDGES.map((edge) =>
    Object.hasOwn(value, edge) ? value[edge] : undefined,
  );
  return margins.every((item) => typeof item === 'number') ? margins : undefined;
}

function validMargins(margins: readonly number[]): boolean {
  return (
    margins.every((item) => Number.isSafeInteger(item) && item >= 0) &&
    margins.some((item) => item > 0)
  );
}

export function validImageGeometry(value: unknown): value is ImageGeometry {
  const margins = imageMargins(value);
  return margins !== undefined && validMargins(margins);
}

export function diagnoseImageGeometry(value: unknown): string | null {
  const margins = imageMargins(value);
  if (!margins) return '';
  return validMargins(margins) ? null : IMAGE_GEOMETRY_INVALID_MESSAGE;
}

function validCustomImageDimensions(size: string): boolean {
  const match = /^(\d{1,4})x(\d{1,4})$/.exec(size);
  if (!match) return false;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return Boolean(
    width &&
    height &&
    width % 16 === 0 &&
    height % 16 === 0 &&
    width <= 3840 &&
    height <= 2160 &&
    width / height >= 1 / 3 &&
    width / height <= 3,
  );
}

export const DUPLICATE_IMAGE_REFERENCE_MESSAGE = '参考图片不能重复选择同一素材';
export const IMAGE_REFERENCE_UNSUPPORTED_MESSAGE =
  '当前图片模型不支持带参考图生图，请切换模型或移除参考图';
export const IMAGE_SOURCE_REQUIRED_MESSAGE = '图片编辑至少需要 1 张原图';
export const IMAGE_MASK_UNSUPPORTED_MESSAGE = '当前图片模型不支持蒙版局部重绘';
export const IMAGE_MASK_PNG_REQUIRED_MESSAGE = '局部重绘蒙版必须为 PNG 格式';
export const IMAGE_GEOMETRY_INVALID_MESSAGE = '当前图片模型不支持扩图或扩图边距设置无效';
export const IMAGE_OPERATION_UNSUPPORTED_MESSAGE = '当前图片模型不支持所选操作类型';
export const SINGLE_IMAGE_ONLY_MESSAGE = '当前图片模型仅支持单次生成 1 张图片';

export function diagnoseImageReferenceCount(count: number, maximum: number): string | null {
  return count > maximum
    ? `参考图片数量（${count} 张）超出当前模型上限（最多 ${maximum} 张）`
    : null;
}

/** A complete input may not have gone through request decoding or owner-scoped asset resolution. */
export function diagnoseImageInputByRoute(
  input: ImageInput,
  route: ImageRouteConfig,
): string | null {
  if (!isImageDriver(route.driver) || !isRecord(input) || !hasOnlyFields(input, IMAGE_INPUT_FIELDS))
    return '';
  if (input.image !== undefined && input.images !== undefined) return '';
  if (input.image !== undefined && !validImageAssetRef(input.image)) return '';
  if (input.images !== undefined) {
    if (
      !Array.isArray(input.images) ||
      (!input.images.length && input.operation !== 'edit' && input.operation !== 'outpaint') ||
      input.images.some((item) => !validImageAssetRef(item))
    )
      return '';
    if (new Set(input.images.map((item) => item.assetId)).size !== input.images.length)
      return DUPLICATE_IMAGE_REFERENCE_MESSAGE;
  }
  if (input.mask !== undefined && !validImageAssetRef(input.mask)) return '';
  if (input.geometry !== undefined) {
    const issue = diagnoseImageGeometry(input.geometry);
    if (issue !== null) return issue;
  }
  const promptError = diagnoseImagePrompt(input.prompt);
  if (promptError !== null) return promptError;
  const count = input.images?.length ?? (input.image ? 1 : 0);
  return (
    diagnoseImageReferenceCount(count, route.paramSpec.maxReferenceImages) ??
    diagnoseImageRouteParameters(input, route)
  );
}

/** Admission has already checked the prompt, reference identities, limits and geometry. */
export function diagnoseImageRouteParameters(
  input: ImageInput,
  route: ImageRouteConfig,
): string | null {
  if (
    typeof input.model !== 'string' ||
    !input.model.trim() ||
    input.model.length > 256 ||
    /[\x00-\x1f\x7f]/.test(input.model)
  )
    return '';
  const operation = input.operation ?? 'generate';
  const spec = route.paramSpec;
  const hasImages = Boolean(input.image || input.images?.length);
  if (route.driver === 'gemini-images') {
    if (!validateImageRouteConfig(route, 'onelink', input.model)) return '';
    const refs = input.images ?? (input.image ? [input.image] : []);
    if (refs.some((ref) => !spec.allowedInputImageTypes?.includes(ref.contentType)))
      return '当前模型不支持此参考图片格式';
  }
  if (
    operation === 'generate' &&
    (input.image !== undefined ||
      (hasImages && (route.driver === 'openai-images' || !spec.allowGenerateReferences)))
  )
    return IMAGE_REFERENCE_UNSUPPORTED_MESSAGE;
  if ((operation === 'edit' || operation === 'outpaint') && !hasImages)
    return IMAGE_SOURCE_REQUIRED_MESSAGE;
  if (input.mask !== undefined) {
    if (operation === 'generate' || !spec.allowMaskPng) return IMAGE_MASK_UNSUPPORTED_MESSAGE;
    if (input.mask.contentType !== 'image/png') return IMAGE_MASK_PNG_REQUIRED_MESSAGE;
  }
  if (
    operation === 'outpaint'
      ? !spec.allowOutpaintGeometry || input.geometry === undefined
      : input.geometry !== undefined
  )
    return IMAGE_GEOMETRY_INVALID_MESSAGE;
  return diagnoseImageScalarParameters(input, route);
}

export function diagnoseImageScalarParameters(
  input: Omit<ImageInput, 'model' | 'prompt'>,
  route: ImageRouteConfig,
): string | null {
  if (!isRecord(input)) return '';
  const spec = route.paramSpec;
  if (
    (input.async !== undefined && typeof input.async !== 'boolean') ||
    (input.operation !== undefined && typeof input.operation !== 'string') ||
    (input.n !== undefined && typeof input.n !== 'number') ||
    (input.output_compression !== undefined && typeof input.output_compression !== 'number') ||
    (input.size !== undefined && typeof input.size !== 'string') ||
    (input.aspect_ratio !== undefined && typeof input.aspect_ratio !== 'string') ||
    (input.quality !== undefined && typeof input.quality !== 'string') ||
    (input.background !== undefined && typeof input.background !== 'string') ||
    (input.moderation !== undefined && typeof input.moderation !== 'string') ||
    (input.output_format !== undefined && typeof input.output_format !== 'string') ||
    (input.user !== undefined &&
      (!spec.allowUserField ||
        typeof input.user !== 'string' ||
        input.user.length > 256 ||
        /[\x00-\x1f\x7f]/.test(input.user)))
  )
    return '';
  const operation = input.operation ?? 'generate';
  if (!spec.supportedOperations.includes(operation)) return IMAGE_OPERATION_UNSUPPORTED_MESSAGE;
  if (route.requiresAsync && input.async !== true) return '';
  if (!route.requiresAsync && input.async !== undefined) {
    if (spec.async === null) return '';
    if (input.async === true && !spec.async.operations.includes(operation)) return '';
  }
  if (input.n !== undefined) {
    if (spec.allowExplicitN === false) return SINGLE_IMAGE_ONLY_MESSAGE;
    if (!Number.isInteger(input.n) || input.n < 1 || input.n > spec.maxN)
      return `生成张数需在 1 至 ${spec.maxN} 张之间`;
  }
  const resolutionMap = spec.resolutionSizeMap;
  const incompatibleResolution = '当前图片模型不支持该分辨率与比例组合';
  if (input.size !== undefined) {
    const inEnum = spec.allowedSizes?.includes(input.size);
    const inCustom = spec.allowCustomDimensions && validCustomImageDimensions(input.size);
    if (!inEnum && !inCustom) return `当前图片模型不支持尺寸 ${input.size}`;
    if (resolutionMap && !inEnum && inCustom && input.aspect_ratio !== undefined)
      return incompatibleResolution;
  }
  if (input.aspect_ratio !== undefined && !spec.allowedAspectRatios.includes(input.aspect_ratio))
    return `当前图片模型不支持画面比例 ${input.aspect_ratio}`;
  if (resolutionMap) {
    if (input.size !== undefined && Object.hasOwn(resolutionMap, input.size)) {
      if (input.aspect_ratio !== undefined) {
        if (!Object.hasOwn(resolutionMap[input.size]!, input.aspect_ratio))
          return incompatibleResolution;
      } else if (route.driver !== 'volcengine-ark-images') {
        return incompatibleResolution;
      }
    } else if (input.size === undefined && input.aspect_ratio !== undefined) {
      return incompatibleResolution;
    }
  }
  if (input.quality !== undefined && !spec.allowedQualities.includes(input.quality))
    return `当前图片模型不支持画质 ${input.quality}`;
  if (input.background !== undefined && !spec.allowedBackgrounds.includes(input.background))
    return `当前图片模型不支持背景设置 ${input.background}`;
  if (input.moderation !== undefined && !spec.allowedModerations.includes(input.moderation))
    return `当前图片模型不支持内容审查级别 ${input.moderation}`;
  if (input.output_format !== undefined && !spec.allowedOutputFormats.includes(input.output_format))
    return `当前图片模型不支持输出格式 ${input.output_format}`;
  if (input.background === 'transparent' && input.output_format === 'jpeg')
    return '透明背景不支持 JPEG 输出格式，请改选 PNG 或 WebP';
  if (
    input.output_compression !== undefined &&
    (!spec.allowOutputCompression ||
      !Number.isInteger(input.output_compression) ||
      input.output_compression < 0 ||
      input.output_compression > 100 ||
      !['jpeg', 'webp'].includes(input.output_format ?? 'png'))
  )
    return '当前图片模型或输出格式不支持设置压缩率（仅 JPEG/WebP 支持 0–100）';
  return null;
}

export function canonicalImageValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalImageValue(item));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => [key, canonicalImageValue(item)]),
  );
}

export interface ResolvedImageWireSize {
  readonly size: string | undefined;
  readonly sendAspectRatio: boolean;
}

export function resolveImageWireSize(
  route: ImageRouteConfig,
  input: Pick<ImageInput, 'size' | 'aspect_ratio'>,
): ResolvedImageWireSize {
  const map = route.paramSpec.resolutionSizeMap;
  if (map && input.size !== undefined && input.aspect_ratio !== undefined) {
    const tier = Object.hasOwn(map, input.size) ? map[input.size] : undefined;
    const pixel =
      tier && Object.hasOwn(tier, input.aspect_ratio) ? tier[input.aspect_ratio] : undefined;
    if (pixel !== undefined) {
      return { size: pixel, sendAspectRatio: false };
    }
  }
  return { size: input.size, sendAspectRatio: input.aspect_ratio !== undefined };
}

export function canonicalImageRouteConfig(route: ImageRouteConfig): ImageRouteConfig {
  return canonicalImageValue(route) as ImageRouteConfig;
}
