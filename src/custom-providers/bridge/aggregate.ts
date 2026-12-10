import { catalogView } from '../../providers/catalog.ts';
import { categories } from '../../providers/contracts.ts';
import type { Category, ModelDefaultView } from '../../providers/contracts.ts';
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

export async function readCustomCatalog(store: CustomProviderStore, ownerId: string) {
  const [providers, models, activeDefaults] = await Promise.all([
    store.listProviders(ownerId),
    store.listAllModels(ownerId),
    store.activeDefaults(ownerId),
  ]);
  const byProvider = new Map<string, CustomProviderModel[]>();
  for (const model of models) {
    const group = byProvider.get(model.providerId);
    if (group) group.push(model);
    else byProvider.set(model.providerId, [model]);
  }
  return {
    groups: providers.map((provider) => ({ provider, models: byProvider.get(provider.id) ?? [] })),
    activeDefaults,
  };
}

function customItem(
  provider: CustomProviderView,
  model: CustomProviderModel,
  runnable: boolean,
  defaults: readonly ModelDefaultView[],
) {
  const unavailableReason = runnable ? null : 'ADAPTER_PENDING';
  const metadata = model.capabilityMetadata;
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
    protocol: runnable ? model.driver : null,
    runnable,
    unavailableReason,
    enabled: model.enabled,
    isDefault: model.isDefault,
    adaptation: runnable
      ? {
          operation: 'chat',
          vendor: provider.displayName,
          profile: model.driver,
          implementation: 'implemented',
          declarationVersion: model.declarationVersion,
          source: 'custom',
          sourceKind: 'protocol-reference',
          sourceVersion: String(model.declarationVersion),
          metadata,
          verification: { status: 'unverified', at: null, evidence: null, testedTuple: null },
        }
      : null,
    image: {
      adaptation: null,
      parameters: null,
      enabled: false,
      runnable: false,
      unavailableReason: 'ADAPTER_PENDING',
    },
    video: {
      adaptation: null,
      modes: [],
      cancellation: { supported: false },
      enabled: false,
      runnable: false,
      unavailableReason: 'ADAPTER_PENDING',
    },
    ...(runnable && { reasoning: metadata.reasoning ?? { supported: false } }),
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
  const custom = groups.flatMap(({ provider, models }) =>
    models
      .filter((model) => category === undefined || model.usage === category)
      .flatMap((model) => {
        const runnable = isCustomModelRunnable(provider, model);
        return runnable || customMusicSelectable(provider, model)
          ? [customItem(provider, model, runnable, defaults)]
          : [];
      }),
  );
  return { items: [...onelink, ...custom], defaults, scenes: catalog.scenes };
}
