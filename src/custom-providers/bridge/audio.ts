import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AudioAdmission, AudioOperation } from '../../audio/contracts.ts';
import type { VoiceRow } from '../../audio/voices/contracts.ts';
import { voiceView } from '../../audio/voices/service.ts';
import { parseCustomProviderBaseUrl } from '../../integrations/outbound/http.ts';
import { ProviderError } from '../../providers/contracts.ts';
import { CUSTOM_MODEL_PREFIX, isValidModelRef } from '../../providers/model-ref.ts';
import type { CustomProviderModel, CustomProviderView } from '../storage/contracts.ts';
import type { CustomProviderStore } from '../storage/index.ts';
import type { CustomVoiceRow } from '../storage/voices.ts';
import { findCustomVoiceTemplate } from '../templates/voice.ts';
import type { CustomVoiceTemplate } from '../templates/voice.ts';

function resolveCustomAudioTemplate(model: CustomProviderModel) {
  if (model.usage !== 'voice') return;
  const template = findCustomVoiceTemplate(model.driver, model.operation);
  return template &&
    model.submitPath === template.submitPath &&
    model.editPath === null &&
    model.queryPathTemplate === null
    ? template
    : undefined;
}

export function catalogCustomAudioRoutes(
  provider: CustomProviderView,
  models: readonly CustomProviderModel[],
  allowLoopback: boolean | undefined,
) {
  if (allowLoopback === undefined || !provider.enabled || !provider.hasKey) return;
  const target = parseCustomProviderBaseUrl(provider.baseUrl);
  if (target.kind === 'invalid' || (target.kind === 'loopback' && !allowLoopback)) return;
  const routes = new Map<string, NonNullable<ReturnType<typeof findCustomVoiceTemplate>>>();
  for (const model of models) {
    const template = model.enabled ? resolveCustomAudioTemplate(model) : undefined;
    if (template) routes.set(model.modelKey, template);
  }
  return routes;
}

export async function readCustomAudioSelection(
  store: CustomProviderStore,
  owner: string,
  modelRef: string,
) {
  if (!isValidModelRef(modelRef) || !modelRef.startsWith(CUSTOM_MODEL_PREFIX))
    throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_NOT_FOUND');
  const found = await store.findImageAdmission(owner, modelRef.slice(CUSTOM_MODEL_PREFIX.length));
  if (!found) throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_NOT_FOUND');
  if (!found.model.enabled) throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_DISABLED');
  const template = resolveCustomAudioTemplate(found.model);
  if (!template) throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_USAGE_UNSUPPORTED');
  return { ...found, template };
}

export async function snapshotCustomAudio(
  store: CustomProviderStore,
  owner: string,
  modelRef: string,
  operation: AudioOperation,
): Promise<AudioAdmission> {
  if (operation === 'clone') {
    if (!(await store.policy()).enabled)
      throw new ProviderError(HTTP_STATUS.FORBIDDEN, 'CUSTOM_PROVIDER_DISABLED');
    throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_USAGE_UNSUPPORTED');
  }
  const { account, model, template } = await readCustomAudioSelection(store, owner, modelRef);
  return {
    providerKind: 'custom',
    providerConfigId: account.providerConfigId,
    credentialVersion: account.credentialVersion,
    credential: account.credential,
    endpoint: account.endpoint,
    catalogVersion: null,
    modelRef,
    modelId: model.rawModelId,
    modelKey: model.modelKey,
    operation: 'tts',
    profile: template.driver,
    adaptationVersion: model.declarationVersion,
    submitPath: template.submitPath,
    capabilities: template.paramSpec,
  };
}

export function customAudioVoiceRow(row: CustomVoiceRow, available: boolean): VoiceRow {
  return {
    ...row,
    clone_status: 'ready',
    tags: [],
    notes: null,
    error_code: null,
    available: row.present && available,
    generation_available: row.present && available,
  };
}

export function customVoiceView(
  row: CustomVoiceRow,
  available: boolean,
  generationEnabled: boolean,
) {
  return {
    ...voiceView(customAudioVoiceRow(row, available), generationEnabled),
    providerId: row.provider_id,
    manual: row.manual,
  };
}

export function customAudioModelItem(model: CustomProviderModel, template: CustomVoiceTemplate) {
  return {
    modelRef: model.modelRef,
    providerId: model.providerId,
    modelId: model.rawModelId,
    name: model.displayName,
    parameters: template.paramSpec,
    verification: { status: 'unverified' as const, at: null, evidence: null, testedTuple: null },
  };
}
