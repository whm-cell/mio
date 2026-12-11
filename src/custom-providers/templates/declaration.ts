import { HTTP_STATUS } from '@mio/foundation/http-status';
import { platformDefaultOperations, ProviderError } from '../../providers/contracts.ts';
import type { AdaptationCapabilityMetadata, Category } from '../../providers/contracts.ts';
import { deriveImageCapabilityMetadata } from '../../providers/onelink/router.ts';
import {
  DEFAULT_CUSTOM_CHAT_CONTEXT_WINDOW,
  DEFAULT_CUSTOM_CHAT_MAX_OUTPUT_TOKENS,
  isCustomChatProtocol,
  isCustomModelRunnable,
} from '../storage/contracts.ts';
import type {
  ChatProtocol,
  CustomModelPatch,
  CustomProviderModel,
  CustomProviderView,
} from '../storage/contracts.ts';
import { requireCustomProviderTarget } from '../storage/input.ts';
import { findCustomImageTemplate } from './image.ts';

const operations: Record<Exclude<Category, 'image'>, readonly string[]> = {
  chat: ['chat'],
  video: ['video.generate'],
  voice: ['audio.tts', 'audio.clone', 'audio.voices.list'],
  music: ['music.generate'],
};
const chatPaths: Record<ChatProtocol, string> = {
  'openai-chat': '/chat/completions',
  'anthropic-messages': '/messages',
  'openai-responses': '/responses',
};

function chatCapabilities(
  input: CustomModelPatch,
  previous: AdaptationCapabilityMetadata | undefined,
): AdaptationCapabilityMetadata {
  const contextWindow =
    input.contextWindow ?? previous?.contextWindow ?? DEFAULT_CUSTOM_CHAT_CONTEXT_WINDOW;
  const maxOutputTokens =
    input.maxOutputTokens ?? previous?.maxOutputTokens ?? DEFAULT_CUSTOM_CHAT_MAX_OUTPUT_TOKENS;
  if (maxOutputTokens > contextWindow)
    throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  const vision = input.vision ?? previous?.inputModalities?.includes('image') ?? false;
  return {
    ...previous,
    contextWindow,
    maxOutputTokens,
    inputModalities: vision ? ['text', 'image'] : ['text'],
  };
}

export function declareCustomModel(
  provider: CustomProviderView,
  usage: Category,
  input: CustomModelPatch,
  allowLoopback: boolean,
  previous?: CustomProviderModel,
) {
  const operation =
    input.operation ?? previous?.operation ?? platformDefaultOperations[usage] ?? 'music.generate';
  const isChat = usage === 'chat';
  const driver =
    input.driver ?? previous?.driver ?? (isChat ? provider.defaultProtocol : 'adapter-pending');
  const selectsImageTemplate =
    usage === 'image' && (!previous || input.driver !== undefined || input.operation !== undefined);
  const image = selectsImageTemplate ? findCustomImageTemplate(driver, operation) : undefined;
  const invalidImageTemplate =
    selectsImageTemplate &&
    (!image || (!previous && (input.driver === undefined || input.operation === undefined)));
  if (
    invalidImageTemplate ||
    (usage !== 'image' && !operations[usage].includes(operation)) ||
    isChat !== isCustomChatProtocol(driver) ||
    (!isChat &&
      (input.vision !== undefined ||
        input.contextWindow !== undefined ||
        input.maxOutputTokens !== undefined))
  ) {
    throw new ProviderError(
      usage === 'image' ? HTTP_STATUS.BAD_REQUEST : HTTP_STATUS.CONFLICT,
      'MODEL_USAGE_UNSUPPORTED',
    );
  }
  const enabled = input.enabled ?? previous?.enabled ?? true;
  const submitPath = isCustomChatProtocol(driver)
    ? chatPaths[driver]
    : (image?.submitPath ?? previous?.submitPath ?? null);
  const ordinaryImage = usage === 'image' && operation === 'image.generate' && submitPath !== null;
  if (input.isDefault === true) {
    if (!(
      isCustomModelRunnable(provider, { usage, operation, driver, enabled }) ||
      ((ordinaryImage || usage === 'music') && provider.enabled && provider.hasKey && enabled)
    )) {
      throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_USAGE_UNSUPPORTED');
    }
    if (ordinaryImage) requireCustomProviderTarget(provider.baseUrl, allowLoopback);
  }
  return {
    operation,
    driver,
    enabled,
    isDefault:
      input.isDefault ??
      (previous?.isDefault === true && (usage !== 'image' || (ordinaryImage && enabled))),
    submitPath,
    editPath: image ? image.editPath : (previous?.editPath ?? null),
    queryPathTemplate: image ? image.queryPathTemplate : (previous?.queryPathTemplate ?? null),
    paramSpec: image?.paramSpec ?? previous?.paramSpec ?? {},
    requestDefaults: image?.requestDefaults ?? previous?.requestDefaults ?? {},
    outputSpec: image?.outputSpec ?? previous?.outputSpec ?? {},
    metadata: image
      ? { image: deriveImageCapabilityMetadata(image.paramSpec) }
      : isChat
        ? chatCapabilities(input, previous?.capabilityMetadata)
        : (previous?.capabilityMetadata ?? {}),
  };
}
