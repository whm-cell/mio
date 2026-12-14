import { videoCapabilityModes } from './onelink/video-route.ts';
import { SMART_UPSCALE_SIZES } from '../generations/image/contracts.ts';
import type { ImageRouteConfig } from '../generations/image/contracts.ts';
import { categories } from './contracts.ts';
import type {
  Category,
  ModelDefaultView,
  ModelRecord,
  ModelPreference,
  PlatformCatalogModelRecord,
  PlatformDefaultTarget,
  PlatformRouteRecord,
  ProviderOperation,
  ProviderReadinessFailure,
  SceneAvailabilityView,
  VerificationRecord,
} from './contracts.ts';
import type { ProviderCatalogState, ProviderRow, ProviderState } from './state.ts';
import { providerView } from './state.ts';
import { resolveAudioRoute } from './onelink/audio.ts';
import {
  deriveImageParameterView,
  resolveChatRoute,
  resolveImageRoute,
  resolveVideoRoute,
  resolveVerificationView,
} from './onelink/router.ts';
import type {
  ResolvedChatRoute,
  ResolvedImageRoute,
  ResolvedVideoRoute,
} from './onelink/router.ts';
import {
  DYNAMIC_SCENE_REGISTRY,
  platformDefaultRouteError,
  platformRouteError,
  readySceneBindingModels,
  videoReady,
} from './scene-routing.ts';
import type { SceneBindingRecord } from './scene-routing.ts';

export { platformDefaultDeclarationError, platformRouteError } from './scene-routing.ts';

type PlatformRoute = ResolvedChatRoute | ResolvedImageRoute | ResolvedVideoRoute;
type CatalogAdaptation =
  | PlatformRoute
  | (NonNullable<ReturnType<typeof resolveAudioRoute>> & {
      vendor: string;
      capabilityMetadata: Record<string, never>;
    });

export const modelReference = (key: string) => `onelink:model:${key}`;

export function legacyReference(ref: string): { usage: Category; id: string } | null {
  const match = /^onelink:(chat|image|video|voice|music):(.+)$/s.exec(ref);
  return match ? { usage: match[1] as Category, id: match[2]! } : null;
}

export function modelReferenceKey(ref: string): string | null {
  return /^onelink:model:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(ref)
    ? ref.slice('onelink:model:'.length)
    : null;
}

export function findModel(models: ModelRecord[], ref: string): ModelRecord | undefined {
  const legacy = legacyReference(ref);
  return models.find((model) =>
    legacy
      ? model.raw_model_id === legacy.id
      : modelReference(model.model_key) === ref || model.legacy_ref === ref,
  );
}

export function providerReadinessError(
  row: Pick<ProviderRow, 'enabled' | 'credential_auth_state'> | null,
): ProviderReadinessFailure | null {
  if (!row) return 'PROVIDER_NOT_CONFIGURED';
  if (!row.enabled) return 'PROVIDER_DISABLED';
  if (row.credential_auth_state === 'rejected') return 'PROVIDER_AUTH_REJECTED';
  return null;
}

export function scenePreflightError(
  row: Parameters<typeof providerReadinessError>[0],
  binding: SceneBindingRecord | undefined,
) {
  return providerReadinessError(row) ?? (binding?.enabled === true ? null : 'SCENE_NOT_ENABLED');
}

export function platformModelError(state: ProviderState, ref: string): string | null {
  const providerError = providerReadinessError(state);
  if (providerError) return providerError;
  if (state.catalog_models[0]?.user_visible) return null;
  const personal = state.models[0];
  if (personal?.unavailable_reason) return personal.unavailable_reason;
  // Public UUIDs are opaque. An absent UUID can be a deleted platform model or another owner's UUID.
  return personal || modelReferenceKey(ref) || legacyReference(ref)
    ? 'MODEL_HIDDEN'
    : 'MODEL_NOT_FOUND';
}

function discoveredCurrent(row: ProviderRow | null, model?: ModelRecord) {
  return (
    row !== null &&
    model?.membership_state === 'current' &&
    model.credential_version === row.credential_version &&
    model.catalog_version === row.catalog_version
  );
}

