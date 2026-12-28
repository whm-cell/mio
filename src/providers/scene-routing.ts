import { isKlingExpandRoute, SMART_UPSCALE_SIZES } from '../generations/image/contracts.ts';
import type { ImageRouteConfig } from '../generations/image/contracts.ts';
import { planVideoSceneRoute, upscaleTarget } from '../generations/video/upscale.ts';
import { hasDefaultRouteAsyncTransport } from '../integrations/onelink/router.ts';
import type {
  AdaptationCapabilityMetadata,
  ModelPreference,
  PlatformRouteRecord,
  ProviderOperation,
  RoutedPlatformDefaultUsage,
  SceneUnavailableReason,
} from './contracts.ts';
import { resolveAudioRoute } from './onelink/audio.ts';
import { resolveChatRoute, resolveImageRoute, resolveVideoRoute } from './onelink/router.ts';
import type {
  ResolvedChatRoute,
  ResolvedImageRoute,
  ResolvedVideoRoute,
} from './onelink/router.ts';
import { videoRouteRuntimeAvailable } from './onelink/video-route.ts';
import { resolveVoiceRoute } from './onelink/voices.ts';

export const MAX_SCENE_FALLBACK_MODELS = 5;

// These drivers encode the PNG mask as a multipart field.
const NATIVE_PNG_MASK_IMAGE_DRIVERS: ReadonlySet<string> = new Set(['openai-images']);

export type DynamicSceneDomain = 'image' | 'chat' | 'video' | 'voice';
export type DynamicSceneConsumerStatus = 'active' | 'pending_consumer';

export interface DynamicSceneDefinition {
  readonly sceneKey: string;
  readonly label: string;
  readonly domain: DynamicSceneDomain;
  readonly requiredOperation: ProviderOperation;
  readonly consumerStatus: DynamicSceneConsumerStatus;
  readonly description: string;
}

/** Closed registry of vertical business scenes managed by the dynamic model console. */
export const DYNAMIC_SCENE_REGISTRY: readonly DynamicSceneDefinition[] = [
  {
    sceneKey: 'image.smart_upscale',
    label: '智能超清',
    domain: 'image',
    requiredOperation: 'image.generate',
    consumerStatus: 'active',
    description: '图片智能超清专用模型与降级链',
  },
  {
    sceneKey: 'image.inpaint',
    label: '局部涂抹重绘',
    domain: 'image',
    requiredOperation: 'image.generate',
    consumerStatus: 'active',
    description: '带 PNG 遮罩的局部重绘专用模型与降级链',
  },
  {
    sceneKey: 'image.outpaint',
    label: '智能扩图',
    domain: 'image',
    requiredOperation: 'image.generate',
    consumerStatus: 'active',
    description: '图片智能扩图专用模型与降级链',
  },
  {
    sceneKey: 'video.smart_upscale_1080p',
    label: '视频智能超清 1080P',
    domain: 'video',
    requiredOperation: 'video.generate',
    consumerStatus: 'active',
    description: '视频 1080P 超清模型与降级链',
  },
  {
    sceneKey: 'video.smart_upscale_4k',
    label: '视频智能超清 4K',
    domain: 'video',
    requiredOperation: 'video.generate',
    consumerStatus: 'active',
    description: '视频 4K 超清模型与降级链',
  },
  {
    sceneKey: 'video.subtitle_remove',
    label: '视频去字幕',
    domain: 'video',
    requiredOperation: 'video.generate',
    consumerStatus: 'active',
    description: '保留原声的视频去字幕模型与降级链',
  },
  {
    sceneKey: 'chat.vision_understand',
    label: '视觉理解',
    domain: 'chat',
    requiredOperation: 'chat',
    consumerStatus: 'active',
    description: '消除笔等图片编辑功能的视觉定位与理解模型及降级链',
  },
] as const;

const DYNAMIC_SCENE_BY_KEY = new Map<string, DynamicSceneDefinition>(
  DYNAMIC_SCENE_REGISTRY.map((scene) => [scene.sceneKey, scene]),
);

export function findDynamicSceneDefinition(sceneKey: string): DynamicSceneDefinition | undefined {
  return DYNAMIC_SCENE_BY_KEY.get(sceneKey);
}

type PlatformRoute = ResolvedChatRoute | ResolvedImageRoute | ResolvedVideoRoute;

export function videoReady(route: ResolvedVideoRoute, videoRuntime: boolean) {
  return videoRuntime && videoRouteRuntimeAvailable(route.route);
}

