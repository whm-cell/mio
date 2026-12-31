import type { InputMediaFormats } from '../assets/media-formats.ts';
import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { ModelValidationIssue } from '@mio/foundation/logging';
import type {
  ImageDriver,
  ImageGeometryEdge,
  ImageOperation,
  ImageRouteConfig,
  SmartUpscaleSize,
} from '../generations/image/contracts.ts';
import type { VideoDriver, VideoMode } from '../generations/video/contracts.ts';

/** Provider values are independent of the Agent framework and authentication library. */
export interface ProviderPrincipal {
  userId: string;
  sessionId: string;
}
export const categories = ['chat', 'image', 'video', 'voice', 'music'] as const;
export type Category = (typeof categories)[number];
export type RoutedPlatformDefaultUsage = Exclude<Category, 'music'>;
export const platformDefaultOperations = {
  chat: 'chat',
  image: 'image.generate',
  video: 'video.generate',
  voice: 'audio.tts',
  music: null,
} as const satisfies Record<Category, ProviderOperation | null>;

export const providerOperations = [
  'chat',
  'image.generate',
  'video.generate',
  'audio.voices.list',
  'audio.tts',
  'audio.clone',
] as const;
export type ProviderOperation = (typeof providerOperations)[number];
export type AudioDriver = 'minimax-voices' | 'minimax-tts' | 'minimax-clone';
export type ChatCacheRetention = 'none' | 'short' | 'long';
export type ChatReasoningEffort = 'low' | 'medium' | 'high';
export type ModelFailure =
  | 'MODEL_AUTH_FAILED'
  | 'MODEL_QUOTA_EXCEEDED'
  | 'MODEL_RATE_LIMITED'
  | 'MODEL_TIMEOUT'
  | 'MODEL_CONTEXT_OVERFLOW'
  | 'MODEL_UPSTREAM_ERROR';
export interface ModelObservation {
  readonly status?: number;
  readonly providerRequestId?: string;
  readonly usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
  };
  readonly usageStatus?: 'reported' | 'partial' | 'unknown';
  readonly finish: string;
  readonly failureCode?: string;
  readonly purpose?: 'compaction' | 'structured' | 'structured-repair' | 'prompt-text';
  readonly validationIssues?: readonly ModelValidationIssue[];
}
export type ChatReasoningCapability =
  | { readonly supported: false }
  | { readonly supported: true; readonly efforts?: readonly ChatReasoningEffort[] };
export const DEFAULT_CHAT_STREAM_IDLE_TIMEOUT_MS = 30_000;

export function isChatReasoningEffort(value: unknown): value is ChatReasoningEffort {
  return value === 'low' || value === 'medium' || value === 'high';
}

export function supportsChatReasoning(
  capability: ChatReasoningCapability | undefined,
  effort: ChatReasoningEffort,
): boolean {
  return capability?.supported === true && capability.efforts?.includes(effort) === true;
}

export function isProviderOperation(value: unknown): value is ProviderOperation {
  return providerOperations.some((operation) => operation === value);
}
export class ProviderError extends HttpError {}

export function isProviderDispatchPolicyError(error: unknown): error is ProviderError & {
  readonly code: 'CUSTOM_PROVIDER_DISABLED' | 'CUSTOM_PROVIDER_LOOPBACK_DISABLED';
} {
  return (
    error instanceof ProviderError &&
    (error.code === 'CUSTOM_PROVIDER_DISABLED' ||
      error.code === 'CUSTOM_PROVIDER_LOOPBACK_DISABLED')
  );
}

export interface Discovery {
  credentialVersion: number;
  checkedAt: string;
  status: 'connected' | 'failed';
  scope: 'models-only';
  ids: string[];
  error: string | null;
  refreshSeq: number;
}
export interface ProviderView {
  id: string;
  type: 'onelink';
  enabled: boolean;
  hasKey: true;
  masked: `${string}********${string}`;
  credentialVersion: number;
  revision: number;
  defaultImageWatermark: boolean;
  defaultVideoWatermark: boolean;
  discovery: Discovery | null;
  catalog: {
    version: number | null;
    credentialVersion: number | null;
    succeededAt: string | null;
    current: boolean;
    stale: boolean;
  };
  credentialAuthState: 'unchecked' | 'valid' | 'rejected';
  lastAttempt: {
    seq: number;
    credentialVersion: number;
    startedAt: string;
    finishedAt: string | null;
    status: 'running' | 'connected' | 'failed';
    error: string | null;
  } | null;
}
export interface ModelPreference {
  raw_model_id: string;
  model_ref: string | null;
  hidden_credential_version?: number | null;
  usage: Category;
  enabled: boolean;
  is_default: boolean;
}

