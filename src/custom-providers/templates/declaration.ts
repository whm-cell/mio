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
import { findCustomVideoTemplate } from './video.ts';
import { findCustomVoiceTemplate } from './voice.ts';
import { isCustomVideoProtocolModelId } from '../../generations/video/driver-capabilities.ts';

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
  if (input.submitPath !== undefined && usage !== 'video')
    throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
  if (usage === 'video' && 'rawModelId' in input && !isCustomVideoProtocolModelId(input.rawModelId))
    throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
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
  const selectsVideoTemplate =
    usage === 'video' &&
    (!previous ||
      input.driver !== undefined ||
      input.operation !== undefined ||
      input.submitPath !== undefined);
  const video =
    usage === 'video'
      ? findCustomVideoTemplate(driver, operation, input.submitPath ?? previous?.submitPath)
      : undefined;
  const invalidVideoTemplate =
    selectsVideoTemplate &&
    (!video ||
      (!previous &&
        (input.driver === undefined ||
          input.operation === undefined ||
          input.submitPath === undefined)));
  const voice = usage === 'voice' ? findCustomVoiceTemplate(driver, operation) : undefined;
  const selectsVoiceTemplate =
    usage === 'voice' && (!previous || input.driver !== undefined || input.operation !== undefined);
  const invalidVoiceTemplate =
    selectsVoiceTemplate &&
    (!voice || (!previous && (input.driver === undefined || input.operation === undefined)));
  if (
    invalidImageTemplate ||
    invalidVideoTemplate ||
    invalidVoiceTemplate ||
    (usage !== 'image' && !operations[usage].includes(operation)) ||
    isChat !== isCustomChatProtocol(driver) ||
    (!isChat &&
      (input.vision !== undefined ||
        input.contextWindow !== undefined ||
        input.maxOutputTokens !== undefined))
  ) {
    throw new ProviderError(
      usage === 'image' || usage === 'video' || usage === 'voice'
        ? HTTP_STATUS.BAD_REQUEST
        : HTTP_STATUS.CONFLICT,
      'MODEL_USAGE_UNSUPPORTED',
    );
  }
  const enabled = input.enabled ?? previous?.enabled ?? true;
  const submitPath = isCustomChatProtocol(driver)
    ? chatPaths[driver]
    : (image?.submitPath ??
      voice?.submitPath ??
      (selectsVideoTemplate ? video?.submitPath : undefined) ??
      previous?.submitPath ??
      null);
  const ordinaryImage = usage === 'image' && operation === 'image.generate' && submitPath !== null;
  const ordinaryVideo = video !== undefined;
  const ordinaryVoice = voice !== undefined;
  if (input.isDefault === true) {
    if (!(
      isCustomModelRunnable(provider, { usage, operation, driver, enabled }) ||
      ((ordinaryImage || ordinaryVideo || ordinaryVoice || usage === 'music') &&
        provider.enabled &&
        provider.hasKey &&
        enabled)
    )) {
      throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_USAGE_UNSUPPORTED');
    }
    if (isChat || ordinaryImage || ordinaryVideo || ordinaryVoice)
      requireCustomProviderTarget(provider.baseUrl, allowLoopback);
  }
  const media = image ?? voice ?? (selectsVideoTemplate ? video : undefined);
  return {
    operation,
    driver,
    enabled,
    isDefault:
      input.isDefault ??
      (previous?.isDefault === true &&
        (usage === 'image'
          ? ordinaryImage && enabled
          : usage === 'video'
            ? ordinaryVideo && enabled
            : usage === 'voice'
              ? ordinaryVoice && enabled
              : true)),
    submitPath,
    editPath: media ? media.editPath : (previous?.editPath ?? null),
    queryPathTemplate: media ? media.queryPathTemplate : (previous?.queryPathTemplate ?? null),
    paramSpec: media?.paramSpec ?? previous?.paramSpec ?? {},
    requestDefaults: media?.requestDefaults ?? previous?.requestDefaults ?? {},
    outputSpec: media?.outputSpec ?? previous?.outputSpec ?? {},
    metadata: image
      ? { image: deriveImageCapabilityMetadata(image.paramSpec) }
      : selectsVideoTemplate && video
        ? { video: { modes: video.paramSpec.supportedModes, cancellation: { supported: false } } }
        : isChat
          ? chatCapabilities(input, previous?.capabilityMetadata)
          : (previous?.capabilityMetadata ?? {}),
  };
}
