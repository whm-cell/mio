import { epochMs } from '@mio/foundation/time';
import { createCipheriv, randomBytes } from 'node:crypto';

const ENV_PATTERN = /^[A-Za-z0-9_.-]{1,32}$/;
const ENC_KEY_PATTERN = /^[\x21-\x7e]{32}$/;
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const ROUTER_CLIENT_ID = 'routerClientId';
const DEFAULT_REGISTER_TIMEOUT_MS = 10_000;
const DEFAULT_VERIFY_TIMEOUT_MS = 8_000;
const MAX_REGISTER_RESPONSE_BYTES = 32 * 1024;
const MAX_VERIFY_RESPONSE_BYTES = 64 * 1024;
const MAX_JWT_LENGTH = 16 * 1024;
const MAX_JWT_SUB_LENGTH = 256;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_AUTH_TAG_BYTES = 16;
const AES_256_KEY_BYTES = 32;
const MIN_PG_INT32 = -2_147_483_648;
const MAX_PG_INT32 = 2_147_483_647;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
const INTROSPECT_CLIENT_TYPES = ['miioo', 'router', 'web'] as const;
const PHONE_CLAIM_KEYS = [
  'phone',
  'phoneNumber',
  'phone_number',
  'mobile',
  'mobilePhone',
  'mobile_phone',
  'tel',
  'telephone',
] as const;
const PROFILE_NICKNAME_KEYS = [
  'nickname',
  'nickName',
  'userName',
  'username',
  'name',
  'displayName',
] as const;
const PROFILE_AVATAR_KEYS = [
  'avatar',
  'avatarUrl',
  'avatar_url',
  'headImg',
  'headImgUrl',
  'headImgURL',
  'portrait',
] as const;

export type OneLinkVerifierMode = 'strict' | 'introspect' | 'local_unverified';
export type OneLinkLoginMode = 'auto' | 'direct' | 'legacy';

export interface OneLinkSsoConfig {
  readonly environment: string;
  readonly authorizeUrl: string;
  readonly registerUrl: string;
  readonly introspectUrl: string;
  readonly callbackUrl: string;
  readonly frontendOrigin: string;
  readonly clientName: string;
  readonly appName: string;
  readonly issuer: string;
  readonly verifierMode: OneLinkVerifierMode;
  readonly bootstrapMode: boolean;
  readonly loginMode: OneLinkLoginMode;
  readonly resolvedLoginMode: Exclude<OneLinkLoginMode, 'auto'>;
  readonly authScopes: Readonly<{ profile: boolean; phone: boolean; realName: boolean }>;
  readonly phoneAutoAccount: boolean;
  readonly allowUnverifiedPhoneAutoAccount: boolean;
  readonly phoneProfileLookup: boolean;
  readonly allowUnverifiedProviderLogin: boolean;
  readonly stateTtlSeconds: number;
  readonly completionTtlSeconds: number;
  readonly completionCookieDomain: string;
  readonly requestTimeoutMs: number;
  readonly tokenModeEnabled: boolean;
  readonly allowedReturnOrigins: readonly string[];
  /** Deprecated: the 1.5.1 flow encrypts in the browser. Kept only to report legacy env readiness. */
  readonly encryptionKey?: string;
}

export type OneLinkSsoRegisterTransport = (url: string, options: RequestInit) => Promise<Response>;
export type OneLinkVerifyTransport = (url: string, options: RequestInit) => Promise<Response>;

export interface OneLinkSsoRegisterOptions {
  readonly transport?: OneLinkSsoRegisterTransport;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface OneLinkVerifyOptions {
  readonly transport?: OneLinkVerifyTransport;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type OneLinkSsoRegisterResult =
  | {
      readonly kind: 'registered';
      readonly code: 200;
      readonly clientId: string;
      readonly clientName: string;
      readonly traceId: string | null;
    }
  | {
      readonly kind: 'already_exists';
      readonly code: 362;
      readonly traceId: string | null;
    }
  | {
      readonly kind: 'rejected';
      readonly code: 363 | 364;
      readonly errorCode: 'ONELINK_CLIENT_NAME_INVALID' | 'ONELINK_CLIENT_TEMPLATE_MISSING';
      readonly traceId: string | null;
    }
  | {
      readonly kind: 'failed';
      readonly code: number | null;
      readonly errorCode: 'ONELINK_REGISTER_UPSTREAM_FAILED';
      readonly traceId: string | null;
    };

export interface OneLinkVerifiedIdentity {
  readonly issuer: string;
  readonly clientId: string;
  readonly subject: string;
  readonly phone: string | null;
  readonly nickname: string | null;
  readonly avatarUrl: string | null;
  readonly identityTrust: 'verified' | 'unverified';
}

export class OneLinkVerificationError extends Error {
  readonly reason: 'unavailable' | 'rejected' | 'identity_mismatch';

  constructor(reason: 'unavailable' | 'rejected' | 'identity_mismatch', message: string) {
    super(message);
    this.name = 'OneLinkVerificationError';
    this.reason = reason;
  }
}

function parseBoolean(raw: string | undefined, fallback: boolean, name: string): boolean {
  if (raw === undefined) return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`ONELINK_SSO_CONFIG: invalid ${name}`);
}

function parsePositiveInteger(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 86_400)
    throw new Error(`ONELINK_SSO_CONFIG: invalid ${name}`);
  return value;
}

