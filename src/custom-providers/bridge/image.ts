import { HTTP_STATUS } from '@mio/foundation/http-status';
import { validateImageRouteConfig } from '../../generations/image/contracts.ts';
import type { ImageRouteConfig } from '../../generations/image/contracts.ts';
import { parseCustomProviderBaseUrl } from '../../integrations/outbound/http.ts';
import { ProviderError } from '../../providers/contracts.ts';
import type { ImageAdmissionSnapshot } from '../../providers/contracts.ts';
import { CUSTOM_MODEL_PREFIX, isValidModelRef } from '../../providers/model-ref.ts';
import type { CustomProviderModel, CustomProviderView } from '../storage/contracts.ts';
import type { CustomProviderStore } from '../storage/index.ts';

function resolveCustomImageRoute(model: CustomProviderModel): ImageRouteConfig | undefined {
  if (model.usage !== 'image') return;
  const operation =
    model.operation === 'image.generate'
      ? 'generate'
      : model.operation === 'image.outpaint'
        ? 'outpaint'
        : undefined;
  if (!operation) return;
  const route = {
    driver: model.driver,
    vendor: 'custom',
    submitPath: model.submitPath,
    editPath: model.editPath,
    queryPathTemplate: model.queryPathTemplate,
    requiresAsync: model.paramSpec.requiresAsync,
    paramSpec: model.paramSpec,
    requestDefaults: model.requestDefaults,
    outputSpec: model.outputSpec,
  };
  if (
    validateImageRouteConfig(route, 'custom') &&
    route.paramSpec.supportedOperations.includes(operation) &&
    (!route.requiresAsync || route.paramSpec.async?.operations.includes(operation))
  ) {
    return route;
  }
}

export function catalogCustomImageRoutes(
  provider: CustomProviderView,
  models: readonly CustomProviderModel[],
  allowLoopback: boolean | undefined,
): ReadonlyMap<string, ImageRouteConfig> | undefined {
  if (allowLoopback === undefined || !provider.enabled || !provider.hasKey) return;
  if (!models.some((model) => model.usage === 'image' && model.enabled)) return;
  const target = parseCustomProviderBaseUrl(provider.baseUrl);
  if (target.kind === 'invalid' || (target.kind === 'loopback' && !allowLoopback)) return;
  const routes = new Map<string, ImageRouteConfig>();
  for (const model of models) {
    const route = model.enabled ? resolveCustomImageRoute(model) : undefined;
    if (route) routes.set(model.modelKey, route);
  }
  return routes;
}

export async function snapshotCustomImage(
  store: CustomProviderStore,
  ownerId: string,
  modelRef: string,
): Promise<ImageAdmissionSnapshot> {
  if (!isValidModelRef(modelRef)) throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_NOT_FOUND');
  const admission = await store.findImageAdmission(
    ownerId,
    modelRef.slice(CUSTOM_MODEL_PREFIX.length),
  );
  if (!admission) throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_NOT_FOUND');
  const { account, model } = admission;
  if (model.usage !== 'image' || model.operation === 'image.outpaint')
    throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_USAGE_UNSUPPORTED');
  if (!model.enabled) throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_DISABLED');
  const route = resolveCustomImageRoute(model);
  if (!route) throw new ProviderError(HTTP_STATUS.CONFLICT, 'ADAPTER_PENDING');
  return {
    ...account,
    modelId: model.rawModelId,
    modelKey: model.modelKey,
    vendor: route.vendor,
    profile: route.driver,
    route,
    capabilityMetadata: model.capabilityMetadata,
    adaptationVersion: model.declarationVersion,
  };
}