export function voiceMembershipError(
  row: ProviderRow,
  model: ModelRecord | undefined,
  catalogModel: PlatformCatalogModelRecord | undefined,
  whitelist: boolean,
): string | null {
  const providerError = providerReadinessError(row);
  if (providerError) return providerError;
  if (row.catalog_version === null || row.catalog_credential_version !== row.credential_version)
    return 'MODEL_CATALOG_NOT_DISCOVERED';
  if (!model) return 'MODEL_NOT_FOUND';
  if (catalogModel ? !catalogModel.user_visible : whitelist) return 'MODEL_HIDDEN';
  if (model.unavailable_reason) return model.unavailable_reason;
  return discoveredCurrent(row, model) ? null : 'MODEL_REMOVED';
}

export function voiceTtsAvailability(
  row: ProviderRow | null,
  model: ModelRecord | undefined,
  platform: PlatformCatalogModelRecord | undefined,
  definition: PlatformRouteRecord | undefined,
  whitelist: boolean,
  enabled = true,
) {
  let adaptation;
  if (definition) {
    const resolved = resolveAudioRoute(definition, 'tts');
    adaptation = resolved && {
      ...resolved,
      vendor: definition.vendor,
      capabilityMetadata: {},
    };
  }
  const membership = row
    ? voiceMembershipError(row, model, platform, whitelist)
    : 'PROVIDER_NOT_CONFIGURED';
  const reason =
    platform?.user_visible &&
    (membership === 'MODEL_NOT_FOUND' ||
      (membership === 'MODEL_REMOVED' && model?.first_seen_at === null))
      ? 'MODEL_CATALOG_NOT_DISCOVERED'
      : (membership ??
        (!enabled
          ? 'MODEL_DISABLED'
          : definition?.enabled === false
            ? 'MODEL_ROUTE_DISABLED'
            : adaptation
              ? null
              : 'ADAPTER_PENDING'));
  return { adaptation, reason };
}

function operationRoute(
  routes: readonly PlatformRouteRecord[],
  id: string,
  operation: ProviderOperation,
) {
  return routes.find((route) => route.raw_model_id === id && route.operation === operation);
}

export function resolveEffectiveChat(routes: readonly PlatformRouteRecord[], id: string) {
  const route = operationRoute(routes, id, 'chat');
  return route && resolveChatRoute(route);
}

export function resolveEffectiveImage(routes: readonly PlatformRouteRecord[], id: string) {
  const route = operationRoute(routes, id, 'image.generate');
  return route && resolveImageRoute(route);
}

export function resolveEffectiveVideo(routes: readonly PlatformRouteRecord[], id: string) {
  const route = operationRoute(routes, id, 'video.generate');
  return route && resolveVideoRoute(route);
}

export function resolveUsageRoute(
  routes: readonly PlatformRouteRecord[],
  id: string,
  usage: Exclude<Category, 'voice' | 'music'>,
) {
  if (usage === 'chat') return resolveEffectiveChat(routes, id);
  if (usage === 'image') return resolveEffectiveImage(routes, id);
  return resolveEffectiveVideo(routes, id);
}

function buildAdaptationView<Route extends CatalogAdaptation>(
  row: ProviderRow | null,
  verification: VerificationRecord | undefined,
  route: Route | undefined,
  implementation: 'implemented' | 'pending' = 'implemented',
) {
  if (!route) return null;
  const profile: Route['profile'] = route.profile;
  return {
    operation: route.operation,
    vendor: route.vendor,
    profile,
    implementation,
    declarationVersion: route.declarationVersion,
    source: route.source,
    sourceKind: route.sourceKind,
    sourceVersion: route.sourceVersion,
    metadata: route.capabilityMetadata,
    verification: resolveVerificationView({
      verification: implementation === 'implemented' ? verification : undefined,
      operation: route.operation,
      declarationVersion: route.declarationVersion,
      profile: route.profile,
      credentialVersion: row?.credential_version ?? null,
      catalogVersion: row?.catalog_version ?? null,
    }),
  };
}

type CatalogContext = ReturnType<typeof catalogContext>;
function catalogContext(state: ProviderCatalogState, videoRuntime: boolean) {
  const row = state.id === null ? null : state;
  const models = new Map(state.models.map((model) => [model.raw_model_id, model]));
  const catalog = new Map(state.catalog_models.map((model) => [model.raw_model_id, model]));
  const routes = new Map<string, PlatformRouteRecord[]>();
  for (const route of state.routes) {
    const group = routes.get(route.raw_model_id) ?? [];
    group.push(route);
    routes.set(route.raw_model_id, group);
  }
  const preferences = new Map<string, ModelPreference[]>();
  for (const preference of state.preferences) {
    const group = preferences.get(preference.raw_model_id) ?? [];
    group.push(preference);
    preferences.set(preference.raw_model_id, group);
  }
  const verifications = new Map(
    state.verifications?.map((item) => [`${item.raw_model_id}\0${item.operation}`, item]),
  );
  return {
    row,
    models,
    catalog,
    routes,
    preferences,
    verifications,
    videoRuntime,
    whitelist: Boolean(state.catalogWhitelist),
  };
}

