import type { AdmissionTransaction } from '../transaction.ts';
import { IMAGE_INPUT_TYPES } from '../../assets/media-formats.ts';
import { sha256Utf8 } from '@mio/foundation/hash';
import { createId, isUuidV4 } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { epochMs } from '@mio/foundation/time';
import {
  DUPLICATE_IMAGE_REFERENCE_MESSAGE,
  IMAGE_GEOMETRY_EDGES,
  IMAGE_GEOMETRY_INVALID_MESSAGE,
  IMAGE_MASK_UNSUPPORTED_MESSAGE,
  IMAGE_MASK_PNG_REQUIRED_MESSAGE,
  IMAGE_MAX_MASKED_RESULTS,
  IMAGE_OPERATION_UNSUPPORTED_MESSAGE,
  IMAGE_REFERENCE_UNSUPPORTED_MESSAGE,
  IMAGE_SOURCE_REQUIRED_MESSAGE,
  SINGLE_IMAGE_ONLY_MESSAGE,
  IMAGE_MAX_MESSAGE_BYTES,
  KLING_EXPAND_PATHS,
  WORKBENCH_IMAGE_PARAMETER_KEYS,
  diagnoseImagePrompt,
  diagnoseImageReferenceCount,
  diagnoseImageRouteParameters,
  diagnoseImageScalarParameters,
  canonicalImageRouteConfig,
  canonicalImageValue,
  geminiImageLimits,
  isImageDriver,
  isKlingExpandRoute,
  isSmartUpscaleSize,
  isValidImageAssetObjectKey,
  diagnoseImageReferenceBudget,
  resolveImageWireSize,
  diagnoseImageGeometry,
  validateImageRouteConfig,
} from './contracts.ts';
import type {
  ImageAssetRef,
  ImageGeometryEdge,
  ImageInput,
  ImageOperation,
  ImageRequestParameters,
  ImageRouteConfig,
} from './contracts.ts';
import { ProviderError } from '../../providers/contracts.ts';
import { modelReference } from '../../providers/catalog.ts';
import { deriveImageCapabilityMetadata } from '../../providers/onelink/router.ts';
import type { ImageAdmissionSnapshot } from '../../providers/contracts.ts';
import { MASKED_EDIT_ONELINK_MESSAGE } from '../../providers/scene-routing.ts';
import { sceneRouteError } from '../../providers/service.ts';
import type { ProviderService, SceneRouteProvider } from '../../providers/service.ts';
import type { AssetObjectStore } from '../../assets/contracts.ts';
import { hasDefaultRouteAsyncTransport } from '../../integrations/onelink/router.ts';
import {
  activateSceneCandidate,
  freezeSceneCandidate,
  imageCandidateAdmission,
} from './execution.ts';
import type {
  FrozenImageCandidate,
  GenerationRequest,
  ImageBusinessHistory,
  ImageRouteTarget,
} from './execution.ts';
import type {
  GenerationStore,
  ImageAdmissionResult,
  ImageInputAsset,
  ImageRequestRecord,
} from './store.ts';
import { GenerationError } from '../errors.ts';
import { diagnoseWorkbenchEdit } from './mask.ts';
import { MASK_MAX_INSTRUCTION_CHARACTERS, MASK_VISION_SCENE } from './erase-vision.ts';

const parameterKinds = {
  prompt: 'string',
  async: 'boolean',
  operation: 'string',
  imageAssetId: 'string',
  imageAssetIds: 'assetIds',
  maskAssetId: 'string',
  maskMode: 'string',
  geometry: 'geometry',
  n: 'number',
  background: 'string',
  moderation: 'string',
  quality: 'string',
  size: 'string',
  aspect_ratio: 'string',
  output_format: 'string',
  output_compression: 'number',
  user: 'string',
} as const satisfies Record<keyof ImageRequestParameters, string>;

const workbenchParameterKeys = new Set<string>(WORKBENCH_IMAGE_PARAMETER_KEYS);

function noSceneCandidate(editing: boolean): never {
  throw new GenerationError(
    HTTP_STATUS.CONFLICT,
    editing ? 'SCENE_MODEL_CAPABILITY_MISMATCH' : 'IMAGE_OPERATION_UNSUPPORTED',
    undefined,
    {
      publicMessage: '当前场景没有模型支持这组参数，请调整尺寸、比例或参考图',
    },
  );
}

function inputError(publicMessage?: string): never {
  throw new GenerationError(
    HTTP_STATUS.BAD_REQUEST,
    'IMAGE_INPUT_INVALID',
    undefined,
    publicMessage ? { publicMessage } : undefined,
  );
}

