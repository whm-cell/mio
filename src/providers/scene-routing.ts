import { platformDefaultDeclarationError } from './catalog.ts';
import type { PlatformRouteRecord, ProviderOperation } from './contracts.ts';
import { resolveAudioRoute } from './onelink/audio.ts';
import { resolveVoiceRoute } from './onelink/voices.ts';

export const MAX_SCENE_FALLBACK_MODELS = 5;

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
    consumerStatus: 'pending_consumer',
    description: '图片智能超清专用模型与降级链',
  },
] as const;

const DYNAMIC_SCENE_BY_KEY = new Map<string, DynamicSceneDefinition>(
  DYNAMIC_SCENE_REGISTRY.map((scene) => [scene.sceneKey, scene]),
);

export function findDynamicSceneDefinition(sceneKey: string): DynamicSceneDefinition | undefined {
  return DYNAMIC_SCENE_BY_KEY.get(sceneKey);
}

/** Check whether a route satisfies a vertical scene's required operation without checking user_visible. */
export function sceneOperationDeclarationError(
  route: PlatformRouteRecord | undefined,
  operation: ProviderOperation,
  videoRuntime = true,
): string | null {
  if (!route) return 'ADAPTER_PENDING';
  if (!route.enabled) return 'MODEL_ROUTE_DISABLED';
  switch (operation) {
    case 'chat':
      return platformDefaultDeclarationError(route, 'chat');
    case 'image.generate':
      return platformDefaultDeclarationError(route, 'image');
    case 'video.generate':
      return videoRuntime ? platformDefaultDeclarationError(route, 'video') : 'ADAPTER_PENDING';
    case 'audio.tts':
      return platformDefaultDeclarationError(route, 'voice');
    case 'audio.clone':
      return resolveAudioRoute(route, 'clone') ? null : 'ADAPTER_PENDING';
    case 'audio.voices.list':
      return resolveVoiceRoute(route) ? null : 'ADAPTER_PENDING';
  }
}

export interface ResolvedSceneCandidate {
  readonly rawModelId: string;
  readonly modelKey: string;
  readonly modelRef: string;
  readonly priority: number;
  readonly isFallback: boolean;
  readonly route: PlatformRouteRecord;
}

export type SceneRouteResolution =
  | {
      readonly ok: true;
      readonly scene: DynamicSceneDefinition;
      readonly revision: number;
      readonly candidates: readonly ResolvedSceneCandidate[];
    }
  | {
      readonly ok: false;
      readonly code:
        | 'SCENE_NOT_FOUND'
        | 'PROVIDER_NOT_CONFIGURED'
        | 'PROVIDER_DISABLED'
        | 'PROVIDER_AUTH_REJECTED'
        | 'SCENE_NOT_ENABLED'
        | 'SCENE_MODEL_UNAVAILABLE';
    };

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
