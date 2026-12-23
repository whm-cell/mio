import { HttpError } from '@mio/foundation/errors';
import type { AuthRuntimePolicy, AuthSmsMode } from '../auth/config.ts';
import type { OneLinkModelSpecItem } from '../integrations/onelink/model-specs.ts';
import type { AutofillItem } from '../integrations/model-autofill.ts';
import type {
  Category,
  PlatformCatalogModelRecord,
  PlatformModelOriginSource,
  PlatformRouteRecord,
  PlatformRouteRevisionRecord,
  ProviderOperation,
} from '../providers/contracts.ts';
import type { DynamicSceneConsumerStatus, DynamicSceneDomain } from '../providers/scene-routing.ts';

export class AdminError extends HttpError {}

export function adminErrorFromProvider(error: HttpError): AdminError {
  const { status, code, publicMessage } = error;
  return new AdminError(
    status,
    code,
    code,
    publicMessage === undefined ? undefined : { publicMessage },
  );
}

export interface AdminSettingsQuery {
  query<Row extends object>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>;
}

export interface AdminSettingsRow {
  revision: number;
  value: Record<string, unknown>;
  updated_by: string | null;
  updated_at: Date;
}

export interface AdminAccountView {
  readonly id: string;
  readonly username: string;
  readonly isSuperAdmin: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AdminPrincipal {
  readonly admin: AdminAccountView;
  readonly sessionId: string;
  readonly tokenDigest: string;
}

export interface ProbeConfigView {
  readonly hasSavedKey: boolean;
  readonly maskedHint: string | null;
  readonly keyVersion: number | null;
  readonly lastProbedAt: string | null;
  readonly lastProbeStatus: 'connected' | 'failed' | null;
  readonly lastProbeCount: number | null;
  readonly lastProbeError: string | null;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
}

export interface AdminDiscoveryCandidateItem {
  readonly rawModelId: string;
  readonly suggestedCategory: Category | null;
  readonly suggestedVendor: string | null;
  readonly supplierMetadata: Record<string, unknown>;
  readonly importState: 'new' | 'existing' | 'ignored';
  readonly lastSeenAt: string;
}

export interface AdminProbeDiscoveryResult {
  readonly status: 'connected' | 'failed';
  readonly checkedAt: string;
  readonly discoveredCount: number;
  readonly newCount: number;
  readonly existingCount: number;
  readonly ignoredCount: number;
  readonly totalCatalogCount: number;
  readonly savedKey: boolean;
  readonly error: string | null;
  readonly candidates: readonly AdminDiscoveryCandidateItem[];
}

export interface AdminOneLinkModelSpecsResult {
  readonly fetchedAt: string;
  readonly items: readonly OneLinkModelSpecItem[];
}

export interface AdminModelAutofillResult {
  readonly fetchedAt: string;
  readonly items: readonly AutofillItem[];
}

export interface AdminModelSceneBindingRef {
  readonly sceneKey: string;
  readonly label: string;
  readonly role: 'primary' | 'fallback';
  readonly priority: number;
  readonly enabled: boolean;
}

export type AdminDynamicSceneModelState =
  | {
      readonly rawModelId: string;
      readonly displayLabel: string | null;
      readonly originSource: PlatformModelOriginSource;
      readonly userVisible: boolean;
      readonly inLatestProbe: boolean;
      readonly status: 'ready';
    }
  | {
      readonly rawModelId: string;
      readonly displayLabel: string | null;
      readonly originSource: PlatformModelOriginSource | null;
      readonly userVisible: boolean;
      readonly inLatestProbe: boolean;
      readonly status: 'unavailable';
      readonly reason: string;
    };

export interface AdminDynamicSceneView {
  readonly sceneKey: string;
  readonly label: string;
  readonly domain: DynamicSceneDomain;
  readonly requiredOperation: ProviderOperation;
  readonly consumerStatus: DynamicSceneConsumerStatus;
  readonly description: string;
  readonly enabled: boolean;
  readonly revision: number;
  readonly primaryModelId: string | null;
  readonly fallbackModelIds: readonly string[];
  readonly modelStates: readonly AdminDynamicSceneModelState[];
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
}

export interface AdminModelCatalogItem {
  readonly rawModelId: string;
  readonly displayLabel: string | null;
  readonly vendorLabel: string | null;
  readonly category: Category | null;
  readonly description: string | null;
  readonly originSource: PlatformModelOriginSource;
  readonly inBenchmarkCatalog: boolean;
  readonly inLatestProbe: boolean;
  readonly benchmarkMetadata: Record<string, unknown> | null;
  readonly benchmarkLastSeenAt: string | null;
  readonly userDiscoveredCount: number;
  readonly userVerifiedChatCount: number;
  readonly userVerifiedImageCount: number;
  readonly userVerifiedVideoCount: number;
  readonly audioRoutes: readonly AdminAudioRouteView[];
  readonly policy: {
    readonly userVisible: boolean;
    readonly displayLabel: string | null;
    readonly callNotes: string | null;
    readonly updatedBy: string | null;
    readonly updatedAt: string | null;
  };
  readonly chatRoute: Record<string, unknown> | null;
  readonly imageRoute: Record<string, unknown> | null;
  readonly videoRoute: Record<string, unknown> | null;
  readonly chatRouteMeta: {
    readonly enabled: boolean;
    readonly declarationVersion: number;
    readonly driver: string;
    readonly vendor: string;
    readonly updatedAt: string;
  } | null;
  readonly imageRouteMeta: {
    readonly enabled: boolean;
    readonly runtimeAvailable: boolean;
    readonly declarationVersion: number;
    readonly driver: string;
    readonly vendor: string;
    readonly updatedAt: string;
  } | null;
  readonly videoRouteMeta: {
    readonly enabled: boolean;
    readonly runtimeAvailable: boolean;
    readonly declarationVersion: number;
    readonly driver: string;
    readonly vendor: string;
    readonly updatedAt: string;
  } | null;
  readonly sceneBindings: readonly AdminModelSceneBindingRef[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AdminAudioRouteView {
  readonly operation: Extract<ProviderOperation, `audio.${string}`>;
  readonly route: Record<string, unknown>;
  readonly enabled: boolean;
  readonly runtimeAvailable?: boolean;
  readonly declarationVersion: number;
  readonly verifiedUserCount: number;
  readonly updatedAt: string;
}

export interface AdminCatalogSummary {
  readonly totalModels: number;
  readonly benchmarkModels: number;
  readonly configuredEnabled: number;
  readonly configuredDisabled: number;
  readonly pendingRoutes: number;
  readonly hiddenFromUsers: number;
}

export interface AdminPlatformDefault {
  readonly usage: Category;
  readonly rawModelId: string | null;
  readonly modelRef: string | null;
  readonly displayLabel: string | null;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
}

export interface AdminRouteTemplateUiHints {
  readonly recommendedSizes?: readonly string[];
  readonly recommendedAspectRatios?: readonly string[];
  readonly recommendedOutputFormats?: readonly string[];
  readonly recommendedQualities?: readonly string[];
  readonly recommendedBackgrounds?: readonly string[];
}

export interface AdminRouteTemplateView {
  readonly id: string;
  readonly templateKey: string;
  readonly label: string;
  readonly description: string;
  readonly operation: ProviderOperation;
  readonly vendor: string;
  readonly driver: string;
  readonly routeTemplate: Record<string, unknown>;
  readonly uiHints: AdminRouteTemplateUiHints;
  readonly sortOrder: number;
  readonly updatedBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type MonitoringWindow = '24h' | '7d' | '30d' | 'all';

export interface AdminComputeMonitoringSummary {
  readonly enabled: boolean;
  readonly jobs: {
    readonly total: number;
    readonly accepted: number;
    readonly queued: number;
    readonly running: number;
    readonly succeeded: number;
    readonly failed: number;
  };
  readonly outbox: {
    readonly pending: number;
    readonly leased: number;
    readonly oldestUnsentAgeSeconds: number | null;
  };
  readonly inboxProcessed: number;
}

export interface AdminAuditLogRecord {
  readonly id: string;
  readonly actorId: string | null;
  readonly actorName: string;
  readonly action: string;
  readonly targetId: string | null;
  readonly summary: string | null;
  readonly beforeState: Record<string, unknown> | null;
  readonly afterState: Record<string, unknown> | null;
  readonly createdAt: string;
}

export interface UnifiedModelRawSources {
  readonly catalogRows: readonly (Omit<PlatformCatalogModelRecord, 'created_at' | 'updated_at'> & {
    created_at: Date;
    updated_at: Date;
  })[];
  readonly benchmarkRows: readonly {
    raw_model_id: string;
    supplier_metadata: Record<string, unknown>;
    in_latest_probe: boolean;
    last_seen_at: Date;
  }[];
  readonly userStatsRows: readonly {
    raw_model_id: string;
    discovered_users: number;
    verified_chat_users: number;
    verified_image_users: number;
    verified_video_users: number;
    verified_voice_users: number;
    verified_tts_users: number;
    verified_clone_users: number;
    sample_metadata: Record<string, unknown> | null;
  }[];
  readonly routeRows: readonly (PlatformRouteRecord & { updated_at: Date })[];
  readonly platformDefaults: AdminPlatformDefault[];
  readonly sceneBindingRows: readonly {
    scene_key: string;
    enabled: boolean;
    priority: number;
    raw_model_id: string;
  }[];
}

export interface AdminRevisionsView {
  readonly routeRevisions: readonly PlatformRouteRevisionRecord[];
  readonly auditLogs: readonly AdminAuditLogRecord[];
}

export const SMS_BYPASS_CODE_PATTERN = /^\d{6}$/;

export function isAuthSmsMode(value: unknown): value is AuthSmsMode {
  return value === 'live' || value === 'bypass' || value === 'disabled';
}

export interface DramaSettings {
  readonly revision: number;
  readonly subjectImageConcurrency: number;
  readonly bounds: Readonly<{ min: number; max: number; default: number }>;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
}

export interface DramaSettingsUpdate {
  readonly expectedRevision: number;
  readonly subjectImageConcurrency: number;
}

export interface SiteMediaItem {
  readonly imageUrl: string | null;
  readonly isEnabled: boolean;
}

export interface SiteDisplaySettings {
  readonly revision: number;
  readonly banner: SiteMediaItem;
  readonly communityQr: SiteMediaItem;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
}

export type SiteDisplayUpdate = Pick<SiteDisplaySettings, 'banner' | 'communityQr'> & {
  readonly expectedRevision: number;
};

export interface AdminCustomProviderPolicy {
  readonly enabled: boolean;
  readonly allowLoopback: boolean;
  readonly revision: number;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
}

export interface AdminStoredAuthSettings {
  readonly auth: AuthRuntimePolicy;
  readonly revision: number;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
}

export interface AdminAuthRuntimeDefaults {
  readonly emailPasswordEnabled: boolean;
  readonly smsProviderConfigured: boolean;
}

export interface AdminGlobalSettingsView {
  readonly settings: AdminStoredAuthSettings;
  readonly runtime: {
    readonly envEmailPasswordDefault: boolean;
    readonly smsProviderConfigured: boolean;
  };
}

export type OneLinkSsoRegistrationStatus = 'unregistered' | 'registered' | 'trusted_existing';
export type OneLinkSsoRegistrationSource = 'register_200' | 'register_362_trusted';
export type OneLinkSsoRegisterOutcome =
  'registered' | 'already_exists_trusted' | 'rejected' | 'failed';

export interface AdminOneLinkSsoConfigView {
  readonly environment: string;
  readonly enabled: boolean;
  readonly clientName: string;
  readonly clientId: string | null;
  readonly expectedClientId: string | null;
  readonly registrationStatus: OneLinkSsoRegistrationStatus;
  readonly registrationSource: OneLinkSsoRegistrationSource | null;
  readonly lastRegisterCode: number | null;
  readonly lastRegisterTraceId: string | null;
  readonly lastRegisterMessage: string | null;
  readonly lastRegisteredAt: string | null;
  readonly revision: number;
  readonly updatedBy: string | null;
  readonly updatedAt: string | null;
}

export interface AdminOneLinkSsoRuntimeView {
  readonly configured: boolean;
  readonly hasEncryptionKey: boolean;
  readonly authorizeOrigin: string | null;
  readonly registerOrigin: string | null;
  readonly callbackUrl: string | null;
  readonly tokenVerificationMode: 'strict' | 'introspect' | 'local_unverified';
}

export interface AdminOneLinkSsoView {
  readonly config: AdminOneLinkSsoConfigView;
  readonly runtime: AdminOneLinkSsoRuntimeView;
}

export interface AdminOneLinkSsoRegisterView extends AdminOneLinkSsoView {
  readonly outcome: OneLinkSsoRegisterOutcome;
  readonly upstreamCode: number | null;
  readonly errorCode: string | null;
  readonly traceId: string | null;
}

export function isValidRawModelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}
