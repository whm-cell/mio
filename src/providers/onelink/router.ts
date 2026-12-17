import { IMAGE_INPUT_TYPES, isFormatList } from '../../assets/media-formats.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import {
  GEMINI_IMAGE_MODELS,
  IMAGE_GEOMETRY_EDGES,
  canonicalImageRouteConfig,
  isImageDriver,
  isSafeRouteIdentifier,
  isValidImageRoutePath,
  validateImageRouteConfig,
} from '../../generations/image/contracts.ts';
import type {
  ImageDriver,
  ImageOperation,
  ImageRouteConfig,
  ImageRouteParamSpec,
} from '../../generations/image/contracts.ts';
import {
  WAN_VIDEO_MODELS,
  KLING_AVATAR_MODEL,
} from '../../generations/video/driver-capabilities.ts';
import type { VideoDriver, VideoMode } from '../../generations/video/contracts.ts';
import { AUDIO_ROUTES, routeAudioCapabilities } from './audio.ts';
import { VOICE_DRIVER, VOICE_OPERATION, VOICE_PATH, validVoiceRoute } from './voices.ts';
import {
  parseLiveVideoRoute,
  validateLiveVideoRoute,
  validateVideoRouteConfig,
} from './video-route.ts';
import {
  CHAT_PROFILES,
  DEFAULT_CHAT_IMAGE_BUDGET,
  ProviderError,
  categories,
  isChatReasoningEffort,
} from '../contracts.ts';
import type {
  AdaptationCapabilityMetadata,
  AdaptationSourceKind,
  AudioDriver,
  Category,
  ChatProfile,
  ChatReasoningCapability,
  ImageCapabilityMetadata,
  ImageParameterView,
  ChatImageBudget,
  PlatformRouteRecord,
  ProviderOperation,
  RouteRevisionActor,
  VerificationRecord,
  VideoCapabilityMetadata,
  VideoRouteConfig,
} from '../contracts.ts';

const MEMBERSHIP_SOURCES = new Set(['onelink-v1-models', 'legacy-complete-discovery']);
const DEFAULT_CHAT_MAX_OUTPUT_TOKENS = 1024;
const CHAT_PATH_PATTERN = /^\/[A-Za-z0-9._/-]+$/;
const INVALID_IMAGE_ROUTE = 'Invalid image generation route configuration.';

function isChatProfile(value: unknown): value is ChatProfile {
  return typeof value === 'string' && CHAT_PROFILES.some((item) => item === value);
}

function isValidChatSubmitPath(path: unknown, driver: ChatProfile): path is string {
  if (typeof path !== 'string' || path.length < 2 || path.length > 256) return false;
  if (!CHAT_PATH_PATTERN.test(path) || path.includes('..') || path.includes('//')) return false;
  if (driver === 'anthropic-messages') return path === '/v1/messages';
  return path.startsWith('/v1/') && path.endsWith('/chat/completions');
}

export function deriveImageCapabilityMetadata(
  paramSpec: ImageRouteParamSpec,
): ImageCapabilityMetadata {
  const modes: ImageOperation[] = [...paramSpec.supportedOperations];
  const hasRefs =
    paramSpec.maxReferenceImages >= 1 &&
    (paramSpec.allowGenerateReferences || modes.includes('edit') || modes.includes('outpaint'));
  return {
    modes,
    ...(paramSpec.allowMaskPng && modes.includes('edit')
      ? { mask: { format: 'png' as const } }
      : {}),
    ...(hasRefs ? { references: { maxImages: paramSpec.maxReferenceImages } } : {}),
    ...(paramSpec.allowOutpaintGeometry && modes.includes('outpaint')
      ? { geometry: { unit: 'pixels' as const, edges: [...IMAGE_GEOMETRY_EDGES] } }
      : {}),
    ...(paramSpec.async
      ? {
          async: {
            operations: [...paramSpec.async.operations],
            maxQueries: paramSpec.async.maxQueries,
            maxAgeSeconds: paramSpec.async.maxAgeSeconds,
          },
        }
      : {}),
  };
}

export function deriveImageParameterView(route: ImageRouteConfig): ImageParameterView {
  const { paramSpec, requestDefaults } = route;
  const { allowedSizes } = paramSpec;
  return {
    allowedAspectRatios: [...paramSpec.allowedAspectRatios],
    allowedSizes: allowedSizes ? [...allowedSizes] : null,
    defaultSize: requestDefaults.defaultSize ?? null,
    maxN: paramSpec.allowExplicitN === false ? 1 : paramSpec.maxN,
    maxReferenceImages: paramSpec.maxReferenceImages,
    ...(paramSpec.allowedInputImageTypes && {
      allowedInputImageTypes: [...paramSpec.allowedInputImageTypes],
    }),
  };
}