function validateRequest(
  requestId: string,
  modelRef: string,
  parameters: ImageRequestParameters,
  workbench: boolean,
  smartUpscale: boolean,
) {
  if (!isUuidV4(requestId) || typeof modelRef !== 'string' || !parameters) inputError();
  // Check the input shape before hashing. Routing and asset checks still run
  // only after looking for an already admitted request.
  let replayOnly = false;
  for (const [key, value] of Object.entries(parameters)) {
    if (!Object.hasOwn(parameterKinds, key)) inputError();
    if (workbench && !workbenchParameterKeys.has(key) && !(smartUpscale && key === 'imageAssetId'))
      replayOnly = true;
    if (value === undefined) continue;
    // Prior releases could save these null values in the request hash.
    if (
      value === null &&
      (key === 'operation' || (key === 'imageAssetIds' && parameters.operation === 'generate'))
    ) {
      replayOnly = true;
      continue;
    }
    const kind = parameterKinds[key as keyof ImageRequestParameters];
    if (kind === 'geometry') {
      const issue = diagnoseImageGeometry(value);
      if (issue !== null) inputError(workbench ? undefined : issue);
    } else if (kind === 'assetIds') {
      if (!Array.isArray(value) || value.some((id: unknown) => typeof id !== 'string'))
        inputError();
    } else if (typeof value !== kind) inputError();
  }
  const promptError = diagnoseImagePrompt(parameters.prompt);
  if (promptError !== null) inputError(replayOnly ? undefined : promptError);
  return replayOnly;
}

/** Decode the camelCase workbench envelope before the caller checks its request receipt. */
export function decodeWorkbenchImageParameters(
  requestId: string,
  target: string | ImageRouteTarget,
  value: unknown,
): ImageRequestParameters {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    'aspect_ratio' in value ||
    'maskMode' in value
  )
    inputError();
  const { aspectRatio, ...fields } = value as Record<string, unknown>;
  const parameters = {
    ...fields,
    ...(aspectRatio === undefined ? {} : { aspect_ratio: aspectRatio }),
  } as ImageRequestParameters;
  const scene = typeof target !== 'string' && target.kind === 'scene' ? target.sceneKey : undefined;
  const route =
    typeof target === 'string'
      ? target
      : target.kind === 'model'
        ? target.modelRef
        : target.sceneKey;
  if (
    validateRequest(
      requestId,
      route,
      parameters,
      scene !== 'image.outpaint',
      scene === 'image.smart_upscale',
    )
  )
    inputError();
  return parameters;
}

function requestHash(
  target: string | ImageRouteTarget,
  parameters: ImageRequestParameters,
): string {
  return sha256Utf8(JSON.stringify([target, canonicalImageValue(parameters)]));
}

function geometryKeyOrders(edges: readonly ImageGeometryEdge[]): ImageGeometryEdge[][] {
  if (edges.length === 0) return [[]];
  return edges.flatMap((edge) =>
    geometryKeyOrders(edges.filter((other) => other !== edge)).map((rest) => [edge, ...rest]),
  );
}

const LEGACY_GEOMETRY_ORDERS = geometryKeyOrders(IMAGE_GEOMETRY_EDGES);

function matchesRequestHash(
  savedHash: string,
  target: string | ImageRouteTarget,
  parameters: ImageRequestParameters,
  hash = requestHash(target, parameters),
): boolean {
  if (savedHash === hash) return true;
  const { geometry } = parameters;
  if (geometry === undefined) return false;
  // Older hashes sorted only the top-level keys. Geometry has four keys and
  // is the only nested object in accepted inputs, so at most 24 orders can match.
  const normalized = canonicalImageValue(parameters) as ImageRequestParameters;
  return LEGACY_GEOMETRY_ORDERS.some((order) => {
    const ordered = Object.fromEntries(order.map((edge) => [edge, geometry[edge]]));
    return savedHash === sha256Utf8(JSON.stringify([target, { ...normalized, geometry: ordered }]));
  });
}

function referenceOperation(supportsEdit: boolean | null, allowGenerateReferences: boolean | null) {
  return !supportsEdit && allowGenerateReferences ? 'generate' : 'edit';
}