function parseOneLinkEndpointUrl(raw: string | undefined, name: string): string {
  if (!raw || WHITESPACE_OR_CONTROL.test(raw)) {
    throw new Error(`ONELINK_SSO_CONFIG: invalid ${name}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`ONELINK_SSO_CONFIG: invalid ${name}`);
  }
  const loopback = LOOPBACK_HOSTS.has(parsed.hostname);
  if (
    parsed.username ||
    parsed.password ||
    (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback))
  ) {
    throw new Error(
      `ONELINK_SSO_CONFIG: ${name} must use HTTPS without credentials (HTTP allowed on loopback only)`,
    );
  }
  return parsed.toString();
}

function parseOrigin(raw: string, name: string): string {
  const value = parseOneLinkEndpointUrl(raw, name);
  const parsed = new URL(value);
  if (parsed.pathname !== '/' || parsed.search || parsed.hash)
    throw new Error(`ONELINK_SSO_CONFIG: ${name} must be an exact origin`);
  return parsed.origin;
}

function parseAllowedReturnOrigins(raw: string | undefined): readonly string[] {
  if (!raw?.trim()) return [];
  const values = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const origins: string[] = [];
  for (const value of values) {
    const origin = parseOrigin(value, 'MIO_ONELINK_SSO_ALLOWED_RETURN_ORIGINS');
    if (!origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

function parseAuthScopes(raw: string | undefined): Readonly<{
  profile: boolean;
  phone: boolean;
  realName: boolean;
}> {
  const keys = ['profile', 'phone', 'realName'] as const;
  if (raw === undefined) return { profile: true, phone: true, realName: false };
  const requested = new Set(
    raw
      .replace(/[;|]/g, ',')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  );
  const recognized = keys.filter((key) => requested.has(key));
  const active = recognized.length ? recognized : ['profile', 'phone'];
  return {
    profile: active.includes('profile'),
    phone: active.includes('phone'),
    realName: active.includes('realName'),
  };
}

function parseVerifierMode(raw: string | undefined): OneLinkVerifierMode {
  const value = (raw ?? 'strict').trim();
  if (value === 'strict' || value === 'introspect' || value === 'local_unverified') return value;
  throw new Error('ONELINK_SSO_CONFIG: invalid MIO_ONELINK_SSO_VERIFIER_MODE');
}

function parseLoginMode(raw: string | undefined): OneLinkLoginMode {
  const value = (raw ?? 'auto').trim();
  if (value === 'auto' || value === 'direct' || value === 'legacy') return value;
  throw new Error('ONELINK_SSO_CONFIG: invalid MIO_ONELINK_SSO_LOGIN_MODE');
}

function resolveLoginMode(loginMode: OneLinkLoginMode, environment: string): 'direct' | 'legacy' {
  if (loginMode !== 'auto') return loginMode;
  return environment.trim().toLowerCase() === 'production' ? 'legacy' : 'direct';
}

export function readOneLinkSsoConfig(
  env: NodeJS.ProcessEnv = process.env,
): OneLinkSsoConfig | undefined {
  const requiredKeys = [
    'MIO_ONELINK_SSO_AUTHORIZE_URL',
    'MIO_ONELINK_SSO_REGISTER_URL',
    'MIO_ONELINK_SSO_CALLBACK_URL',
    'MIO_ONELINK_SSO_FRONTEND_ORIGIN',
  ] as const;
  if (requiredKeys.every((key) => env[key] === undefined)) {
    return undefined;
  }

  const authorizeUrl = parseOneLinkEndpointUrl(
    env.MIO_ONELINK_SSO_AUTHORIZE_URL,
    'MIO_ONELINK_SSO_AUTHORIZE_URL',
  );
  const registerUrl = parseOneLinkEndpointUrl(
    env.MIO_ONELINK_SSO_REGISTER_URL,
    'MIO_ONELINK_SSO_REGISTER_URL',
  );
  const callbackUrl = parseOneLinkEndpointUrl(
    env.MIO_ONELINK_SSO_CALLBACK_URL,
    'MIO_ONELINK_SSO_CALLBACK_URL',
  );
  const frontendOrigin = parseOrigin(
    env.MIO_ONELINK_SSO_FRONTEND_ORIGIN!,
    'MIO_ONELINK_SSO_FRONTEND_ORIGIN',
  );

  const verifierMode = parseVerifierMode(env.MIO_ONELINK_SSO_VERIFIER_MODE);
  const introspectRaw = env.MIO_ONELINK_SSO_INTROSPECT_URL?.trim();
  if (verifierMode === 'introspect' && !introspectRaw)
    throw new Error('ONELINK_SSO_CONFIG: MIO_ONELINK_SSO_INTROSPECT_URL is required');
  const introspectUrl = introspectRaw
    ? parseOneLinkEndpointUrl(introspectRaw, 'MIO_ONELINK_SSO_INTROSPECT_URL')
    : '';

  const clientName =
    env.MIO_ONELINK_SSO_CLIENT_NAME === undefined ? 'miioo' : env.MIO_ONELINK_SSO_CLIENT_NAME;
  if (
    !clientName ||
    clientName.length > 50 ||
    WHITESPACE_OR_CONTROL.test(clientName) ||
    clientName === ROUTER_CLIENT_ID
  ) {
    throw new Error('ONELINK_SSO_CONFIG: invalid MIO_ONELINK_SSO_CLIENT_NAME');
  }

  const appName =
    env.MIO_ONELINK_SSO_APP_NAME === undefined ? 'Miioo' : env.MIO_ONELINK_SSO_APP_NAME;
  if (!appName.trim() || appName.length > 50 || CONTROL_CHARS.test(appName)) {
    throw new Error('ONELINK_SSO_CONFIG: invalid MIO_ONELINK_SSO_APP_NAME');
  }

  const environment =
    env.MIO_ONELINK_SSO_ENV === undefined
      ? env.MIO_ENVIRONMENT?.trim() || 'dev'
      : env.MIO_ONELINK_SSO_ENV;
  if (!ENV_PATTERN.test(environment)) {
    throw new Error('ONELINK_SSO_CONFIG: invalid MIO_ONELINK_SSO_ENV');
  }

  const encryptionKey = env.MIO_ONELINK_SSO_ENC_KEY;
  if (encryptionKey !== undefined && !ENC_KEY_PATTERN.test(encryptionKey)) {
    throw new Error('ONELINK_SSO_CONFIG: invalid MIO_ONELINK_SSO_ENC_KEY');
  }

  const loginMode = parseLoginMode(env.MIO_ONELINK_SSO_LOGIN_MODE);

  return {
    environment,
    authorizeUrl,
    registerUrl,
    introspectUrl,
    callbackUrl,
    frontendOrigin,
    clientName,
    appName,
    issuer: env.MIO_ONELINK_SSO_ISSUER?.trim() ?? '',
    verifierMode,
    bootstrapMode: parseBoolean(
      env.MIO_ONELINK_SSO_BOOTSTRAP_MODE,
      false,
      'MIO_ONELINK_SSO_BOOTSTRAP_MODE',
    ),
    loginMode,
    resolvedLoginMode: resolveLoginMode(loginMode, environment),
    authScopes: parseAuthScopes(env.MIO_ONELINK_SSO_AUTH_SCOPES),
    phoneAutoAccount: parseBoolean(
      env.MIO_ONELINK_SSO_PHONE_AUTO_ACCOUNT,
      true,
      'MIO_ONELINK_SSO_PHONE_AUTO_ACCOUNT',
    ),
    allowUnverifiedPhoneAutoAccount: parseBoolean(
      env.MIO_ONELINK_SSO_ALLOW_UNVERIFIED_PHONE_AUTO_ACCOUNT,
      false,
      'MIO_ONELINK_SSO_ALLOW_UNVERIFIED_PHONE_AUTO_ACCOUNT',
    ),
    phoneProfileLookup: parseBoolean(
      env.MIO_ONELINK_SSO_PHONE_PROFILE_LOOKUP,
      false,
      'MIO_ONELINK_SSO_PHONE_PROFILE_LOOKUP',
    ),
    allowUnverifiedProviderLogin: parseBoolean(
      env.MIO_ONELINK_SSO_ALLOW_UNVERIFIED_PROVIDER_LOGIN,
      false,
      'MIO_ONELINK_SSO_ALLOW_UNVERIFIED_PROVIDER_LOGIN',
    ),
    stateTtlSeconds: parsePositiveInteger(
      env.MIO_ONELINK_SSO_STATE_TTL_SECONDS,
      600,
      'MIO_ONELINK_SSO_STATE_TTL_SECONDS',
    ),
    completionTtlSeconds: parsePositiveInteger(
      env.MIO_ONELINK_SSO_COMPLETION_TTL_SECONDS,
      600,
      'MIO_ONELINK_SSO_COMPLETION_TTL_SECONDS',
    ),
    completionCookieDomain: env.MIO_ONELINK_SSO_COMPLETION_COOKIE_DOMAIN?.trim() ?? '',
    requestTimeoutMs:
      parsePositiveInteger(
        env.MIO_ONELINK_SSO_REQUEST_TIMEOUT_SECONDS,
        8,
        'MIO_ONELINK_SSO_REQUEST_TIMEOUT_SECONDS',
      ) * 1000,
    tokenModeEnabled: parseBoolean(
      env.MIO_ONELINK_SSO_TOKEN_MODE_ENABLED,
      true,
      'MIO_ONELINK_SSO_TOKEN_MODE_ENABLED',
    ),
    allowedReturnOrigins: parseAllowedReturnOrigins(env.MIO_ONELINK_SSO_ALLOWED_RETURN_ORIGINS),
    ...(encryptionKey ? { encryptionKey } : {}),
  };
}

function sanitizeTraceId(value: unknown, encryptionKey: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    CONTROL_CHARS.test(trimmed) ||
    (encryptionKey !== undefined && trimmed.includes(encryptionKey))
  ) {
    return null;
  }
  return trimmed;
}

function parseUpstreamCode(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_PG_INT32 ||
    value > MAX_PG_INT32
  ) {
    return null;
  }
  return value;
}

function isValidClientId(value: unknown, encryptionKey: string | undefined): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 128 &&
    !WHITESPACE_OR_CONTROL.test(value) &&
    value !== ROUTER_CLIENT_ID &&
    (encryptionKey === undefined || !value.includes(encryptionKey))
  );
}

async function readBoundedText(response: Response, maximumBytes: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maximumBytes) return null;
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function registerOneLinkSsoClient(
  config: OneLinkSsoConfig,
  options?: OneLinkSsoRegisterOptions,
): Promise<OneLinkSsoRegisterResult> {
  const transport = options?.transport ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_REGISTER_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const failed = (code: number | null = null, traceId: string | null = null) =>
    ({
      kind: 'failed',
      code,
      errorCode: 'ONELINK_REGISTER_UPSTREAM_FAILED',
      traceId,
    }) as const;

  let response: Response;
  try {
    response = await transport(config.registerUrl, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ clientName: config.clientName }),
    });
  } catch {
    return failed();
  }

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    return failed();
  }

  let raw: string | null;
  try {
    raw = await readBoundedText(response, MAX_REGISTER_RESPONSE_BYTES);
  } catch {
    return failed();
  }
  if (raw === null) return failed();

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return failed();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failed();
  }

  const envelope = parsed as Record<string, unknown>;
  const traceId = sanitizeTraceId(envelope.traceId, config.encryptionKey);
  const code = parseUpstreamCode(envelope.code);

  if (code === 362) {
    return { kind: 'already_exists', code: 362, traceId };
  }
  if (code === 363) {
    return {
      kind: 'rejected',
      code: 363,
      errorCode: 'ONELINK_CLIENT_NAME_INVALID',
      traceId,
    };
  }
  if (code === 364) {
    return {
      kind: 'rejected',
      code: 364,
      errorCode: 'ONELINK_CLIENT_TEMPLATE_MISSING',
      traceId,
    };
  }
  if (response.ok && code === 200) {
    const data = envelope.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return failed(code, traceId);
    }
    const payload = data as Record<string, unknown>;
    if (!isValidClientId(payload.clientId, config.encryptionKey)) {
      return failed(code, traceId);
    }
    if (
      payload.clientName !== undefined &&
      payload.clientName !== null &&
      payload.clientName !== config.clientName
    ) {
      return failed(code, traceId);
    }
    return {
      kind: 'registered',
      code: 200,
      clientId: payload.clientId,
      clientName: config.clientName,
      traceId,
    };
  }
  return failed(code, traceId);
}

export interface OneLinkStartPayload {
  readonly clientType: 'web';
  readonly clientName: string;
  readonly name: string;
  readonly url: string;
  readonly callback: string;
  readonly timestamp: number;
  readonly state: string;
  readonly loginMode?: 'direct';
  readonly authScopes?: Readonly<{ profile: boolean; phone: boolean; realName: boolean }>;
}

export interface OneLinkStartResult {
  readonly authorizeUrl: string;
  readonly payload: OneLinkStartPayload;
}

export function buildOneLinkStartResult(
  config: OneLinkSsoConfig,
  state: string,
  options?: { readonly now?: number },
): OneLinkStartResult {
  if (!state || state.length > 512 || WHITESPACE_OR_CONTROL.test(state))
    throw new Error('ONELINK_SSO_START: invalid state');
  const callback = new URL(config.callbackUrl);
  const query = callback.searchParams;
  query.delete('state');
  query.append('state', state);
  const payload: OneLinkStartPayload = {
    clientType: 'web',
    clientName: config.clientName,
    name: config.appName,
    url: config.frontendOrigin,
    callback: callback.toString(),
    timestamp: options?.now ?? epochMs(),
    state,
    ...(config.resolvedLoginMode === 'direct'
      ? { loginMode: 'direct' as const, authScopes: config.authScopes }
      : {}),
  };
  return { authorizeUrl: config.authorizeUrl, payload };
}

/** Legacy helper retained for callers and tests that still build the encrypted URL server-side. */
export interface OneLinkAuthorizeUrlOptions {
  readonly baseURL: string;
  readonly timestamp?: number;
  readonly iv?: Buffer;
}

export type OneLinkAccessTokenParseFailureReason =
  | 'malformed_jwt'
  | 'invalid_payload'
  | 'invalid_sub'
  | 'expired'
  | 'router_client_rejected'
  | 'client_id_mismatch';

export type OneLinkAccessTokenParseResult =
  | { readonly ok: true; readonly sub: string; readonly clientId: string | null }
  | { readonly ok: false; readonly reason: OneLinkAccessTokenParseFailureReason };

/** Deprecated server-side encryptor kept only for legacy tests and migration helpers. */
export function buildOneLinkAuthorizeUrl(
  config: OneLinkSsoConfig,
  options: OneLinkAuthorizeUrlOptions,
): string {
  let base: URL;
  try {
    base = new URL(options.baseURL);
  } catch {
    throw new Error('ONELINK_SSO_CRYPTO: invalid baseURL');
  }
  if (base.origin !== options.baseURL || !['https:', 'http:'].includes(base.protocol)) {
    throw new Error('ONELINK_SSO_CRYPTO: invalid baseURL');
  }
  if (!config.encryptionKey)
    throw new Error('ONELINK_SSO_CRYPTO: encryption key is not configured');
  const key = Buffer.from(config.encryptionKey, 'utf8');
  if (key.length !== AES_256_KEY_BYTES) {
    throw new Error('ONELINK_SSO_CRYPTO: encryption key must be 32 bytes');
  }
  const iv = options.iv ?? randomBytes(AES_GCM_IV_BYTES);
  if (iv.length !== AES_GCM_IV_BYTES) {
    throw new Error('ONELINK_SSO_CRYPTO: IV must be 12 bytes');
  }
  const timestamp = options.timestamp ?? epochMs();
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new Error('ONELINK_SSO_CRYPTO: invalid timestamp');
  }
  if (
    !config.clientName ||
    config.clientName.length > 50 ||
    WHITESPACE_OR_CONTROL.test(config.clientName) ||
    config.clientName === ROUTER_CLIENT_ID
  ) {
    throw new Error('ONELINK_SSO_CRYPTO: invalid clientName');
  }
  const plaintext = JSON.stringify({
    clientType: 'web',
    clientName: config.clientName,
    name: config.appName,
    url: base.origin,
    callback: `${base.origin}/api/auth/callback/onelink`,
    timestamp,
  });
  const cipher = createCipheriv('aes-256-gcm', key, iv, {
    authTagLength: AES_GCM_AUTH_TAG_BYTES,
  });
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const encrypted = `${iv.toString('base64')}:${authTag.toString('base64')}:${ciphertext.toString('base64')}`;
  const target = new URL(config.authorizeUrl);
  target.searchParams.set('enc', encrypted);
  return target.toString();
}

export function parseOneLinkAccessToken(
  token: unknown,
  allowedClientIds: readonly string[],
  nowMs?: number,
): OneLinkAccessTokenParseResult {
  if (typeof token !== 'string' || token.length < 1 || token.length > MAX_JWT_LENGTH) {
    return { ok: false, reason: 'malformed_jwt' };
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => !BASE64URL_SEGMENT.test(part))) {
    return { ok: false, reason: 'malformed_jwt' };
  }
  const payloadSegment = parts[1]!;
  if (payloadSegment.length % 4 === 1) {
    return { ok: false, reason: 'invalid_payload' };
  }
  let parsed: unknown;
  try {
    const decoded = UTF8_DECODER.decode(Buffer.from(payloadSegment, 'base64url'));
    parsed = JSON.parse(decoded);
  } catch {
    return { ok: false, reason: 'invalid_payload' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'invalid_payload' };
  }
  const payload = parsed as Record<string, unknown>;
  const sub = payload.sub;
  if (
    typeof sub !== 'string' ||
    sub.length < 1 ||
    sub.length > MAX_JWT_SUB_LENGTH ||
    CONTROL_CHARS.test(sub) ||
    sub.trim() !== sub
  ) {
    return { ok: false, reason: 'invalid_sub' };
  }
  if ('exp' in payload && payload.exp !== undefined) {
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return { ok: false, reason: 'invalid_payload' };
    }
    if (payload.exp * 1000 <= (nowMs ?? epochMs())) {
      return { ok: false, reason: 'expired' };
    }
  }
  let clientId: string | null = null;
  if ('client_id' in payload && payload.client_id !== undefined && payload.client_id !== null) {
    if (typeof payload.client_id !== 'string' || payload.client_id.length === 0) {
      return { ok: false, reason: 'invalid_payload' };
    }
    if (payload.client_id === ROUTER_CLIENT_ID) {
      return { ok: false, reason: 'router_client_rejected' };
    }
    if (!allowedClientIds.includes(payload.client_id)) {
      return { ok: false, reason: 'client_id_mismatch' };
    }
    clientId = payload.client_id;
  }
  return { ok: true, sub, clientId };
}

export function maskOneLinkSub(sub: string): string {
  const chars = [...sub];
  if (chars.length >= 8) {
    return `${chars.slice(0, 3).join('')}***${chars.slice(-3).join('')}`;
  }
  if (chars.length <= 2) {
    return '***';
  }
  return `***${chars.slice(-2).join('')}`;
}

function claimText(claims: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = claims[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (Array.isArray(value)) {
      const first = value.find((item) => typeof item === 'string' && item.trim());
      if (typeof first === 'string') return first.trim();
    }
  }
  return '';
}

function boundedClaim(
  claims: Record<string, unknown>,
  keys: readonly string[],
  maximum = 255,
): string {
  const value = claimText(claims, keys);
  if (!value || value.length > maximum || CONTROL_CHARS.test(value)) return '';
  return value;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function normalizeOneLinkPhone(value: unknown): string | null {
  const digits = String(value ?? '').replace(/\D/g, '');
  let normalized = digits;
  if (normalized.startsWith('0086')) normalized = normalized.slice(4);
  else if (normalized.length === 13 && normalized.startsWith('86'))
    normalized = normalized.slice(2);
  return /^1[3-9]\d{9}$/.test(normalized) ? `+86${normalized}` : null;
}

export function maskOneLinkPhone(phone: string | null): string | null {
  const normalized = normalizeOneLinkPhone(phone);
  const digits = normalized?.slice(3) ?? '';
  return digits ? `${digits.slice(0, 3)}****${digits.slice(-4)}` : null;
}

function phoneFromSources(...sources: Record<string, unknown>[]): string | null {
  for (const source of sources) {
    const phone = normalizeOneLinkPhone(claimText(source, PHONE_CLAIM_KEYS));
    if (phone) return phone;
  }
  return null;
}

function profileFromSources(...sources: Record<string, unknown>[]): {
  nickname: string | null;
  avatarUrl: string | null;
} {
  let nickname: string | null = null;
  let avatarUrl: string | null = null;
  for (const source of sources) {
    if (!nickname) {
      const value = boundedClaim(source, PROFILE_NICKNAME_KEYS, 50);
      if (value) nickname = value;
    }
    if (!avatarUrl) {
      const value = boundedClaim(source, PROFILE_AVATAR_KEYS, 500);
      if (value.startsWith('https://')) avatarUrl = value;
    }
  }
  return { nickname, avatarUrl };
}

export function decodeOneLinkJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => !BASE64URL_SEGMENT.test(part)))
    throw new OneLinkVerificationError('unavailable', 'OneLink token is not a JWT');
  const segment = parts[1]!;
  if (segment.length % 4 === 1)
    throw new OneLinkVerificationError('unavailable', 'OneLink token payload is malformed');
  try {
    const parsed: unknown = JSON.parse(UTF8_DECODER.decode(Buffer.from(segment, 'base64url')));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('not object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new OneLinkVerificationError('unavailable', 'OneLink token payload is unreadable');
  }
}

function identityFromSources(
  data: Record<string, unknown>,
  claims: Record<string, unknown>,
  expectedClientId: string,
  fallbackIssuer: string,
): Omit<OneLinkVerifiedIdentity, 'identityTrust'> {
  const userDetails = asObject(data.userDetails);
  const tokenDetails = asObject(data.tokenDetails);
  const subject =
    claimText(userDetails, ['userId', 'user_id', 'id', 'openId', 'open_id']) ||
    claimText(tokenDetails, ['subject', 'sub', 'userId', 'user_id']) ||
    claimText(claims, ['sub', 'subject', 'userId', 'user_id']);
  if (!subject)
    throw new OneLinkVerificationError('unavailable', 'OneLink did not return a user identifier');
  const normalizedSubject = boundedClaim({ subject }, ['subject'], MAX_JWT_SUB_LENGTH);
  if (!normalizedSubject)
    throw new OneLinkVerificationError('unavailable', 'OneLink user identifier is invalid');

  let clientId =
    claimText(tokenDetails, ['clientId', 'client_id']) ||
    claimText(claims, ['client_id', 'clientId', 'azp', 'aud']) ||
    expectedClientId;
  if (!clientId)
    throw new OneLinkVerificationError('unavailable', 'OneLink token has no client identifier');
  if (expectedClientId && clientId !== expectedClientId && clientId.toLowerCase() === 'miioo')
    clientId = expectedClientId;

  const issuer =
    claimText(tokenDetails, ['issuer', 'iss']) ||
    claimText(claims, ['iss', 'issuer']) ||
    fallbackIssuer;
  if (!issuer) throw new OneLinkVerificationError('unavailable', 'OneLink token has no issuer');

  const phone = phoneFromSources(userDetails, data, tokenDetails, claims);
  const profile = profileFromSources(userDetails, data, tokenDetails, claims);
  return {
    issuer,
    clientId,
    subject: normalizedSubject,
    phone,
    nickname: profile.nickname,
    avatarUrl: profile.avatarUrl,
  };
}

function assertIdentity(
  identity: Omit<OneLinkVerifiedIdentity, 'identityTrust'>,
  expectedIssuer: string,
  expectedClientIds: readonly string[],
): void {
  if (expectedClientIds.length > 0 && !expectedClientIds.includes(identity.clientId))
    throw new OneLinkVerificationError('identity_mismatch', 'OneLink client id mismatch');
  if (expectedIssuer && identity.issuer !== expectedIssuer)
    throw new OneLinkVerificationError('identity_mismatch', 'OneLink issuer mismatch');
  if (expectedClientIds.length === 0 && !expectedIssuer)
    throw new OneLinkVerificationError(
      'identity_mismatch',
      'OneLink issuer and client id are not configured',
    );
}

async function postProviderJson(
  endpoint: string,
  payload: Record<string, unknown>,
  options: OneLinkVerifyOptions | undefined,
  maximumBytes: number,
): Promise<Record<string, unknown>> {
  const transport = options?.transport ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  let response: Response;
  try {
    response = await transport(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new OneLinkVerificationError('unavailable', 'OneLink verification is unavailable');
  }
  if (response.status < 200 || response.status >= 300) {
    await response.body?.cancel().catch(() => {});
    throw new OneLinkVerificationError('unavailable', 'OneLink verification failed');
  }
  let raw: string | null;
  try {
    raw = await readBoundedText(response, maximumBytes);
  } catch {
    throw new OneLinkVerificationError('unavailable', 'OneLink verification is unavailable');
  }
  if (raw === null)
    throw new OneLinkVerificationError('unavailable', 'OneLink verification response is too large');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OneLinkVerificationError('unavailable', 'OneLink verification response is invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new OneLinkVerificationError('unavailable', 'OneLink verification response is invalid');
  return parsed as Record<string, unknown>;
}

async function introspectAccessToken(
  config: OneLinkSsoConfig,
  accessToken: string,
  options?: OneLinkVerifyOptions,
): Promise<Record<string, unknown>> {
  if (!config.introspectUrl)
    throw new OneLinkVerificationError('unavailable', 'OneLink introspection is not configured');
  for (const clientType of INTROSPECT_CLIENT_TYPES) {
    const body = await postProviderJson(
      config.introspectUrl,
      { token: accessToken, clientType },
      options,
      MAX_VERIFY_RESPONSE_BYTES,
    );
    const data = asObject(body.data);
    if (data.active === true) return data;
  }
  throw new OneLinkVerificationError('rejected', 'OneLink token is not active');
}

async function lookupPhoneProfile(
  config: OneLinkSsoConfig,
  accessToken: string,
  subject: string,
  options?: OneLinkVerifyOptions,
): Promise<string | null> {
  if (!config.introspectUrl) return null;
  try {
    const body = await postProviderJson(
      config.introspectUrl,
      { token: accessToken, clientType: config.clientName },
      { ...options, timeoutMs: Math.min(config.requestTimeoutMs, 3000) },
      MAX_VERIFY_RESPONSE_BYTES,
    );
    const data = asObject(body.data);
    if (data.active !== true) return null;
    const userDetails = asObject(data.userDetails);
    const tokenDetails = asObject(data.tokenDetails);
    const identifiers = [
      [userDetails, ['userId', 'user_id', 'id', 'openId', 'open_id', 'subject', 'sub']],
      [tokenDetails, ['subject', 'sub', 'userId', 'user_id', 'openId', 'open_id']],
      [data, ['subject', 'sub', 'userId', 'user_id', 'openId', 'open_id']],
    ] as const;
    for (const [source, keys] of identifiers) {
      for (const key of keys) {
        const value = claimText(source, [key]);
        if (value && value !== subject) return null;
      }
    }
    return phoneFromSources(userDetails, data, tokenDetails);
  } catch {
    return null;
  }
}

export async function verifyOneLinkTokens(
  config: OneLinkSsoConfig,
  accessToken: string,
  expectedClientIds: readonly string[],
  options?: { readonly nowMs?: number; readonly transport?: OneLinkVerifyTransport },
): Promise<OneLinkVerifiedIdentity> {
  if (!accessToken || accessToken.length > MAX_JWT_LENGTH)
    throw new OneLinkVerificationError('rejected', 'OneLink token is missing or too large');

  if (config.verifierMode === 'strict')
    throw new OneLinkVerificationError(
      'unavailable',
      'OneLink has not provided a verifiable token contract',
    );

  const expectedClientId = expectedClientIds[0] ?? '';

  if (config.verifierMode === 'introspect') {
    const data = await introspectAccessToken(config, accessToken, options);
    const claims = (() => {
      try {
        return decodeOneLinkJwtPayload(accessToken);
      } catch {
        return {};
      }
    })();
    const identity = identityFromSources(
      data,
      claims,
      expectedClientId,
      config.issuer || safeOrigin(config.introspectUrl),
    );
    assertIdentity(identity, config.issuer, expectedClientIds);
    return { ...identity, identityTrust: 'verified' };
  }

  if (config.environment.toLowerCase() === 'production' && !config.bootstrapMode)
    throw new OneLinkVerificationError(
      'unavailable',
      'Unverified OneLink tokens are not allowed in production',
    );
  const claims = decodeOneLinkJwtPayload(accessToken);
  const identity = identityFromSources(
    {},
    claims,
    expectedClientId,
    config.issuer || safeOrigin(config.introspectUrl),
  );
  assertIdentity(identity, config.issuer, expectedClientIds);
  if (identity.phone === null && config.phoneProfileLookup) {
    const phone = await lookupPhoneProfile(config, accessToken, identity.subject, options);
    if (phone) return { ...identity, phone, identityTrust: 'unverified' };
  }
  if (identity.phone !== null && !config.allowUnverifiedPhoneAutoAccount) {
    return { ...identity, phone: null, identityTrust: 'unverified' };
  }
  return { ...identity, identityTrust: 'unverified' };
}

function safeOrigin(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return '';
  }
}
