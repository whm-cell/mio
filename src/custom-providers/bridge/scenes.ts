import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { ImageRouteConfig } from '../../generations/image/contracts.ts';
import { SMART_UPSCALE_SIZES } from '../../generations/image/contracts.ts';
import { ProviderError } from '../../providers/contracts.ts';
import type {
  ModelDefaultView,
  ProviderOperation,
  ProviderPrincipal,
  SceneAvailabilityView,
  SceneImageAdmissionSnapshot,
  SceneUnavailableReason,
} from '../../providers/contracts.ts';
import {
  DYNAMIC_SCENE_REGISTRY,
  imageRouteSupportsScene,
  MASKED_EDIT_ONELINK_MESSAGE,
} from '../../providers/scene-routing.ts';
import type {
  CustomSceneRouteResolution,
  DynamicSceneDefinition,
  SceneBindingRecord,
  SceneRouteResolution,
} from '../../providers/scene-routing.ts';
import { sceneRouteError } from '../../providers/service.ts';
import type { ProviderService } from '../../providers/service.ts';
import { CUSTOM_MODEL_PREFIX } from '../../providers/model-ref.ts';
import type { ProviderStore } from '../../providers/store.ts';
import type { CustomProviderModel, CustomProviderView } from '../storage/contracts.ts';
import type { CustomProviderStore } from '../storage/index.ts';
import { readCustomCatalog } from './aggregate.ts';
import { chooseProviderDefault } from './defaults.ts';
import type { CustomModelGroup } from './defaults.ts';

function oneLinkOnly(scene: DynamicSceneDefinition) {
  return scene.domain === 'chat' || scene.sceneKey === 'image.inpaint';
}

function missingOneLink(reason: SceneUnavailableReason) {
  return reason === 'PROVIDER_NOT_CONFIGURED' || reason === 'PROVIDER_DISABLED';
}

function resolveCustomScene(
  scene: DynamicSceneDefinition,
  binding: SceneBindingRecord | undefined,
  groups: readonly CustomModelGroup[],
  imageDefault: ModelDefaultView,
  oneLinkReason: SceneUnavailableReason,
):
  | { provider: CustomProviderView; resolution: CustomSceneRouteResolution }
  | { resolution: { ok: false; code: SceneUnavailableReason } } {
  const hasEnabledCustomProvider = groups.some(({ provider }) => provider.enabled);
  if (oneLinkOnly(scene) || scene.domain !== 'image') {
    const code =
      oneLinkOnly(scene) && missingOneLink(oneLinkReason) && hasEnabledCustomProvider
        ? 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED'
        : oneLinkReason;
    return { resolution: { ok: false, code } };
  }
  if (binding?.enabled !== true)
    return {
      resolution: {
        ok: false,
        code: hasEnabledCustomProvider ? 'SCENE_NOT_ENABLED' : oneLinkReason,
      },
    };
  let selected:
    { group: CustomModelGroup; model: CustomProviderModel; route: ImageRouteConfig } | undefined;
  if (scene.sceneKey === 'image.outpaint') {
    for (const group of groups) {
      const model = group.models.find((model) => {
        if (model.operation !== 'image.outpaint') return false;
        const route = group.imageRoutes?.get(model.modelKey);
        return route !== undefined && imageRouteSupportsScene(route, scene, 'custom');
      });
      if (model) {
        selected = { group, model, route: group.imageRoutes!.get(model.modelKey)! };
        break;
      }
    }
  }
  if (
    !selected &&
    imageDefault.effective &&
    imageDefault.modelRef?.startsWith(CUSTOM_MODEL_PREFIX)
  ) {
    for (const group of groups) {
      const model = group.models.find((model) => model.modelRef === imageDefault.modelRef);
      const route = model && group.imageRoutes?.get(model.modelKey);
      if (model && route && imageRouteSupportsScene(route, scene, 'custom')) {
        selected = { group, model, route };
        break;
      }
    }
  }
  if (selected) {
    const { group, model, route } = selected;
    return {
      provider: group.provider,
      resolution: {
        ok: true,
        scene,
        revision: binding.revision,
        providerKind: 'custom',
        providerName: group.provider.displayName,
        candidates: [
          {
            rawModelId: model.rawModelId,
            modelName: model.displayName,
            modelKey: model.modelKey,
            modelRef: model.modelRef,
            priority: 0,
            isFallback: false,
            route,
            capabilityMetadata: model.capabilityMetadata,
            adaptationVersion: model.declarationVersion,
          },
        ],
      },
    };
  }
  const code = hasEnabledCustomProvider ? 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED' : oneLinkReason;
  return { resolution: { ok: false, code } };
}