function adaptOneLinkScene(
  sceneKey: string,
  modelId: string,
  route: ImageRouteConfig,
  intent: ImageRequestParameters,
):
  | { route: ImageRouteConfig; options: ImageRequestParameters; operation: ImageOperation }
  | undefined {
  const { driver, paramSpec: spec } = route;
  // A text-only base route has no reference declaration. These scene-specific
  // protocols introduce their own source image, independently of text generation.
  const allowedInputImageTypes =
    spec.allowedInputImageTypes!.length === 0 ? IMAGE_INPUT_TYPES : spec.allowedInputImageTypes!;
  if (sceneKey === 'image.outpaint' && driver === 'kling-images') {
    return {
      operation: 'outpaint',
      options: { ...intent, async: true },
      route: {
        ...route,
        ...KLING_EXPAND_PATHS.onelink,
        editPath: null,
        requiresAsync: true,
        requestDefaults: { referenceFormat: 'image' },
        paramSpec: {
          ...spec,
          allowedInputImageTypes,
          requiresAsync: true,
          supportedOperations: ['outpaint'],
          maxReferenceImages: 1,
          allowGenerateReferences: false,
          allowMaskPng: false,
          allowOutpaintGeometry: true,
          allowedSizes: null,
          resolutionSizeMap: null,
          allowedAspectRatios: [],
          async: {
            operations: ['outpaint'],
            maxQueries: spec.async?.maxQueries ?? 120,
            maxAgeSeconds: spec.async?.maxAgeSeconds ?? 600,
          },
        },
      },
    };
  }

  const upscale = sceneKey === 'image.smart_upscale';
  const openai = driver === 'openai-images';
  // Visual edits and non-Kling expansion use synchronous OpenAI edits.
  if (!upscale && (!openai || route.requiresAsync)) return undefined;
  if (sceneKey === 'image.inpaint' && (intent.geometry !== undefined || intent.async))
    return undefined;
  if (upscale && isKlingExpandRoute(route, 'onelink')) return undefined;

  const operation = sceneKey === 'image.outpaint' ? 'outpaint' : openai ? 'edit' : 'generate';
  const paramSpec = {
    ...spec,
    allowedInputImageTypes,
    maxReferenceImages: Math.max(1, spec.maxReferenceImages),
  };
  const requestDefaults = { ...route.requestDefaults };
  if (openai) {
    if (!spec.supportedOperations.includes(operation))
      paramSpec.supportedOperations = [...spec.supportedOperations, operation];
    if (operation === 'outpaint') paramSpec.allowOutpaintGeometry = true;
  } else {
    paramSpec.allowGenerateReferences = true;
    if (driver === 'kling-images')
      requestDefaults.referenceFormat ??= route.submitPath.includes('omni')
        ? 'image_list'
        : 'image';
  }

  const options = { ...intent };
  // The PNG is local positioning data. Only direct model edits require native mask support.
  if (sceneKey === 'image.inpaint') delete options.maskAssetId;
  if (upscale) {
    const size = intent.size!;
    if (driver === 'gemini-images' && !geminiImageLimits(modelId)?.allowedSizes.includes(size))
      return undefined;
    const ratio = intent.aspect_ratio;
    if (!spec.allowedSizes?.includes(size)) {
      // Freeze just this tier even when the declaration already has 32 sizes.
      paramSpec.allowedSizes = [size];
      if (requestDefaults.defaultSize) requestDefaults.defaultSize = size;
    }
    if (ratio === undefined || !Object.hasOwn(spec.resolutionSizeMap?.[size] ?? {}, ratio)) {
      paramSpec.resolutionSizeMap = null;
      if (openai || ratio === undefined || !spec.allowedAspectRatios.includes(ratio))
        delete options.aspect_ratio;
    }
    // Kling and Vidu only implement async submission, even on optional-async routes.
    if (route.requiresAsync || driver === 'kling-images' || driver === 'vidu-images')
      options.async = true;
  }
  return {
    operation,
    options,
    route: {
      ...route,
      ...(openai ? { editPath: route.editPath || '/v1/images/edits' } : {}),
      paramSpec,
      requestDefaults,
    },
  };
}

function customSmartUpscaleParameters(
  route: ImageRouteConfig,
  intent: ImageRequestParameters,
): ImageRequestParameters | undefined {
  const { size, aspect_ratio: ratio, ...parameters } = intent;
  const { allowedSizes, allowedAspectRatios, resolutionSizeMap } = route.paramSpec;
  if (size === undefined || !allowedSizes?.includes(size)) return undefined;
  const usesRatio = Boolean(resolutionSizeMap) || allowedAspectRatios.length > 0;
  if (
    usesRatio &&
    (ratio === undefined ||
      !allowedAspectRatios.includes(ratio) ||
      (resolutionSizeMap && !Object.hasOwn(resolutionSizeMap[size] ?? {}, ratio)))
  )
    return undefined;
  return {
    ...parameters,
    size,
    ...(usesRatio ? { aspect_ratio: ratio } : {}),
    ...(route.requiresAsync ? { async: true } : {}),
  };
}

function toolParameters(
  parameters: ImageRequestParameters,
  defaults: Pick<ImageRequestRecord, 'requiresAsync' | 'supportsEdit' | 'allowGenerateReferences'>,
): ImageRequestParameters {
  const async = parameters.async ?? (defaults.requiresAsync ? true : undefined);
  let operation = parameters.operation;
  if (operation === undefined) {
    if (parameters.maskAssetId !== undefined) operation = 'edit';
    else if (parameters.imageAssetIds?.length)
      operation = referenceOperation(defaults.supportsEdit, defaults.allowGenerateReferences);
  }
  return {
    ...parameters,
    ...(async !== undefined ? { async } : {}),
    ...(operation !== undefined ? { operation } : {}),
  };
}

function references(parameters: ImageRequestParameters, workbench = false, singleSource = false) {
  // Bare references leave the operation open until the route is known.
  let operation = parameters.operation ?? undefined;
  if (operation === undefined) {
    if (parameters.geometry !== undefined) operation = 'outpaint';
    else if (parameters.maskAssetId !== undefined) operation = 'edit';
    else if (
      parameters.imageAssetId === undefined &&
      (parameters.imageAssetIds === undefined ||
        (workbench && parameters.imageAssetIds.length === 0))
    )
      operation = 'generate';
  }
  if (
    (operation !== undefined && !['generate', 'edit', 'outpaint'].includes(operation)) ||
    (parameters.imageAssetId !== undefined && parameters.imageAssetIds !== undefined) ||
    (parameters.maskAssetId !== undefined && !isUuidV4(parameters.maskAssetId))
  )
    inputError();
  const ids =
    parameters.imageAssetIds ??
    (parameters.imageAssetId !== undefined ? [parameters.imageAssetId] : []);
  if (singleSource) {
    if (ids.length !== 1) inputError('当前场景需要选择 1 张原图');
    if (!isUuidV4(ids[0]!)) inputError();
  }
  if (new Set(ids).size !== ids.length)
    inputError(ids.every(isUuidV4) ? DUPLICATE_IMAGE_REFERENCE_MESSAGE : undefined);
  if (operation !== 'generate' && ids.length < 1) inputError(IMAGE_SOURCE_REQUIRED_MESSAGE);
  if (operation === 'generate' && parameters.maskAssetId !== undefined)
    inputError(IMAGE_MASK_UNSUPPORTED_MESSAGE);
  if ((operation === 'outpaint') !== (parameters.geometry !== undefined))
    inputError(IMAGE_GEOMETRY_INVALID_MESSAGE);
  return { operation, ids };
}

