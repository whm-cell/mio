import { epochMs } from '@mio/foundation/time';
import type {
  AccountCredentialSnapshot,
  CustomProviderEndpoint,
  VideoRouteConfig,
  VideoAdmissionSnapshot,
} from '../../providers/contracts.ts';
import type { SubtitlePipeline } from './subtitle-chunks.ts';
import type { CertifiedVideoMaterial, VideoBusinessHistory } from './business.ts';
import type {
  SubtitleRemovalRegion,
  VideoAssetReference,
  VideoCreateRequest,
  VideoJobView,
  VideoRequestParameters,
} from './contracts.ts';

export interface VideoJobCommand {
  request: VideoCreateRequest;
  inputSnapshot: VideoAssetReference[];
  inputObjects?: Record<string, { key: string; etag: string }>;
  providerPrompt?: string;
  // Retain the historical command key. Slots without mediaType represent images.
  certifiedImages?: readonly CertifiedVideoMaterial[];
  history?: VideoBusinessHistory | { publish: false };
  source?: 'workbench';
  // Existing jobs persist their scene probe and fallback order under this key.
  upscale?: {
    region?: SubtitleRemovalRegion;
    explicitModel?: true;
    probeId: string;
    outputProbeId: string;
    postprocessId: string;
    fallbacks: readonly string[];
    source?: { durationSeconds: number; hasAudio: boolean };
  };
}

export const VIDEO_EXECUTOR_MAX_QUERIES = 360;
export const VIDEO_EXECUTOR_MAX_AGE_SECONDS = 1800;
export const VIDEO_EXECUTOR_QUERY_INTERVAL_MS = 5000;
export const VIDEO_MATERIALIZATION_MAX_ATTEMPTS = 3;
export const VIDEO_INVALID_OUTPUT_ERRORS = new Set(['VIDEO_SOURCE_INVALID', 'VIDEO_MEDIA_INVALID']);
export const VIDEO_QUOTA_LOCK = 672049926;

export interface VideoSubmissionReceipt {
  version: 1;
  jobId: string;
  ownerId: string;
  requestId: string;
  upstreamTaskId: string;
}

export type VideoSubmissionDisposition = 'confirmed' | 'deferred' | 'ineligible';

// The adapter validates the protocol identity. Keep only bounded, printable identifiers on disk.
export function isVideoUpstreamTaskId(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7E]{1,1024}$/.test(value) && !value.includes('://');
}

export type VideoResultSource = { url: string } | { errorCode: 'VIDEO_RESULT_INVALID' };

export function hasVideoResultUrl(value: unknown): value is { url: string } {
  return (
    value !== null && typeof value === 'object' && 'url' in value && typeof value.url === 'string'
  );
}

export class VideoResultUrlExpired extends Error {
  constructor() {
    super('VIDEO_RESULT_URL_EXPIRED');
  }
}

export interface VideoRecoveryQuery {
  state: 'available' | 'reserved';
  errorCode?: string;
  refreshed?: Record<number, 'pending' | 'finished'>;
}

/** The checkpoint contains media locators, never a supplier credential. */
export interface VideoCheckpoint {
  videos: VideoResultSource[];
  materializationAttempts: number;
  staged?: VideoMaterializedOutput;
  subtitlePipeline?: SubtitlePipeline;
  cleaned?: boolean;
  expired?: Record<number, true>;
  invalidOutputs?: Record<number, true>;
  refreshAt?: string;
  recoveryQuery?: VideoRecoveryQuery;
}

export interface VideoMaterialPrep {
  supplierId: string | null;
  deadlineAt: string;
  healedMaterialIds: string[];
}

export interface VideoExecution {
  id: string;
  parent_job_id: string | null;
  owner_id: string;
  error_code: string | null;
  command: VideoJobCommand;
  admitted: Record<string, unknown> & {
    providerConfigId?: string;
    endpoint?: CustomProviderEndpoint;
  };
  route_snapshot: { route: VideoRouteConfig; modelId: string };
  phase: VideoJobView['stage'];
  claim_id: string;
  snapshot: AccountCredentialSnapshot;
  upstream_task_id: string | null;
  query_attempt: number;
  async_max_queries: number | null;
  async_deadline: Date | null;
  material_prep: VideoMaterialPrep | null;
  checkpoint: VideoCheckpoint | null;
}

export function hasVideoQueryBudget(row: VideoExecution): boolean {
  return (
    row.query_attempt < (row.async_max_queries ?? 0) &&
    (row.async_deadline?.getTime() ?? 0) > epochMs()
  );
}