export function platformRouteError(
  route: PlatformRoute | undefined,
  preference: ModelPreference | undefined,
  videoRuntime: boolean,
): string | null {
  if (!route) return 'ADAPTER_PENDING';
  if (route.operation === 'video.generate' && !route.enabled) return 'MODEL_ROUTE_DISABLED';
  if (preference?.enabled === false) return 'MODEL_DISABLED';
  if (
    route.operation === 'image.generate' &&
    !route.route.paramSpec.supportedOperations.includes('generate')
  )
    return 'MODEL_USAGE_UNSUPPORTED';
  if (
    (route.operation === 'image.generate' && !route.asyncReady) ||
    (route.operation === 'video.generate' && !videoReady(route, videoRuntime))
  )
    return 'ADAPTER_PENDING';
  return null;
}

export function platformDefaultRouteError(route: PlatformRoute | undefined, videoRuntime: boolean) {
  const routeError = platformRouteError(route, undefined, videoRuntime);
  if (routeError !== null) return routeError;
  if (route?.operation === 'chat') {
    if (route.contextWindow === undefined) return 'MODEL_CONTEXT_WINDOW_REQUIRED';
    if (route.capabilityMetadata.maxOutputTokens === undefined)
      return 'MODEL_MAX_OUTPUT_TOKENS_REQUIRED';
  }
  return null;
}

/** The same route requirements apply when selecting a default and when editing its route. */
export function platformDefaultDeclarationError(
  route: PlatformRouteRecord | undefined,
  usage: RoutedPlatformDefaultUsage,
): string | null {
  if (!route) return 'ADAPTER_PENDING';
  if (!route.enabled) return 'MODEL_ROUTE_DISABLED';
  if (usage === 'voice') return resolveAudioRoute(route, 'tts') ? null : 'ADAPTER_PENDING';

  let resolved =
    usage === 'chat'
      ? resolveChatRoute(route)
      : usage === 'image'
        ? resolveImageRoute(route)
        : resolveVideoRoute(route);
  if (usage === 'chat' && !resolved && route.capability_metadata?.contextWindow !== undefined) {
    // An invalid window has its own error if the rest of the route is valid.
    const capabilityMetadata = { ...route.capability_metadata };
    delete capabilityMetadata.contextWindow;
    resolved = resolveChatRoute({ ...route, capability_metadata: capabilityMetadata });
  }
  return platformDefaultRouteError(resolved, true);
}

/** Custom cards must declare scene support before selection. */
export function imageRouteSupportsScene(
  route: ImageRouteConfig,
  scene: DynamicSceneDefinition,
  providerKind: 'onelink' | 'custom',
): boolean {
  const { driver, paramSpec, editPath, requiresAsync } = route;
  if (scene.sceneKey === 'image.outpaint')
    return (
      (isKlingExpandRoute(route, providerKind) && hasDefaultRouteAsyncTransport(driver)) ||
      (driver === 'openai-images' &&
        !requiresAsync &&
        paramSpec.supportedOperations.includes('outpaint') &&
        paramSpec.allowOutpaintGeometry === true &&
        paramSpec.maxReferenceImages >= 1 &&
        Boolean(editPath))
    );
  if (scene.sceneKey === 'image.smart_upscale')
    return (
      paramSpec.maxReferenceImages >= 1 &&
      ((paramSpec.supportedOperations.includes('edit') && Boolean(editPath)) ||
        paramSpec.allowGenerateReferences === true) &&
      SMART_UPSCALE_SIZES.some((size) => paramSpec.allowedSizes?.includes(size)) &&
      (!requiresAsync || hasDefaultRouteAsyncTransport(driver))
    );
  if (scene.sceneKey === 'image.inpaint')
    return (
      NATIVE_PNG_MASK_IMAGE_DRIVERS.has(driver) &&
      !requiresAsync &&
      paramSpec.supportedOperations.includes('edit') &&
      paramSpec.allowMaskPng === true &&
      paramSpec.maxReferenceImages >= 1 &&
      Boolean(editPath)
    );
  return true;
}

/** Resolve once for both binding checks and scene admission, independent of user visibility. */
function sceneDeclaration(
  route: PlatformRouteRecord | undefined,
  scene: DynamicSceneDefinition,
  videoRuntime: boolean,
): PlatformRoute | string | null {
  if (!route) return 'ADAPTER_PENDING';
  if (!route.enabled) return 'MODEL_ROUTE_DISABLED';
  if (scene.sceneKey === 'chat.vision_understand') {
    const chat = resolveChatRoute(route);
    if (!chat) return 'ADAPTER_PENDING';
    if (
      !chat.inputModalities.includes('image') ||
      chat.maxOutputTokens < 512 ||
      chat.capabilityMetadata.allowedInputImageTypes?.includes('image/jpeg') === false
    )
      return 'SCENE_MODEL_CAPABILITY_MISMATCH';
    return chat;
  }
  switch (scene.requiredOperation) {
    case 'chat':
      return platformDefaultDeclarationError(route, 'chat');
    case 'image.generate':
      return resolveImageRoute(route) ?? 'ADAPTER_PENDING';
    case 'video.generate': {
      const video = resolveVideoRoute(route);
      return video && videoReady(video, videoRuntime) ? video : 'ADAPTER_PENDING';
    }
    case 'audio.tts':
      return platformDefaultDeclarationError(route, 'voice');
    case 'audio.clone':
      return resolveAudioRoute(route, 'clone') ? null : 'ADAPTER_PENDING';
    case 'audio.voices.list':
      return resolveVoiceRoute(route) ? null : 'ADAPTER_PENDING';
  }
}