function capability(
  snapshot: Pick<ImageAdmissionSnapshot, 'modelId' | 'route' | 'profile' | 'capabilityMetadata'>,
  parameters: Pick<ImageRequestParameters, 'async' | 'maskAssetId'>,
  requestedOperation: ImageOperation | undefined,
  imageCount: number,
  defaultImageWatermark: boolean,
  providerKind: ImageAdmissionSnapshot['providerKind'],
) {
  const route = snapshot.route;
  if (
    !isImageDriver(snapshot.profile) ||
    !validateImageRouteConfig(route, providerKind, snapshot.modelId) ||
    route.driver !== snapshot.profile
  )
    throw new ProviderError(HTTP_STATUS.CONFLICT, 'ADAPTER_PENDING');
  const image = snapshot.capabilityMetadata?.image;
  const operation =
    requestedOperation ??
    referenceOperation(
      route.paramSpec.supportedOperations.includes('edit') &&
        image?.modes.includes('edit') === true &&
        (parameters.async !== true || image.async?.operations.includes('edit') === true),
      route.paramSpec.allowGenerateReferences && image?.modes.includes('generate') === true,
    );
  const spec = route.paramSpec;
  const referenceError = diagnoseImageReferenceCount(
    imageCount,
    Math.min(image?.references?.maxImages ?? 0, spec.maxReferenceImages),
  );
  let unsupported: string | undefined;
  if (parameters.async === true && !image?.async?.operations.includes(operation))
    throw new GenerationError(HTTP_STATUS.CONFLICT, 'IMAGE_OPERATION_UNSUPPORTED');
  if (
    operation === 'generate' &&
    imageCount > 0 &&
    (!spec.allowGenerateReferences || !image?.references)
  )
    unsupported = IMAGE_REFERENCE_UNSUPPORTED_MESSAGE;
  else if (
    (operation === 'edit' || operation === 'outpaint') &&
    (!spec.supportedOperations.includes(operation) || !image?.modes.includes(operation))
  )
    unsupported = IMAGE_OPERATION_UNSUPPORTED_MESSAGE;
  else if (referenceError) unsupported = referenceError;
  else if (operation === 'outpaint' && (!image?.geometry || !spec.allowOutpaintGeometry))
    unsupported = IMAGE_GEOMETRY_INVALID_MESSAGE;
  else if (parameters.maskAssetId !== undefined && (!image?.mask || !spec.allowMaskPng))
    unsupported = IMAGE_MASK_UNSUPPORTED_MESSAGE;
  if (unsupported)
    throw new GenerationError(HTTP_STATUS.CONFLICT, 'IMAGE_OPERATION_UNSUPPORTED', undefined, {
      publicMessage: unsupported,
    });
  const frozen = canonicalImageRouteConfig({
    ...route,
    effectiveWatermark: route.paramSpec.allowWatermarkOverride
      ? (defaultImageWatermark ?? route.requestDefaults.watermark ?? null)
      : (route.effectiveWatermark ?? route.requestDefaults.watermark ?? null),
  });
  return { route: frozen, operation };
}

function withRouteDefaults<T extends Pick<ImageRequestParameters, 'async' | 'n'>>(
  intent: T,
  route: ImageRouteConfig,
): T {
  const parameters = { ...intent };
  if (route.paramSpec.allowExplicitN === false && parameters.n !== undefined) {
    if (parameters.n !== 1) inputError(SINGLE_IMAGE_ONLY_MESSAGE);
    delete parameters.n;
  }
  if (route.requiresAsync && parameters.async === undefined) parameters.async = true;
  return parameters;
}

// References may require edit on the wire even though the business action is generation.
function businessImageOperation(referenceCount: number): ImageOperation | undefined {
  return referenceCount > 0 ? undefined : 'generate';
}

function normalizeImageSize(
  input: Pick<ImageInput, 'size' | 'aspect_ratio'>,
  route: ImageRouteConfig,
  operation: ImageOperation,
): string | null {
  const resolutionMap = route.paramSpec.resolutionSizeMap ?? null;
  const defaultSize = route.requestDefaults.defaultSize;
  if (
    resolutionMap !== null &&
    input.size === undefined &&
    input.aspect_ratio !== undefined &&
    typeof defaultSize === 'string' &&
    Object.hasOwn(resolutionMap, defaultSize)
  )
    input.size = defaultSize;
  if (
    route.driver === 'openai-images' &&
    resolutionMap !== null &&
    input.size !== undefined &&
    input.aspect_ratio === undefined &&
    Object.hasOwn(resolutionMap, input.size) &&
    Object.hasOwn(resolutionMap[input.size]!, '1:1')
  )
    input.aspect_ratio = '1:1';
  // Multipart edits accept aspect ratios that resolve to wire pixels.
  if (
    route.driver === 'openai-images' &&
    operation !== 'generate' &&
    input.aspect_ratio !== undefined &&
    resolveImageWireSize(route, input).sendAspectRatio
  )
    return '当前图片编辑模型不支持所选画面比例';
  return null;
}

