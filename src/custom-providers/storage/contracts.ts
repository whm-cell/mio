import { supportsCustomChatAuth } from '../../integrations/outbound/auth.ts';
import type {
  AdaptationCapabilityMetadata,
  Category,
  ChatProtocol,
  CustomProviderAuthMode,
} from '../../providers/contracts.ts';

export type { ChatProtocol, CustomProviderAuthMode };

export const customChatProtocols = [
  'openai-chat',
  'anthropic-messages',
  'openai-responses',
] as const satisfies readonly ChatProtocol[];
export const customProviderAuthModes = [
  'bearer',
  'x-api-key',
  'token',
] as const satisfies readonly CustomProviderAuthMode[];

export const CUSTOM_PROVIDER_LIMIT = 20;
export const DEFAULT_CUSTOM_CHAT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_CUSTOM_CHAT_MAX_OUTPUT_TOKENS = 8_192;

export type CustomProviderTestError =
  | 'PROVIDER_TEST_AUTH_FAILED'
  | 'PROVIDER_TEST_UPSTREAM_ERROR'
  | 'PROVIDER_TEST_TIMEOUT'
  | 'PROVIDER_TEST_RESPONSE_TOO_LARGE'
  | 'PROVIDER_TEST_RESPONSE_INVALID';

export interface CustomProviderView {
  id: string;
  type: 'custom';
  displayName: string;
  baseUrl: string;
  authMode: CustomProviderAuthMode;
  defaultProtocol: ChatProtocol;
  sortOrder: number;
  enabled: boolean;
  hasKey: boolean;
  masked: '********' | null;
  credentialVersion: number;
  revision: number;
  defaultImageWatermark: boolean;
  defaultVideoWatermark: boolean;
  lastTestStatus: 'connected' | 'failed' | null;
  lastTestAt: string | null;
  lastTestError: CustomProviderTestError | null;
  createdAt: string;
  updatedAt: string;
}

export interface CustomProviderModel {
  modelKey: string;
  modelRef: `custom:model:${string}`;
  providerId: string;
  rawModelId: string;
  displayName: string;
  usage: Category;
  operation: string;
  driver: string;
  submitPath: string | null;
  editPath: string | null;
  queryPathTemplate: string | null;
  paramSpec: Record<string, unknown>;
  requestDefaults: Record<string, unknown>;
  outputSpec: Record<string, unknown>;
  capabilityMetadata: AdaptationCapabilityMetadata;
  declarationVersion: number;
  enabled: boolean;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CustomProviderActiveDefault {
  usage: Category;
  providerKind: 'onelink' | 'custom';
  providerId: string;
}

export type CustomProviderPatch = Partial<
  Pick<
    CustomProviderView,
    | 'displayName'
    | 'baseUrl'
    | 'authMode'
    | 'defaultProtocol'
    | 'sortOrder'
    | 'enabled'
    | 'defaultImageWatermark'
    | 'defaultVideoWatermark'
  >
>;

export const customProviderCredentialFields = [
  'displayName',
  'baseUrl',
  'authMode',
  'defaultProtocol',
] as const;
export type CustomProviderCredentialPatch = Pick<
  CustomProviderPatch,
  (typeof customProviderCredentialFields)[number]
>;

export interface CreateCustomProvider extends CustomProviderPatch {
  displayName: string;
  baseUrl: string;
  authMode: CustomProviderAuthMode;
  defaultProtocol: ChatProtocol;
  apiKey: string;
}

export interface CustomModelPatch {
  displayName?: string;
  operation?: string;
  driver?: string;
  submitPath?: string;
  vision?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  enabled?: boolean;
  isDefault?: boolean;
}

export interface CreateCustomModel extends CustomModelPatch {
  rawModelId: string;
  usage: Category;
}

export function isCustomChatProtocol(value: string): value is ChatProtocol {
  return customChatProtocols.some((protocol) => protocol === value);
}

export function isCustomModelRunnable(
  provider: Pick<CustomProviderView, 'enabled' | 'hasKey' | 'authMode'>,
  model: Pick<CustomProviderModel, 'usage' | 'operation' | 'driver' | 'enabled'>,
): boolean {
  return (
    provider.enabled &&
    provider.hasKey &&
    model.enabled &&
    model.usage === 'chat' &&
    model.operation === 'chat' &&
    isCustomChatProtocol(model.driver) &&
    supportsCustomChatAuth(model.driver, provider.authMode)
  );
}