export function isUsageHidden(preferences: readonly ModelPreference[], usage: Category) {
  return preferences.some((pref) => pref.usage === usage && pref.hidden_credential_version != null);
}

/** Per-model visibility only: no account readiness, defaults or response projection. */
export function hasVisibleModelUsage(
  platform: PlatformCatalogModelRecord | undefined,
  personal: ModelRecord | undefined,
  routes: readonly PlatformRouteRecord[],
  preferences: readonly ModelPreference[],
  whitelist: boolean,
  usage?: Category,
): boolean {
  if (platform ? !platform.user_visible : whitelist) return false;
  const visible = (category: Category) => !isUsageHidden(preferences, category);
  if ((!usage || usage === 'music') && platform?.category === 'music' && visible('music'))
    return true;
  if (
    (!usage || usage === 'voice') &&
    personal?.raw_model_id &&
    visible('voice') &&
    (routes.find((route) => route.classification === 'voice')?.classification ??
      platform?.category) === 'voice'
  )
    return true;
  return Boolean(
    platform &&
    routes.some(
      (route) =>
        route.enabled &&
        route.classification !== 'voice' &&
        route.classification !== 'music' &&
        (!usage || route.classification === usage) &&
        visible(route.classification),
    ),
  );
}

function* routedModelCandidates(context: CatalogContext, category?: Category) {
  for (const platform of context.catalog.values()) {
    const id = platform.raw_model_id;
    const declaration = context.routes
      .get(id)
      ?.find(
        (route) =>
          route.classification !== 'voice' &&
          route.classification !== 'music' &&
          (!category || route.classification === category) &&
          hasVisibleModelUsage(
            platform,
            context.models.get(id),
            [route],
            context.preferences.get(id) ?? [],
            context.whitelist,
            route.classification,
          ),
      );
    if (declaration) yield { platform, personal: context.models.get(id), declaration };
  }
}

function modelDisplayName(
  id: string,
  personal: ModelRecord | undefined,
  platform: PlatformCatalogModelRecord | undefined,
) {
  return personal?.display_name ?? platform?.display_label ?? id;
}

function catalogImageCandidate(context: CatalogContext, id: string) {
  const image = resolveEffectiveImage(context.routes.get(id) ?? [], id);
  const preference = context.preferences.get(id)?.find((item) => item.usage === 'image');
  return {
    image,
    preference,
    reason: platformRouteError(image, preference, context.videoRuntime),
  };
}

/** The DSH model list exposes wire capabilities shared by every image provider. */
export function imageModelListItem(
  model: { modelRef: string; modelId: string; name: string },
  route: ImageRouteConfig,
) {
  const { paramSpec, requestDefaults, requiresAsync } = route;
  return {
    ...model,
    vendor: route.vendor,
    driver: route.driver,
    supportedOperations: [...paramSpec.supportedOperations],
    requiresAsync,
    maxN: paramSpec.maxN,
    allowExplicitN: paramSpec.allowExplicitN !== false,
    allowedSizes: paramSpec.allowedSizes ? [...paramSpec.allowedSizes] : null,
    defaultSize: requestDefaults.defaultSize ?? null,
    allowCustomDimensions: paramSpec.allowCustomDimensions,
    allowedAspectRatios: [...paramSpec.allowedAspectRatios],
    maxReferenceImages: paramSpec.maxReferenceImages,
    allowGenerateReferences: paramSpec.allowGenerateReferences,
    allowMaskPng: paramSpec.allowMaskPng,
    allowedQualities: [...paramSpec.allowedQualities],
    allowedBackgrounds: [...paramSpec.allowedBackgrounds],
    allowedOutputFormats: [...paramSpec.allowedOutputFormats],
  };
}