export function preflightBusinessImageRoute(
  snapshot: ImageAdmissionSnapshot,
  parameters: Omit<ImageRequestParameters, 'prompt'>,
  referenceCount: number,
): void {
  const normalized = withRouteDefaults(parameters, snapshot.route);
  const { route, operation } = capability(
    snapshot,
    normalized,
    businessImageOperation(referenceCount),
    referenceCount,
    snapshot.defaultImageWatermark,
    snapshot.providerKind,
  );
  const issue =
    normalizeImageSize(normalized, route, operation) ??
    diagnoseImageScalarParameters({ ...normalized, operation }, route);
  if (issue !== null) inputError(issue);
}

function compileImageInput(
  modelId: string,
  { route, operation }: ReturnType<typeof capability>,
  parameters: ImageRequestParameters,
  images: ImageAssetRef[],
  mask: ImageAssetRef | undefined,
): ImageInput | string {
  const { imageAssetId, imageAssetIds, maskAssetId, maskMode, geometry, ...rest } = parameters;
  void imageAssetIds;
  void maskAssetId;
  const input: ImageInput = {
    ...rest,
    model: modelId,
    ...(maskMode === 'erase' ? { n: 1 } : {}),
    ...(operation === 'edit' || operation === 'outpaint'
      ? {
          operation,
          ...(imageAssetId !== undefined && images.length === 1
            ? { image: images[0]! }
            : { images }),
          ...(mask ? { mask } : {}),
          ...(operation === 'outpaint' ? { geometry } : {}),
        }
      : images.length
        ? { operation, images }
        : {}),
  };
  const issue =
    normalizeImageSize(input, route, operation) ?? diagnoseImageRouteParameters(input, route);
  if (issue !== null) return issue;
  const defaultSize = route.requestDefaults.defaultSize;
  if (
    route.driver === 'volcengine-ark-images' &&
    input.size === undefined &&
    typeof defaultSize === 'string'
  )
    input.size = defaultSize;
  return input;
}

async function inputAsset(
  head: AssetObjectStore['head'],
  id: string,
  asset: ImageInputAsset,
  gcUnavailable: (key: string) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<ImageAssetRef> {
  if (
    (asset.asset_kind === 'original') !== asset.raw_key.startsWith('mio/raw/') ||
    !isValidImageAssetObjectKey(id, asset.raw_key, asset.content_type)
  )
    throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  const size = Number(asset.size_bytes);
  if (!Number.isSafeInteger(size) || size < 1)
    throw new GenerationError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
  let object: Awaited<ReturnType<AssetObjectStore['head']>>;
  try {
    object = await head(asset.raw_key, signal);
    signal?.throwIfAborted();
  } catch (error) {
    if (
      (error as { statusCode?: number } | null)?.statusCode === HTTP_STATUS.NOT_FOUND &&
      (await gcUnavailable(asset.raw_key))
    )
      throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
    throw new GenerationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'COMPUTE_STORAGE_UNAVAILABLE');
  }
  if (
    !object ||
    object.size !== size ||
    !object.etag ||
    object.etag.length > 256 ||
    /[\x00-\x1f\x7f]/.test(object.etag)
  )
    throw new GenerationError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
  return {
    assetId: id,
    key: asset.raw_key,
    sizeBytes: size,
    etag: object.etag,
    contentType: asset.content_type as ImageAssetRef['contentType'],
  };
}

export async function assertMaskVisionAvailable(
  providers: Partial<SceneRouteProvider> | undefined,
  ownerId: string,
) {
  const resolution = await providers?.resolveSceneRouteCandidates?.(
    { userId: ownerId },
    MASK_VISION_SCENE,
  );
  if (resolution?.ok) return;
  const { status, code } = sceneRouteError(resolution?.code ?? 'PROVIDER_NOT_CONFIGURED');
  const messages: Record<string, string> = {
    SCENE_CUSTOM_PROVIDER_UNSUPPORTED: MASKED_EDIT_ONELINK_MESSAGE,
    PROVIDER_NOT_CONFIGURED: '请先配置 OneLink 供应商，再使用局部重绘或消除笔',
    PROVIDER_DISABLED: '请先启用本人的 OneLink 供应商，再使用局部重绘或消除笔',
    PROVIDER_AUTH_REJECTED: '请先核对本人的 OneLink 凭据，再使用局部重绘或消除笔',
  };
  const publicMessage =
    messages[code] ?? '局部重绘和消除笔暂无可用的视觉理解模型，请联系管理员在管理后台配置';
  throw new GenerationError(status, code, undefined, { publicMessage });
}