export interface PlatformDefaultTarget {
  usage: Category;
  raw_model_id: string;
}

export interface ModelDefaultView {
  usage: Category;
  modelRef: string | null;
  source: 'user' | 'platform' | null;
  effective: boolean;
  unavailableReason: string | null;
  platformModelRef: string | null;
  personalFallback: { modelRef: string | null; unavailableReason: string } | null;
}

export type ProviderReadinessFailure =
  'PROVIDER_NOT_CONFIGURED' | 'PROVIDER_DISABLED' | 'PROVIDER_AUTH_REJECTED';

export type SceneUnavailableReason =
  | ProviderReadinessFailure
  | 'SCENE_NOT_ENABLED'
  | 'SCENE_MODEL_UNAVAILABLE'
  | 'SCENE_MODEL_CAPABILITY_MISMATCH'
  | 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED';

export type SceneResolvedSource =
  | { readonly providerKind: 'onelink'; readonly providerName: 'OneLinkAI' }
  | { readonly providerKind: 'custom'; readonly providerName: string; readonly modelName: string };

export type SceneAvailabilityView =
  | {
      readonly available: true;
      readonly supportedSizes?: readonly SmartUpscaleSize[];
      readonly resolvedSource?: SceneResolvedSource;
    }
  | { readonly available: false; readonly reason: SceneUnavailableReason };

export const CHAT_PROFILES = ['openai-chat', 'anthropic-messages'] as const;
export type ChatProfile = (typeof CHAT_PROFILES)[number];
export type ChatProtocol = ChatProfile | 'openai-responses';

export type CustomProviderAuthMode = 'bearer' | 'x-api-key' | 'token';

export interface CustomProviderEndpoint {
  readonly baseUrl: string;
  readonly authMode: CustomProviderAuthMode;
  readonly allowLoopback: boolean;
}

/** Request-owned credential and its current card target, read in one database snapshot. */
export interface ImageTaskCredentialTarget extends Pick<
  CustomProviderEndpoint,
  'baseUrl' | 'authMode'
> {
  readonly apiKey: string;
}
/** Evidence for an implemented protocol route; catalog membership is deliberately absent. */
export type AdaptationSourceKind = 'protocol-reference' | 'runtime-observation';
export interface ImageCapabilityMetadata {
  modes: ImageOperation[];
  mask?: { format: 'png' };
  references?: { maxImages: number };
  geometry?: { unit: 'pixels'; edges: ImageGeometryEdge[] };
  async?: {
    operations: ImageOperation[];
    maxQueries: number;
    maxAgeSeconds: number;
  };
}
export interface VideoCapabilityMetadata {
  readonly modes: readonly VideoMode[];
  readonly cancellation: { readonly supported: false };
}
export interface ImageParameterView {
  readonly allowedInputImageTypes?: readonly string[];
  readonly allowedAspectRatios: string[];
  readonly allowedSizes: string[] | null;
  readonly defaultSize: string | null;
  readonly maxN: number;
  readonly maxReferenceImages: number;
}
export interface AdaptationCapabilityMetadata {
  contextWindow?: number;
  maxOutputTokens?: number;
  cacheRetention?: ChatCacheRetention;
  reasoning?: ChatReasoningCapability;
  streamIdleTimeoutMs?: number;
  allowedInputImageTypes?: string[];
  inputModalities?: ('text' | 'image')[];
  maxRequestImages?: number;
  maxRequestImageBytes?: number;
  requestImagePixelBudget?: number;
  requestImageMaxBytes?: number;
  image?: ImageCapabilityMetadata;
  video?: VideoCapabilityMetadata;
}

export interface ChatImageBudget {
  readonly maxRequestImages: number;
  readonly maxRequestImageBytes: number;
  readonly requestImagePixelBudget: number;
  readonly requestImageMaxBytes: number;
}