export interface VideoMaterializedOutput {
  index: number;
  assetId: string;
  key: string;
  etag: string;
  sha256: string;
  sizeBytes: number;
  contentType: string;
  width: number;
  height: number;
  durationMs: number;
  hasAudio: boolean;
}

export type VideoMaterializer = (
  row: VideoExecution,
  video: { url: string },
  index: number,
  signal: AbortSignal,
  freshResult?: boolean,
) => Promise<VideoMaterializedOutput>;

/** Only explicit pre-submit media validation failures carry a user-safe reason. */
export class VideoInputRejected extends Error {
  readonly publicMessage: string;

  constructor(publicMessage: string, code = 'VIDEO_INPUT_INVALID') {
    super(code);
    this.publicMessage = publicMessage;
  }
}

export class VideoProtocolRouteInvalid extends Error {
  constructor() {
    super('VIDEO_ROUTE_INVALID');
  }
}

export type VideoSubmitResult =
  | { state: 'submitted'; upstreamTaskId: string }
  | { state: 'rejected'; code: string; publicMessage?: string }
  | { state: 'unknown'; code: string };
export const VIDEO_QUERY_RETRY_CODES = [
  'VIDEO_QUERY_AUTH',
  'VIDEO_QUERY_RATE_LIMITED',
  'VIDEO_QUERY_UPSTREAM_UNAVAILABLE',
  'VIDEO_QUERY_TIMEOUT',
  'VIDEO_QUERY_NETWORK_ERROR',
  'VIDEO_QUERY_RESPONSE_INVALID',
  'VIDEO_QUERY_CREDENTIAL_UNAVAILABLE',
] as const;

export type VideoQueryRetryCode = (typeof VIDEO_QUERY_RETRY_CODES)[number];
interface VideoQueryDiagnostics {
  httpStatus?: number;
  upstreamStatus?: string;
  upstreamErrorCode?: string;
}
export type VideoQueryResult =
  | { state: 'processing' }
  | { state: 'returned'; videos: VideoResultSource[] }
  | (VideoQueryDiagnostics & {
      state: 'unknown';
      code: 'VIDEO_QUERY_IDENTITY_INVALID' | 'VIDEO_QUERY_STATUS_UNKNOWN';
    })
  | (VideoQueryDiagnostics & { state: 'retry'; code: VideoQueryRetryCode })
  | (VideoQueryDiagnostics & { state: 'failed'; code: string; publicMessage?: string });
export interface VideoProtocol {
  submit(
    parameters: VideoRequestParameters,
    refs: Record<string, string>,
    key: string,
    signal: AbortSignal,
    certifiedImages?: readonly CertifiedVideoMaterial[],
  ): Promise<VideoSubmitResult>;
  query(id: string, key: string, signal: AbortSignal): Promise<VideoQueryResult>;
}
export type VideoProtocolFactory = (
  route: VideoRouteConfig,
  modelId: string,
  transport?: typeof fetch,
  endpoint?: CustomProviderEndpoint,
) => VideoProtocol;

function routeSnapshot(snapshot: VideoAdmissionSnapshot): Record<string, unknown> {
  const allowed = new Set([
    'providerConfigId',
    'providerRevision',
    'credentialVersion',
    'catalogVersion',
    'adaptationVersion',
    'modelRef',
    'modelId',
    'profile',
    'route',
    'defaultVideoWatermark',
    'capabilitiesVersion',
  ]);
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => allowed.has(key)));
}

export function freezeVideoSnapshot(snapshot: VideoAdmissionSnapshot) {
  const admitted: Record<string, unknown> = Object.fromEntries(
    (
      [
        'providerConfigId',
        'providerKind',
        'endpoint',
        'providerRevision',
        'credentialVersion',
        'catalogVersion',
        'adaptationVersion',
        'modelRef',
        'modelId',
        'modelKey',
        'profile',
        'capabilitiesVersion',
        'defaultVideoWatermark',
      ] as const
    )
      .filter((key) => snapshot[key] !== undefined)
      .map((key) => [key, snapshot[key]]),
  );
  admitted.driver = admitted.profile;
  delete admitted.profile;
  const executionSnapshot = {
    ...(snapshot.providerKind ? { providerKind: snapshot.providerKind } : {}),
    providerConfigId: snapshot.providerConfigId,
    credentialVersion: snapshot.credentialVersion,
    credential: snapshot.credential,
  };
  return { admitted, executionSnapshot, routeSnapshot: routeSnapshot(snapshot) };
}