export interface ValidatedModelRoute {
  readonly providerType: 'onelink';
  readonly rawModelId: string;
  readonly operation: ProviderOperation;
  readonly vendor: string;
  readonly driver: ChatProfile | ImageDriver | VideoDriver | AudioDriver;
  readonly classification: Category;
  readonly submitPath: string;
  readonly editPath: string | null;
  readonly queryPathTemplate: string | null;
  readonly paramSpec: Record<string, unknown>;
  readonly requestDefaults: Record<string, unknown>;
  readonly outputSpec: Record<string, unknown>;
  readonly capabilityMetadata: AdaptationCapabilityMetadata;
  readonly sourceKind: AdaptationSourceKind;
  readonly source: string;
  readonly sourceVersion: string;
  readonly enabled: boolean;
}

const ROUTE_INPUT_FIELDS = new Set([
  'providerType',
  'rawModelId',
  'operation',
  'vendor',
  'driver',
  'classification',
  'submitPath',
  'editPath',
  'queryPathTemplate',
  'paramSpec',
  'requestDefaults',
  'outputSpec',
  'capabilityMetadata',
  'sourceKind',
  'source',
  'sourceVersion',
  'enabled',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateVideoCapabilityMetadata(
  value: unknown,
  modes: readonly VideoMode[],
): VideoCapabilityMetadata {
  if (value === undefined) return { modes: [...modes], cancellation: { supported: false } };
  if (
    !isPlainObject(value) ||
    Object.keys(value).some((key) => key !== 'video') ||
    !isPlainObject(value.video) ||
    Object.keys(value.video).some((key) => key !== 'modes' && key !== 'cancellation')
  )
    invalidRoute('Video capabilityMetadata must contain only video with modes and cancellation.');
  if (
    !Array.isArray(value.video.modes) ||
    value.video.modes.length !== modes.length ||
    value.video.modes.some((mode, index) => mode !== modes[index])
  )
    invalidRoute('capabilityMetadata.video.modes must match supportedModes in the same order.');
  if (
    !isPlainObject(value.video.cancellation) ||
    Object.keys(value.video.cancellation).some((key) => key !== 'supported') ||
    value.video.cancellation.supported !== false
  )
    invalidRoute('capabilityMetadata.video.cancellation must contain only supported set to false.');
  return { modes: [...modes], cancellation: { supported: false } };
}

function invalidRoute(reason: string): never {
  throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'ROUTE_INVALID', 'ROUTE_INVALID', {
    publicMessage: reason,
  });
}

function validateChatReasoning(value: unknown): ChatReasoningCapability | undefined {
  if (value === undefined) return;
  if (
    !isPlainObject(value) ||
    Object.keys(value).some((key) => key !== 'supported' && key !== 'efforts')
  )
    invalidRoute('Chat reasoning must be an object with only supported and optional efforts.');
  const { supported, efforts } = value;
  if (supported === false && efforts === undefined) return { supported: false };
  if (supported !== true)
    invalidRoute('Chat reasoning.supported must be boolean. Omit efforts when disabled.');
  if (efforts === undefined) return { supported };
  if (
    !Array.isArray(efforts) ||
    efforts.length === 0 ||
    efforts.length > 3 ||
    !efforts.every(isChatReasoningEffort) ||
    new Set(efforts).size !== efforts.length
  )
    invalidRoute(
      'Chat reasoning.efforts must list one or more distinct values from low, medium and high.',
    );
  return { supported, efforts: [...efforts] };
}

function validateChatMetadata(value: unknown): AdaptationCapabilityMetadata {
  if (value === undefined) return {};
  if (!isPlainObject(value)) invalidRoute('Chat capabilityMetadata must be an object.');
  for (const key of Object.keys(value)) {
    if (
      ![
        'contextWindow',
        'maxOutputTokens',
        'cacheRetention',
        'reasoning',
        'streamIdleTimeoutMs',
        'inputModalities',
        'allowedInputImageTypes',
        'maxRequestImages',
        'maxRequestImageBytes',
        'requestImagePixelBudget',
        'requestImageMaxBytes',
      ].includes(key)
    )
      invalidRoute('Chat capabilityMetadata contains an unsupported field.');
  }
  const { contextWindow, maxOutputTokens } = value;
  if (
    'contextWindow' in value &&
    (typeof contextWindow !== 'number' || !Number.isSafeInteger(contextWindow) || contextWindow < 1)
  )
    invalidRoute('Chat contextWindow must be a positive safe integer.');
  if (
    'maxOutputTokens' in value &&
    (typeof maxOutputTokens !== 'number' ||
      !Number.isSafeInteger(maxOutputTokens) ||
      maxOutputTokens < 1)
  )
    invalidRoute('Chat maxOutputTokens must be a positive safe integer.');
  if (
    typeof contextWindow === 'number' &&
    typeof maxOutputTokens === 'number' &&
    maxOutputTokens > contextWindow
  )
    invalidRoute('Chat maxOutputTokens cannot exceed contextWindow.');
  const { cacheRetention } = value;
  if (
    cacheRetention !== undefined &&
    cacheRetention !== 'none' &&
    cacheRetention !== 'short' &&
    cacheRetention !== 'long'
  )
    invalidRoute('Chat cacheRetention must be none, short or long.');
  const reasoning = validateChatReasoning(value.reasoning);
  const { streamIdleTimeoutMs } = value;
  if (
    streamIdleTimeoutMs !== undefined &&
    (reasoning?.supported !== true ||
      typeof streamIdleTimeoutMs !== 'number' ||
      !Number.isSafeInteger(streamIdleTimeoutMs) ||
      streamIdleTimeoutMs < 1 ||
      streamIdleTimeoutMs > 120_000)
  )
    invalidRoute(
      'Chat streamIdleTimeoutMs requires reasoning support and must be an integer from 1 to 120000.',
    );
  if (
    value.inputModalities !== undefined &&
    (!Array.isArray(value.inputModalities) ||
      !value.inputModalities.includes('text') ||
      value.inputModalities.some((item: unknown) => item !== 'text' && item !== 'image') ||
      new Set(value.inputModalities).size !== value.inputModalities.length)
  )
    invalidRoute(
      'Chat inputModalities must include text and may also include image, without duplicates.',
    );
  const imageTypes = value.allowedInputImageTypes;
  if (Array.isArray(value.inputModalities) && value.inputModalities.includes('image')) {
    if (!isFormatList(imageTypes, IMAGE_INPUT_TYPES, true))
      invalidRoute(
        'Chat allowedInputImageTypes must list distinct supported image MIME types for image input.',
      );
  } else if ('allowedInputImageTypes' in value)
    invalidRoute('Chat allowedInputImageTypes requires image in inputModalities.');
  for (const [key, maximum] of [
    ['maxRequestImages', 16],
    ['maxRequestImageBytes', 20 * 1024 * 1024],
    ['requestImagePixelBudget', 16_777_216],
    ['requestImageMaxBytes', 10 * 1024 * 1024],
  ] as const) {
    if (
      value[key] !== undefined &&
      (!Array.isArray(value.inputModalities) ||
        !value.inputModalities.includes('image') ||
        !Number.isSafeInteger(value[key]) ||
        Number(value[key]) < 1 ||
        Number(value[key]) > maximum)
    )
      invalidRoute(`Chat ${key} requires image input and must be an integer from 1 to ${maximum}.`);
  }
  return {
    ...(typeof contextWindow === 'number' ? { contextWindow } : {}),
    ...(typeof maxOutputTokens === 'number' ? { maxOutputTokens } : {}),
    ...(cacheRetention !== undefined ? { cacheRetention } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
    ...(Array.isArray(imageTypes) ? { allowedInputImageTypes: [...imageTypes] } : {}),
    ...(Array.isArray(value.inputModalities)
      ? { inputModalities: value.inputModalities.includes('image') ? ['text', 'image'] : ['text'] }
      : {}),
    ...(typeof value.maxRequestImages === 'number'
      ? { maxRequestImages: value.maxRequestImages }
      : {}),
    ...(typeof value.maxRequestImageBytes === 'number'
      ? { maxRequestImageBytes: value.maxRequestImageBytes }
      : {}),
    ...(typeof value.requestImagePixelBudget === 'number'
      ? { requestImagePixelBudget: value.requestImagePixelBudget }
      : {}),
    ...(typeof value.requestImageMaxBytes === 'number'
      ? { requestImageMaxBytes: value.requestImageMaxBytes }
      : {}),
  };
}

export function validateModelRouteEntry(
  value: unknown,
  context: 'model' | 'template' = 'model',
): ValidatedModelRoute {
  if (!isPlainObject(value)) invalidRoute('Each route must be an object.');
  for (const key of Object.keys(value)) {
    if (!ROUTE_INPUT_FIELDS.has(key)) invalidRoute('The route contains an unsupported field.');
  }
  const providerType = value.providerType ?? 'onelink';
  if (providerType !== 'onelink') invalidRoute('Route providerType must be onelink.');
  const rawModelId = value.rawModelId;
  if (
    typeof rawModelId !== 'string' ||
    !rawModelId ||
    Buffer.byteLength(rawModelId, 'utf8') > 256 ||
    /[\x00-\x1f\x7f]/.test(rawModelId)
  )
    invalidRoute('Route rawModelId must contain 1 to 256 UTF-8 bytes without control characters.');
  if (!categories.includes(value.classification as Category))
    invalidRoute('Route classification must be chat, image, video, voice or music.');
  if (!['protocol-reference', 'runtime-observation'].includes(String(value.sourceKind)))
    invalidRoute('Route sourceKind must be protocol-reference or runtime-observation.');
  const source = typeof value.source === 'string' ? value.source.trim() : '';
  const sourceVersion = typeof value.sourceVersion === 'string' ? value.sourceVersion.trim() : '';
  if (!source || source.length > 500)
    invalidRoute('Route source must contain 1 to 500 characters.');
  if (MEMBERSHIP_SOURCES.has(source))
    invalidRoute('Route source cannot be a model discovery list.');
  if (!sourceVersion || sourceVersion.length > 200)
    invalidRoute('Route sourceVersion must contain 1 to 200 characters.');
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean')
    invalidRoute('Route enabled must be a boolean.');
  const enabled = value.enabled ?? true;
  if (context === 'model') {
    if (GEMINI_IMAGE_MODELS.includes(rawModelId) && value.operation !== 'image.generate')
      invalidRoute('该 Gemini 生图型号须配置图片生成协议。');
    if (
      (WAN_VIDEO_MODELS.includes(rawModelId) || rawModelId === KLING_AVATAR_MODEL) &&
      value.operation !== 'video.generate'
    )
      invalidRoute('该型号须配置对应的视频生成协议。');
  }

  if (value.operation === 'video.generate') {
    if (value.classification !== 'video')
      invalidRoute('Video routes require classification video.');
    const canonical = parseLiveVideoRoute(
      {
        driver: value.driver,
        vendor: value.vendor,
        submitPath: value.submitPath,
        editPath: value.editPath,
        queryPathTemplate: value.queryPathTemplate,
        paramSpec: value.paramSpec,
        requestDefaults: value.requestDefaults,
        outputSpec: value.outputSpec,
      },
      context === 'model' ? rawModelId : undefined,
    );
    if (typeof canonical === 'string') invalidRoute(canonical);
    const video = validateVideoCapabilityMetadata(
      value.capabilityMetadata,
      canonical.paramSpec.supportedModes,
    );
    return {
      providerType: 'onelink',
      rawModelId,
      operation: 'video.generate',
      vendor: canonical.vendor,
      driver: canonical.driver,
      classification: 'video',
      submitPath: canonical.submitPath,
      editPath: null,
      queryPathTemplate: canonical.queryPathTemplate,
      paramSpec: canonical.paramSpec as unknown as Record<string, unknown>,
      requestDefaults: canonical.requestDefaults as Record<string, unknown>,
      outputSpec: canonical.outputSpec as Record<string, unknown>,
      capabilityMetadata: { video },
      sourceKind: value.sourceKind as AdaptationSourceKind,
      source,
      sourceVersion,
      enabled,
    };
  }

  if (!isSafeRouteIdentifier(value.vendor))
    invalidRoute('Route vendor must contain 1 to 64 lowercase letters, digits or hyphens.');
  if (value.operation === 'chat') {
    if (value.classification !== 'chat') invalidRoute('Chat routes require classification chat.');
    if (!isChatProfile(value.driver))
      invalidRoute('Chat driver must be openai-chat or anthropic-messages.');
    if (!isValidChatSubmitPath(value.submitPath, value.driver))
      invalidRoute(
        value.driver === 'anthropic-messages'
          ? 'Anthropic chat submitPath must be /v1/messages.'
          : 'OpenAI chat submitPath must start with /v1/ and end with /chat/completions.',
      );
    if (value.editPath !== undefined && value.editPath !== null)
      invalidRoute('Chat routes do not support editPath.');
    if (value.queryPathTemplate !== undefined && value.queryPathTemplate !== null)
      invalidRoute('Chat routes do not support queryPathTemplate.');
    if (
      value.paramSpec !== undefined &&
      (!isPlainObject(value.paramSpec) || Object.keys(value.paramSpec).length > 0)
    )
      invalidRoute('Chat paramSpec must be an empty object.');
    if (
      value.requestDefaults !== undefined &&
      (!isPlainObject(value.requestDefaults) || Object.keys(value.requestDefaults).length > 0)
    )
      invalidRoute('Chat requestDefaults must be an empty object.');
    if (
      value.outputSpec !== undefined &&
      (!isPlainObject(value.outputSpec) || Object.keys(value.outputSpec).length > 0)
    )
      invalidRoute('Chat outputSpec must be an empty object.');
    return {
      providerType: 'onelink',
      rawModelId,
      operation: 'chat',
      vendor: value.vendor,
      driver: value.driver,
      classification: 'chat',
      submitPath: value.submitPath,
      editPath: null,
      queryPathTemplate: null,
      paramSpec: {},
      requestDefaults: {},
      outputSpec: {},
      capabilityMetadata: validateChatMetadata(value.capabilityMetadata),
      sourceKind: value.sourceKind as AdaptationSourceKind,
      source,
      sourceVersion,
      enabled,
    };
  }

  if (
    value.operation === 'audio.tts' ||
    value.operation === 'audio.clone' ||
    value.operation === VOICE_OPERATION
  ) {
    const listing = value.operation === VOICE_OPERATION;
    const capabilities = listing ? undefined : routeAudioCapabilities(value);
    if (listing ? !validVoiceRoute(value) : !capabilities)
      invalidRoute(
        listing
          ? 'Invalid voice listing route configuration.'
          : 'Invalid audio route configuration.',
      );
    const route = listing
      ? { driver: VOICE_DRIVER, path: VOICE_PATH }
      : AUDIO_ROUTES[value.operation === 'audio.tts' ? 'tts' : 'clone'];
    return {
      providerType,
      rawModelId,
      operation: value.operation,
      vendor: 'minimax',
      driver: route.driver,
      classification: 'voice',
      submitPath: route.path,
      editPath: null,
      queryPathTemplate: null,
      paramSpec: { ...capabilities },
      requestDefaults: {},
      outputSpec: {},
      capabilityMetadata: {},
      sourceKind: value.sourceKind as AdaptationSourceKind,
      source,
      sourceVersion,
      enabled,
    };
  }

  if (value.operation !== 'image.generate') invalidRoute('Unsupported route operation.');
  if (
    value.classification !== 'image' ||
    !isImageDriver(value.driver) ||
    !isPlainObject(value.paramSpec)
  )
    invalidRoute(INVALID_IMAGE_ROUTE);
  const editPath = value.editPath ?? null;
  const queryPathTemplate = value.queryPathTemplate ?? null;
  const requestDefaults = value.requestDefaults ?? {};
  const outputSpec = value.outputSpec ?? { fixedOutputFormat: null };
  const candidateRoute = {
    driver: value.driver,
    vendor: value.vendor,
    submitPath: value.submitPath,
    editPath,
    queryPathTemplate,
    requiresAsync: value.paramSpec.requiresAsync,
    paramSpec: value.paramSpec,
    requestDefaults,
    outputSpec,
  };
  if (
    !validateImageRouteConfig(
      candidateRoute,
      'onelink',
      context === 'model' ? rawModelId : undefined,
    )
  )
    invalidRoute(INVALID_IMAGE_ROUTE);
  if (candidateRoute.driver === 'openai-images' && candidateRoute.paramSpec.allowGenerateReferences)
    invalidRoute(INVALID_IMAGE_ROUTE);
  if (
    candidateRoute.paramSpec.async !== null &&
    !isValidImageRoutePath(queryPathTemplate, value.driver, true)
  )
    invalidRoute(INVALID_IMAGE_ROUTE);
  if (value.capabilityMetadata !== undefined && !isPlainObject(value.capabilityMetadata))
    invalidRoute(INVALID_IMAGE_ROUTE);
  if (
    value.capabilityMetadata !== undefined &&
    Object.keys(value.capabilityMetadata).some((key) => key !== 'image')
  )
    invalidRoute(INVALID_IMAGE_ROUTE);
  const canonical = canonicalImageRouteConfig(candidateRoute);
  const derivedImage = deriveImageCapabilityMetadata(canonical.paramSpec);
  return {
    providerType: 'onelink',
    rawModelId,
    operation: 'image.generate',
    vendor: canonical.vendor,
    driver: canonical.driver,
    classification: 'image',
    submitPath: canonical.submitPath,
    editPath: canonical.editPath ?? null,
    queryPathTemplate: canonical.queryPathTemplate ?? null,
    paramSpec: canonical.paramSpec as unknown as Record<string, unknown>,
    requestDefaults: canonical.requestDefaults as unknown as Record<string, unknown>,
    outputSpec: canonical.outputSpec as unknown as Record<string, unknown>,
    capabilityMetadata: { image: derivedImage },
    sourceKind: value.sourceKind as AdaptationSourceKind,
    source,
    sourceVersion,
    enabled,
  };
}

export function validateRouteImportPayload(input: unknown): ValidatedModelRoute[] {
  const rawList = Array.isArray(input)
    ? input
    : isPlainObject(input) && Array.isArray(input.routes) && Object.keys(input).length === 1
      ? input.routes
      : isPlainObject(input)
        ? [input]
        : null;
  if (!rawList || rawList.length < 1 || rawList.length > 500)
    invalidRoute('Provide 1 to 500 routes per import.');
  const seen = new Set<string>();
  return rawList.map((item, index) => {
    let validated;
    try {
      validated = validateModelRouteEntry(item);
    } catch (error) {
      if (rawList.length > 1 && error instanceof ProviderError && error.publicMessage)
        invalidRoute(`第 ${index + 1} 条路由校验失败。${error.publicMessage}`);
      throw error;
    }
    const key = `${validated.providerType}\0${validated.rawModelId}\0${validated.operation}`;
    if (seen.has(key)) invalidRoute(`第 ${index + 1} 条路由与前面的供应商、型号和操作组合重复。`);
    seen.add(key);
    return validated;
  });
}

/** A CLI payload adapter for callers of the configured store. */
export function bindRouteImport<T>(
  persist: (entries: readonly ValidatedModelRoute[], actor?: RouteRevisionActor) => Promise<T>,
) {
  return async (input: unknown, actor?: RouteRevisionActor) =>
    persist(validateRouteImportPayload(input), actor);
}

function canonicalSort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalSort(item));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, canonicalSort(v)]),
  );
}