export function projectSceneSources(
  platformViews: Readonly<Record<string, SceneAvailabilityView>>,
  bindings: readonly SceneBindingRecord[],
  groups: readonly CustomModelGroup[],
  imageDefault: ModelDefaultView,
): Record<string, SceneAvailabilityView> {
  const byKey = new Map(bindings.map((binding) => [binding.scene_key, binding]));
  const scenes: Record<string, SceneAvailabilityView> = {};
  for (const scene of DYNAMIC_SCENE_REGISTRY) {
    const key = scene.sceneKey;
    const platform = platformViews[key]!;
    if (platform.available) {
      scenes[key] =
        scene.domain === 'image'
          ? { ...platform, resolvedSource: { providerKind: 'onelink', providerName: 'OneLinkAI' } }
          : platform;
      continue;
    }
    const { resolution } = resolveCustomScene(
      scene,
      byKey.get(key),
      groups,
      imageDefault,
      platform.reason,
    );
    if (!resolution.ok) {
      scenes[key] = { available: false, reason: resolution.code };
      continue;
    }
    const { candidates, providerKind, providerName } = resolution;
    const supportedSizes =
      key === 'image.smart_upscale'
        ? SMART_UPSCALE_SIZES.filter((size) =>
            candidates.some(({ route }) => route.paramSpec.allowedSizes?.includes(size)),
          )
        : undefined;
    scenes[key] = {
      available: true,
      ...(supportedSizes && { supportedSizes }),
      resolvedSource: { providerKind, providerName, modelName: candidates[0]!.modelName },
    };
  }
  return scenes;
}

export function createSceneRoutes(
  onelink: ProviderService,
  oneLinkStore: Pick<ProviderStore, 'catalogState'>,
  custom: CustomProviderStore,
  whitelist: boolean,
  videoRuntime: boolean,
) {
  const read = async (
    actor: Pick<ProviderPrincipal, 'userId'>,
    sceneKey: string,
    requiredOperation?: ProviderOperation,
  ) => {
    const platform = await onelink.readScene(actor, sceneKey, requiredOperation);
    if (!('scene' in platform)) return platform;
    if (
      oneLinkOnly(platform.scene) &&
      missingOneLink(platform.resolution.code) &&
      (await custom.policy()).enabled &&
      (await custom.listProviders(actor.userId)).some((provider) => provider.enabled)
    )
      return { resolution: { ok: false, code: 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED' } } as const;
    if (oneLinkOnly(platform.scene) || platform.scene.domain !== 'image') return platform;
    const policy = await custom.policy();
    if (!policy.enabled) return platform;
    const [{ groups, activeDefaults }, state] = await Promise.all([
      readCustomCatalog(custom, actor.userId, policy.allowLoopback),
      oneLinkStore.catalogState(actor.userId),
    ]);
    const imageDefault = chooseProviderDefault(
      { ...state, catalogWhitelist: whitelist },
      groups,
      activeDefaults,
      'image',
      videoRuntime,
    );
    return resolveCustomScene(
      platform.scene,
      platform.binding,
      groups,
      imageDefault,
      platform.resolution.code,
    );
  };
  return {
    snapshotSceneChat: onelink.snapshotSceneChat,
    snapshotSceneVideo: onelink.snapshotSceneVideo,
    async resolveSceneRouteCandidates(
      actor: Pick<ProviderPrincipal, 'userId'>,
      sceneKey: string,
    ): Promise<SceneRouteResolution> {
      return (await read(actor, sceneKey)).resolution;
    },
    async snapshotSceneImage(
      actor: Pick<ProviderPrincipal, 'userId'>,
      sceneKey: string,
    ): Promise<SceneImageAdmissionSnapshot> {
      const state = await read(actor, sceneKey, 'image.generate');
      if ('snapshot' in state) return state.snapshot();
      if (!('provider' in state)) {
        const { code } = state.resolution;
        if (sceneKey === 'image.inpaint' && code === 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED')
          throw new ProviderError(HTTP_STATUS.CONFLICT, code, undefined, {
            publicMessage: MASKED_EDIT_ONELINK_MESSAGE,
          });
        throw sceneRouteError(code);
      }
      const { candidates, revision } = state.resolution;
      const first = candidates[0]!;
      const admitted = await custom.findImageAdmission(actor.userId, first.modelKey);
      if (
        !admitted ||
        admitted.account.providerConfigId !== state.provider.id ||
        admitted.account.providerRevision !== state.provider.revision ||
        !admitted.model.enabled ||
        admitted.model.declarationVersion !== first.adaptationVersion
      ) {
        throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_REVISION_CONFLICT');
      }
      return {
        ...admitted.account,
        sceneKey,
        bindingRevision: revision,
        candidates: candidates.map((candidate) => ({
          modelId: candidate.rawModelId,
          modelKey: candidate.modelKey,
          vendor: candidate.route.vendor,
          profile: candidate.route.driver,
          route: candidate.route,
          capabilityMetadata: candidate.capabilityMetadata,
          adaptationVersion: candidate.adaptationVersion,
          modelRef: candidate.modelRef,
          priority: candidate.priority,
          isFallback: candidate.isFallback,
        })),
      };
    },
  };
}
