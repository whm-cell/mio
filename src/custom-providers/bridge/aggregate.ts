import type { ImageRouteConfig } from '../../generations/image/contracts.ts';
import { parseCustomProviderBaseUrl } from '../../integrations/outbound/http.ts';
import { catalogView } from '../../providers/catalog.ts';
import { categories } from '../../providers/contracts.ts';
import type { Category, ModelDefaultView, VideoRouteConfig } from '../../providers/contracts.ts';
import { videoCapabilityModes } from '../../providers/onelink/video-route.ts';
import { deriveImageParameterView } from '../../providers/onelink/router.ts';
import type { ProviderCatalogState } from '../../providers/state.ts';
import type {
  CustomProviderActiveDefault,
  CustomProviderModel,
  CustomProviderView,
} from '../storage/contracts.ts';
import { isCustomModelRunnable } from '../storage/contracts.ts';
import type { CustomProviderStore } from '../storage/index.ts';
import { chooseProviderDefault, customMusicSelectable } from './defaults.ts';
import type { CustomModelGroup } from './defaults.ts';
import { catalogCustomImageRoutes } from './image.ts';
import { catalogCustomVideoRoutes } from './video.ts';
import { catalogCustomAudioRoutes } from './audio.ts';
import type { CustomVoiceTemplate } from '../templates/voice.ts';

type CatalogOptions = { usage?: Category; videoRuntime?: boolean };

export async function readCustomModelGroups(
  store: CustomProviderStore,
  ownerId: string,
  allowLoopback: boolean,
  options: CatalogOptions = {},
) {
  const [providers, models] = await Promise.all([
    store.listProviders(ownerId),
    store.listAllModels(ownerId),
  ]);
  const byProvider = new Map<string, CustomProviderModel[]>();
  for (const model of models) {
    if (options.usage && options.usage !== model.usage) continue;
    const group = byProvider.get(model.providerId);
    if (group) group.push(model);
    else byProvider.set(model.providerId, [model]);
  }
  return providers.map((provider) => {
    const models = byProvider.get(provider.id) ?? [];
    const target = parseCustomProviderBaseUrl(provider.baseUrl);
    const available =
      provider.enabled &&
      provider.hasKey &&
      target.kind !== 'invalid' &&
      (target.kind !== 'loopback' || allowLoopback);
    return {
      provider,
      // Music is a saved preference without an outbound route.
      models: available ? models : models.filter((model) => model.usage === 'music'),
      imageRoutes: available ? catalogCustomImageRoutes(models) : undefined,
      videoRoutes: available && options.videoRuntime ? catalogCustomVideoRoutes(models) : undefined,
      voiceRoutes: available ? catalogCustomAudioRoutes(models) : undefined,
    };
  });
}

export async function readCustomCatalog(
  store: CustomProviderStore,
  ownerId: string,
  allowLoopback: boolean,
  options?: CatalogOptions,
) {
  const [groups, activeDefaults] = await Promise.all([
    readCustomModelGroups(store, ownerId, allowLoopback, options),
    store.activeDefaults(ownerId),
  ]);
  return { groups, activeDefaults };
}