export function canonicalRouteComparable(entry: ValidatedModelRoute | PlatformRouteRecord): string {
  const normalized =
    'rawModelId' in entry
      ? {
          providerType: entry.providerType,
          rawModelId: entry.rawModelId,
          operation: entry.operation,
          vendor: entry.vendor,
          driver: entry.driver,
          classification: entry.classification,
          submitPath: entry.submitPath,
          editPath: entry.editPath,
          queryPathTemplate: entry.queryPathTemplate,
          paramSpec: entry.paramSpec,
          requestDefaults: entry.requestDefaults,
          outputSpec: entry.outputSpec,
          capabilityMetadata: entry.capabilityMetadata,
          sourceKind: entry.sourceKind,
          source: entry.source,
          sourceVersion: entry.sourceVersion,
          enabled: entry.enabled,
        }
      : {
          providerType: entry.provider_type,
          rawModelId: entry.raw_model_id,
          operation: entry.operation,
          vendor: entry.vendor,
          driver: entry.driver,
          classification: entry.classification,
          submitPath: entry.submit_path,
          editPath: entry.edit_path,
          queryPathTemplate: entry.query_path_template,
          paramSpec: entry.param_spec,
          requestDefaults: entry.request_defaults,
          outputSpec: entry.output_spec,
          capabilityMetadata: entry.capability_metadata,
          sourceKind: entry.source_kind,
          source: entry.source,
          sourceVersion: entry.source_version,
          enabled: entry.enabled,
        };
  return JSON.stringify(canonicalSort(normalized));
}