export const DEFAULT_CHAT_IMAGE_BUDGET: ChatImageBudget = Object.freeze({
  maxRequestImages: 4,
  maxRequestImageBytes: 10 * 1024 * 1024,
  requestImagePixelBudget: 4_194_304,
  requestImageMaxBytes: 5 * 1024 * 1024,
});
export interface ModelRecord {
  model_key: string;
  raw_model_id: string | null;
  legacy_ref: string | null;
  unavailable_reason: string | null;
  supplier_metadata: Record<string, unknown>;
  display_name: string | null;
  description_override: string | null;
  metadata_source: string | null;
  credential_version: number | null;
  catalog_version: number | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  membership_state: 'current' | 'removed' | 'historical';
}
export interface PlatformRouteRecord {
  provider_type: 'onelink';
  raw_model_id: string;
  operation: ProviderOperation;
  vendor: string;
  driver: string;
  classification: Category;
  submit_path: string;
  edit_path: string | null;
  query_path_template: string | null;
  param_spec: Record<string, unknown>;
  request_defaults: Record<string, unknown>;
  output_spec: Record<string, unknown>;
  capability_metadata: AdaptationCapabilityMetadata;
  source_kind: AdaptationSourceKind;
  source: string;
  source_version: string;
  declaration_version: number;
  enabled: boolean;
}
export interface VerificationRecord {
  provider_id: string;
  raw_model_id: string;
  operation: ProviderOperation;
  declaration_version: number;
  driver: string;
  verification_status: 'unverified' | 'verified';
  verified_at: string | null;
  verification_evidence: string | null;
  tested_tuple: Record<string, unknown> | null;
}

export type PlatformModelOriginSource = 'onelink-import' | 'admin-manual' | 'route-import';

export interface PlatformCatalogModelRecord {
  model_key: string;
  provider_type: 'onelink';
  raw_model_id: string;
  display_label: string | null;
  vendor_label: string | null;
  category: Category | null;
  description: string | null;
  supplier_metadata: Record<string, unknown>;
  user_visible: boolean;
  call_notes: string | null;
  origin_source: PlatformModelOriginSource;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export type RouteRevisionAction =
  'create' | 'update' | 'enable' | 'disable' | 'delete' | 'rollback' | 'cli-import';

export interface RouteRevisionActor {
  readonly actorType: 'admin' | 'cli';
  readonly actorId?: string | null;
  readonly actorName: string;
  readonly summary?: string | null;
  readonly actionOverride?: 'rollback' | 'cli-import';
}

export interface PlatformRouteRevisionRecord {
  id: string;
  provider_type: 'onelink';
  raw_model_id: string;
  operation: ProviderOperation;
  declaration_version: number;
  action: RouteRevisionAction;
  actor_type: 'admin' | 'cli';
  actor_id: string | null;
  actor_name: string;
  summary: string | null;
  before_route: Record<string, unknown> | null;
  after_route: Record<string, unknown> | null;
  created_at: string;
}

export interface ModelRouteInput {
  providerType?: 'onelink';
  rawModelId: string;
  operation: ProviderOperation;
  vendor: string;
  driver: ChatProfile | ImageDriver | VideoDriver | AudioDriver;
  classification: Category;
  submitPath: string;
  editPath?: string | null;
  queryPathTemplate?: string | null;
  paramSpec?: Record<string, unknown>;
  requestDefaults?: Record<string, unknown>;
  outputSpec?: Record<string, unknown>;
  capabilityMetadata?: AdaptationCapabilityMetadata;
  sourceKind: AdaptationSourceKind;
  source: string;
  sourceVersion: string;
  enabled?: boolean;
}

export interface VerificationSnapshot {
  readonly providerConfigId: string;
  readonly credentialVersion: number;
  readonly catalogVersion: number | null;
  readonly adaptationVersion: number;
  readonly modelKey: string;
  readonly operation: ProviderOperation;
  readonly profile: string;
}

/** Frozen logical selection. Credentials are resolved only when accepting a new input. */
export interface ChatSelection {
  readonly providerConfigId: string;
  readonly modelRef: string;
  readonly modelId: string;
  readonly modelKey?: string;
  readonly protocol: ChatProtocol;
}
/** Request-owned memory only. Never serialize this object into logs, receipts or storage. */
export interface ChatRuntimeSnapshot extends ChatSelection, VerificationSnapshot {
  readonly providerRevision: number;
  readonly credentialVersion: number;
  readonly capabilityVersion: string;
  readonly modelKey: string;
  readonly catalogVersion: number | null;
  readonly adaptationVersion: number;
  readonly vendor?: string;
  readonly operation: 'chat';
  readonly profile: ChatProtocol;
  readonly submitPath?: string;
  readonly endpoint?: CustomProviderEndpoint;
  readonly maxOutputTokens: number;
  readonly contextWindow?: number;
  readonly cacheRetention?: ChatCacheRetention;
  readonly reasoning?: ChatReasoningCapability;
  readonly streamIdleTimeoutMs?: number;
  readonly inputModalities?: readonly ('text' | 'image')[];
  readonly allowedInputImageTypes?: readonly string[];
  readonly imageBudget?: ChatImageBudget;
  readonly apiKey: string;
}
/** Also used at the FrozenChat JSONB boundary, whose values have no TypeScript guarantees. */
export function snapshotMaxTokens(snapshot: Pick<ChatRuntimeSnapshot, 'maxOutputTokens'>): number {
  const maxTokens = snapshot?.maxOutputTokens;
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1)
    throw new ProviderError(
      HTTP_STATUS.BAD_REQUEST,
      'BINDING_REQUIRED',
      'OneLink maxOutputTokens is invalid',
    );
  return maxTokens;
}