export function sceneOperationDeclarationError(
  route: PlatformRouteRecord | undefined,
  scene: DynamicSceneDefinition,
  videoRuntime = true,
): string | null {
  const declaration = sceneDeclaration(route, scene, videoRuntime);
  return typeof declaration === 'string' ? declaration : null;
}

export interface SceneBindingRecord {
  readonly scene_key: string;
  readonly enabled: boolean;
  readonly revision: number;
  readonly models: readonly {
    readonly priority: number;
    readonly raw_model_id: string;
    readonly model_key: string;
    readonly routes: readonly PlatformRouteRecord[];
  }[];
}

export function readySceneBindingModels(
  binding: SceneBindingRecord,
  scene: DynamicSceneDefinition,
  videoRuntime: boolean,
) {
  const ready = [];
  const target = upscaleTarget(scene.sceneKey);
  for (const model of binding.models.toSorted((a, b) => a.priority - b.priority)) {
    const route = model.routes.find((item) => item.operation === scene.requiredOperation);
    if (!route?.enabled) continue;
    const declaration = sceneDeclaration(route, scene, videoRuntime);
    if (typeof declaration === 'string') {
      if (!ready.length && declaration === 'SCENE_MODEL_CAPABILITY_MISMATCH') return declaration;
      continue;
    }
    if (
      declaration?.operation === 'video.generate' &&
      (target || scene.sceneKey === 'video.subtitle_remove') &&
      !planVideoSceneRoute(declaration.route, scene.sceneKey)
    ) {
      // A fallback can recover a failed submission, never replace an incompatible selection.
      if (!ready.length) return 'SCENE_MODEL_CAPABILITY_MISMATCH';
      continue;
    }
    ready.push({ model, route, declaration });
  }
  return ready.length ? ready : 'SCENE_MODEL_UNAVAILABLE';
}

export interface ResolvedSceneCandidate {
  readonly rawModelId: string;
  readonly modelKey: string;
  readonly modelRef: string;
  readonly priority: number;
  readonly isFallback: boolean;
  readonly route: PlatformRouteRecord;
}

interface ReadySceneRoute<Candidate> {
  readonly ok: true;
  readonly scene: DynamicSceneDefinition;
  readonly revision: number;
  readonly candidates: readonly Candidate[];
}

interface UnavailableSceneRoute {
  readonly ok: false;
  readonly code: 'SCENE_NOT_FOUND' | SceneUnavailableReason;
}

export interface ResolvedCustomSceneCandidate extends Omit<ResolvedSceneCandidate, 'route'> {
  readonly modelName: string;
  readonly route: ImageRouteConfig;
  readonly capabilityMetadata: AdaptationCapabilityMetadata;
  readonly adaptationVersion: number;
}

export type PlatformSceneRouteResolution =
  ReadySceneRoute<ResolvedSceneCandidate> | UnavailableSceneRoute;

export interface CustomSceneRouteResolution extends ReadySceneRoute<ResolvedCustomSceneCandidate> {
  readonly providerKind: 'custom';
  readonly providerName: string;
}

export type SceneRouteResolution = PlatformSceneRouteResolution | CustomSceneRouteResolution;

export interface SceneExecutionFailure {
  readonly status?: number;
  readonly code?: string;
  readonly outcomeUnknown?: boolean;
}

const NON_RETRYABLE_SCENE_CODES = new Set([
  'MODEL_TIMEOUT',
  'MODEL_AUTH_FAILED',
  'PROVIDER_AUTH_REJECTED',
  'MODEL_CONTEXT_OVERFLOW',
  'ABORTED',
]);

const RETRYABLE_SCENE_CODES = new Set([
  'MODEL_RATE_LIMITED',
  'MODEL_UPSTREAM_ERROR',
  'MODEL_NOT_FOUND',
]);

/**
 * Only explicit upstream 429/5xx/404 model unavailability may advance to the next fallback.
 * Timeouts / unknown outcomes, 401/403 credential failures, and 400 input errors never retry.
 */
export function isRetryableSceneFailure(failure: SceneExecutionFailure): boolean {
  if (failure.outcomeUnknown === true) return false;
  if (failure.code && NON_RETRYABLE_SCENE_CODES.has(failure.code)) return false;
  if (failure.status !== undefined) {
    return (
      failure.status === 429 ||
      failure.status === 404 ||
      (failure.status >= 500 && failure.status <= 599)
    );
  }
  return failure.code !== undefined && RETRYABLE_SCENE_CODES.has(failure.code);
}