export function serializeRouteInputSnapshot(
  entry: ValidatedModelRoute | PlatformRouteRecord,
): Record<string, unknown> {
  const isValidated = 'rawModelId' in entry;
  const operation = entry.operation;
  const base: Record<string, unknown> = {
    providerType: isValidated ? entry.providerType : entry.provider_type,
    rawModelId: isValidated ? entry.rawModelId : entry.raw_model_id,
    operation,
    vendor: entry.vendor,
    driver: entry.driver,
    classification: entry.classification,
    submitPath: isValidated ? entry.submitPath : entry.submit_path,
    sourceKind: isValidated ? entry.sourceKind : entry.source_kind,
    source: entry.source,
    sourceVersion: isValidated ? entry.sourceVersion : entry.source_version,
    enabled: entry.enabled,
  };
  if (operation === 'chat') {
    const capabilityMetadata = isValidated ? entry.capabilityMetadata : entry.capability_metadata;
    if (Object.keys(capabilityMetadata).length > 0) base.capabilityMetadata = capabilityMetadata;
    return canonicalSort(base) as Record<string, unknown>;
  }
  const editPath = isValidated ? entry.editPath : entry.edit_path;
  const queryPathTemplate = isValidated ? entry.queryPathTemplate : entry.query_path_template;
  if (editPath !== null) base.editPath = editPath;
  if (queryPathTemplate !== null) base.queryPathTemplate = queryPathTemplate;
  base.paramSpec = isValidated ? entry.paramSpec : entry.param_spec;
  base.requestDefaults = isValidated ? entry.requestDefaults : entry.request_defaults;
  base.outputSpec = isValidated ? entry.outputSpec : entry.output_spec;
  return canonicalSort(base) as Record<string, unknown>;
}

