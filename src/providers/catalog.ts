import { resolveAudioRoute } from './onelink/audio.ts';
import { videoCapabilityModes, videoRouteRuntimeAvailable } from './onelink/video-route.ts';
import { categories, isModelDefaultUsage } from './contracts.ts';
import type {
  Category,
  ModelDefaultUsage,
  ModelDefaultView,
  ModelRecord,
  ModelPreference,
  PlatformCatalogModelRecord,
  PlatformRouteRecord,
  ProviderOperation,
  RoutedPlatformDefaultUsage,
  VerificationRecord,
} from './contracts.ts';
import type { ProviderCatalogState, ProviderRow, ProviderState } from './state.ts';
import { providerView } from './state.ts';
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

type PlatformRoute = ResolvedChatRoute | ResolvedImageRoute | ResolvedVideoRoute;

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
): string | null {
  if (!row) return 'PROVIDER_NOT_CONFIGURED';
  if (!row.enabled) return 'PROVIDER_DISABLED';
  if (row.credential_auth_state === 'rejected') return 'PROVIDER_AUTH_REJECTED';
  return null;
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
  usage: ModelDefaultUsage,
) {
  if (usage === 'chat') return resolveEffectiveChat(routes, id);
  if (usage === 'image') return resolveEffectiveImage(routes, id);
  return resolveEffectiveVideo(routes, id);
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
    (route.operation === 'image.generate' && !route.asyncReady) ||
    (route.operation === 'video.generate' && !videoReady(route, videoRuntime))
  )
    return 'ADAPTER_PENDING';
  return null;
}

function platformDefaultRouteError(route: PlatformRoute | undefined, videoRuntime: boolean) {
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

  let resolved = resolveUsageRoute([route], route.raw_model_id, usage);
  if (usage === 'chat' && !resolved && route.capability_metadata?.contextWindow !== undefined) {
    // An invalid window has its own error if the rest of the route is valid.
    const capabilityMetadata = { ...route.capability_metadata };
    delete capabilityMetadata.contextWindow;
    resolved = resolveChatRoute({ ...route, capability_metadata: capabilityMetadata });
  }
  return platformDefaultRouteError(resolved, true);
}

function videoReady(route: ResolvedVideoRoute, videoRuntime: boolean) {
  return videoRuntime && videoRouteRuntimeAvailable(route.route);
}

function buildAdaptationView<Route extends PlatformRoute>(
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
  return { row, models, catalog, routes, preferences, verifications, videoRuntime };
}

function* routedModelCandidates(context: CatalogContext, category?: Category) {
  for (const platform of context.catalog.values()) {
    if (!platform.user_visible) continue;
    const id = platform.raw_model_id;
    const declaration = context.routes
      .get(id)
      ?.find(
        (route) =>
          route.enabled &&
          isModelDefaultUsage(route.classification) &&
          (!category || route.classification === category),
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

/** The same snapshot decides the visible default and unbound chat selection. */
export function resolveModelDefault(
  state: ProviderCatalogState,
  usage: Category,
  videoRuntime: boolean,
) {
  const personalDefault = state.preferences.find((item) => item.usage === usage && item.is_default);
  const platformTarget = state.platform_defaults.find((item) => item.usage === usage);
  const target = personalDefault ?? platformTarget;
  if (!target) {
    const view: ModelDefaultView = {
      usage,
      modelRef: null,
      source: null,
      effective: false,
      unavailableReason: 'MODEL_DEFAULT_NOT_SET',
      platformModelRef: null,
    };
    return { view, model: undefined, route: undefined };
  }
  const platformModel =
    platformTarget &&
    state.catalog_models.find((item) => item.raw_model_id === platformTarget.raw_model_id);
  const platformModelRef = platformModel ? modelReference(platformModel.model_key) : null;
  const source = personalDefault ? 'user' : 'platform';
  const id = target.raw_model_id;
  const model =
    id === platformTarget?.raw_model_id
      ? platformModel
      : state.catalog_models.find((item) => item.raw_model_id === id);
  const supported = isModelDefaultUsage(usage);
  const key = supported
    ? model?.model_key
    : state.models.find((item) => item.raw_model_id === id)?.model_key;
  const preference =
    personalDefault ??
    state.preferences.find((item) => item.usage === usage && item.raw_model_id === id);
  const route = supported ? resolveUsageRoute(state.routes, id, usage) : undefined;
  const reason =
    providerReadinessError(state.id === null ? null : state) ??
    (!supported
      ? 'MODEL_USAGE_UNSUPPORTED'
      : !model?.user_visible
        ? 'MODEL_HIDDEN'
        : preference?.enabled === false
          ? 'MODEL_DISABLED'
          : source === 'platform'
            ? platformDefaultRouteError(route, videoRuntime)
            : platformRouteError(route, preference, videoRuntime));
  let modelRef = platformModelRef;
  if (personalDefault) {
    const currentRef = key ? modelReference(key) : null;
    // A catalog row recreated under the same raw ID can have a new public reference.
    modelRef =
      reason === null
        ? (currentRef ?? personalDefault.model_ref)
        : (personalDefault.model_ref ?? currentRef);
  }
  const view: ModelDefaultView = {
    usage,
    modelRef,
    source,
    effective: reason === null,
    unavailableReason: reason,
    platformModelRef,
  };
  return { view, model, route };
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
  const { row, routes, preferences, verifications, videoRuntime } = context;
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
  const providerError = providerReadinessError(row);
  const chatReason = providerError ?? platformRouteError(chat, chatPreference, videoRuntime);
  const imageReason = providerError ?? imageRouteReason;
  const videoReason = providerError ?? platformRouteError(video, videoPreference, videoRuntime);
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

/** Projection traverses one snapshot; per-model routes and usage preferences have bounded cardinality. */
export function catalogView(
  state: ProviderCatalogState,
  category?: Category,
  whitelist = false,
  videoRuntime = false,
) {
  const context = catalogContext(state, videoRuntime);
  const defaults = categories.map((usage) => resolveModelDefault(state, usage, videoRuntime).view);
  const items = new Map<string, ReturnType<typeof modelItem>>();
  for (const { platform, personal, declaration } of routedModelCandidates(context, category)) {
    const id = platform.raw_model_id;
    items.set(
      id,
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
  if (!category || !isModelDefaultUsage(category)) {
    for (const model of state.models) {
      const id = model.raw_model_id;
      if (id === null || items.has(id)) continue;
      const platform = context.catalog.get(id);
      if (platform ? !platform.user_visible : whitelist) continue;
      const declaration = context.routes
        .get(id)
        ?.find((route) => !isModelDefaultUsage(route.classification));
      const classification = declaration?.classification ?? platform?.category;
      if (
        !classification ||
        isModelDefaultUsage(classification) ||
        (category && category !== classification)
      )
        continue;
      items.set(
        id,
        modelItem(
          context,
          platform,
          model,
          declaration,
          classification,
          model.model_key,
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
  };
}
