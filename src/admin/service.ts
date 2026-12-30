import { createLogger } from '@mio/foundation/logging';
import { readOfficialAudio } from '../audio/voices/official-preview.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { exportFormatPatch, previewFormatPatch, publishFormatPatch } from './input-format-patch.ts';
import type { FormatPatchItem } from './input-format-patch.ts';
import { fetchInputFormats } from '../integrations/input-formats.ts';
import type { FormatTarget } from '../integrations/input-formats.ts';
import { fetchModelAutofill } from '../integrations/model-autofill.ts';
import type { AutofillTarget } from '../integrations/model-autofill.ts';
import { createReadCache } from './read-cache.ts';
import { createCreationRetentionSnapshot } from './creation-logs.ts';
import { createDramaSettingsSnapshot, validateDramaSettingsUpdate } from './drama-settings.ts';
import { validateMaterialAuthUpdate } from './material-auth-settings.ts';
import type { MaterialAuthRuntime } from './material-auth-settings.ts';
import { validateDynamicSceneUpdate } from './dynamic-models.ts';
import {
  importVoices,
  parseVoice,
  parseVoicePatch,
  prepareVoicePreview,
  publication,
  voiceIds,
  buildVoiceFilterOptions,
} from './voice-library.ts';
import type { PreparePreview } from './voice-library.ts';
import type { AudioAdmission, AudioParameters } from '../audio/contracts.ts';
import { runVoiceLibrarySync } from './voice-library-sync.ts';
import type { VoiceSyncJob, VoiceSyncScope } from './voice-library-store.ts';
import { isUuidV4 } from '@mio/foundation/identifiers';
import {
  createSiteDisplayHandler,
  createSiteDisplaySnapshot,
  validateSiteDisplayUpdate,
} from './site-display.ts';
import { createStoragePolicySnapshot } from './storage.ts';
import { validateStorageSettingsUpdate } from './storage-store.ts';
import type { StorageSettings } from './storage.ts';
import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { epochMs, utcISOString } from '@mio/foundation/time';
import { randomBytes } from 'node:crypto';
import { IMAGE_DRIVERS } from '../generations/image/contracts.ts';
import { VIDEO_DRIVERS } from '../generations/video/contracts.ts';
import { fetchModelSpecs } from '../integrations/onelink/model-specs.ts';
import { DiscoveryError, discoverModels } from '../integrations/onelink/models.ts';
import type { DiscoveredModel, ModelTransport } from '../integrations/onelink/models.ts';
import { registerOneLinkSsoClient } from '../integrations/onelink/sso.ts';
import type { OneLinkSsoConfig, OneLinkSsoRegisterTransport } from '../integrations/onelink/sso.ts';
import type { RabbitmqMonitorSnapshot } from '../integrations/rabbitmq-monitor.ts';
import { probeRabbitmqMetrics } from '../integrations/rabbitmq-monitor.ts';
import type { RedisMonitorSnapshot } from '../integrations/redis.ts';
import { probeRedisMetrics } from '../integrations/redis.ts';
import { hashAdminPassword, verifyAdminPassword } from '../auth/admin-password.ts';
import { resolveAllowedOneLinkClientIds } from '../auth/config.ts';
import type { AuthRuntimePolicy, OneLinkSsoRuntimePolicy } from '../auth/config.ts';
import type { ProviderConfig } from '../providers/config.ts';
import {
  CHAT_PROFILES,
  ProviderError,
  categories,
  isProviderOperation,
} from '../providers/contracts.ts';
import type { Category, PlatformRouteRecord } from '../providers/contracts.ts';
import {
  resolveImageRoute,
  resolveVideoRoute,
  serializeRouteInputSnapshot,
  validateModelRouteEntry,
  validateRouteImportPayload,
} from '../providers/onelink/router.ts';
import { AUDIO_ROUTES, resolveAudioRoute } from '../providers/onelink/audio.ts';
import { mediaProtocols } from './media-protocols.ts';
import { videoRouteRuntimeAvailable } from '../providers/onelink/video-route.ts';
import { VOICE_DRIVER } from '../providers/onelink/voices.ts';
import { findDynamicSceneDefinition } from '../providers/scene-routing.ts';
import type { ProviderService } from '../providers/service.ts';
import {
  AdminError,
  SMS_BYPASS_CODE_PATTERN,
  adminErrorFromProvider,
  isAuthSmsMode,
  isValidRawModelId,
} from './contracts.ts';
import type {
  AdminAccountView,
  AdminAuthRuntimeDefaults,
  AdminCatalogSummary,
  AdminAudioRouteView,
  AdminDiscoveryCandidateItem,
  AdminDynamicSceneView,
  AdminGlobalSettingsView,
  AdminModelAutofillResult,
  AdminModelCatalogItem,
  AdminModelSceneBindingRef,
  AdminOneLinkModelSpecsResult,
  AdminOneLinkSsoConfigView,
  AdminOneLinkSsoRegisterView,
  AdminOneLinkSsoRuntimeView,
  AdminOneLinkSsoView,
  AdminPlatformDefault,
  AdminPrincipal,
  AdminProbeDiscoveryResult,
  AdminRouteTemplateUiHints,
  AdminStoredAuthSettings,
  MonitoringWindow,
} from './contracts.ts';
import { decryptProbeKey, encryptProbeKey, maskProbeKeyHint } from './credentials.ts';
import type { AdminStore, CustomProviderPolicyPort, HomeExampleAudit } from './store.ts';
import type { UserAudit } from '../auth/account.ts';

const USERNAME_PATTERN = /^[A-Za-z0-9_.-]{3,64}$/;
const TEMPLATE_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const VENDOR_LABEL_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUTH_SETTINGS_KEYS = ['emailPasswordEnabled', 'smsMode', 'smsBypassCode'] as const;
const MAX_PG_INT32 = 2_147_483_647;
const MAX_BATCH_IDS = 20;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ADMIN_MODEL_CACHE_TTL_MS = 30_000;

function validateGlobalSettingsUpdate(input: { expectedRevision?: unknown; auth?: unknown }): {
  expectedRevision: number;
  auth: AuthRuntimePolicy;
} {
  if (
    typeof input.expectedRevision !== 'number' ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    input.expectedRevision > MAX_PG_INT32
  ) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  if (!isPlainObject(input.auth)) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  for (const key of Object.keys(input.auth)) {
    if (!(AUTH_SETTINGS_KEYS as readonly string[]).includes(key)) {
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    }
  }
  const { emailPasswordEnabled, smsMode, smsBypassCode } = input.auth;
  if (typeof emailPasswordEnabled !== 'boolean' || !isAuthSmsMode(smsMode)) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  if (smsMode === 'bypass') {
    if (typeof smsBypassCode !== 'string' || !SMS_BYPASS_CODE_PATTERN.test(smsBypassCode)) {
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    }
  } else if (
    smsBypassCode !== null &&
    (typeof smsBypassCode !== 'string' || !SMS_BYPASS_CODE_PATTERN.test(smsBypassCode))
  ) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  return {
    expectedRevision: input.expectedRevision,
    auth: {
      emailPasswordEnabled,
      smsMode,
      smsBypassCode: smsBypassCode as string | null,
    },
  };
}

interface AdminMonitorProbes {
  readonly probeRabbitmq?: () => Promise<RabbitmqMonitorSnapshot>;
  readonly probeRedis?: () => Promise<RedisMonitorSnapshot>;
}

interface AdminOneLinkSsoRuntimeOptions {
  readonly config?: OneLinkSsoConfig;
  readonly authBaseURL?: string;
  readonly registerTransport?: OneLinkSsoRegisterTransport;
}

const ONELINK_CLIENT_ID_FORBIDDEN_CHARS = /[\s\u0000-\u001f\u007f]/;
const ONELINK_ROUTER_CLIENT_ID = 'routerClientId';

function validateOneLinkSsoUpdate(input: {
  expectedRevision?: unknown;
  enabled?: unknown;
  expectedClientId?: unknown;
}): {
  expectedRevision: number;
  enabled: boolean;
  expectedClientId?: string | null;
} {
  if (
    typeof input.expectedRevision !== 'number' ||
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    input.expectedRevision > MAX_PG_INT32
  ) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  if (typeof input.enabled !== 'boolean') {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  let expectedClientId: string | null | undefined;
  if (input.expectedClientId === undefined) {
    expectedClientId = undefined;
  } else if (input.expectedClientId === null) {
    expectedClientId = null;
  } else if (
    typeof input.expectedClientId === 'string' &&
    input.expectedClientId.length >= 1 &&
    input.expectedClientId.length <= 128 &&
    !ONELINK_CLIENT_ID_FORBIDDEN_CHARS.test(input.expectedClientId) &&
    input.expectedClientId !== ONELINK_ROUTER_CLIENT_ID
  ) {
    expectedClientId = input.expectedClientId;
  } else {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  return {
    expectedRevision: input.expectedRevision,
    enabled: input.enabled,
    ...(expectedClientId !== undefined ? { expectedClientId } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateApiKeyFormat(apiKey: unknown): string {
  if (
    typeof apiKey !== 'string' ||
    !apiKey ||
    Buffer.byteLength(apiKey, 'utf8') > 4096 ||
    /\s|[\u0000-\u001f\u007f*•]/.test(apiKey)
  ) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'PROVIDER_KEY_INVALID');
  }
  try {
    new Headers({ authorization: `Bearer ${apiKey}` });
  } catch {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'PROVIDER_KEY_INVALID');
  }
  return apiKey;
}

const DEFAULT_VOICE_PREVIEW_TEXT = '你好，这是一段官方音色试听示例，希望你喜欢这个声音。';

function parseVoiceSyncInput(input: Record<string, unknown>): {
  scope: VoiceSyncScope;
  apiKey?: string;
  modelId?: string;
  voiceIds?: string[];
  maxVoices?: number;
  previewText?: string;
  confirmPaidTts?: true;
} {
  if (!['catalog', 'previews', 'all'].includes(input.scope as string))
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  const scope = input.scope as VoiceSyncScope;
  const previewKeys = ['confirmPaidTts', 'modelId', 'voiceIds', 'maxVoices', 'previewText'];
  if (scope === 'catalog' && previewKeys.some((key) => input[key] !== undefined))
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  const result: ReturnType<typeof parseVoiceSyncInput> = { scope };
  if (input.apiKey !== undefined) result.apiKey = validateApiKeyFormat(input.apiKey);
  if (scope !== 'catalog') {
    if (input.confirmPaidTts !== true)
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    result.confirmPaidTts = true;
    if (
      typeof input.modelId !== 'string' ||
      !isValidRawModelId(input.modelId) ||
      !input.modelId.trim()
    )
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    result.modelId = input.modelId;
    if (input.maxVoices === undefined) result.maxVoices = 20;
    else if (
      typeof input.maxVoices !== 'number' ||
      !Number.isSafeInteger(input.maxVoices) ||
      input.maxVoices < 1 ||
      input.maxVoices > 50
    )
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    else result.maxVoices = input.maxVoices;
    if (input.voiceIds !== undefined) {
      if (!Array.isArray(input.voiceIds) || input.voiceIds.length < 1)
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      const ids = [...new Set(input.voiceIds)];
      if (ids.some((id) => typeof id !== 'string' || !isUuidV4(id)) || ids.length > 50)
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      result.voiceIds = ids;
    }
    if (input.previewText === undefined) result.previewText = DEFAULT_VOICE_PREVIEW_TEXT;
    else if (
      typeof input.previewText !== 'string' ||
      !input.previewText.isWellFormed() ||
      /[\p{Cc}]/u.test(input.previewText) ||
      !input.previewText.trim() ||
      Array.from(input.previewText.trim()).length > 100
    )
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    else result.previewText = input.previewText.trim();
  }
  return result;
}

function parseOptionalBoundedString(value: unknown, maxLength: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  return value.trim() || null;
}

function parseOptionalCategory(value: unknown): Category | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || !categories.includes(value as Category)) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  return value as Category;
}