export interface ResolvedChatRoute {
  readonly operation: 'chat';
  readonly vendor: string;
  readonly profile: ChatProfile;
  readonly classification: Category;
  readonly submitPath: string;
  readonly maxOutputTokens: number;
  readonly contextWindow?: number;
  readonly inputModalities: readonly ('text' | 'image')[];
  readonly imageBudget: ChatImageBudget;
  readonly declarationVersion: number;
  readonly sourceKind: AdaptationSourceKind;
  readonly source: string;
  readonly sourceVersion: string;
  readonly capabilityMetadata: AdaptationCapabilityMetadata;
}

export interface ResolvedImageRoute {
  readonly operation: 'image.generate';
  readonly vendor: string;
  readonly profile: ImageDriver;
  readonly classification: Category;
  readonly route: ImageRouteConfig;
  readonly asyncReady: boolean;
  readonly declarationVersion: number;
  readonly sourceKind: AdaptationSourceKind;
  readonly source: string;
  readonly sourceVersion: string;
  readonly capabilityMetadata: AdaptationCapabilityMetadata;
}

export interface ResolvedVideoRoute {
  readonly operation: 'video.generate';
  readonly vendor: string;
  readonly profile: VideoDriver;
  readonly classification: Category;
  readonly route: VideoRouteConfig;
  readonly enabled: boolean;
  readonly declarationVersion: number;
  readonly sourceKind: AdaptationSourceKind;
  readonly source: string;
  readonly sourceVersion: string;
  readonly capabilityMetadata: AdaptationCapabilityMetadata;
}