/** Account resources have no model/catalog dependency. Open only for one controlled outbound request. */
export interface AccountCredentialSnapshot {
  readonly providerKind?: 'custom' | 'onelink';
  readonly providerConfigId: string;
  readonly credentialVersion: number;
  readonly credential: {
    readonly cipherFormat: number;
    readonly masterKeyId: string;
    readonly nonce: string;
    readonly ciphertext: string;
    readonly authTag: string;
  };
}

interface ImageAccountAdmissionSnapshot extends AccountCredentialSnapshot {
  readonly endpoint?: CustomProviderEndpoint;
  readonly defaultImageWatermark: boolean;
  readonly providerRevision: number;
  readonly catalogVersion: number | null;
}

interface ImageModelAdmissionSnapshot {
  readonly modelName: string;
  readonly modelId: string;
  readonly modelKey: string;
  readonly vendor: string;
  readonly profile: ImageDriver;
  readonly route: ImageRouteConfig;
  readonly capabilityMetadata: AdaptationCapabilityMetadata;
  readonly adaptationVersion: number;
}

/** Durable admission keeps encrypted provider bytes; only an outbound action opens them. */
export type ImageAdmissionSnapshot = ImageAccountAdmissionSnapshot & ImageModelAdmissionSnapshot;

/** One account snapshot for all image candidates, in scene binding priority order. */
export interface SceneImageAdmissionSnapshot extends ImageAccountAdmissionSnapshot {
  readonly sceneKey: string;
  readonly bindingRevision: number;
  readonly candidates: readonly (Omit<ImageModelAdmissionSnapshot, 'modelName'> & {
    readonly modelRef: string;
    readonly priority: number;
    readonly isFallback: boolean;
  })[];
}

/** Durable video admission keeps encrypted provider bytes; only an outbound action opens them. */
export interface VideoRouteConfig {
  readonly driver: VideoDriver;
  readonly vendor: string;
  readonly submitPath: string;
  readonly queryPathTemplate: string;
  readonly paramSpec: {
    readonly supportedModes: readonly VideoMode[];
    readonly parameters?: VideoParameterSpec;
  };
  readonly requestDefaults: Readonly<Record<string, never>>;
  readonly outputSpec: Readonly<Record<string, never>>;
}

/** Exact model declaration. Missing constraints keep legacy V1 routes unavailable. */
export interface VideoParameterSpec {
  readonly allowedInputMedia?: InputMediaFormats;
  readonly ratios: readonly string[];
  readonly resolutions: readonly string[];
  readonly durations: readonly number[];
  readonly maxPromptCodepoints: number;
  readonly maxImages: number;
  readonly maxVideos: number;
  readonly maxAudios: number;
  readonly maxInputs: number;
  readonly maxSubjects: number;
  readonly maxSubjectImages: number;
  readonly generateAudio: boolean;
  readonly watermark: boolean;
  readonly offPeak: boolean;
  readonly audioSettings: readonly string[];
  readonly requiresResolution: boolean;
  readonly referenceAudioRequiresVisual: boolean;
  readonly referenceDurations: readonly number[];
}

export interface VideoAdmissionSnapshot extends AccountCredentialSnapshot {
  readonly modelName?: string;
  readonly endpoint?: CustomProviderEndpoint;
  readonly modelRef: string;
  readonly modelId: string;
  readonly modelKey: string;
  readonly vendor: string;
  readonly profile: VideoDriver;
  readonly route: VideoRouteConfig;
  readonly defaultVideoWatermark: boolean;
  readonly providerRevision: number;
  readonly catalogVersion: number | null;
  readonly adaptationVersion: number;
  readonly capabilitiesVersion: string;
}
