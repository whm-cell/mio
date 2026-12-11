import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { VideoCapabilitiesView } from '../../generations/video/contracts.ts';
import { isCustomVideoProtocolModelId } from '../../generations/video/driver-capabilities.ts';
import { parseCustomProviderBaseUrl } from '../../integrations/outbound/http.ts';
import { isProviderDispatchPolicyError, ProviderError } from '../../providers/contracts.ts';
import type { VideoAdmissionSnapshot, VideoRouteConfig } from '../../providers/contracts.ts';
import { CUSTOM_MODEL_PREFIX, isValidModelRef } from '../../providers/model-ref.ts';
import { videoCapabilityModes } from '../../providers/onelink/video-route.ts';
import type { CustomProviderModel, CustomProviderView } from '../storage/contracts.ts';
import type { CustomProviderStore } from '../storage/index.ts';
import { findCustomVideoTemplate } from '../templates/video.ts';

function resolveCustomVideoRoute(model: CustomProviderModel): VideoRouteConfig | undefined {
  if (model.usage !== 'video' || !isCustomVideoProtocolModelId(model.rawModelId)) return;
  const template = findCustomVideoTemplate(model.driver, model.operation, model.submitPath);
  if (!template) return;
  return {
    driver: template.driver,
    vendor: 'custom',
    submitPath: template.submitPath,
    queryPathTemplate: template.queryPathTemplate,
    paramSpec: template.paramSpec,
    requestDefaults: template.requestDefaults,
    outputSpec: template.outputSpec,
  };
}

export function catalogCustomVideoRoutes(
  provider: CustomProviderView,
  models: readonly CustomProviderModel[],
  allowLoopback: boolean | undefined,
): ReadonlyMap<string, VideoRouteConfig> | undefined {
  if (allowLoopback === undefined || !provider.enabled || !provider.hasKey) return;
  if (!models.some((model) => model.usage === 'video' && model.enabled)) return;
  const target = parseCustomProviderBaseUrl(provider.baseUrl);
  if (target.kind === 'invalid' || (target.kind === 'loopback' && !allowLoopback)) return;
  const routes = new Map<string, VideoRouteConfig>();
  for (const model of models) {
    const route = model.enabled ? resolveCustomVideoRoute(model) : undefined;
    if (route) routes.set(model.modelKey, route);
  }
  return routes;
}

export async function snapshotCustomVideo(
  store: CustomProviderStore,
  ownerId: string,
  modelRef: string,
): Promise<VideoAdmissionSnapshot> {
  if (!isValidModelRef(modelRef)) throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_NOT_FOUND');
  // Reuse the existing atomic media admission read; no second credential or policy query.
  const admission = await store.findImageAdmission(
    ownerId,
    modelRef.slice(CUSTOM_MODEL_PREFIX.length),
  );
  if (!admission) throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_NOT_FOUND');
  const { account, model, defaultVideoWatermark } = admission;
  if (model.usage !== 'video')
    throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_USAGE_UNSUPPORTED');
  if (!model.enabled) throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_DISABLED');
  const route = resolveCustomVideoRoute(model);
  if (!route) throw new ProviderError(HTTP_STATUS.CONFLICT, 'ADAPTER_PENDING');
  const capabilitiesVersion = sha256Utf8(
    JSON.stringify([
      'custom-video-capabilities-v1',
      modelRef,
      account.providerConfigId,
      account.credentialVersion,
      model.declarationVersion,
      route,
      defaultVideoWatermark,
      account.endpoint,
    ]),
  );
  return {
    providerKind: 'custom',
    providerConfigId: account.providerConfigId,
    credentialVersion: account.credentialVersion,
    credential: account.credential,
    endpoint: account.endpoint,
    providerRevision: account.providerRevision,
    catalogVersion: null,
    modelRef,
    modelId: model.rawModelId,
    modelKey: model.modelKey,
    vendor: route.vendor,
    profile: route.driver,
    route,
    defaultVideoWatermark,
    adaptationVersion: model.declarationVersion,
    capabilitiesVersion,
  };
}

export async function customVideoAdmission(
  store: CustomProviderStore,
  ownerId: string,
  modelRef: string,
) {
  try {
    const snapshot = await snapshotCustomVideo(store, ownerId, modelRef);
    return {
      available: true,
      unavailableReason: null,
      capabilitiesVersion: snapshot.capabilitiesVersion,
      supportedModes: snapshot.route.paramSpec.supportedModes,
      snapshot: () => snapshot,
    };
  } catch (error) {
    if (isProviderDispatchPolicyError(error)) throw error;
    if (!(error instanceof ProviderError)) throw error;
    return {
      available: false,
      unavailableReason: error.code,
      capabilitiesVersion: sha256Utf8(
        JSON.stringify(['custom-video-unavailable-v1', modelRef, error.code]),
      ),
      supportedModes: [],
      snapshot: (): VideoAdmissionSnapshot => {
        throw error;
      },
    };
  }
}

export async function customVideoCapabilities(
  store: CustomProviderStore,
  ownerId: string,
  modelRef: string,
): Promise<VideoCapabilitiesView> {
  const admission = await customVideoAdmission(store, ownerId, modelRef);
  const snapshot = admission.available ? admission.snapshot() : undefined;
  return {
    modelRef,
    capabilitiesVersion: admission.capabilitiesVersion,
    available: admission.available,
    unavailableReason: admission.unavailableReason,
    modes: snapshot ? videoCapabilityModes(snapshot.route, true, snapshot.modelId) : [],
    cancellation: { supported: false },
  };
}
