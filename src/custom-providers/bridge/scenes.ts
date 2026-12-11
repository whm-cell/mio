import { HTTP_STATUS } from '@mio/foundation/http-status';
import { SMART_UPSCALE_SIZES } from '../../generations/image/contracts.ts';
import { ProviderError } from '../../providers/contracts.ts';
import type {
  ProviderOperation,
  ProviderPrincipal,
  SceneAvailabilityView,
  SceneImageAdmissionSnapshot,
  SceneUnavailableReason,
} from '../../providers/contracts.ts';
import { DYNAMIC_SCENE_REGISTRY, imageRouteSupportsScene } from '../../providers/scene-routing.ts';
import type {
  CustomSceneRouteResolution,
  DynamicSceneDefinition,
  ResolvedCustomSceneCandidate,
  SceneBindingRecord,
  SceneRouteResolution,
} from '../../providers/scene-routing.ts';
import { sceneRouteError } from '../../providers/service.ts';
import type { ProviderService } from '../../providers/service.ts';
import type { CustomProviderView } from '../storage/contracts.ts';
import type { CustomProviderStore } from '../storage/index.ts';
import { customModelIdMatchKeys } from '../storage/model-ids.ts';
import { readCustomModelGroups } from './aggregate.ts';
import type { CustomModelGroup } from './defaults.ts';

function customSceneCandidates(
  group: CustomModelGroup,
  scene: DynamicSceneDefinition,
  slots: readonly { priority: number; keys: readonly [string, string] }[],
): ResolvedCustomSceneCandidate[] {
  const { models, imageRoutes } = group;
  if (!imageRoutes?.size) return [];
  const eligible = models.flatMap((model) => {
    const route = imageRoutes.get(model.modelKey);
    return route && imageRouteSupportsScene(route, scene, 'custom')
      ? [{ model, route, keys: customModelIdMatchKeys(model.rawModelId) }]
      : [];
  });
  const used = new Set<string>();
  const candidates: ResolvedCustomSceneCandidate[] = [];
  for (const {
    priority,
    keys: [fullName, lastSegment],
  } of slots) {
    let match: (typeof eligible)[number] | undefined;
    for (const candidate of eligible) {
      if (used.has(candidate.model.modelKey)) continue;
      if (candidate.keys[0] === fullName) {
        match = candidate;
        break;
      }
      if (lastSegment && candidate.keys[1] === lastSegment) match ??= candidate;
    }
    if (!match) continue;
    const { model, route } = match;
    used.add(model.modelKey);
    candidates.push({
      rawModelId: model.rawModelId,
      modelName: model.displayName,
      modelKey: model.modelKey,
      modelRef: model.modelRef,
      priority,
      isFallback: priority > 0,
      route,
      capabilityMetadata: model.capabilityMetadata,
      adaptationVersion: model.declarationVersion,
    });
  }
  return candidates;
}

function resolveCustomScene(
  scene: DynamicSceneDefinition,
  binding: SceneBindingRecord | undefined,
  groups: readonly CustomModelGroup[],
  oneLinkReason: SceneUnavailableReason,
):
  | { provider: CustomProviderView; resolution: CustomSceneRouteResolution }
  | { resolution: { ok: false; code: SceneUnavailableReason } } {
  const hasEnabledCustomProvider = groups.some(({ provider }) => provider.enabled);
  if (binding?.enabled !== true)
    return {
      resolution: {
        ok: false,
        code: hasEnabledCustomProvider ? 'SCENE_NOT_ENABLED' : oneLinkReason,
      },
    };
  if (binding?.models.length) {
    const slots = binding.models.map(({ priority, raw_model_id }) => ({
      priority,
      keys: customModelIdMatchKeys(raw_model_id),
    }));
    for (const group of groups) {
      const candidates = customSceneCandidates(group, scene, slots);
      if (candidates.length) {
        return {
          provider: group.provider,
          resolution: {
            ok: true,
            scene,
            revision: binding.revision,
            providerKind: 'custom',
            providerName: group.provider.displayName,
            candidates,
          },
        };
      }
    }
  }
  const code = hasEnabledCustomProvider ? 'SCENE_CUSTOM_PROVIDER_UNSUPPORTED' : oneLinkReason;
  return { resolution: { ok: false, code } };
}

export function projectSceneSources(
  platformViews: Readonly<Record<string, SceneAvailabilityView>>,
  bindings: readonly SceneBindingRecord[],
  groups: readonly CustomModelGroup[],
): Record<string, SceneAvailabilityView> {
  const byKey = new Map(bindings.map((binding) => [binding.scene_key, binding]));
  const scenes: Record<string, SceneAvailabilityView> = {};
  for (const scene of DYNAMIC_SCENE_REGISTRY) {
    const key = scene.sceneKey;
    const platform = platformViews[key]!;
    if (platform.available) {
      scenes[key] = {
        ...platform,
        resolvedSource: { providerKind: 'onelink', providerName: 'OneLinkAI' },
      };
      continue;
    }
    const { resolution } = resolveCustomScene(scene, byKey.get(key), groups, platform.reason);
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

export function createSceneRoutes(onelink: ProviderService, custom: CustomProviderStore) {
  const read = async (
    actor: Pick<ProviderPrincipal, 'userId'>,
    sceneKey: string,
    requiredOperation?: ProviderOperation,
  ) => {
    const platform = await onelink.readScene(actor, sceneKey, requiredOperation);
    if (!('scene' in platform)) return platform;
    const policy = await custom.policy();
    if (!policy.enabled) return platform;
    const groups = await readCustomModelGroups(custom, actor.userId, policy.allowLoopback);
    return resolveCustomScene(platform.scene, platform.binding, groups, platform.resolution.code);
  };
  return {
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
      if (!('provider' in state)) throw sceneRouteError(state.resolution.code);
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
