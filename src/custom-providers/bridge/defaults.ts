import type { ImageRouteConfig } from '../../generations/image/contracts.ts';
import { resolveModelDefault } from '../../providers/catalog.ts';
import type { Category, ModelDefaultView, VideoRouteConfig } from '../../providers/contracts.ts';
import type { ProviderCatalogState } from '../../providers/state.ts';
import type {
  CustomProviderActiveDefault,
  CustomProviderModel,
  CustomProviderView,
} from '../storage/contracts.ts';
import { isCustomModelRunnable } from '../storage/contracts.ts';
import { customModelIdMatchKeys } from '../storage/model-ids.ts';
import type { CustomVoiceTemplate } from '../templates/voice.ts';

export type CustomModelGroup = {
  provider: CustomProviderView;
  models: CustomProviderModel[];
  imageRoutes: ReadonlyMap<string, ImageRouteConfig> | undefined;
  videoRoutes?: ReadonlyMap<string, VideoRouteConfig> | undefined;
  voiceRoutes?: ReadonlyMap<string, CustomVoiceTemplate> | undefined;
};
type DefaultCandidate = {
  providerKind: 'onelink' | 'custom';
  providerId: string;
  modelRef: string;
  reason: 'ADAPTER_PENDING' | null;
};

export function customMusicSelectable(provider: CustomProviderView, model: CustomProviderModel) {
  return provider.enabled && provider.hasKey && model.usage === 'music' && model.enabled;
}

function isSelectableCustomDefault(group: CustomModelGroup, model: CustomProviderModel) {
  return (
    (model.operation === 'image.generate' && group.imageRoutes?.has(model.modelKey) === true) ||
    group.videoRoutes?.has(model.modelKey) === true ||
    group.voiceRoutes?.has(model.modelKey) === true ||
    isCustomModelRunnable(group.provider, model) ||
    customMusicSelectable(group.provider, model)
  );
}

function customPlatformDefault(
  group: CustomModelGroup,
  models: readonly CustomProviderModel[],
  target: string,
) {
  const [fullName, name] = customModelIdMatchKeys(target);
  let match: CustomProviderModel | undefined;
  for (const model of models) {
    if (!isSelectableCustomDefault(group, model)) continue;
    const [fullModel, modelName] = customModelIdMatchKeys(model.rawModelId);
    if (fullModel === fullName) return model;
    if (name && name === modelName) match ??= model;
  }
  return match;
}

export function chooseProviderDefault(
  state: ProviderCatalogState,
  groups: readonly CustomModelGroup[],
  activeDefaults: readonly CustomProviderActiveDefault[],
  usage: Category,
  videoRuntime: boolean,
): ModelDefaultView {
  const { personal, platform, view: oneLinkView } = resolveModelDefault(state, usage, videoRuntime);
  const candidates: DefaultCandidate[] = [];
  if (
    state.id &&
    personal?.modelRef &&
    (personal.reason === null || (usage === 'music' && personal.reason === 'ADAPTER_PENDING'))
  ) {
    candidates.push({
      providerKind: 'onelink',
      providerId: state.id,
      modelRef: personal.modelRef,
      reason: personal.reason,
    });
  }
  let platformDefault: DefaultCandidate | undefined =
    state.id &&
    platform?.modelRef &&
    (platform.reason === null || (usage === 'music' && platform.reason === 'ADAPTER_PENDING'))
      ? {
          providerKind: 'onelink',
          providerId: state.id,
          modelRef: platform.modelRef,
          reason: platform.reason,
        }
      : undefined;
  const target = state.platform_defaults.find((item) => item.usage === usage)?.raw_model_id;
  for (const group of groups) {
    const { provider, models } = group;
    const matchingUsage = models.filter((model) => model.usage === usage);
    const personalModel = matchingUsage.find(
      (model) => model.isDefault && isSelectableCustomDefault(group, model),
    );
    if (personalModel) {
      candidates.push({
        providerKind: 'custom',
        providerId: provider.id,
        modelRef: personalModel.modelRef,
        reason: usage === 'music' ? 'ADAPTER_PENDING' : null,
      });
    }
    if (platformDefault === undefined && target !== undefined) {
      const platformModel = customPlatformDefault(group, matchingUsage, target);
      if (platformModel)
        platformDefault = {
          providerKind: 'custom',
          providerId: provider.id,
          modelRef: platformModel.modelRef,
          reason: usage === 'music' ? 'ADAPTER_PENDING' : null,
        };
    }
  }
  const active = activeDefaults.find((item) => item.usage === usage);
  const personalDefault =
    candidates.find(
      (candidate) =>
        candidate.providerId === active?.providerId &&
        candidate.providerKind === active.providerKind,
    ) ?? candidates[0];
  const selected = personalDefault ?? platformDefault;
  return {
    usage,
    modelRef: selected?.modelRef ?? null,
    source: personalDefault ? 'user' : platformDefault ? 'platform' : null,
    effective: selected?.reason === null,
    unavailableReason: selected
      ? selected.reason
      : oneLinkView.source === 'platform' && oneLinkView.unavailableReason === 'MODEL_USER_HIDDEN'
        ? 'MODEL_USER_HIDDEN'
        : 'MODEL_DEFAULT_NOT_SET',
    platformModelRef: platformDefault?.modelRef ?? oneLinkView.platformModelRef,
    personalFallback:
      !personalDefault && platformDefault?.providerKind === 'onelink'
        ? oneLinkView.personalFallback
        : null,
  };
}