export function resolveChatRoute(row: PlatformRouteRecord): ResolvedChatRoute | undefined {
  if (
    !row.enabled ||
    row.operation !== 'chat' ||
    !isSafeRouteIdentifier(row.vendor) ||
    !isChatProfile(row.driver) ||
    !isValidChatSubmitPath(row.submit_path, row.driver)
  )
    return undefined;
  let metadata: AdaptationCapabilityMetadata;
  try {
    metadata = validateChatMetadata(row.capability_metadata ?? {});
  } catch {
    return undefined;
  }
  const { maxOutputTokens = DEFAULT_CHAT_MAX_OUTPUT_TOKENS, contextWindow } = metadata;
  return {
    operation: 'chat',
    vendor: row.vendor,
    profile: row.driver,
    classification: row.classification,
    submitPath: row.submit_path,
    maxOutputTokens,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    inputModalities: metadata.inputModalities ?? ['text'],
    imageBudget: {
      maxRequestImages: metadata.maxRequestImages ?? DEFAULT_CHAT_IMAGE_BUDGET.maxRequestImages,
      maxRequestImageBytes:
        metadata.maxRequestImageBytes ?? DEFAULT_CHAT_IMAGE_BUDGET.maxRequestImageBytes,
      requestImagePixelBudget:
        metadata.requestImagePixelBudget ?? DEFAULT_CHAT_IMAGE_BUDGET.requestImagePixelBudget,
      requestImageMaxBytes:
        metadata.requestImageMaxBytes ?? DEFAULT_CHAT_IMAGE_BUDGET.requestImageMaxBytes,
    },
    declarationVersion: row.declaration_version,
    sourceKind: row.source_kind,
    source: row.source,
    sourceVersion: row.source_version,
    capabilityMetadata: metadata,
  };
}