export function createGenerationAdmission(
  store: GenerationStore,
  head: AssetObjectStore['head'],
  provider: () =>
    | (Pick<ProviderService, 'snapshotImage' | 'snapshotSceneImage'> & SceneRouteProvider)
    | undefined,
  hasInjectedAsyncTransport = false,
) {
  return async (
    actor: { readonly userId: string; readonly sessionId?: string },
    requestId: string,
    selection: string | ImageRouteTarget,
    intent: ImageRequestParameters,
    tool?: { signal: AbortSignal },
    source?:
      | ImageBusinessHistory
      | 'workbench'
      | { editPrompt: string; readEditImage(ref: ImageAssetRef): Promise<Uint8Array> },
    persist?: AdmissionTransaction<ImageAdmissionResult>,
  ) => {
    const edit = typeof source === 'object' && 'editPrompt' in source ? source : undefined;
    const workbench = source === 'workbench' || edit !== undefined;
    const history = typeof source === 'object' && 'context' in source ? source : undefined;
    const target =
      typeof selection === 'string' ? { kind: 'model' as const, modelRef: selection } : selection;
    if (!target || (target.kind !== 'model' && target.kind !== 'scene')) inputError();
    const smartUpscale = target.kind === 'scene' && target.sceneKey === 'image.smart_upscale';
    const outpaint = target.kind === 'scene' && target.sceneKey === 'image.outpaint';
    const inpaint = target.kind === 'scene' && target.sceneKey === 'image.inpaint';
    const workbenchScene =
      workbench && (smartUpscale || outpaint || (inpaint && edit !== undefined));
    if (
      target.kind === 'scene' &&
      ((history === undefined && !workbenchScene) ||
        typeof target.sceneKey !== 'string' ||
        target.sceneKey.length === 0)
    )
      inputError();
    const usesToolDefaults = tool !== undefined && target.kind === 'model';
    const routeIdentity = target.kind === 'scene' ? `scene:${target.sceneKey}` : target.modelRef;
    // Existing model and business hashes keep their string identity. A workbench scene is a distinct target.
    const hashTarget =
      workbench && target.kind === 'scene'
        ? { kind: target.kind, sceneKey: target.sceneKey }
        : routeIdentity;
    // The application transaction receives parameters already decoded at its HTTP boundary.
    const replayOnly =
      !edit &&
      persist === undefined &&
      validateRequest(requestId, routeIdentity, intent, workbench && !outpaint, smartUpscale);
    const mode = inpaint && intent.maskMode === undefined ? 'inpaint' : intent.maskMode;
    if (mode !== undefined && (!inpaint || (mode !== 'inpaint' && mode !== 'erase'))) inputError();
    if (smartUpscale && !edit) {
      if (
        ['maskAssetId', 'geometry', 'operation', 'async', 'n'].some((key) =>
          Object.hasOwn(intent, key),
        )
      )
        inputError();
      if (!isSmartUpscaleSize(intent.size)) inputError('智能超清仅支持指定分辨率档位');
    }
    if (outpaint && !edit) {
      if (
        Object.keys(intent).some(
          (key) => !['prompt', 'imageAssetId', 'imageAssetIds', 'geometry'].includes(key),
        )
      )
        inputError();
      if (intent.geometry === undefined) inputError(IMAGE_GEOMETRY_INVALID_MESSAGE);
    }
    const sceneReferences = edit
      ? {
          ids: [intent.imageAssetId!],
          operation: inpaint ? ('edit' as const) : outpaint ? ('outpaint' as const) : undefined,
        }
      : smartUpscale || outpaint || mode === 'erase'
        ? references(intent, false, true)
        : undefined;
    if (inpaint) {
      if (intent.operation !== undefined && intent.operation !== 'edit') inputError();
      if (intent.maskAssetId === undefined) inputError('局部重绘需要提供编辑蒙版');
    }
    if (mode === 'erase' && (intent.async || (intent.n !== undefined && intent.n !== 1)))
      inputError();
    tool?.signal.throwIfAborted();
    if (
      replayOnly &&
      (intent.operation === null || intent.imageAssetIds === null) &&
      references(intent).ids.some((id) => !isUuidV4(id))
    )
      inputError();
    const hashParameters = (parameters: ImageRequestParameters) =>
      history === undefined
        ? requestHash(hashTarget, parameters)
        : sha256Utf8(
            JSON.stringify([
              routeIdentity,
              canonicalImageValue(parameters),
              canonicalImageValue(history),
            ]),
          );
    const httpHash = usesToolDefaults ? undefined : hashParameters(intent);
    // Tool retries use the winning job's defaults, including jobs admitted before this lookup.
    const existingRequest = {
      includeToolDefaults: usesToolDefaults,
      matches(record: ImageRequestRecord) {
        const parameters = usesToolDefaults ? toolParameters(intent, record) : intent;
        return history === undefined
          ? matchesRequestHash(record.input_hash, hashTarget, parameters, httpHash)
          : record.input_hash === hashParameters(parameters);
      },
    };
    const replay = async () => {
      const previous = await store.imageRequest(
        actor.userId,
        requestId,
        existingRequest.includeToolDefaults,
      );
      tool?.signal.throwIfAborted();
      if (!previous) return;
      if (!existingRequest.matches(previous))
        throw new GenerationError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
      return store.imageGet(actor.userId, previous.id);
    };
    const previous = await replay();
    if (previous) return previous;
    if (replayOnly) inputError();
    if (intent.maskAssetId !== undefined && (intent.n ?? 1) > IMAGE_MAX_MASKED_RESULTS)
      inputError(`蒙版重绘每次最多生成 ${IMAGE_MAX_MASKED_RESULTS} 张图片`);
    try {
      const providers = provider();
      if (inpaint) await assertMaskVisionAvailable(providers, actor.userId);
      if (!providers)
        throw new GenerationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'IMAGE_UNAVAILABLE');
      const httpReferences = sceneReferences ?? (tool ? undefined : references(intent, workbench));
      tool?.signal.throwIfAborted();
      const snapshot =
        target.kind === 'model'
          ? await providers.snapshotImage(actor, target.modelRef)
          : await providers.snapshotSceneImage(actor, target.sceneKey);
      tool?.signal.throwIfAborted();
      const model = 'modelKey' in snapshot ? snapshot : undefined;
      const scene = 'candidates' in snapshot ? snapshot : undefined;
      const paramSpec = model?.route.paramSpec;
      // Canvas and drama freeze "generate" as the business action. Keep that intent
      // in the request hash even when a reference needs the provider's edit endpoint.
      const businessGeneration =
        history !== undefined && model !== undefined && intent.operation === 'generate';
      const useRouteDefaults = workbench || businessGeneration;
      const parameters =
        usesToolDefaults && paramSpec
          ? toolParameters(intent, {
              requiresAsync: paramSpec.requiresAsync,
              supportsEdit: paramSpec.supportedOperations.includes('edit'),
              allowGenerateReferences: paramSpec.allowGenerateReferences,
            })
          : useRouteDefaults && model
            ? withRouteDefaults(intent, model.route)
            : intent;
      const { operation: requested, ids } = httpReferences ?? references(parameters);
      const requestedOperation = businessGeneration
        ? businessImageOperation(ids.length)
        : (requested ?? (!smartUpscale && (tool || history) ? 'edit' : undefined));
      const routeCandidates = (scene?.candidates ?? [model!]).flatMap((original) => {
        let candidate = original;
        // Canvas hashes the original count with tool defaults. Only normalize its generation options.
        let options =
          usesToolDefaults && businessGeneration
            ? withRouteDefaults(parameters, model.route)
            : parameters;
        let operation = requestedOperation;
        if (target.kind === 'scene' && snapshot.providerKind === 'onelink') {
          const adapted = adaptOneLinkScene(
            target.sceneKey,
            original.modelId,
            original.route,
            parameters,
          );
          if (!adapted) return [];
          const { route } = adapted;
          candidate = {
            ...original,
            route,
            capabilityMetadata: {
              ...original.capabilityMetadata,
              image: deriveImageCapabilityMetadata(route.paramSpec),
            },
          };
          options = adapted.options;
          operation = adapted.operation;
        } else if (smartUpscale) {
          const { route } = original;
          const custom = customSmartUpscaleParameters(route, parameters);
          if (!custom) return [];
          options = custom;
          operation = referenceOperation(
            Boolean(route.editPath) && route.paramSpec.supportedOperations.includes('edit'),
            route.paramSpec.allowGenerateReferences,
          );
        } else if (outpaint && original.route.requiresAsync) {
          options = { ...parameters, async: true };
        }
        if (
          scene &&
          options.async === true &&
          !hasInjectedAsyncTransport &&
          !hasDefaultRouteAsyncTransport(candidate.route.driver)
        )
          return [];
        try {
          return [
            {
              candidate,
              options,
              resolved: capability(
                candidate,
                options,
                operation,
                ids.length,
                snapshot.defaultImageWatermark,
                snapshot.providerKind,
              ),
            },
          ];
        } catch (error) {
          if (
            scene &&
            error instanceof GenerationError &&
            error.code === 'IMAGE_OPERATION_UNSUPPORTED'
          )
            return [];
          throw error;
        }
      });
      if (routeCandidates.length === 0) noSceneCandidate(edit !== undefined);
      if (!sceneReferences && ids.some((id) => !isUuidV4(id))) inputError();
      const maskId = parameters.maskAssetId;
      const assetIds = [...new Set(maskId === undefined ? ids : [...ids, maskId])];
      const assets = await store.imageInputs(actor.userId, assetIds);
      if (assets.size !== assetIds.length)
        throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
      if (maskId !== undefined && assets.get(maskId)!.content_type !== 'image/png') {
        if (edit) inputError(IMAGE_MASK_PNG_REQUIRED_MESSAGE);
        throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND', undefined, {
          publicMessage: IMAGE_MASK_PNG_REQUIRED_MESSAGE,
        });
      }
      // A scene may retain only candidates that can take every reference. Masks have a separate PNG contract.
      const compatible =
        snapshot.providerKind === 'custom'
          ? routeCandidates
          : routeCandidates.filter(({ resolved }) => {
              const allowed: readonly string[] = resolved.route.paramSpec.allowedInputImageTypes!;
              return ids.every((id) => allowed.includes(assets.get(id)!.content_type));
            });
      if (!compatible.length) inputError('参考图片格式不受当前模型支持');
      const gcUnavailable = (key: string) => store.assetKeyUnavailable(actor.userId, key);
      const refs = new Map(
        (
          await Promise.all(
            assetIds.map((id) =>
              inputAsset(head, id, assets.get(id)!, gcUnavailable, tool?.signal),
            ),
          )
        ).map((ref) => [ref.assetId, ref]),
      );
      const images = ids.map((id) => refs.get(id)!);
      const mask = maskId === undefined ? undefined : refs.get(maskId)!;
      const admittedAt = epochMs();
      const candidates: FrozenImageCandidate[] = [];
      for (const { candidate, resolved, options } of compatible) {
        const { modelId, modelKey, vendor, profile, adaptationVersion, capabilityMetadata } =
          candidate;
        const { route } = resolved;
        const input = compileImageInput(
          modelId,
          resolved,
          options,
          images,
          inpaint ? undefined : mask,
        );
        if (typeof input === 'string') {
          if (scene) continue;
          inputError(input);
        }
        const async = input.async ? capabilityMetadata.image?.async : undefined;
        const modelRef =
          'modelRef' in candidate
            ? candidate.modelRef
            : snapshot.providerKind === 'custom'
              ? routeIdentity
              : modelReference(modelKey);
        candidates.push({
          // Scene bindings carry only the raw model ID. Drama generation selects a model directly.
          modelName: 'modelRef' in candidate ? modelId : candidate.modelName,
          modelId,
          modelKey,
          vendor,
          profile,
          adaptationVersion,
          modelRef,
          route,
          input,
          ...(async === undefined ? {} : { async }),
          expiresAt:
            admittedAt +
            (input.async
              ? Math.min(
                  86_400_000,
                  (route.paramSpec.async?.maxAgeSeconds ?? async?.maxAgeSeconds ?? 600) * 1000,
                )
              : 10 * 60_000),
        });
      }
      const active = candidates[0];
      if (!active) noSceneCandidate(edit !== undefined);
      const budgetError = diagnoseImageReferenceBudget(
        inpaint ? { ...active.input, mask: mask! } : active.input,
      );
      if (budgetError)
        throw new GenerationError(
          HTTP_STATUS.PAYLOAD_TOO_LARGE,
          'IMAGE_REFERENCE_LIMIT',
          undefined,
          { publicMessage: budgetError },
        );
      if (edit && (inpaint || outpaint)) {
        const original = images[0]!;
        const bytes = await edit.readEditImage(original);
        const change = mask
          ? { mask: mask === original ? bytes : await edit.readEditImage(mask) }
          : { geometry: parameters.geometry! };
        const issue = await diagnoseWorkbenchEdit(bytes, original.contentType, change);
        if (issue !== null) inputError(issue);
      }
      const sceneRouting =
        scene && target.kind === 'scene'
          ? {
              sceneKey: target.sceneKey,
              sceneRevision: scene.bindingRevision,
              candidateIndex: 0,
              ...(mode !== undefined ? { maskMode: mode, mask: mask! } : {}),
              candidates: candidates.map(freezeSceneCandidate),
              ...(edit && edit.editPrompt !== active.input.prompt
                ? { editPrompt: edit.editPrompt }
                : {}),
              ...(intent.aspect_ratio !== undefined
                ? { requestedAspectRatio: intent.aspect_ratio }
                : {}),
            }
          : undefined;
      const command: GenerationRequest = {
        version: 1,
        type: 'image.request',
        messageId: createId(),
        jobId: createId(),
        ownerId: actor.userId,
        profile: active.profile,
        route: active.route,
        input: active.input,
        expiresAt: active.expiresAt,
        ...(history === undefined ? {} : { history }),
        ...(businessGeneration && active.input.operation === 'edit'
          ? { businessOperation: 'generate' }
          : {}),
        ...(workbench ? { source: 'workbench' } : {}),
        ...(sceneRouting === undefined ? {} : { sceneRouting }),
      };
      const commands = [
        command,
        ...(sceneRouting?.candidates
          .slice(1)
          .map((_, index) => activateSceneCandidate(command, sceneRouting, index + 1)) ?? []),
      ];
      // Reserve the frozen instruction on every fallback. JSON escapes need at most six bytes per character.
      const reserve = inpaint
        ? Buffer.byteLength(',"resolvedErasePrompt":""') + MASK_MAX_INSTRUCTION_CHARACTERS * 6
        : 0;
      if (
        commands.some(
          (value) =>
            Buffer.byteLength(JSON.stringify(value), 'utf8') + reserve > IMAGE_MAX_MESSAGE_BYTES,
        )
      )
        inputError();
      const { providerKind, providerConfigId, credentialVersion, credential, endpoint } = snapshot;
      const account = {
        providerConfigId,
        credentialVersion,
        ...(providerKind === undefined ? {} : { providerKind }),
      };
      const admitted = {
        ...account,
        providerRevision: snapshot.providerRevision,
        catalogVersion: snapshot.catalogVersion,
        ...(endpoint === undefined ? {} : { endpoint }),
        ...imageCandidateAdmission(active),
      };
      tool?.signal.throwIfAborted();
      const hash = httpHash ?? hashParameters(parameters);
      const { id } = await store.imageCreate(
        actor.userId,
        requestId,
        hash,
        command,
        admitted,
        { ...account, credential },
        existingRequest,
        persist,
      );
      return store.imageGet(actor.userId, id);
    } catch (error) {
      // Another submit can commit between the first lookup and a failing fresh preflight.
      if (
        (tool || target.kind === 'scene') &&
        !tool?.signal.aborted &&
        (error instanceof ProviderError ||
          (error instanceof GenerationError && error.code !== 'REQUEST_CONFLICT'))
      ) {
        const concurrent = await replay();
        if (concurrent) return concurrent;
      }
      throw error;
    }
  };
}