function customItem(
  provider: CustomProviderView,
  model: CustomProviderModel,
  chatRunnable: boolean,
  imageRoute: ImageRouteConfig | undefined,
  videoRoute: VideoRouteConfig | undefined,
  voiceRoute: CustomVoiceTemplate | undefined,
  defaults: readonly ModelDefaultView[],
) {
  const unavailableReason = chatRunnable ? null : 'ADAPTER_PENDING';
  const metadata = model.capabilityMetadata;
  const adaptation = {
    operation: model.operation,
    vendor: provider.displayName,
    profile: model.driver,
    implementation: 'implemented',
    declarationVersion: model.declarationVersion,
    source: 'custom',
    sourceKind: 'protocol-reference',
    sourceVersion: String(model.declarationVersion),
    metadata,
    verification: { status: 'unverified', at: null, evidence: null, testedTuple: null },
  };
  return {
    providerId: provider.id,
    providerKind: 'custom' as const,
    providerName: provider.displayName,
    modelRef: model.modelRef,
    modelKey: model.modelKey,
    modelId: model.rawModelId,
    name: model.displayName,
    description: null,
    category: model.usage,
    classificationSource: 'custom',
    protocol: chatRunnable ? model.driver : null,
    runnable: chatRunnable,
    unavailableReason,
    enabled: model.enabled,
    isDefault: model.isDefault,
    adaptation: chatRunnable ? adaptation : null,
    image: {
      adaptation: imageRoute ? adaptation : null,
      parameters: imageRoute ? deriveImageParameterView(imageRoute) : null,
      enabled: imageRoute !== undefined,
      runnable: imageRoute !== undefined,
      unavailableReason: imageRoute ? null : 'ADAPTER_PENDING',
    },
    video: {
      adaptation: videoRoute ? adaptation : null,
      modes: videoRoute ? videoCapabilityModes(videoRoute, true) : [],
      cancellation: { supported: false },
      enabled: videoRoute !== undefined,
      runnable: videoRoute !== undefined,
      unavailableReason: videoRoute ? null : 'ADAPTER_PENDING',
    },
    voice: {
      enabled: voiceRoute !== undefined,
      runnable: voiceRoute !== undefined,
      generationAvailable: voiceRoute !== undefined,
      unavailableReason: voiceRoute ? null : 'ADAPTER_PENDING',
      adaptation: voiceRoute ? adaptation : null,
    },
    ...(chatRunnable && { reasoning: metadata.reasoning ?? { supported: false } }),
    ...(model.usage === 'music' && {
      music: { enabled: model.enabled, selectable: true, runnable: false, unavailableReason },
    }),
    preferences: [
      {
        usage: model.usage,
        enabled: model.enabled,
        isDefault: model.isDefault,
        effectiveDefault: defaults.some(
          (item) => item.modelRef === model.modelRef && item.effective,
        ),
      },
    ],
  };
}

export function aggregateCatalog(
  state: ProviderCatalogState,
  groups: readonly CustomModelGroup[],
  activeDefaults: readonly CustomProviderActiveDefault[],
  category: Category | undefined,
  whitelist: boolean,
  videoRuntime: boolean,
) {
  const catalog = catalogView(state, category, whitelist, videoRuntime);
  const defaultState = { ...state, catalogWhitelist: whitelist };
  const defaults = categories.map((usage) =>
    chooseProviderDefault(defaultState, groups, activeDefaults, usage, videoRuntime),
  );
  const onelink = catalog.items
    .filter((item) => {
      const available: Record<Category, boolean> = {
        chat: item.runnable,
        image: item.image.runnable,
        video: item.video.runnable,
        voice: item.voice?.runnable ?? false,
        music: item.music?.selectable ?? false,
      };
      return category === undefined ? Object.values(available).some(Boolean) : available[category];
    })
    .map((item) => ({
      ...item,
      preferences: item.preferences.map((pref) => ({
        ...pref,
        effectiveDefault: defaults.some(
          (value) =>
            value.usage === pref.usage && value.modelRef === item.modelRef && value.effective,
        ),
      })),
      providerId: catalog.provider!.id,
      providerKind: 'onelink' as const,
      providerName: 'OneLinkAI',
    }));
  const custom = groups.flatMap(({ provider, models, imageRoutes, videoRoutes, voiceRoutes }) =>
    models
      .filter((model) => category === undefined || model.usage === category)
      .flatMap((model) => {
        const chatRunnable = isCustomModelRunnable(provider, model);
        const imageRoute =
          model.operation === 'image.generate' ? imageRoutes?.get(model.modelKey) : undefined;
        const videoRoute = videoRoutes?.get(model.modelKey);
        const voiceRoute = voiceRoutes?.get(model.modelKey);
        return chatRunnable ||
          imageRoute ||
          videoRoute ||
          voiceRoute ||
          customMusicSelectable(provider, model)
          ? [
              customItem(
                provider,
                model,
                chatRunnable,
                imageRoute,
                videoRoute,
                voiceRoute,
                defaults,
              ),
            ]
          : [];
      }),
  );
  return { items: [...onelink, ...custom], defaults, scenes: catalog.scenes };
}