export function runnableImageModelCandidates(state: ProviderCatalogState, videoRuntime: boolean) {
  const context = catalogContext(state, videoRuntime);
  const candidates = [];
  for (const { platform, personal } of routedModelCandidates(context, 'image')) {
    const modelId = platform.raw_model_id;
    const { image, reason } = catalogImageCandidate(context, modelId);
    if (image && reason === null)
      candidates.push({
        modelRef: modelReference(platform.model_key),
        modelId,
        name: modelDisplayName(modelId, personal, platform),
        image,
      });
  }
  return candidates;
}

/** The same projection serves the catalog, unbound chat and the TTS model list. */
export function resolveModelDefault(
  state: ProviderCatalogState,
  usage: Category,
  videoRuntime: boolean,
) {
  const row = state.id === null ? null : state;
  const accountError = providerReadinessError(row);
  const personalDefault = state.preferences.find((item) => item.usage === usage && item.is_default);
  const platformTarget = state.platform_defaults.find((item) => item.usage === usage);
  const qualifies = (reason: string | null) =>
    reason === null || (usage === 'music' && reason === 'ADAPTER_PENDING');
  const candidate = (target: ModelPreference | PlatformDefaultTarget | undefined) => {
    if (!target) return;
    const id = target.raw_model_id;
    const saved = 'is_default' in target ? target : undefined;
    const model = state.catalog_models.find((item) => item.raw_model_id === id);
    const preference =
      saved ?? state.preferences.find((item) => item.usage === usage && item.raw_model_id === id);
    const personal =
      usage === 'voice' ? state.models.find((item) => item.raw_model_id === id) : undefined;
    const route =
      usage === 'voice' || usage === 'music'
        ? undefined
        : resolveUsageRoute(state.routes, id, usage);
    const whitelist = Boolean(state.catalogWhitelist);
    let key = model?.model_key;
    let reason: string | null = accountError;
    if (usage === 'voice') {
      const visible = model ? model.user_visible : !whitelist;
      if (!visible) key = undefined;
      else if (personal && (saved || personal.first_seen_at !== null)) key = personal.model_key;
      const voiceReason = voiceTtsAvailability(
        row,
        personal,
        model,
        operationRoute(state.routes, id, 'audio.tts'),
        whitelist,
        preference?.enabled,
      ).reason;
      reason ??=
        voiceReason === 'MODEL_DISABLED' && preference?.hidden_credential_version != null
          ? 'MODEL_USER_HIDDEN'
          : voiceReason;
    } else {
      if (usage === 'music' && !model?.user_visible) key = undefined;
      reason ??= !model?.user_visible
        ? 'MODEL_HIDDEN'
        : usage === 'music' && model.category !== 'music'
          ? 'MODEL_USAGE_UNSUPPORTED'
          : preference?.hidden_credential_version != null
            ? 'MODEL_USER_HIDDEN'
            : preference?.enabled === false
              ? 'MODEL_DISABLED'
              : usage === 'music'
                ? 'ADAPTER_PENDING'
                : saved
                  ? platformRouteError(route, preference, videoRuntime)
                  : platformDefaultRouteError(route, videoRuntime);
    }
    const currentRef = key ? modelReference(key) : null;
    // A recreated catalog row can have a new reference while the old selection is unavailable.
    const modelRef = saved
      ? qualifies(reason)
        ? (currentRef ?? saved.model_ref)
        : (saved.model_ref ?? currentRef)
      : currentRef;
    return {
      model,
      route,
      reason,
      modelRef,
      source: saved ? ('user' as const) : ('platform' as const),
    };
  };
  const platform = candidate(platformTarget);
  const personal = candidate(personalDefault);
  const personalFallback =
    personal?.reason && !qualifies(personal.reason) && platform && qualifies(platform.reason)
      ? { modelRef: personal.modelRef, unavailableReason: personal.reason }
      : null;
  const selected = personalFallback ? platform : (personal ?? platform);
  const view: ModelDefaultView = {
    usage,
    modelRef: selected?.modelRef ?? null,
    source: selected?.source ?? null,
    effective: selected?.reason === null,
    unavailableReason: selected ? selected.reason : (accountError ?? 'MODEL_DEFAULT_NOT_SET'),
    platformModelRef: platform?.modelRef ?? null,
    personalFallback,
  };
  return { view, model: selected?.model, route: selected?.route, personal, platform };
}

