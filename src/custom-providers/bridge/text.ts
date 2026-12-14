import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DEFAULT_CHAT_IMAGE_BUDGET, ProviderError } from '../../providers/contracts.ts';
import type { ChatRuntimeSnapshot, ChatSelection } from '../../providers/contracts.ts';
import { CUSTOM_MODEL_PREFIX, isValidModelRef } from '../../providers/model-ref.ts';
import { isCustomChatProtocol, isCustomModelRunnable } from '../storage/contracts.ts';
import type { CustomProviderStore } from '../storage/index.ts';
import { requireCustomProviderTarget } from '../storage/input.ts';

export function createCustomTextRoutes(store: CustomProviderStore) {
  const assertEnabled = async () => {
    const policy = await store.policy();
    if (!policy.enabled) throw new ProviderError(HTTP_STATUS.FORBIDDEN, 'CUSTOM_PROVIDER_DISABLED');
    return policy;
  };
  const route = async (ownerId: string, modelRef: string, bound?: ChatSelection) => {
    const policy = await assertEnabled();
    if (!isValidModelRef(modelRef))
      throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_NOT_FOUND');
    const state = await store.findModel(ownerId, modelRef.slice(CUSTOM_MODEL_PREFIX.length));
    if (!state) throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_NOT_FOUND');
    const { model, provider } = state;
    if (
      bound &&
      (bound.providerConfigId !== provider.id ||
        bound.modelId !== model.rawModelId ||
        (bound.modelKey !== undefined && bound.modelKey !== model.modelKey))
    )
      throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_NOT_FOUND');
    if (!provider.enabled) throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_DISABLED');
    if (!model.enabled) throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_DISABLED');
    if (!provider.hasKey)
      throw new ProviderError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'PROVIDER_CREDENTIAL_UNAVAILABLE');
    if (!isCustomModelRunnable(provider, model) || !isCustomChatProtocol(model.driver))
      throw new ProviderError(HTTP_STATUS.CONFLICT, 'ADAPTER_PENDING');
    requireCustomProviderTarget(provider.baseUrl, policy.allowLoopback);
    const selection: ChatSelection = Object.freeze({
      providerConfigId: provider.id,
      modelRef: model.modelRef,
      modelKey: model.modelKey,
      modelId: model.rawModelId,
      protocol: model.driver,
    });
    return { provider, model, selection };
  };
  return {
    assertEnabled,
    route,
    async resolve(ownerId: string, bound: ChatSelection): Promise<ChatRuntimeSnapshot> {
      const {
        provider: selectedProvider,
        model,
        selection,
      } = await route(ownerId, bound.modelRef, bound);
      const { apiKey, provider, endpoint } = await store.getChatCredential(
        ownerId,
        selectedProvider.id,
        selectedProvider.credentialVersion,
      );
      if (!isCustomModelRunnable(provider, model) || model.submitPath === null)
        throw new ProviderError(HTTP_STATUS.CONFLICT, 'ADAPTER_PENDING');
      const {
        contextWindow,
        maxOutputTokens,
        inputModalities = ['text'],
      } = model.capabilityMetadata;
      if (maxOutputTokens === undefined)
        throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_MAX_OUTPUT_TOKENS_REQUIRED');
      return Object.freeze({
        ...selection,
        modelKey: model.modelKey,
        providerRevision: provider.revision,
        credentialVersion: provider.credentialVersion,
        catalogVersion: null,
        adaptationVersion: model.declarationVersion,
        vendor: 'custom',
        operation: 'chat',
        profile: selection.protocol,
        submitPath: model.submitPath,
        maxOutputTokens,
        capabilityVersion: 'custom-text:' + model.declarationVersion,
        inputModalities: Object.freeze([...inputModalities]),
        imageBudget: DEFAULT_CHAT_IMAGE_BUDGET,
        ...(contextWindow === undefined ? {} : { contextWindow }),
        endpoint: Object.freeze({
          ...endpoint,
          authMode: provider.authMode,
        }),
        apiKey,
      });
    },
  };
}