export function resolveImageRoute(row: PlatformRouteRecord): ResolvedImageRoute | undefined {
  if (!row.enabled || row.operation !== 'image.generate' || !isImageDriver(row.driver))
    return undefined;
  const candidate = {
    driver: row.driver,
    vendor: row.vendor,
    submitPath: row.submit_path,
    editPath: row.edit_path,
    queryPathTemplate: row.query_path_template,
    requiresAsync: row.param_spec?.requiresAsync,
    paramSpec: row.param_spec,
    requestDefaults: row.request_defaults ?? {},
    outputSpec: row.output_spec ?? { fixedOutputFormat: null },
  };
  if (!validateImageRouteConfig(candidate, 'onelink', row.raw_model_id)) return undefined;
  if (
    candidate.paramSpec.async !== null &&
    !isValidImageRoutePath(candidate.queryPathTemplate, row.driver, true)
  )
    return undefined;
  const legacyGenerateReferences =
    candidate.driver === 'openai-images' && candidate.paramSpec.allowGenerateReferences;
  const route = canonicalImageRouteConfig(
    legacyGenerateReferences
      ? { ...candidate, paramSpec: { ...candidate.paramSpec, allowGenerateReferences: false } }
      : candidate,
  );
  const storedImageCapability = legacyGenerateReferences
    ? undefined
    : row.capability_metadata?.image;
  const imageCapability = storedImageCapability ?? deriveImageCapabilityMetadata(route.paramSpec);
  const asyncReady =
    !route.requiresAsync || Boolean(imageCapability.async?.operations.includes('generate'));
  return {
    operation: 'image.generate',
    vendor: route.vendor,
    profile: row.driver,
    classification: row.classification,
    route,
    asyncReady,
    declarationVersion: row.declaration_version,
    sourceKind: row.source_kind,
    source: row.source,
    sourceVersion: row.source_version,
    capabilityMetadata: { ...row.capability_metadata, image: imageCapability },
  };
}

