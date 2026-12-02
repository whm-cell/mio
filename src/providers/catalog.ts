import { videoCapabilityModes, videoRouteRuntimeAvailable } from './onelink/video-route.ts';
import { categories } from './contracts.ts';
import type {
  Category,
  ModelRecord,
  ModelPreference,
  PlatformCatalogModelRecord,
  PlatformRouteRecord,
  ProviderOperation,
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

export function providerReadinessError(row: ProviderRow | null): string | null {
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

function platformUsage(usage: Category) {
  return usage === 'chat' || usage === 'image' || usage === 'video';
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

function defaultModelView(context: CatalogContext, usage: Category, preference?: ModelPreference) {
  if (!preference)
    return { usage, modelRef: null, effective: false, unavailableReason: 'MODEL_DEFAULT_NOT_SET' };
  const { row, models, routes, catalog, videoRuntime } = context;
  const id = preference.raw_model_id;
  const platform = catalog.get(id);
  const personal = models.get(id);
  const platformDefault = platformUsage(usage);
  const key = platformDefault ? platform?.model_key : personal?.model_key;
  const modelRef = key ? modelReference(key) : preference.model_ref;
  const modelRoutes = routes.get(id) ?? [];
  const route =
    usage === 'chat'
      ? resolveEffectiveChat(modelRoutes, id)
      : usage === 'image'
        ? resolveEffectiveImage(modelRoutes, id)
        : usage === 'video'
          ? resolveEffectiveVideo(modelRoutes, id)
          : undefined;
  const reason =
    providerReadinessError(row) ??
    (!platformDefault
      ? 'MODEL_USAGE_UNSUPPORTED'
      : !platform?.user_visible
        ? 'MODEL_HIDDEN'
        : preference.enabled
          ? platformRouteError(route, preference, videoRuntime)
          : 'MODEL_DISABLED');
  return { usage, modelRef, effective: reason === null, unavailableReason: reason };
}

function modelItem(
  context: CatalogContext,
  platform: PlatformCatalogModelRecord | undefined,
  personal: ModelRecord | undefined,
  declaration: PlatformRouteRecord | undefined,
  classification: Category,
  key: string,
  id: string,
  defaults: ReturnType<typeof defaultModelView>[],
) {
  const { row, routes, preferences, verifications, videoRuntime } = context;
  const modelRoutes = routes.get(id) ?? [];
  const chat = resolveEffectiveChat(modelRoutes, id);
  const image = resolveEffectiveImage(modelRoutes, id);
  const video = resolveEffectiveVideo(modelRoutes, id);
  const pref = preferences.get(id) ?? [];
  const chatPreference = pref.find((item) => item.usage === 'chat');
  const imagePreference = pref.find((item) => item.usage === 'image');
  const videoPreference = pref.find((item) => item.usage === 'video');
  const providerError = providerReadinessError(row);
  const chatReason = providerError ?? platformRouteError(chat, chatPreference, videoRuntime);
  const imageReason = providerError ?? platformRouteError(image, imagePreference, videoRuntime);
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
    name: personal?.display_name ?? displayLabel ?? id,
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
  const defaults = categories.map((usage) =>
    defaultModelView(
      context,
      usage,
      state.preferences.find((p) => p.usage === usage && p.is_default),
    ),
  );
  const items = new Map<string, ReturnType<typeof modelItem>>();
  for (const platform of state.catalog_models) {
    if (!platform.user_visible) continue;
    const id = platform.raw_model_id;
    const routes = context.routes.get(id) ?? [];
    const route = routes.find(
      (item) =>
        item.enabled &&
        platformUsage(item.classification) &&
        (!category || item.classification === category),
    );
    if (!route) continue;
    items.set(
      id,
      modelItem(
        context,
        platform,
        context.models.get(id),
        route,
        route.classification,
        platform.model_key,
        id,
        defaults,
      ),
    );
  }
  if (!category || !platformUsage(category)) {
    for (const model of state.models) {
      const id = model.raw_model_id;
      if (id === null || items.has(id)) continue;
      const platform = context.catalog.get(id);
      if (platform ? !platform.user_visible : whitelist) continue;
      const declaration = context.routes
        .get(id)
        ?.find((route) => !platformUsage(route.classification));
      const classification = declaration?.classification ?? platform?.category;
      if (
        !classification ||
        platformUsage(classification) ||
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