function parseOptionalVendorLabel(value: unknown): string | null | undefined {
  const parsed = parseOptionalBoundedString(value, 64);
  if (parsed && !VENDOR_LABEL_PATTERN.test(parsed)) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  return parsed;
}

function inferHeuristicCategory(rawModelId: string): Category | null {
  const lower = rawModelId.toLowerCase();
  if (
    lower.startsWith('image-') ||
    lower.includes('seedream') ||
    lower.includes('gpt-image') ||
    (lower.includes('gemini') && lower.includes('image')) ||
    (lower.includes('kling') && lower.includes('image')) ||
    (lower.includes('vidu') && lower.includes('image'))
  ) {
    return 'image';
  }
  if (
    lower.startsWith('video-') ||
    lower.includes('seedance') ||
    lower.startsWith('veo') ||
    lower.startsWith('happyhorse') ||
    lower.startsWith('vega-') ||
    /^wan\d/.test(lower) ||
    lower.startsWith('kling-v') ||
    lower.startsWith('viduq') ||
    lower.startsWith('vidu-q')
  ) {
    return 'video';
  }
  if (lower.startsWith('speech-') || lower.includes('tts')) return 'voice';
  if (lower.startsWith('music-')) return 'music';
  if (lower.includes('embedding')) return null;
  return 'chat';
}

function inferHeuristicVendor(
  rawModelId: string,
  metadata: Record<string, unknown>,
): string | null {
  if (typeof metadata.owned_by === 'string') {
    const cleaned = metadata.owned_by.trim().toLowerCase();
    if (
      cleaned &&
      cleaned !== 'system' &&
      cleaned !== 'custom' &&
      VENDOR_LABEL_PATTERN.test(cleaned)
    ) {
      return cleaned;
    }
  }
  const lower = rawModelId.toLowerCase();
  if (lower.includes('claude')) return 'anthropic';
  if (
    lower.includes('gpt') ||
    lower.startsWith('o1') ||
    lower.startsWith('o3') ||
    lower.startsWith('o4')
  )
    return 'openai';
  if (lower.includes('gemini') || lower.startsWith('veo')) return 'google';
  if (lower.includes('deepseek')) return 'deepseek';
  if (
    lower.includes('doubao') ||
    lower.includes('seedream') ||
    lower.includes('seedance') ||
    lower.startsWith('vega-')
  )
    return 'volcengine';
  if (lower.includes('kling')) return 'kling';
  if (lower.includes('vidu')) return 'vidu';
  if (lower.startsWith('happyhorse')) return 'happyhorse';
  if (lower.includes('qwen') || lower.includes('wanx') || /^wan\d/.test(lower)) return 'alibaba';
  if (lower.startsWith('glm')) return 'zhipu';
  if (lower.includes('kimi')) return 'moonshot';
  if (lower.includes('mimo')) return 'xiaomi';
  if (lower.includes('minimax') || lower.startsWith('speech-') || lower.startsWith('music-'))
    return 'minimax';
  if (lower.includes('hunyuan')) return 'tencent';
  if (lower.startsWith('step-')) return 'stepfun';
  return null;
}

const ORIGIN_SOURCES = new Set(['onelink-import', 'admin-manual', 'route-import']);

function parseCandidateModelIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 200) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isValidRawModelId(item) || !item.isWellFormed()) {
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    }
    if (!seen.has(item)) {
      seen.add(item);
      ids.push(item);
    }
  }
  return ids;
}

function parseModelSpecIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  const ids = new Set<string>();
  for (const id of value) {
    // These two IDs would be normalized as URL path segments by fetch.
    if (!isValidRawModelId(id) || !id.isWellFormed() || id === '.' || id === '..') {
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    }
    ids.add(id);
    if (ids.size > MAX_BATCH_IDS) {
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    }
  }
  return [...ids];
}

function buildDiscoveryCandidates(
  rows: readonly {
    raw_model_id: string;
    supplier_metadata: Record<string, unknown>;
    last_seen_at: string;
  }[],
  existingIds: ReadonlySet<string>,
  ignoredIds: ReadonlySet<string>,
): {
  candidates: AdminDiscoveryCandidateItem[];
  newCount: number;
  existingCount: number;
  ignoredCount: number;
} {
  let newCount = 0;
  let existingCount = 0;
  let ignoredCount = 0;
  const candidates: AdminDiscoveryCandidateItem[] = rows.map((row) => {
    const importState: 'new' | 'existing' | 'ignored' = existingIds.has(row.raw_model_id)
      ? 'existing'
      : ignoredIds.has(row.raw_model_id)
        ? 'ignored'
        : 'new';
    if (importState === 'new') newCount += 1;
    else if (importState === 'existing') existingCount += 1;
    else ignoredCount += 1;
    return {
      rawModelId: row.raw_model_id,
      suggestedCategory: inferHeuristicCategory(row.raw_model_id),
      suggestedVendor: inferHeuristicVendor(row.raw_model_id, row.supplier_metadata),
      supplierMetadata: row.supplier_metadata,
      importState,
      lastSeenAt: row.last_seen_at,
    };
  });
  return { candidates, newCount, existingCount, ignoredCount };
}

function parseStringHintArray(value: unknown, maxItems = 32): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    }
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 64) {
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    }
    if (!normalized.includes(trimmed)) normalized.push(trimmed);
  }
  return normalized;
}

function validateTemplatePayload(input: {
  templateKey?: unknown;
  label?: unknown;
  description?: unknown;
  sortOrder?: unknown;
  routeTemplate?: unknown;
  uiHints?: unknown;
}) {
  if (typeof input.templateKey !== 'string' || !TEMPLATE_KEY_PATTERN.test(input.templateKey)) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  if (typeof input.label !== 'string' || !input.label.trim() || input.label.trim().length > 100) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  const description =
    input.description === undefined
      ? ''
      : typeof input.description === 'string' && input.description.length <= 500
        ? input.description.trim()
        : (() => {
            throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
          })();
  const sortOrder = input.sortOrder === undefined ? 100 : Number(input.sortOrder);
  if (!Number.isInteger(sortOrder) || sortOrder < -10_000 || sortOrder > 100_000) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
  }
  if (!isPlainObject(input.routeTemplate)) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ROUTE_INVALID');
  }
  let validated;
  try {
    validated = validateModelRouteEntry(
      { ...input.routeTemplate, rawModelId: '__template_validation__' },
      'template',
    );
  } catch (error) {
    if (error instanceof ProviderError) throw adminErrorFromProvider(error);
    throw error;
  }
  const snapshot = serializeRouteInputSnapshot(validated);
  delete snapshot.rawModelId;

  let uiHints: AdminRouteTemplateUiHints = {};
  if (input.uiHints !== undefined) {
    if (!isPlainObject(input.uiHints)) {
      throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
    }
    const allowedHintKeys = [
      'recommendedSizes',
      'recommendedAspectRatios',
      'recommendedOutputFormats',
      'recommendedQualities',
      'recommendedBackgrounds',
    ];
    for (const key of Object.keys(input.uiHints)) {
      if (!allowedHintKeys.includes(key)) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      }
    }
    const sizes = parseStringHintArray(input.uiHints.recommendedSizes);
    const ratios = parseStringHintArray(input.uiHints.recommendedAspectRatios);
    const formats = parseStringHintArray(input.uiHints.recommendedOutputFormats);
    const qualities = parseStringHintArray(input.uiHints.recommendedQualities);
    const backgrounds = parseStringHintArray(input.uiHints.recommendedBackgrounds);
    uiHints = {
      ...(sizes !== undefined ? { recommendedSizes: sizes } : {}),
      ...(ratios !== undefined ? { recommendedAspectRatios: ratios } : {}),
      ...(formats !== undefined ? { recommendedOutputFormats: formats } : {}),
      ...(qualities !== undefined ? { recommendedQualities: qualities } : {}),
      ...(backgrounds !== undefined ? { recommendedBackgrounds: backgrounds } : {}),
    };
  }

  return {
    templateKey: input.templateKey,
    label: input.label.trim(),
    description,
    operation: validated.operation,
    vendor: validated.vendor,
    driver: validated.driver,
    routeTemplate: snapshot,
    uiHints,
    sortOrder,
  };
}