/** Resolves only the fixed, canonical declaration. Runtime support is decided separately. */
export function resolveVideoRoute(row: PlatformRouteRecord): ResolvedVideoRoute | undefined {
  if (row.operation !== 'video.generate' || row.classification !== 'video') return undefined;
  const route = validateVideoRouteConfig({
    driver: row.driver,
    vendor: row.vendor,
    submitPath: row.submit_path,
    editPath: row.edit_path,
    queryPathTemplate: row.query_path_template,
    paramSpec: row.param_spec,
    requestDefaults: row.request_defaults,
    outputSpec: row.output_spec,
  });
  if (!route || !validateLiveVideoRoute(route, row.raw_model_id)) return undefined;
  let video: VideoCapabilityMetadata;
  try {
    video = validateVideoCapabilityMetadata(
      row.capability_metadata?.video === undefined
        ? undefined
        : { video: row.capability_metadata.video },
      route.paramSpec.supportedModes,
    );
  } catch {
    return undefined;
  }
  return {
    operation: 'video.generate',
    vendor: route.vendor,
    profile: route.driver,
    classification: 'video',
    route,
    enabled: row.enabled,
    declarationVersion: row.declaration_version,
    sourceKind: row.source_kind,
    source: row.source,
    sourceVersion: row.source_version,
    capabilityMetadata: { video },
  };
}

export function resolveVerificationView(options: {
  verification: VerificationRecord | undefined;
  operation: ProviderOperation;
  declarationVersion: number;
  profile: string;
  credentialVersion: number | null;
  catalogVersion: number | null;
}) {
  const row = options.verification;
  if (!row) {
    return {
      status: 'unverified' as const,
      at: null,
      evidence: null,
      testedTuple: null,
    };
  }
  const tuple = row.tested_tuple;
  const matches =
    row.verification_status === 'verified' &&
    row.declaration_version === options.declarationVersion &&
    row.driver === options.profile &&
    isPlainObject(tuple) &&
    tuple.credentialVersion === options.credentialVersion &&
    (!options.operation.startsWith('audio.') ||
      (options.catalogVersion !== null && tuple.catalogVersion === options.catalogVersion)) &&
    tuple.adaptationVersion === options.declarationVersion &&
    tuple.operation === options.operation &&
    tuple.profile === options.profile;
  return {
    status: (matches ? 'verified' : 'unverified') as 'unverified' | 'verified',
    at: row.verified_at,
    evidence: row.verification_evidence,
    testedTuple: row.tested_tuple,
  };
}