function modelItem(
  context: CatalogContext,
  platform: PlatformCatalogModelRecord | undefined,
  personal: ModelRecord | undefined,
  declaration: PlatformRouteRecord | undefined,
  classification: Category,
  key: string,
  id: string,
  defaults: ModelDefaultView[],
) {
  const { row, routes, preferences, verifications, videoRuntime, whitelist } = context;
  const modelRoutes = routes.get(id) ?? [];
  const chat = resolveEffectiveChat(modelRoutes, id);
  const {
    image,
    preference: imagePreference,
    reason: imageRouteReason,
  } = catalogImageCandidate(context, id);
  const video = resolveEffectiveVideo(modelRoutes, id);
  const pref = preferences.get(id) ?? [];
  const chatPreference = pref.find((item) => item.usage === 'chat');
  const videoPreference = pref.find((item) => item.usage === 'video');
  const voiceEnabled = pref.find((item) => item.usage === 'voice')?.enabled ?? true;
  const musicEnabled = pref.find((item) => item.usage === 'music')?.enabled ?? true;
  const providerError = providerReadinessError(row);
  const chatReason = providerError ?? platformRouteError(chat, chatPreference, videoRuntime);
  const imageReason = providerError ?? imageRouteReason;
  const videoReason = providerError ?? platformRouteError(video, videoPreference, videoRuntime);
  const voice =
    classification === 'voice'
      ? voiceTtsAvailability(
          row,
          personal,
          platform,
          operationRoute(modelRoutes, id, 'audio.tts'),
          whitelist,
          voiceEnabled,
        )
      : undefined;
  const musicReason = providerError ?? (musicEnabled ? 'ADAPTER_PENDING' : 'MODEL_DISABLED');
  const modelRef = modelReference(key);
  const displayLabel = platform?.display_label ?? null;
  const supplierMetadata =
    personal && personal.metadata_source !== null
      ? personal.supplier_metadata
      : (platform?.supplier_metadata ?? {});
  const supplierDescription = supplierMetadata.description;
  const videoImplemented = video ? videoReady(video, videoRuntime) : false;
  return {
    modelRef,
    modelKey: key,
    modelId: id,
    name: modelDisplayName(id, personal, platform),
    description:
      personal?.description_override ??
      platform?.description ??
      (typeof supplierDescription === 'string' && supplierDescription
        ? supplierDescription
        : displayLabel),
    nameOverride: personal?.display_name ?? null,
    descriptionOverride: personal?.description_override ?? null,
    category: classification,
    classificationSource: declaration
      ? `route:${declaration.source}@${declaration.source_version}`
      : `catalog:${platform!.origin_source}`,
    supplierMetadata,
    supplierMetadataSource: personal?.metadata_source ?? null,
    membership: personal?.membership_state ?? 'historical',
    credentialVersion: personal?.credential_version ?? null,
    catalogVersion: personal?.catalog_version ?? null,
    firstSeenAt: personal?.first_seen_at ?? null,
    lastSeenAt: personal?.last_seen_at ?? null,
    legacyRef: personal?.legacy_ref ?? null,
    discovered: discoveredCurrent(row, personal),
    curated: false,
    callNotes: platform?.call_notes ?? null,
    adaptation: buildAdaptationView(row, verifications.get(`${id}\0chat`), chat),
    image: {
      adaptation: buildAdaptationView(row, verifications.get(`${id}\0image.generate`), image),
      parameters: image?.asyncReady ? deriveImageParameterView(image.route) : null,
      enabled: imagePreference?.enabled ?? true,
      runnable: imageReason === null,
      unavailableReason: imageReason,
    },
    video: {
      adaptation: buildAdaptationView(
        row,
        verifications.get(`${id}\0video.generate`),
        video,
        videoImplemented ? 'implemented' : 'pending',
      ),
      modes: video ? videoCapabilityModes(video.route, videoImplemented) : [],
      cancellation: { supported: false as const },
      enabled: videoPreference?.enabled ?? true,
      runnable: videoReason === null,
      unavailableReason: videoReason,
    },
    ...(voice && {
      voice: {
        adaptation: buildAdaptationView(
          row,
          verifications.get(`${id}\0audio.tts`),
          voice.adaptation,
        ),
        enabled: voiceEnabled,
        runnable: voice.reason === null,
        unavailableReason: voice.reason,
      },
    }),
    ...(classification === 'music' && {
      music: {
        enabled: musicEnabled,
        selectable: musicReason === 'ADAPTER_PENDING',
        runnable: false as const,
        unavailableReason: musicReason,
      },
    }),
    preferences: pref.map((item) => ({
      usage: item.usage,
      enabled: item.enabled,
      isDefault: item.is_default,
      effectiveDefault: defaults.some(
        (value) => value.usage === item.usage && value.modelRef === modelRef && value.effective,
      ),
    })),
    enabled: chatPreference?.enabled ?? true,
    isDefault: chatPreference?.is_default ?? false,
    protocol: chat?.profile ?? null,
    ...(classification === 'chat'
      ? { reasoning: chat?.capabilityMetadata.reasoning ?? { supported: false as const } }
      : {}),
    runnable: chatReason === null,
    unavailableReason: chatReason,
  };
}

