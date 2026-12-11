import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import type { PoolClient } from 'pg';
import { platformDefaultOperations, ProviderError } from '../../providers/contracts.ts';
import type { AdaptationCapabilityMetadata, Category } from '../../providers/contracts.ts';
import {
  DEFAULT_CUSTOM_CHAT_CONTEXT_WINDOW,
  DEFAULT_CUSTOM_CHAT_MAX_OUTPUT_TOKENS,
  isCustomChatProtocol,
  isCustomModelRunnable,
} from './contracts.ts';
import type { ChatProtocol, CreateCustomModel, CustomModelPatch } from './contracts.ts';
import { clearActiveProviderDefault, setActiveProviderDefault } from './defaults.ts';
import type { ModelRow, ProviderPublicRow } from './rows.ts';

const operations: Record<Category, readonly string[]> = {
  chat: ['chat'],
  image: ['image.generate', 'image.edit', 'image.smart_upscale', 'image.inpaint', 'image.outpaint'],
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

function declaration(
  provider: ProviderPublicRow,
  usage: Category,
  input: CustomModelPatch,
  previous?: ModelRow,
) {
  const operation =
    input.operation ?? previous?.operation ?? platformDefaultOperations[usage] ?? 'music.generate';
  const isChat = usage === 'chat';
  const driver =
    input.driver ?? previous?.driver ?? (isChat ? provider.default_protocol : 'adapter-pending');
  if (
    !operations[usage].includes(operation) ||
    isChat !== isCustomChatProtocol(driver) ||
    (!isChat &&
      (input.vision !== undefined ||
        input.contextWindow !== undefined ||
        input.maxOutputTokens !== undefined))
  ) {
    throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_USAGE_UNSUPPORTED');
  }
  const enabled = input.enabled ?? previous?.enabled ?? true;
  if (
    input.isDefault === true &&
    !(
      isCustomModelRunnable(
        { enabled: provider.enabled, hasKey: provider.has_key, authMode: provider.auth_mode },
        { usage, operation, driver, enabled },
      ) ||
      (usage === 'music' && provider.enabled && provider.has_key && enabled)
    )
  ) {
    throw new ProviderError(HTTP_STATUS.CONFLICT, 'MODEL_USAGE_UNSUPPORTED');
  }
  return {
    operation,
    driver,
    enabled,
    path: isCustomChatProtocol(driver) ? chatPaths[driver] : (previous?.submit_path ?? null),
    metadata: isChat
      ? chatCapabilities(input, previous?.capability_metadata)
      : (previous?.capability_metadata ?? {}),
  };
}

/** The caller holds the parent card lock before mutating either default pointer. */
async function selectDefault(
  client: PoolClient,
  ownerId: string,
  providerId: string,
  usage: Category,
  modelKey: string,
) {
  await client.query(
    `UPDATE mio_custom_provider_models SET is_default=false,updated_at=clock_timestamp()
    WHERE provider_id=$1 AND usage=$2 AND is_default AND model_key<>$3`,
    [providerId, usage, modelKey],
  );
  await setActiveProviderDefault(client, ownerId, usage, 'custom', providerId);
}

export async function insertModel(
  client: PoolClient,
  ownerId: string,
  provider: ProviderPublicRow,
  input: CreateCustomModel,
): Promise<ModelRow> {
  const { operation, driver, enabled, path, metadata } = declaration(provider, input.usage, input);
  const key = createId();
  if (input.isDefault) await selectDefault(client, ownerId, provider.id, input.usage, key);
  const { rows } = await client.query<ModelRow>(
    `INSERT INTO mio_custom_provider_models(model_key,provider_id,owner_id,raw_model_id,display_name,
      usage,operation,driver,submit_path,capability_metadata,enabled,is_default)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
    ON CONFLICT (provider_id,raw_model_id,usage) DO NOTHING RETURNING *`,
    [
      key,
      provider.id,
      ownerId,
      input.rawModelId,
      input.displayName ?? input.rawModelId,
      input.usage,
      operation,
      driver,
      path,
      metadata,
      enabled,
      input.isDefault ?? false,
    ],
  );
  if (!rows[0]) throw new ProviderError(HTTP_STATUS.CONFLICT, 'PROVIDER_MODEL_ALREADY_EXISTS');
  return rows[0];
}

export async function updateModel(
  client: PoolClient,
  ownerId: string,
  provider: ProviderPublicRow,
  key: string,
  patch: CustomModelPatch,
): Promise<ModelRow> {
  const {
    rows: [previous],
  } = await client.query<ModelRow>(
    'SELECT * FROM mio_custom_provider_models WHERE model_key=$1 AND provider_id=$2 AND owner_id=$3',
    [key, provider.id, ownerId],
  );
  if (!previous) throw new ProviderError(HTTP_STATUS.NOT_FOUND, 'PROVIDER_MODEL_NOT_FOUND');
  const next = declaration(provider, previous.usage, patch, previous);
  if (patch.isDefault === true)
    await selectDefault(client, ownerId, provider.id, previous.usage, key);
  else if (patch.isDefault === false && previous.is_default)
    await clearActiveProviderDefault(client, ownerId, previous.usage, 'custom', provider.id);
  const { rows } = await client.query<ModelRow>(
    `UPDATE mio_custom_provider_models SET display_name=$2,operation=$3,driver=$4,submit_path=$5,
      capability_metadata=$6,enabled=$7,is_default=$8,updated_at=clock_timestamp(),
      declaration_version=declaration_version+CASE WHEN
        (display_name,operation,driver,submit_path,capability_metadata) IS DISTINCT FROM
        ($2,$3,$4,$5,$6) THEN 1 ELSE 0 END
    WHERE model_key=$1 RETURNING *`,
    [
      key,
      patch.displayName ?? previous.display_name,
      next.operation,
      next.driver,
      next.path,
      next.metadata,
      next.enabled,
      patch.isDefault ?? previous.is_default,
    ],
  );
  return rows[0]!;
}