export function createAdminService(
  store: AdminStore,
  providers: ProviderService,
  providerConfig: ProviderConfig,
  transport?: ModelTransport,
  monitors?: AdminMonitorProbes,
  authRuntimeDefaults?: AdminAuthRuntimeDefaults,
  oneLinkSso?: AdminOneLinkSsoRuntimeOptions,
  customProviderPolicy?: CustomProviderPolicyPort,
  materialAuth: MaterialAuthRuntime = { available: false, environmentOrigin: null },
  preparePreview?: PreparePreview,
  voiceObjects?: Pick<AssetObjectStore, 'readAudio' | 'delete'>,
) {
  const creationRetention = createCreationRetentionSnapshot(store);
  const storagePolicy = createStoragePolicySnapshot(store);
  const dramaSettings = createDramaSettingsSnapshot(store);
  const siteDisplay = createSiteDisplaySnapshot(store);
  const cancellation = new AbortController();
  const activeModelRequests = new Set<Promise<unknown>>();
  let activeOneLinkRegister: Promise<AdminOneLinkSsoRegisterView> | null = null;
  const activeVoiceSync = new Set<{ jobId: string; promise: Promise<VoiceSyncJob> }>();
  let dummyHashPromise: Promise<string> | undefined;
  let closing: Promise<void> | undefined;

  const buildUnifiedModels = async () => {
    const raw = await store.readUnifiedModelSources();
    const benchmarkMap = new Map(raw.benchmarkRows.map((row) => [row.raw_model_id, row]));
    const statsMap = new Map(raw.userStatsRows.map((row) => [row.raw_model_id, row]));
    const sceneBindingsByModel = new Map<string, AdminModelSceneBindingRef[]>();
    for (const binding of raw.sceneBindingRows) {
      const scene = findDynamicSceneDefinition(binding.scene_key);
      const list = sceneBindingsByModel.get(binding.raw_model_id) ?? [];
      list.push({
        sceneKey: binding.scene_key,
        label: scene?.label ?? binding.scene_key,
        role: binding.priority === 0 ? 'primary' : 'fallback',
        priority: binding.priority,
        enabled: binding.enabled,
      });
      sceneBindingsByModel.set(binding.raw_model_id, list);
    }
    const chatRoutes = new Map<string, PlatformRouteRecord & { updated_at: Date }>();
    const imageRoutes = new Map<string, PlatformRouteRecord & { updated_at: Date }>();
    const videoRoutes = new Map<string, PlatformRouteRecord & { updated_at: Date }>();
    const audioRoutes = new Map<string, AdminAudioRouteView[]>();
    for (const route of raw.routeRows) {
      if (route.operation === 'chat') chatRoutes.set(route.raw_model_id, route);
      else if (route.operation === 'image.generate') imageRoutes.set(route.raw_model_id, route);
      else if (route.operation === 'video.generate') videoRoutes.set(route.raw_model_id, route);
      else {
        const stats = statsMap.get(route.raw_model_id);
        const verifiedUserCount = {
          'audio.voices.list': stats?.verified_voice_users ?? 0,
          'audio.tts': stats?.verified_tts_users ?? 0,
          'audio.clone': stats?.verified_clone_users ?? 0,
        }[route.operation];
        const entries = audioRoutes.get(route.raw_model_id) ?? [];
        entries.push({
          operation: route.operation,
          route: serializeRouteInputSnapshot(route),
          enabled: route.enabled,
          ...(route.operation === 'audio.tts'
            ? { runtimeAvailable: resolveAudioRoute(route, 'tts') !== undefined }
            : {}),
          declarationVersion: route.declaration_version,
          verifiedUserCount,
          updatedAt: route.updated_at.toISOString(),
        });
        audioRoutes.set(route.raw_model_id, entries);
      }
    }

    const allItems: AdminModelCatalogItem[] = [...raw.catalogRows]
      .sort((a, b) =>
        a.raw_model_id < b.raw_model_id ? -1 : a.raw_model_id > b.raw_model_id ? 1 : 0,
      )
      .map((cat) => {
        const rawModelId = cat.raw_model_id;
        const benchmark = benchmarkMap.get(rawModelId);
        const stats = statsMap.get(rawModelId);
        const chat = chatRoutes.get(rawModelId);
        const image = imageRoutes.get(rawModelId);
        const video = videoRoutes.get(rawModelId);
        const resolvedImage = image && resolveImageRoute(image);
        const resolvedVideo = video && resolveVideoRoute(video);
        const voice = audioRoutes.get(rawModelId) ?? [];
        const category: Category | null =
          cat.category ??
          video?.classification ??
          image?.classification ??
          chat?.classification ??
          (voice.length ? 'voice' : null);
        const supplierMeta =
          Object.keys(cat.supplier_metadata ?? {}).length > 0
            ? cat.supplier_metadata
            : (benchmark?.supplier_metadata ?? stats?.sample_metadata ?? null);
        return {
          rawModelId,
          displayLabel: cat.display_label,
          vendorLabel: cat.vendor_label ?? video?.vendor ?? image?.vendor ?? chat?.vendor ?? null,
          category,
          description: cat.description,
          originSource: cat.origin_source,
          inBenchmarkCatalog: Boolean(benchmark),
          inLatestProbe: benchmark?.in_latest_probe ?? false,
          benchmarkMetadata: supplierMeta,
          benchmarkLastSeenAt: benchmark ? benchmark.last_seen_at.toISOString() : null,
          userDiscoveredCount: stats?.discovered_users ?? 0,
          userVerifiedChatCount: stats?.verified_chat_users ?? 0,
          userVerifiedImageCount: stats?.verified_image_users ?? 0,
          userVerifiedVideoCount: stats?.verified_video_users ?? 0,
          audioRoutes: voice.sort((a, b) => a.operation.localeCompare(b.operation)),
          policy: {
            userVisible: cat.user_visible,
            displayLabel: cat.display_label,
            callNotes: cat.call_notes,
            updatedBy: cat.updated_by,
            updatedAt: cat.updated_at.toISOString(),
          },
          chatRoute: chat ? serializeRouteInputSnapshot(chat) : null,
          imageRoute: image ? serializeRouteInputSnapshot(image) : null,
          videoRoute: video ? serializeRouteInputSnapshot(video) : null,
          chatRouteMeta: chat
            ? {
                enabled: chat.enabled,
                declarationVersion: chat.declaration_version,
                driver: chat.driver,
                vendor: chat.vendor,
                updatedAt: chat.updated_at.toISOString(),
              }
            : null,
          imageRouteMeta: image
            ? {
                enabled: image.enabled,
                runtimeAvailable: resolvedImage?.asyncReady === true,
                declarationVersion: image.declaration_version,
                driver: image.driver,
                vendor: image.vendor,
                updatedAt: image.updated_at.toISOString(),
              }
            : null,
          videoRouteMeta: video
            ? {
                enabled: video.enabled,
                runtimeAvailable:
                  resolvedVideo !== undefined && videoRouteRuntimeAvailable(resolvedVideo.route),
                declarationVersion: video.declaration_version,
                driver: video.driver,
                vendor: video.vendor,
                updatedAt: video.updated_at.toISOString(),
              }
            : null,
          sceneBindings: sceneBindingsByModel.get(rawModelId) ?? [],
          createdAt: cat.created_at.toISOString(),
          updatedAt: cat.updated_at.toISOString(),
        };
      });

    const routeList = (item: AdminModelCatalogItem) =>
      [...item.audioRoutes, item.chatRouteMeta, item.imageRouteMeta, item.videoRouteMeta].filter(
        (route) => route !== null,
      );
    const routeStates = new Map(
      allItems.map((item) => {
        const configured = routeList(item);
        return [
          item.rawModelId,
          configured.length === 0
            ? ('pending' as const)
            : configured.some((route) => route.enabled)
              ? ('enabled' as const)
              : ('disabled' as const),
        ];
      }),
    );
    const summary: AdminCatalogSummary = {
      totalModels: allItems.length,
      benchmarkModels: allItems.filter((item) => item.inLatestProbe || item.userDiscoveredCount > 0)
        .length,
      configuredEnabled: allItems.filter((item) => routeStates.get(item.rawModelId) === 'enabled')
        .length,
      configuredDisabled: allItems.filter((item) => routeStates.get(item.rawModelId) === 'disabled')
        .length,
      pendingRoutes: allItems.filter((item) => routeStates.get(item.rawModelId) === 'pending')
        .length,
      hiddenFromUsers: allItems.filter((item) => !item.policy.userVisible).length,
    };
    return { allItems, routeStates, summary, platformDefaults: raw.platformDefaults };
  };

  const unifiedModelsCache = createReadCache(buildUnifiedModels, ADMIN_MODEL_CACHE_TTL_MS);
  const dynamicModelsCache = createReadCache(
    () => store.listDynamicScenes(),
    ADMIN_MODEL_CACHE_TTL_MS,
  );
  const templatesCache = createReadCache(() => store.listTemplates(), ADMIN_MODEL_CACHE_TTL_MS);
  const candidatesCache = createReadCache(async () => {
    const cached = await store.readCachedDiscoveryCandidates();
    const classified = buildDiscoveryCandidates(
      cached.probeRows.map((r) => ({
        raw_model_id: r.raw_model_id,
        supplier_metadata: r.supplier_metadata,
        last_seen_at: r.last_seen_at.toISOString(),
      })),
      cached.existingIds,
      cached.ignoredIds,
    );
    return {
      totalProbeModels: cached.probeRows.length,
      newCount: classified.newCount,
      existingCount: classified.existingCount,
      ignoredCount: classified.ignoredCount,
      candidates: classified.candidates,
    };
  }, ADMIN_MODEL_CACHE_TTL_MS);

  const voiceLibraryCache = createReadCache(async () => {
    const library = await store.readVoiceLibrary();
    return {
      ...library,
      filterOptions: buildVoiceFilterOptions(library.items),
    };
  }, ADMIN_MODEL_CACHE_TTL_MS);

  const invalidateModelsAndScenes = (includeCandidates = false) => {
    unifiedModelsCache.invalidate();
    dynamicModelsCache.invalidate();
    if (includeCandidates) candidatesCache.invalidate();
  };

  const unsubscribeProviders = providers.onDataMutated?.((kind) => {
    if (kind === 'platform') invalidateModelsAndScenes(true);
    else unifiedModelsCache.invalidate();
  });

  const defaults: AdminAuthRuntimeDefaults = {
    emailPasswordEnabled: authRuntimeDefaults?.emailPasswordEnabled ?? true,
    smsProviderConfigured: authRuntimeDefaults?.smsProviderConfigured ?? false,
  };
  const defaultAuthPolicy = (): AuthRuntimePolicy => ({
    emailPasswordEnabled: defaults.emailPasswordEnabled,
    smsMode: 'live',
    smsBypassCode: null,
  });
  let currentAuthPolicy: AuthRuntimePolicy = store.initialAuthSettings
    ? { ...store.initialAuthSettings.auth }
    : defaultAuthPolicy();
  let currentAuthRevision = store.initialAuthSettings?.revision ?? 0;

  const oneLinkSsoEnv = oneLinkSso?.config?.environment ?? store.oneLinkSsoEnv;
  const oneLinkSsoClientName = oneLinkSso?.config?.clientName ?? 'miioo';
  const normalizedAuthBaseURL = oneLinkSso?.authBaseURL?.replace(/\/+$/, '') ?? null;
  const oneLinkSsoRuntime: AdminOneLinkSsoRuntimeView = {
    configured: Boolean(oneLinkSso?.config),
    hasEncryptionKey: Boolean(oneLinkSso?.config?.encryptionKey),
    authorizeOrigin: oneLinkSso?.config ? new URL(oneLinkSso.config.authorizeUrl).origin : null,
    registerOrigin: oneLinkSso?.config ? new URL(oneLinkSso.config.registerUrl).origin : null,
    callbackUrl: normalizedAuthBaseURL
      ? `${normalizedAuthBaseURL}/api/auth/callback/onelink`
      : null,
    tokenVerificationMode: oneLinkSso?.config?.verifierMode ?? 'strict',
  };
  const defaultOneLinkSsoConfig = (): AdminOneLinkSsoConfigView => ({
    environment: oneLinkSsoEnv,
    enabled: false,
    clientName: oneLinkSsoClientName,
    clientId: null,
    expectedClientId: null,
    registrationStatus: 'unregistered',
    registrationSource: null,
    lastRegisterCode: null,
    lastRegisterTraceId: null,
    lastRegisterMessage: null,
    lastRegisteredAt: null,
    revision: 0,
    updatedBy: null,
    updatedAt: null,
  });
  const toOneLinkSsoRuntimePolicy = (
    stored: AdminOneLinkSsoConfigView | null,
  ): OneLinkSsoRuntimePolicy => {
    const clientName = stored?.clientName ?? oneLinkSsoClientName;
    return {
      enabled: Boolean(oneLinkSso?.config) && (stored?.enabled ?? false),
      clientName,
      allowedClientIds: resolveAllowedOneLinkClientIds(
        clientName,
        stored?.clientId ?? null,
        stored?.expectedClientId ?? null,
      ),
    };
  };
  const initialOneLinkSso =
    store.initialOneLinkSsoConfig?.environment === oneLinkSsoEnv
      ? store.initialOneLinkSsoConfig
      : null;
  let currentOneLinkSsoPolicy: OneLinkSsoRuntimePolicy =
    toOneLinkSsoRuntimePolicy(initialOneLinkSso);
  let currentOneLinkSsoRevision = initialOneLinkSso?.revision ?? 0;

  const syncOneLinkSsoSnapshot = (stored: AdminOneLinkSsoConfigView | null) => {
    const revision = stored?.revision ?? 0;
    if (revision >= currentOneLinkSsoRevision) {
      currentOneLinkSsoPolicy = toOneLinkSsoRuntimePolicy(stored);
      currentOneLinkSsoRevision = revision;
    }
  };
  const formatOneLinkSsoView = (stored: AdminOneLinkSsoConfigView | null): AdminOneLinkSsoView => ({
    config: stored ?? defaultOneLinkSsoConfig(),
    runtime: oneLinkSsoRuntime,
  });

  const formatGlobalSettingsView = (
    stored: AdminStoredAuthSettings | null,
  ): AdminGlobalSettingsView => ({
    settings: stored ?? {
      auth: defaultAuthPolicy(),
      revision: 0,
      updatedBy: null,
      updatedAt: null,
    },
    runtime: {
      envEmailPasswordDefault: defaults.emailPasswordEnabled,
      smsProviderConfigured: defaults.smsProviderConfigured,
    },
  });

  const runRabbitmqProbe = monitors?.probeRabbitmq ?? (() => probeRabbitmqMetrics(undefined));
  const runRedisProbe = monitors?.probeRedis ?? (() => probeRedisMetrics(undefined));

  const assertOpen = () => {
    if (cancellation.signal.aborted) {
      throw new AdminError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ADMIN_UNAVAILABLE');
    }
  };

  const getDummyHash = () => {
    dummyHashPromise ??= hashAdminPassword('mio-dummy-timing-guard-password');
    return dummyHashPromise;
  };

  return {
    async login(
      username: unknown,
      password: unknown,
    ): Promise<{ admin: AdminAccountView; sessionToken: string }> {
      assertOpen();
      if (
        typeof username !== 'string' ||
        typeof password !== 'string' ||
        !USERNAME_PATTERN.test(username) ||
        password.length < 8 ||
        password.length > 128
      ) {
        throw new AdminError(HTTP_STATUS.UNAUTHORIZED, 'ADMIN_INVALID_CREDENTIALS');
      }
      const account = await store.findAccountByUsername(username);
      if (!account) {
        await verifyAdminPassword(await getDummyHash(), password).catch(() => false);
        throw new AdminError(HTTP_STATUS.UNAUTHORIZED, 'ADMIN_INVALID_CREDENTIALS');
      }
      const matched = await verifyAdminPassword(account.passwordHash, password);
      if (!matched) {
        throw new AdminError(HTTP_STATUS.UNAUTHORIZED, 'ADMIN_INVALID_CREDENTIALS');
      }
      const sessionToken = randomBytes(32).toString('base64url');
      const tokenDigest = sha256Utf8(sessionToken);
      const expiresAt = new Date(epochMs() + SESSION_TTL_MS);
      await store.createSession(account.view.id, tokenDigest, expiresAt);
      return { admin: account.view, sessionToken };
    },

    async authenticate(sessionToken: string | null): Promise<AdminPrincipal | null> {
      assertOpen();
      if (!sessionToken || sessionToken.length > 256) return null;
      return store.resolveSession(sha256Utf8(sessionToken));
    },

    recordUserOperation(principal: AdminPrincipal, userId: string, entry: UserAudit) {
      assertOpen();
      return store.recordUserOperation(principal.admin, userId, entry);
    },

    recordHomeExampleRequest(principal: AdminPrincipal, entry: HomeExampleAudit) {
      assertOpen();
      return store.recordHomeExampleRequest(principal.admin, entry);
    },

    recordAnnouncementOperation(
      actor: { id: string; username: string },
      action: string,
      targetId: string,
    ) {
      assertOpen();
      return store.recordAnnouncementOperation(actor, action, targetId);
    },

    async logout(sessionToken: string | null): Promise<void> {
      assertOpen();
      if (!sessionToken || sessionToken.length > 256) return;
      await store.deleteSession(sha256Utf8(sessionToken));
    },

    async updateAccount(
      principal: AdminPrincipal,
      input: { username?: unknown; currentPassword?: unknown; newPassword?: unknown },
    ): Promise<AdminAccountView> {
      assertOpen();
      const hasUsername = input.username !== undefined;
      const hasNewPassword = input.newPassword !== undefined;
      if (!hasUsername && !hasNewPassword) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      }
      let nextUsername: string | undefined;
      if (hasUsername) {
        if (typeof input.username !== 'string' || !USERNAME_PATTERN.test(input.username)) {
          throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
        }
        nextUsername = input.username;
      }
      let nextPasswordHash: string | undefined;
      if (hasNewPassword) {
        if (
          typeof input.newPassword !== 'string' ||
          input.newPassword.length < 8 ||
          input.newPassword.length > 128 ||
          typeof input.currentPassword !== 'string' ||
          !input.currentPassword
        ) {
          throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
        }
        const current = await store.findAccountById(principal.admin.id);
        if (!current) throw new AdminError(HTTP_STATUS.UNAUTHORIZED, 'ADMIN_UNAUTHORIZED');
        const verified = await verifyAdminPassword(current.passwordHash, input.currentPassword);
        if (!verified) {
          throw new AdminError(HTTP_STATUS.UNAUTHORIZED, 'ADMIN_PASSWORD_MISMATCH');
        }
        nextPasswordHash = await hashAdminPassword(input.newPassword);
      }
      return store.updateAccount(principal.admin.id, principal.tokenDigest, {
        ...(nextUsername !== undefined ? { username: nextUsername } : {}),
        ...(nextPasswordHash !== undefined ? { passwordHash: nextPasswordHash } : {}),
      });
    },

    async getProbeStatus() {
      assertOpen();
      return (await store.readProbeRecord()).view;
    },

    async clearProbeKey(principal: AdminPrincipal): Promise<void> {
      assertOpen();
      await store.clearProbeKey(principal.admin);
    },

    async discoverOneLink(
      principal: AdminPrincipal,
      input: { apiKey?: unknown; saveKey?: unknown },
    ): Promise<AdminProbeDiscoveryResult> {
      assertOpen();
      if (input.saveKey !== undefined && typeof input.saveKey !== 'boolean') {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      }
      const saveKey = input.saveKey === true;
      let suppliedKey: string | null = null;
      let resolvedKey: string;
      if (input.apiKey !== undefined && input.apiKey !== '') {
        suppliedKey = validateApiKeyFormat(input.apiKey);
        resolvedKey = suppliedKey;
      } else {
        if (saveKey) throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'PROBE_KEY_REQUIRED');
        const record = await store.readProbeRecord();
        if (!record.envelope) throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'PROBE_KEY_REQUIRED');
        resolvedKey = decryptProbeKey(record.envelope, record.envelope.keyVersion, providerConfig);
      }

      const task = (async (): Promise<AdminProbeDiscoveryResult> => {
        let models: DiscoveredModel[] = [];
        let status: 'connected' | 'failed' = 'failed';
        let errorCode: string | null = null;
        try {
          assertOpen();
          models = await discoverModels(resolvedKey, transport, 15_000, cancellation.signal);
          status = 'connected';
        } catch (error) {
          errorCode = error instanceof DiscoveryError ? error.code : 'UPSTREAM_UNAVAILABLE';
        }
        let savedEnvelope:
          | {
              keyVersion: number;
              maskedHint: string;
              envelope: ReturnType<typeof encryptProbeKey>;
            }
          | undefined;
        if (saveKey && suppliedKey && status === 'connected') {
          const keyVersion = await store.nextProbeKeyVersion();
          savedEnvelope = {
            keyVersion,
            maskedHint: maskProbeKeyHint(suppliedKey),
            envelope: encryptProbeKey(suppliedKey, keyVersion, providerConfig),
          };
        }
        const checkedAt = utcISOString();
        try {
          const outcome = await store.recordProbeOutcome({
            actor: principal.admin,
            status,
            models,
            error: errorCode,
            ...(savedEnvelope ? { savedEnvelope } : {}),
          });
          const sortedModels = [...models].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          const classified = buildDiscoveryCandidates(
            sortedModels.map((m) => ({
              raw_model_id: m.id,
              supplier_metadata: m.metadata,
              last_seen_at: checkedAt,
            })),
            outcome.existingIds,
            outcome.ignoredIds,
          );
          return {
            status,
            checkedAt,
            discoveredCount: models.length,
            newCount: classified.newCount,
            existingCount: classified.existingCount,
            ignoredCount: classified.ignoredCount,
            totalCatalogCount: outcome.totalCatalogCount,
            savedKey: Boolean(savedEnvelope),
            error: errorCode,
            candidates: classified.candidates,
          };
        } finally {
          invalidateModelsAndScenes(true);
        }
      })();

      activeModelRequests.add(task);
      try {
        return await task;
      } finally {
        activeModelRequests.delete(task);
      }
    },

    async fetchInputFormats(targets: readonly FormatTarget[]) {
      assertOpen();
      const task = store
        .modelRoutes()
        .then((rows) => fetchInputFormats(targets, rows, cancellation.signal, transport));
      activeModelRequests.add(task);
      try {
        return { items: await task };
      } finally {
        activeModelRequests.delete(task);
      }
    },

    async fetchModelAutofill(
      targets: readonly AutofillTarget[],
    ): Promise<AdminModelAutofillResult> {
      assertOpen();
      const routes = targets.some((target) => !target.draft)
        ? store.modelRoutes()
        : Promise.resolve([]);
      const task = routes.then((rows) =>
        fetchModelAutofill(targets, rows, cancellation.signal, transport),
      );
      activeModelRequests.add(task);
      try {
        const { items } = await task;
        return { fetchedAt: utcISOString(), items };
      } finally {
        activeModelRequests.delete(task);
      }
    },

    async exportInputFormats() {
      assertOpen();
      return exportFormatPatch(await store.modelRoutes());
    },
    async previewInputFormats(items: readonly FormatPatchItem[]) {
      assertOpen();
      return previewFormatPatch(await store.modelRoutes(), items);
    },
    async publishInputFormats(
      principal: AdminPrincipal,
      items: readonly (FormatPatchItem & { expectedDeclarationVersion: number })[],
    ) {
      assertOpen();
      try {
        return await publishFormatPatch(await store.modelRoutes(), items, principal, providers);
      } finally {
        invalidateModelsAndScenes();
      }
    },

    async fetchOneLinkModelSpecs(input: {
      rawModelIds?: unknown;
    }): Promise<AdminOneLinkModelSpecsResult> {
      assertOpen();
      const ids = parseModelSpecIds(input.rawModelIds);
      const task = fetchModelSpecs(ids, cancellation.signal, transport);
      activeModelRequests.add(task);
      try {
        return { items: await task, fetchedAt: utcISOString() };
      } finally {
        activeModelRequests.delete(task);
      }
    },

    async listDiscoveryCandidates() {
      assertOpen();
      const result = await candidatesCache.get();
      return { ...result, candidates: [...result.candidates] };
    },

    async ignoreDiscoveryModels(
      principal: AdminPrincipal,
      input: { rawModelIds?: unknown; reason?: unknown },
    ) {
      assertOpen();
      const ids = parseCandidateModelIds(input.rawModelIds);
      const reason = parseOptionalBoundedString(input.reason, 500) ?? null;
      try {
        return await store.ignoreDiscoveryModels(principal.admin, ids, reason);
      } finally {
        candidatesCache.invalidate();
      }
    },

    async unignoreDiscoveryModels(principal: AdminPrincipal, input: { rawModelIds?: unknown }) {
      assertOpen();
      const ids = parseCandidateModelIds(input.rawModelIds);
      try {
        return await store.unignoreDiscoveryModels(principal.admin, ids);
      } finally {
        candidatesCache.invalidate();
      }
    },

    async importModels(principal: AdminPrincipal, input: { items?: unknown }) {
      assertOpen();
      if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 500) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      }
      const seen = new Set<string>();
      const parsedItems = input.items.map((raw) => {
        if (!isPlainObject(raw) || !isValidRawModelId(raw.rawModelId)) {
          throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
        }
        for (const key of Object.keys(raw)) {
          if (
            ![
              'rawModelId',
              'displayLabel',
              'vendorLabel',
              'category',
              'description',
              'supplierMetadata',
              'userVisible',
              'callNotes',
            ].includes(key)
          ) {
            throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
          }
        }
        if (seen.has(raw.rawModelId)) {
          throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
        }
        seen.add(raw.rawModelId);
        if (raw.userVisible !== undefined && typeof raw.userVisible !== 'boolean') {
          throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
        }
        if (raw.supplierMetadata !== undefined && !isPlainObject(raw.supplierMetadata)) {
          throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
        }
        const supplierMetadata = isPlainObject(raw.supplierMetadata) ? raw.supplierMetadata : {};
        const descriptionFromSupplier =
          typeof supplierMetadata.description === 'string' &&
          supplierMetadata.description.trim() &&
          supplierMetadata.description.trim().length <= 1000
            ? supplierMetadata.description.trim()
            : null;
        return {
          rawModelId: raw.rawModelId,
          displayLabel: parseOptionalBoundedString(raw.displayLabel, 100) ?? null,
          vendorLabel:
            parseOptionalVendorLabel(raw.vendorLabel) ??
            inferHeuristicVendor(raw.rawModelId, supplierMetadata),
          category:
            raw.category === undefined
              ? inferHeuristicCategory(raw.rawModelId)
              : (parseOptionalCategory(raw.category) ?? null),
          description: parseOptionalBoundedString(raw.description, 1000) ?? descriptionFromSupplier,
          supplierMetadata,
          userVisible: raw.userVisible ?? false,
          callNotes: parseOptionalBoundedString(raw.callNotes, 2000) ?? null,
        };
      });
      try {
        return await store.importCatalogModels(principal.admin, parsedItems);
      } finally {
        invalidateModelsAndScenes(true);
      }
    },

    async createModel(
      principal: AdminPrincipal,
      input: {
        rawModelId?: unknown;
        displayLabel?: unknown;
        vendorLabel?: unknown;
        category?: unknown;
        description?: unknown;
        userVisible?: unknown;
        callNotes?: unknown;
      },
    ) {
      assertOpen();
      if (!isValidRawModelId(input.rawModelId)) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      }
      if (input.userVisible !== undefined && typeof input.userVisible !== 'boolean') {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      }
      try {
        const created = await store.createCatalogModel(principal.admin, {
          rawModelId: input.rawModelId,
          displayLabel: parseOptionalBoundedString(input.displayLabel, 100) ?? null,
          vendorLabel: parseOptionalVendorLabel(input.vendorLabel) ?? null,
          category: parseOptionalCategory(input.category) ?? null,
          description: parseOptionalBoundedString(input.description, 1000) ?? null,
          userVisible: input.userVisible ?? false,
          callNotes: parseOptionalBoundedString(input.callNotes, 2000) ?? null,
        });
        return { model: created };
      } finally {
        invalidateModelsAndScenes(true);
      }
    },

    async updateModel(
      principal: AdminPrincipal,
      input: {
        rawModelId?: unknown;
        displayLabel?: unknown;
        vendorLabel?: unknown;
        category?: unknown;
        description?: unknown;
        userVisible?: unknown;
        callNotes?: unknown;
      },
    ) {
      assertOpen();
      if (!isValidRawModelId(input.rawModelId)) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      }
      if (input.userVisible !== undefined && typeof input.userVisible !== 'boolean') {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      }
      const displayLabel = parseOptionalBoundedString(input.displayLabel, 100);
      const vendorLabel = parseOptionalVendorLabel(input.vendorLabel);
      const category = parseOptionalCategory(input.category);
      const description = parseOptionalBoundedString(input.description, 1000);
      const callNotes = parseOptionalBoundedString(input.callNotes, 2000);
      try {
        const updated = await store.updateCatalogModel(principal.admin, {
          rawModelId: input.rawModelId,
          ...(displayLabel !== undefined ? { displayLabel } : {}),
          ...(vendorLabel !== undefined ? { vendorLabel } : {}),
          ...(category !== undefined ? { category } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(input.userVisible !== undefined ? { userVisible: input.userVisible } : {}),
          ...(callNotes !== undefined ? { callNotes } : {}),
        });
        return { model: updated };
      } finally {
        invalidateModelsAndScenes(true);
      }
    },

    async deleteModel(
      principal: AdminPrincipal,
      input: { rawModelId?: unknown; ignoreFutureImports?: unknown; summary?: unknown },
    ) {
      assertOpen();
      if (!isValidRawModelId(input.rawModelId)) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      }
      if (
        input.ignoreFutureImports !== undefined &&
        typeof input.ignoreFutureImports !== 'boolean'
      ) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      }
      const summary = parseOptionalBoundedString(input.summary, 500) ?? null;
      try {
        const deletedRoutesCount = await store.deleteCatalogModel(principal.admin, {
          rawModelId: input.rawModelId,
          ignoreFutureImports: input.ignoreFutureImports === true,
          summary,
        });
        return {
          ok: true,
          rawModelId: input.rawModelId,
          deletedRoutesCount,
        };
      } finally {
        invalidateModelsAndScenes(true);
      }
    },

    async startVoiceSync(principal: AdminPrincipal, input: Record<string, unknown>) {
      assertOpen();
      const parsed = parseVoiceSyncInput(input);
      let apiKey = parsed.apiKey;
      if (!apiKey) {
        const record = await store.readProbeRecord();
        if (!record.envelope) throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'PROBE_KEY_REQUIRED');
        apiKey = decryptProbeKey(record.envelope, record.envelope.keyVersion, providerConfig);
      }
      const options = {
        ...(parsed.modelId === undefined ? {} : { modelId: parsed.modelId }),
        ...(parsed.voiceIds === undefined ? {} : { voiceIds: parsed.voiceIds }),
        ...(parsed.maxVoices === undefined ? {} : { maxVoices: parsed.maxVoices }),
        ...(parsed.previewText === undefined ? {} : { previewText: parsed.previewText }),
      };
      const modelSources =
        parsed.scope === 'previews' || parsed.scope === 'all'
          ? await store.readUnifiedModelSources()
          : null;
      if (parsed.scope !== 'catalog') {
        const raw = modelSources!;
        const route = raw.routeRows.find(
          (entry) =>
            entry.raw_model_id === parsed.modelId &&
            entry.enabled &&
            entry.provider_type === 'onelink' &&
            entry.vendor === 'minimax' &&
            entry.operation === 'audio.tts' &&
            entry.driver === 'minimax-tts',
        );
        if (!route || !resolveAudioRoute(route, 'tts'))
          throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'VOICE_SYNC_MODEL_UNAVAILABLE');
        if (!preparePreview)
          throw new AdminError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'AUDIO_PROCESSING_UNAVAILABLE');
        if (!voiceObjects)
          throw new AdminError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'AUDIO_STORAGE_UNAVAILABLE');
      }
      const job = await store.createVoiceSyncJob(principal.admin, parsed.scope, options);
      const syncCancellation = new AbortController();
      const abortSync = () => syncCancellation.abort();
      cancellation.signal.addEventListener('abort', abortSync, { once: true });
      if (cancellation.signal.aborted) {
        syncCancellation.abort();
        cancellation.signal.removeEventListener('abort', abortSync);
        try {
          await store.cancelVoiceSyncJob(job.id);
          return { job: (await store.readVoiceSyncJob(job.id)) ?? job };
        } catch {
          return { job };
        }
      }
      const task = (async () => {
        const fail = async (code: string, message: string) =>
          store.updateVoiceSyncJob(job.id, {
            status: 'failed',
            errorCode: code,
            errorMessage: message,
            finishedAt: new Date(epochMs()),
          });
        try {
          const raw = modelSources;
          const route = raw?.routeRows.find(
            (entry) =>
              entry.raw_model_id === parsed.modelId &&
              entry.enabled &&
              entry.provider_type === 'onelink' &&
              entry.vendor === 'minimax' &&
              entry.operation === 'audio.tts' &&
              entry.driver === 'minimax-tts',
          );
          const resolved = route ? resolveAudioRoute(route, 'tts') : undefined;
          const admission = resolved
            ? ({
                providerKind: 'onelink',
                providerConfigId: 'admin-voice-sync',
                credentialVersion: 0,
                credential: {
                  cipherFormat: 1,
                  masterKeyId: providerConfig.masterKeyId,
                  nonce: '',
                  ciphertext: '',
                  authTag: '',
                },
                modelRef: parsed.modelId!,
                modelId: parsed.modelId!,
                profile: 'minimax-tts',
                catalogVersion: null,
                adaptationVersion: resolved.declarationVersion,
                operation: 'tts',
                submitPath: resolved.submitPath,
                capabilities: resolved.capabilities,
              } as AudioAdmission)
            : undefined;
          const parameters: AudioParameters = { speed: 1, volume: 1, pitch: 0, format: 'mp3' };
          const summary = await runVoiceLibrarySync({
            scope: parsed.scope,
            apiKey: apiKey!,
            signal: syncCancellation.signal,
            ...(transport ? { transport: transport as typeof fetch } : {}),
            ...(parsed.previewText === undefined ? {} : { previewText: parsed.previewText }),
            ...(parsed.voiceIds === undefined ? {} : { voiceIds: parsed.voiceIds }),
            ...(parsed.maxVoices === undefined ? {} : { maxVoices: parsed.maxVoices }),
            ...(admission && preparePreview ? { admission, parameters, preparePreview } : {}),
            ...(parsed.scope === 'previews'
              ? {}
              : {
                  catalog: {
                    apply: async (voices) => {
                      const result = await store.reconcileVoiceCatalog(principal.admin, voices);
                      voiceLibraryCache.invalidate();
                      return result;
                    },
                  },
                }),
            ...(parsed.scope === 'catalog'
              ? {}
              : {
                  previews: {
                    listTargets: async (value) =>
                      store.listVoicePreviewTargets(value.voiceIds ?? null, value.maxVoices),
                    save: async (target, preview) => {
                      let unused = [preview.preview.key];
                      if (preview.sample) unused.push(preview.sample.key);
                      try {
                        const saved = await store.replaceVoicePreview(
                          principal.admin,
                          target.id,
                          preview,
                          true,
                        );
                        if (saved.skipped) return { hasSample: false, skipped: true };
                        unused = saved.previousKeys;
                        voiceLibraryCache.invalidate();
                        return { hasSample: Boolean(saved.voice.hasSample) };
                      } finally {
                        if (voiceObjects && unused.length) {
                          try {
                            const keys = await store.unusedVoiceKeys(unused);
                            await Promise.all(
                              keys.map((key) =>
                                voiceObjects.delete(key, AbortSignal.timeout(10000)),
                              ),
                            );
                          } catch {
                            createLogger('app', 'admin').warn(
                              'OFFICIAL_VOICE_OBJECT_CLEANUP_FAILED',
                            );
                          }
                        }
                      }
                    },
                    cleanupUnbound: async (_target, preview) => {
                      const keys = [
                        preview.preview.key,
                        ...(preview.sample ? [preview.sample.key] : []),
                      ];
                      if (!voiceObjects || !keys.length) return;
                      const unbound = await store.unusedVoiceKeys(keys);
                      await Promise.all(
                        unbound.map((key) => voiceObjects.delete(key, AbortSignal.timeout(10000))),
                      );
                    },
                  },
                }),
            lease: {
              renew: async (signal) => {
                try {
                  signal.throwIfAborted();
                  await store.renewVoiceSyncLease(job.id);
                } catch (error) {
                  if (cancellation.signal.aborted) throw error;
                  syncCancellation.abort();
                  throw new Error('VOICE_SYNC_LEASE_LOST');
                }
              },
            },
            onProgress: async (progress) => {
              try {
                await store.updateVoiceSyncJob(job.id, { progress });
              } catch (error) {
                if (cancellation.signal.aborted) throw error;
                syncCancellation.abort();
                throw new Error('VOICE_SYNC_LEASE_LOST');
              }
            },
          });
          const safeSummary = {
            ...summary,
            errors: summary.errors.map((error) => ({
              ...error,
              message: 'Voice sync step failed',
            })),
          };
          const status =
            safeSummary.failed === 0
              ? 'succeeded'
              : safeSummary.previewsBackfilled > 0 ||
                  safeSummary.created > 0 ||
                  safeSummary.enriched > 0
                ? 'partial'
                : 'failed';
          return store.updateVoiceSyncJob(job.id, {
            status,
            summary: safeSummary,
            progress: { phase: 'done', processed: 1, total: 1 },
            finishedAt: new Date(epochMs()),
          });
        } catch (error) {
          const cancelled = cancellation.signal.aborted;
          const leaseLost =
            !cancelled && error instanceof Error && error.message === 'VOICE_SYNC_LEASE_LOST';
          if (leaseLost) {
            try {
              await store.expireVoiceSyncJob(job.id);
            } catch {
              // The terminal transition remains best effort when the database is unavailable.
            }
          }
          try {
            await fail(
              leaseLost
                ? 'VOICE_SYNC_LEASE_LOST'
                : cancelled
                  ? 'VOICE_SYNC_CANCELLED'
                  : 'VOICE_SYNC_FAILED',
              leaseLost
                ? 'Voice sync lease lost'
                : cancelled
                  ? 'Voice sync cancelled'
                  : 'Voice sync failed',
            );
          } catch {
            // A concurrent lease reaper or close already finalized this job.
          }
          try {
            return (await store.readVoiceSyncJob(job.id)) ?? job;
          } catch {
            return job;
          }
        } finally {
          cancellation.signal.removeEventListener('abort', abortSync);
        }
      })();
      const active = { jobId: job.id, promise: task };
      activeVoiceSync.add(active);
      void task.finally(() => activeVoiceSync.delete(active)).catch(() => {});
      return { job };
    },

    async readLatestVoiceSync() {
      assertOpen();
      return store.readLatestVoiceSyncJob();
    },

    async readVoiceSync(id: string) {
      assertOpen();
      if (!isUuidV4(id)) throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      return store.readVoiceSyncJob(id);
    },

    readVoiceLibrary() {
      assertOpen();
      return voiceLibraryCache.get();
    },

    readVoiceAudit(id: string) {
      assertOpen();
      return store.readVoiceAudit(id);
    },

    async readVoicePreview(id: string) {
      assertOpen();
      const file = await store.readVoicePreview(id);
      return readOfficialAudio(voiceObjects, file);
    },

    async publishVoices(principal: AdminPrincipal, input: Record<string, unknown>) {
      assertOpen();
      const result = await store.publishVoices(
        principal.admin,
        voiceIds(input.ids),
        publication(input.published),
      );
      voiceLibraryCache.invalidate();
      return result;
    },

    async createVoice(principal: AdminPrincipal, input: Record<string, unknown>) {
      assertOpen();
      const result = await store.createVoice(principal.admin, parseVoice(input));
      voiceLibraryCache.invalidate();
      return result;
    },

    async importVoices(principal: AdminPrincipal, input: Record<string, unknown>) {
      assertOpen();
      const published = input.published === undefined ? false : publication(input.published);
      const result = await importVoices(input.items, (voices) =>
        store.insertVoices(principal.admin, voices, published),
      );
      voiceLibraryCache.invalidate();
      return result;
    },

    async updateVoice(principal: AdminPrincipal, id: string, input: Record<string, unknown>) {
      assertOpen();
      const result = await store.updateVoice(principal.admin, id, parseVoicePatch(input));
      voiceLibraryCache.invalidate();
      return result;
    },

    async replaceVoicePreview(
      principal: AdminPrincipal,
      id: string,
      input: Record<string, unknown>,
    ) {
      assertOpen();
      // Never send a missing voice for conversion or hold a transaction during audio processing.
      await store.assertVoiceExists(id);
      const preview = await prepareVoicePreview(input, preparePreview);
      let unused = [preview.preview.key];
      if (preview.sample) unused.push(preview.sample.key);
      try {
        const saved = await store.replaceVoicePreview(principal.admin, id, preview);
        unused = saved.previousKeys;
        voiceLibraryCache.invalidate();
        return saved.voice;
      } finally {
        // Recheck after commit or rollback, including an ambiguous commit response.
        if (voiceObjects && unused.length) {
          try {
            const keys = await store.unusedVoiceKeys(unused);
            await Promise.all(
              keys.map((key) => voiceObjects.delete(key, AbortSignal.timeout(10000))),
            );
          } catch {
            // A failed cleanup must not report a committed replacement as failed.
            createLogger('app', 'admin').warn('OFFICIAL_VOICE_OBJECT_CLEANUP_FAILED');
          }
        }
      }
    },

    async listModels(filters: {
      q?: string;
      category?: string;
      status?: string;
      visibility?: string;
      originSource?: string;
    }): Promise<{
      summary: AdminCatalogSummary;
      items: AdminModelCatalogItem[];
      platformDefaults: AdminPlatformDefault[];
    }> {
      assertOpen();
      if (filters.category !== undefined && !categories.includes(filters.category as Category)) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      }
      if (
        filters.status !== undefined &&
        !['enabled', 'disabled', 'pending'].includes(filters.status)
      ) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      }
      if (filters.visibility !== undefined && !['visible', 'hidden'].includes(filters.visibility)) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      }
      if (filters.originSource !== undefined && !ORIGIN_SOURCES.has(filters.originSource)) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      }

      const { allItems, routeStates, summary, platformDefaults } = await unifiedModelsCache.get();

      const keyword = filters.q?.trim().toLowerCase() ?? '';
      const filtered = allItems.filter((item) => {
        if (filters.originSource && item.originSource !== filters.originSource) return false;
        if (filters.category && item.category !== filters.category) return false;
        if (filters.status && routeStates.get(item.rawModelId) !== filters.status) return false;
        if (filters.visibility === 'visible' && !item.policy.userVisible) return false;
        if (filters.visibility === 'hidden' && item.policy.userVisible) return false;
        if (keyword) {
          const desc = (
            item.description ??
            (typeof item.benchmarkMetadata?.description === 'string'
              ? item.benchmarkMetadata.description
              : '')
          ).toLowerCase();
          const vendor = (
            item.vendorLabel ??
            (typeof item.benchmarkMetadata?.owned_by === 'string'
              ? item.benchmarkMetadata.owned_by
              : '')
          ).toLowerCase();
          const label = item.displayLabel?.toLowerCase() ?? '';
          const notes = item.policy.callNotes?.toLowerCase() ?? '';
          if (
            !item.rawModelId.toLowerCase().includes(keyword) &&
            !desc.includes(keyword) &&
            !vendor.includes(keyword) &&
            !label.includes(keyword) &&
            !notes.includes(keyword)
          ) {
            return false;
          }
        }
        return true;
      });

      return {
        summary: { ...summary },
        items: filtered,
        platformDefaults: [...platformDefaults],
      };
    },

    async updatePlatformDefault(principal: AdminPrincipal, input: Record<string, unknown>) {
      assertOpen();
      const { rawModelId } = input;
      const usage = categories.find((category) => category === input.usage);
      if (
        Object.keys(input).length !== 2 ||
        !usage ||
        (rawModelId !== null && (!isValidRawModelId(rawModelId) || !rawModelId.isWellFormed()))
      )
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      try {
        const platformDefaults = await store.updatePlatformDefault(
          principal.admin,
          usage,
          rawModelId,
        );
        return { platformDefaults };
      } finally {
        unifiedModelsCache.invalidate();
      }
    },

    async listDynamicModels(): Promise<{ items: AdminDynamicSceneView[] }> {
      assertOpen();
      return { items: [...(await dynamicModelsCache.get())] };
    },

    async updateDynamicModel(
      principal: AdminPrincipal,
      sceneKey: string,
      input: {
        expectedRevision?: unknown;
        enabled?: unknown;
        primaryModelId?: unknown;
        fallbackModelIds?: unknown;
      },
    ): Promise<{ item: AdminDynamicSceneView }> {
      assertOpen();
      const scene = findDynamicSceneDefinition(sceneKey);
      if (!scene) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'SCENE_NOT_FOUND');
      const validated = validateDynamicSceneUpdate(input);
      try {
        const item = await store.updateDynamicScene(principal.admin, scene, validated);
        return { item };
      } finally {
        invalidateModelsAndScenes();
      }
    },

    async publishRoutes(
      principal: AdminPrincipal,
      input: {
        route?: unknown;
        routes?: unknown;
        summary?: unknown;
        expectedDeclarationVersions?: unknown;
      },
    ) {
      assertOpen();
      const summary = parseOptionalBoundedString(input.summary, 500) ?? null;
      if (
        (input.routes === undefined) === (input.route === undefined) ||
        (input.route !== undefined && !isPlainObject(input.route)) ||
        (input.routes !== undefined && !Array.isArray(input.routes))
      ) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ROUTE_INVALID', 'ROUTE_INVALID', {
          publicMessage: 'Provide either a route object or a routes array.',
        });
      }
      const payload = input.routes ?? [input.route];
      try {
        const entries = validateRouteImportPayload(payload);
        const expectedVersions = input.expectedDeclarationVersions;
        if (
          expectedVersions !== undefined &&
          (input.routes === undefined ||
            !Array.isArray(expectedVersions) ||
            expectedVersions.length !== entries.length ||
            expectedVersions.some(
              (version) =>
                typeof version !== 'number' ||
                !Number.isInteger(version) ||
                version < 1 ||
                version > 2_147_483_647,
            ))
        ) {
          throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ROUTE_INVALID', 'ROUTE_INVALID', {
            publicMessage:
              'Use expectedDeclarationVersions only with routes and supply one integer from 1 to 2147483647 per route.',
          });
        }
        return await providers.importRouteEntries(
          entries,
          {
            actorType: 'admin',
            actorId: principal.admin.id,
            actorName: principal.admin.username,
            summary,
          },
          expectedVersions,
        );
      } catch (error) {
        if (error instanceof ProviderError) throw adminErrorFromProvider(error);
        throw error;
      } finally {
        invalidateModelsAndScenes();
      }
    },

    async deleteRoute(
      principal: AdminPrincipal,
      input: { rawModelId?: unknown; operation?: unknown; summary?: unknown },
    ) {
      assertOpen();
      if (!isValidRawModelId(input.rawModelId) || !isProviderOperation(input.operation)) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      }
      const summary = parseOptionalBoundedString(input.summary, 500) ?? null;
      let deleted;
      try {
        deleted = await providers
          .deleteRoutes(
            input.rawModelId,
            {
              actorType: 'admin',
              actorId: principal.admin.id,
              actorName: principal.admin.username,
              summary,
            },
            input.operation,
          )
          .catch((error: unknown) => {
            if (error instanceof ProviderError) throw adminErrorFromProvider(error);
            throw error;
          });
      } finally {
        invalidateModelsAndScenes();
      }
      if (deleted.length === 0) {
        throw new AdminError(HTTP_STATUS.NOT_FOUND, 'ROUTE_NOT_FOUND');
      }
      return { deleted: deleted[0]! };
    },

    async rollbackRoute(
      principal: AdminPrincipal,
      input: { revisionId?: unknown; summary?: unknown },
    ) {
      assertOpen();
      if (typeof input.revisionId !== 'string' || !UUID_PATTERN.test(input.revisionId)) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      }
      const summary = parseOptionalBoundedString(input.summary, 500) ?? null;
      const target = await store.findRouteRevision(input.revisionId);
      if (!target) {
        throw new AdminError(HTTP_STATUS.NOT_FOUND, 'REVISION_NOT_FOUND');
      }
      if (!target.after_route) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'REVISION_NOT_RESTORABLE');
      }
      try {
        const result = await providers.importRouteEntries(
          validateRouteImportPayload([target.after_route]),
          {
            actorType: 'admin',
            actorId: principal.admin.id,
            actorName: principal.admin.username,
            summary: summary ?? `Rollback to v${target.declaration_version}`,
            actionOverride: 'rollback',
          },
        );
        const created = result.revisions[0];
        return {
          revisionId: created?.id ?? target.id,
          rawModelId: target.raw_model_id,
          operation: target.operation,
          declarationVersion: created?.declarationVersion ?? target.declaration_version,
          unchanged: result.unchanged > 0,
        };
      } catch (error) {
        if (error instanceof ProviderError) throw adminErrorFromProvider(error);
        throw error;
      } finally {
        invalidateModelsAndScenes();
      }
    },

    previewMediaRoute(input: { route?: unknown }) {
      assertOpen();
      try {
        const entry = validateModelRouteEntry(input.route);
        if (entry.operation !== 'image.generate' && entry.operation !== 'video.generate')
          throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ROUTE_INVALID');
        const { operation, driver, submitPath, queryPathTemplate, capabilityMetadata } = entry;
        const protocol = mediaProtocols.find(
          (p) =>
            p.operation === operation &&
            p.driver === driver &&
            p.submitPath === submitPath &&
            p.modelIds.includes(entry.rawModelId),
        );
        const image = capabilityMetadata.image;
        const runtimeAvailable =
          operation === 'video.generate'
            ? videoRouteRuntimeAvailable(entry)
            : Boolean(
                image &&
                (!entry.paramSpec.requiresAsync || image.async?.operations.includes('generate')),
              );
        return {
          driver,
          submitPath,
          queryPathTemplate,
          runtimeAvailable,
          supportedModes: capabilityMetadata.video?.modes ?? image?.modes ?? [],
          requiredInputs: protocol?.requiredInputs ?? [],
        };
      } catch (error) {
        if (error instanceof ProviderError) throw adminErrorFromProvider(error);
        throw error;
      }
    },

    async listTemplates() {
      assertOpen();
      const items = [...(await templatesCache.get())];
      return {
        mediaProtocols,
        drivers: {
          chat: [...CHAT_PROFILES],
          image: [...IMAGE_DRIVERS],
          video: [...VIDEO_DRIVERS],
          audio: [VOICE_DRIVER, AUDIO_ROUTES.tts.driver, AUDIO_ROUTES.clone.driver],
        },
        categories: [...categories],
        items,
      };
    },

    async createTemplate(
      principal: AdminPrincipal,
      input: {
        templateKey?: unknown;
        label?: unknown;
        description?: unknown;
        sortOrder?: unknown;
        routeTemplate?: unknown;
        uiHints?: unknown;
      },
    ) {
      assertOpen();
      const validated = validateTemplatePayload(input);
      try {
        const template = await store.createTemplate(principal.admin, validated);
        return { template };
      } finally {
        templatesCache.invalidate();
      }
    },

    async updateTemplate(
      principal: AdminPrincipal,
      input: {
        id?: unknown;
        templateKey?: unknown;
        label?: unknown;
        description?: unknown;
        sortOrder?: unknown;
        routeTemplate?: unknown;
        uiHints?: unknown;
      },
    ) {
      assertOpen();
      if (typeof input.id !== 'string' || !UUID_PATTERN.test(input.id)) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      }
      const validated = validateTemplatePayload(input);
      try {
        const template = await store.updateTemplate(principal.admin, {
          id: input.id,
          ...validated,
        });
        return { template };
      } finally {
        templatesCache.invalidate();
      }
    },

    async deleteTemplate(principal: AdminPrincipal, input: { id?: unknown }) {
      assertOpen();
      if (typeof input.id !== 'string' || !UUID_PATTERN.test(input.id)) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      }
      try {
        await store.deleteTemplate(principal.admin, input.id);
        return { ok: true };
      } finally {
        templatesCache.invalidate();
      }
    },

    async listRevisions(rawModelId: string | undefined, limitRaw: string | undefined) {
      assertOpen();
      if (rawModelId !== undefined && !isValidRawModelId(rawModelId)) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      }
      let limit = 50;
      if (limitRaw !== undefined) {
        const parsed = Number(limitRaw);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
          throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
        }
        limit = parsed;
      }
      return store.listRevisions(rawModelId, limit);
    },

    async readMonitoring(windowRaw: string | undefined) {
      assertOpen();
      const window: MonitoringWindow =
        windowRaw === undefined
          ? '7d'
          : ['24h', '7d', '30d', 'all'].includes(windowRaw)
            ? (windowRaw as MonitoringWindow)
            : (() => {
                throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
              })();
      const [dbMonitoring, rabbitmq, redis] = await Promise.all([
        store.readMonitoring(window),
        runRabbitmqProbe(),
        runRedisProbe(),
      ]);
      return {
        ...dbMonitoring,
        rabbitmq,
        redis,
      };
    },

    getCreationLogRetentionDays(): number | null {
      assertOpen();
      return creationRetention.get();
    },

    getCreationLogSettings() {
      assertOpen();
      return creationRetention.refresh();
    },

    async updateCreationLogSettings(
      principal: AdminPrincipal,
      input: { expectedRevision?: unknown; retentionDays?: unknown },
    ) {
      assertOpen();
      const { expectedRevision, retentionDays } = input;
      if (
        typeof expectedRevision !== 'number' ||
        !Number.isInteger(expectedRevision) ||
        expectedRevision < 0 ||
        expectedRevision >= MAX_PG_INT32 ||
        typeof retentionDays !== 'number' ||
        !Number.isSafeInteger(retentionDays) ||
        retentionDays < 1
      )
        throw new AdminError(400, 'ADMIN_INPUT_INVALID');
      const saved = await store.updateCreationLogSettings(
        principal.admin,
        expectedRevision,
        retentionDays,
      );
      return creationRetention.save(saved);
    },

    getStoragePolicy(): StorageSettings {
      assertOpen();
      return storagePolicy.get();
    },

    getStorageSettings(): Promise<StorageSettings> {
      assertOpen();
      return storagePolicy.refresh();
    },

    async updateStorageSettings(
      principal: AdminPrincipal,
      input: Record<string, unknown>,
    ): Promise<StorageSettings> {
      assertOpen();
      const validated = validateStorageSettingsUpdate(input);
      const saved = await store.updateStorageSettings(principal.admin, validated);
      storagePolicy.save(saved);
      return saved;
    },

    getSubjectImageConcurrency(): number {
      return dramaSettings.get();
    },

    getMaterialAuthSettings() {
      assertOpen();
      return store.readMaterialAuthSettings(materialAuth);
    },

    updateMaterialAuthSettings(principal: AdminPrincipal, input: Record<string, unknown>) {
      assertOpen();
      return store.updateMaterialAuthSettings(
        principal.admin,
        materialAuth,
        validateMaterialAuthUpdate(input),
      );
    },

    getDramaSettings() {
      assertOpen();
      return store.readDramaSettings();
    },

    updateDramaSettings(principal: AdminPrincipal, input: Record<string, unknown>) {
      assertOpen();
      const validated = validateDramaSettingsUpdate(input);
      return dramaSettings.save(() => store.updateDramaSettings(principal.admin, validated));
    },

    getSiteDisplaySettings() {
      assertOpen();
      return siteDisplay.refresh();
    },

    async updateSiteDisplaySettings(principal: AdminPrincipal, input: Record<string, unknown>) {
      assertOpen();
      const saved = await store.updateSiteDisplaySettings(
        principal.admin,
        validateSiteDisplayUpdate(input),
      );
      siteDisplay.save(saved);
      return saved;
    },

    createPublicSiteDisplayHandler(origins: readonly string[]) {
      return createSiteDisplayHandler(siteDisplay.get, origins);
    },

    getAuthPolicy(): AuthRuntimePolicy {
      return currentAuthPolicy;
    },

    getCustomProviderPolicy() {
      assertOpen();
      if (!customProviderPolicy)
        throw new AdminError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ADMIN_UNAVAILABLE');
      return store.readCustomProviderPolicy(customProviderPolicy);
    },

    updateCustomProviderPolicy(principal: AdminPrincipal, input: Record<string, unknown>) {
      assertOpen();
      if (!customProviderPolicy)
        throw new AdminError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ADMIN_UNAVAILABLE');
      const { expectedRevision, enabled, allowLoopback } = input;
      if (
        typeof expectedRevision !== 'number' ||
        !Number.isSafeInteger(expectedRevision) ||
        expectedRevision < 0 ||
        expectedRevision > MAX_PG_INT32 ||
        typeof enabled !== 'boolean' ||
        (allowLoopback !== undefined && typeof allowLoopback !== 'boolean') ||
        (!enabled && allowLoopback === true)
      )
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
      return store.updateCustomProviderPolicy(customProviderPolicy, principal.admin, {
        expectedRevision,
        enabled,
        ...(allowLoopback === undefined ? {} : { allowLoopback }),
      });
    },

    async getGlobalSettings(): Promise<AdminGlobalSettingsView> {
      assertOpen();
      const stored = await store.readGlobalAuthSettings();
      if ((stored?.revision ?? 0) >= currentAuthRevision) {
        currentAuthPolicy = stored ? { ...stored.auth } : defaultAuthPolicy();
        currentAuthRevision = stored?.revision ?? 0;
      }
      return formatGlobalSettingsView(stored);
    },

    async updateGlobalSettings(
      principal: AdminPrincipal,
      input: { expectedRevision?: unknown; auth?: unknown },
    ): Promise<AdminGlobalSettingsView> {
      assertOpen();
      const validated = validateGlobalSettingsUpdate(input);
      const saved = await store.updateGlobalAuthSettings(principal.admin, validated);
      if (saved.revision >= currentAuthRevision) {
        currentAuthPolicy = { ...saved.auth };
        currentAuthRevision = saved.revision;
      }
      return formatGlobalSettingsView(saved);
    },

    getOneLinkSsoPolicy(): OneLinkSsoRuntimePolicy {
      return currentOneLinkSsoPolicy;
    },

    async getOneLinkSso(): Promise<AdminOneLinkSsoView> {
      assertOpen();
      const stored = await store.readOneLinkSsoConfig(oneLinkSsoEnv);
      syncOneLinkSsoSnapshot(stored);
      return formatOneLinkSsoView(stored);
    },

    async updateOneLinkSso(
      principal: AdminPrincipal,
      input: { expectedRevision?: unknown; enabled?: unknown; expectedClientId?: unknown },
    ): Promise<AdminOneLinkSsoView> {
      assertOpen();
      const validated = validateOneLinkSsoUpdate(input);
      if (validated.enabled && !oneLinkSsoRuntime.configured) {
        throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ONELINK_SSO_NOT_CONFIGURED');
      }
      const saved = await store.updateOneLinkSsoConfig(principal.admin, oneLinkSsoEnv, {
        expectedRevision: validated.expectedRevision,
        enabled: validated.enabled,
        clientName: oneLinkSsoClientName,
        ...(validated.expectedClientId !== undefined
          ? { expectedClientId: validated.expectedClientId }
          : {}),
      });
      syncOneLinkSsoSnapshot(saved);
      return formatOneLinkSsoView(saved);
    },

    async registerOneLinkSso(principal: AdminPrincipal): Promise<AdminOneLinkSsoRegisterView> {
      assertOpen();
      const cfg = oneLinkSso?.config;
      if (!cfg) {
        throw new AdminError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ONELINK_SSO_UNAVAILABLE');
      }
      if (activeOneLinkRegister) {
        throw new AdminError(HTTP_STATUS.CONFLICT, 'ONELINK_REGISTER_IN_PROGRESS');
      }
      const task = (async (): Promise<AdminOneLinkSsoRegisterView> => {
        const result = await registerOneLinkSsoClient(cfg, {
          signal: cancellation.signal,
          ...(oneLinkSso?.registerTransport ? { transport: oneLinkSso.registerTransport } : {}),
        });
        assertOpen();
        const saved = await store.recordOneLinkSsoRegistration(
          principal.admin,
          oneLinkSsoEnv,
          cfg.clientName,
          result,
        );
        syncOneLinkSsoSnapshot(saved);
        const view = formatOneLinkSsoView(saved);
        if (result.kind === 'registered') {
          return {
            outcome: 'registered',
            upstreamCode: result.code,
            errorCode: null,
            traceId: result.traceId,
            ...view,
          };
        }
        if (result.kind === 'already_exists') {
          return {
            outcome: 'already_exists_trusted',
            upstreamCode: result.code,
            errorCode: null,
            traceId: result.traceId,
            ...view,
          };
        }
        return {
          outcome: result.kind,
          upstreamCode: result.code,
          errorCode: result.errorCode,
          traceId: result.traceId,
          ...view,
        };
      })();
      activeOneLinkRegister = task;
      try {
        return await task;
      } finally {
        if (activeOneLinkRegister === task) activeOneLinkRegister = null;
      }
    },

    close() {
      if (!closing) {
        cancellation.abort();
        unsubscribeProviders?.();
        unifiedModelsCache.close();
        dynamicModelsCache.close();
        templatesCache.close();
        candidatesCache.close();
        voiceLibraryCache.close();
        closing = (async () => {
          await Promise.allSettled([
            siteDisplay.close(),
            dramaSettings.close(),
            ...activeModelRequests,
            ...(activeOneLinkRegister ? [activeOneLinkRegister] : []),
            ...(activeVoiceSync.size
              ? [
                  (async () => {
                    const syncs = [...activeVoiceSync];
                    await Promise.allSettled(
                      syncs.map(async (sync) => {
                        try {
                          await store.cancelVoiceSyncJob(sync.jobId);
                        } catch {
                          /* already finalized */
                        }
                        await sync.promise;
                      }),
                    );
                  })(),
                ]
              : []),
          ]);
          await creationRetention.close();
          await storagePolicy.close();
          await store.close();
        })();
      }
      return closing;
    },
  };
}

export type AdminService = ReturnType<typeof createAdminService>;