function catalogSceneViews(
  row: ProviderRow | null,
  bindings: readonly SceneBindingRecord[],
  videoRuntime: boolean,
): Record<string, SceneAvailabilityView> {
  const bySceneKey = new Map(bindings.map((binding) => [binding.scene_key, binding]));
  const scenes: Record<string, SceneAvailabilityView> = {};
  for (const scene of DYNAMIC_SCENE_REGISTRY) {
    const binding = bySceneKey.get(scene.sceneKey);
    const reason = scenePreflightError(row, binding);
    if (reason) {
      scenes[scene.sceneKey] = { available: false, reason };
      continue;
    }
    const ready = readySceneBindingModels(binding!, scene, videoRuntime);
    if (scene.sceneKey === 'image.smart_upscale') {
      const sizes = new Set(
        Array.from(ready, ({ route }) => route.param_spec?.allowedSizes ?? []).flat(),
      );
      const supportedSizes = SMART_UPSCALE_SIZES.filter((size) => sizes.has(size));
      scenes[scene.sceneKey] = supportedSizes.length
        ? { available: true, supportedSizes }
        : { available: false, reason: 'SCENE_MODEL_UNAVAILABLE' };
    } else {
      scenes[scene.sceneKey] = ready.next().done
        ? { available: false, reason: 'SCENE_MODEL_UNAVAILABLE' }
        : { available: true };
    }
  }
  return scenes;
}

/** Projection traverses one snapshot; per-model routes and usage preferences have bounded cardinality. */
export function catalogView(
  state: ProviderCatalogState,
  category?: Category,
  whitelist = false,
  videoRuntime = false,
) {
  const snapshot = { ...state, catalogWhitelist: whitelist };
  const context = catalogContext(snapshot, videoRuntime);
  const defaults = categories.map(
    (usage) => resolveModelDefault(snapshot, usage, videoRuntime).view,
  );
  const items = new Map<string, ReturnType<typeof modelItem>>();
  for (const { platform, personal, declaration } of routedModelCandidates(context, category)) {
    const id = platform.raw_model_id;
    items.set(
      platform.model_key,
      modelItem(
        context,
        platform,
        personal,
        declaration,
        declaration.classification,
        platform.model_key,
        id,
        defaults,
      ),
    );
  }
  if (!category || category === 'voice') {
    for (const model of state.models) {
      const id = model.raw_model_id;
      if (id === null) continue;
      const platform = context.catalog.get(id);
      if (
        !hasVisibleModelUsage(
          platform,
          model,
          context.routes.get(id) ?? [],
          context.preferences.get(id) ?? [],
          context.whitelist,
          'voice',
        )
      )
        continue;
      const declaration = context.routes.get(id)?.find((route) => route.classification === 'voice');
      items.set(
        model.model_key,
        modelItem(context, platform, model, declaration, 'voice', model.model_key, id, defaults),
      );
    }
  }
  if (!category || category === 'music') {
    for (const platform of context.catalog.values()) {
      const id = platform.raw_model_id;
      if (
        !hasVisibleModelUsage(
          platform,
          context.models.get(id),
          context.routes.get(id) ?? [],
          context.preferences.get(id) ?? [],
          context.whitelist,
          'music',
        )
      )
        continue;
      items.set(
        platform.model_key,
        modelItem(
          context,
          platform,
          context.models.get(id),
          undefined,
          'music',
          platform.model_key,
          id,
          defaults,
        ),
      );
    }
  }
  return {
    provider: context.row ? providerView(context.row) : null,
    items: [...items.values()],
    defaults,
    scenes: catalogSceneViews(context.row, state.scene_bindings ?? [], videoRuntime),
  };
}
