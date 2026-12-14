import { HTTP_STATUS } from '@mio/foundation/http-status';
import { parseCustomProviderBaseUrl } from '../../integrations/outbound/http.ts';
import { categories, ProviderError } from '../../providers/contracts.ts';
import type { Category } from '../../providers/contracts.ts';
import { isValidModelRef } from '../../providers/model-ref.ts';
import {
  customChatProtocols,
  customProviderAuthModes,
  customProviderCredentialFields,
} from './contracts.ts';
import type {
  CreateCustomModel,
  CreateCustomProvider,
  CustomModelPatch,
  CustomProviderCredentialPatch,
  CustomProviderPatch,
} from './contracts.ts';

type Body = Record<string, unknown>;
const cardFields = [
  ...customProviderCredentialFields,
  'sortOrder',
  'enabled',
  'defaultImageWatermark',
  'defaultVideoWatermark',
];
const modelFields = [
  'displayName',
  'operation',
  'driver',
  'vision',
  'contextWindow',
  'maxOutputTokens',
  'enabled',
  'isDefault',
];

function invalidBody(): never {
  throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
}

function requireKeys(body: Body, allowed: readonly string[]): void {
  if (Object.keys(body).some((name) => !allowed.includes(name))) invalidBody();
}

function member<T extends string>(value: unknown, items: readonly T[]): T {
  return items.find((item) => item === value) ?? invalidBody();
}

function displayName(value: unknown): string {
  if (typeof value !== 'string' || !value.isWellFormed() || /[\x00-\x1f\x7f]/.test(value))
    invalidBody();
  const name = value.trim();
  if (!name || Array.from(name).length > 100) invalidBody();
  return name;
}

function apiKey(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > 4096 ||
    !/^[!-~]+$/.test(value) ||
    value === '********'
  )
    invalidBody();
  return value;
}

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') invalidBody();
  return value;
}

function integer(value: unknown, minimum: number, maximum = 2_147_483_646): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  )
    invalidBody();
  return value;
}

function token(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(value)) invalidBody();
  return value;
}

export function requireCustomProviderTarget(baseUrl: string, allowLoopback: boolean) {
  const target = parseCustomProviderBaseUrl(baseUrl);
  if (target.kind === 'invalid')
    throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'PROVIDER_BASE_URL_INVALID');
  if (target.kind === 'loopback' && !allowLoopback)
    throw new ProviderError(HTTP_STATUS.FORBIDDEN, 'CUSTOM_PROVIDER_LOOPBACK_DISABLED');
  return { baseUrl: target.baseUrl, allowLoopback: target.kind === 'loopback' };
}

function cardPatch(body: Body): CustomProviderPatch {
  const patch: CustomProviderPatch = {};
  if ('displayName' in body) patch.displayName = displayName(body.displayName);
  if ('baseUrl' in body) {
    if (typeof body.baseUrl !== 'string') invalidBody();
    patch.baseUrl = body.baseUrl;
  }
  if ('authMode' in body) patch.authMode = member(body.authMode, customProviderAuthModes);
  if ('defaultProtocol' in body)
    patch.defaultProtocol = member(body.defaultProtocol, customChatProtocols);
  if ('sortOrder' in body) patch.sortOrder = integer(body.sortOrder, -2_147_483_648, 2_147_483_647);
  if ('enabled' in body) patch.enabled = boolean(body.enabled);
  if ('defaultImageWatermark' in body)
    patch.defaultImageWatermark = boolean(body.defaultImageWatermark);
  if ('defaultVideoWatermark' in body)
    patch.defaultVideoWatermark = boolean(body.defaultVideoWatermark);
  return patch;
}

export function parseProviderCreate(body: Body): CreateCustomProvider {
  requireKeys(body, [...cardFields, 'apiKey']);
  const patch = cardPatch(body);
  const { displayName, baseUrl, authMode, defaultProtocol } = patch;
  if (!displayName || baseUrl === undefined || !authMode || !defaultProtocol) invalidBody();
  return { ...patch, displayName, baseUrl, authMode, defaultProtocol, apiKey: apiKey(body.apiKey) };
}

export function parseProviderPatch(body: Body): { revision: number; patch: CustomProviderPatch } {
  requireKeys(body, [...cardFields, 'expectedRevision']);
  const patch = cardPatch(body);
  if (!Object.keys(patch).length) invalidBody();
  return { revision: integer(body.expectedRevision, 1), patch };
}

export function parseProviderCredential(body: Body): {
  revision: number;
  apiKey: string;
  patch: CustomProviderCredentialPatch;
} {
  requireKeys(body, ['expectedRevision', 'apiKey', ...customProviderCredentialFields]);
  return {
    revision: integer(body.expectedRevision, 1),
    apiKey: apiKey(body.apiKey),
    patch: cardPatch(body),
  };
}

export function isRawModelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    value.trim().length > 0 &&
    Buffer.byteLength(value, 'utf8') <= 256 &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

function modelPatch(body: Body): CustomModelPatch {
  const patch: CustomModelPatch = {};
  if ('displayName' in body) patch.displayName = displayName(body.displayName);
  if ('operation' in body) patch.operation = token(body.operation);
  if ('driver' in body) patch.driver = token(body.driver);
  if ('submitPath' in body) {
    if (typeof body.submitPath !== 'string') invalidBody();
    patch.submitPath = body.submitPath;
  }
  if ('vision' in body) patch.vision = boolean(body.vision);
  if ('contextWindow' in body) patch.contextWindow = integer(body.contextWindow, 1);
  if ('maxOutputTokens' in body) patch.maxOutputTokens = integer(body.maxOutputTokens, 1);
  if ('enabled' in body) patch.enabled = boolean(body.enabled);
  if ('isDefault' in body) patch.isDefault = boolean(body.isDefault);
  return patch;
}

export function parseModelCreate(body: Body): CreateCustomModel {
  const usage = member(body.usage, categories);
  requireKeys(body, [
    ...modelFields,
    'rawModelId',
    'usage',
    ...(usage === 'video' ? ['submitPath'] : []),
  ]);
  if (!isRawModelId(body.rawModelId)) invalidBody();
  return {
    ...modelPatch(body),
    rawModelId: body.rawModelId,
    usage,
  };
}

export function parseModelPatch(body: Body): CustomModelPatch {
  requireKeys(body, [...modelFields, 'submitPath']);
  const patch = modelPatch(body);
  if (!Object.keys(patch).length) invalidBody();
  return patch;
}

export function parseModelCategory(params: URLSearchParams): Category | undefined {
  const category = params.get('category');
  const parsed = categories.find((name) => name === category);
  if (params.size && (params.size !== 1 || parsed === undefined))
    throw new ProviderError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  return parsed;
}

export function parseCustomVoiceCreate(body: Body) {
  requireKeys(body, ['modelRef', 'upstreamId', 'name']);
  if (
    typeof body.modelRef !== 'string' ||
    !isValidModelRef(body.modelRef) ||
    !isRawModelId(body.upstreamId)
  )
    invalidBody();
  return { modelRef: body.modelRef, upstreamId: body.upstreamId, name: displayName(body.name) };
}
