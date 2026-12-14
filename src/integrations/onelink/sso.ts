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
const MAX_REGISTER_RESPONSE_BYTES = 32 * 1024;
const DEFAULT_INTROSPECT_TIMEOUT_MS = 8_000;
const MAX_VERIFY_RESPONSE_BYTES = 64 * 1024;
const MAX_JWT_LENGTH = 16 * 1024;
const MAX_JWT_SUB_LENGTH = 256;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_AUTH_TAG_BYTES = 16;
const AES_256_KEY_BYTES = 32;
const MIN_PG_INT32 = -2_147_483_648;
const MAX_PG_INT32 = 2_147_483_647;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

export interface OneLinkSsoConfig {
  readonly environment: string;
  readonly encryptionKey: string;
  readonly authorizeUrl: string;
  readonly registerUrl: string;
  readonly clientName: string;
  readonly appName: string;
  readonly verifierMode: 'strict' | 'introspect' | 'local_unverified';
  readonly introspectUrl: string | null;
  readonly issuer: string | null;
  readonly loginMode: 'direct' | 'legacy';
  readonly phoneAutoAccount: boolean;
}

export type OneLinkSsoRegisterTransport = (url: string, options: RequestInit) => Promise<Response>;

export interface OneLinkSsoRegisterOptions {
  readonly transport?: OneLinkSsoRegisterTransport;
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

export function readOneLinkSsoConfig(
  env: NodeJS.ProcessEnv = process.env,
): OneLinkSsoConfig | undefined {
  const requiredKeys = [
    'MIO_ONELINK_SSO_ENC_KEY',
    'MIO_ONELINK_SSO_AUTHORIZE_URL',
    'MIO_ONELINK_SSO_REGISTER_URL',
  ] as const;
  if (requiredKeys.every((key) => env[key] === undefined)) {
    return undefined;
  }

  const encryptionKey = env.MIO_ONELINK_SSO_ENC_KEY;
  if (!encryptionKey || !ENC_KEY_PATTERN.test(encryptionKey)) {
    throw new Error('ONELINK_SSO_CONFIG: invalid MIO_ONELINK_SSO_ENC_KEY');
  }

  const authorizeUrl = parseOneLinkEndpointUrl(
    env.MIO_ONELINK_SSO_AUTHORIZE_URL,
    'MIO_ONELINK_SSO_AUTHORIZE_URL',
  );
  const registerUrl = parseOneLinkEndpointUrl(
    env.MIO_ONELINK_SSO_REGISTER_URL,
    'MIO_ONELINK_SSO_REGISTER_URL',
  );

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

  const verifierMode = env.MIO_ONELINK_SSO_VERIFIER_MODE ?? 'strict';
  if (
    verifierMode !== 'strict' &&
    verifierMode !== 'introspect' &&
    verifierMode !== 'local_unverified'
  ) {
    throw new Error('ONELINK_SSO_CONFIG: invalid MIO_ONELINK_SSO_VERIFIER_MODE');
  }
  const endpoint = env.MIO_ONELINK_SSO_INTROSPECT_URL;
  const introspectUrl =
    verifierMode === 'introspect' || endpoint !== undefined
      ? parseOneLinkEndpointUrl(endpoint, 'MIO_ONELINK_SSO_INTROSPECT_URL')
      : null;
  const issuer = env.MIO_ONELINK_SSO_ISSUER;
  if (issuer !== undefined && (!issuer.trim() || CONTROL_CHARS.test(issuer))) {
    throw new Error('ONELINK_SSO_CONFIG: invalid MIO_ONELINK_SSO_ISSUER');
  }
  const loginMode = env.MIO_ONELINK_SSO_LOGIN_MODE ?? 'direct';
  if (loginMode !== 'direct' && loginMode !== 'legacy') {
    throw new Error('ONELINK_SSO_CONFIG: invalid MIO_ONELINK_SSO_LOGIN_MODE');
  }
  const phoneAutoAccount = env.MIO_ONELINK_SSO_PHONE_AUTO_ACCOUNT ?? 'true';
  if (phoneAutoAccount !== 'true' && phoneAutoAccount !== 'false') {
    throw new Error('ONELINK_SSO_CONFIG: invalid MIO_ONELINK_SSO_PHONE_AUTO_ACCOUNT');
  }

  return {
    verifierMode,
    introspectUrl,
    issuer: issuer?.trim() ?? null,
    loginMode,
    phoneAutoAccount: phoneAutoAccount === 'true',
    environment,
    encryptionKey,
    authorizeUrl,
    registerUrl,
    clientName,
    appName,
  };
}

function sanitizeTraceId(value: unknown, encryptionKey: string): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    CONTROL_CHARS.test(trimmed) ||
    trimmed.includes(encryptionKey)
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

function isValidClientId(value: unknown, encryptionKey: string): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 128 &&
    !WHITESPACE_OR_CONTROL.test(value) &&
    value !== ROUTER_CLIENT_ID &&
    !value.includes(encryptionKey)
  );
}

async function readBoundedText(response: Response, limit: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) return null;
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return UTF8_DECODER.decode(Buffer.concat(chunks));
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
  | {
      readonly ok: true;
      readonly sub: string;
      readonly clientId: string | null;
      readonly issuer?: string;
    }
  | { readonly ok: false; readonly reason: OneLinkAccessTokenParseFailureReason };

/** Encrypt the Wanlian web authorize payload with AES-256-GCM. */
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
    ...(config.loginMode === 'direct' && {
      loginMode: 'direct',
      authScopes: { profile: true, phone: true, realName: false },
    }),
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

type Claims = Record<string, unknown>;

function decodeJwt(
  token: unknown,
): { ok: true; payload: Claims } | { ok: false; reason: 'malformed_jwt' | 'invalid_payload' } {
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
  return { ok: true, payload: parsed as Claims };
}

function validSubject(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_JWT_SUB_LENGTH &&
    !CONTROL_CHARS.test(value) &&
    value.trim() === value
  );
}

function jwtClientId(payload: Claims): unknown {
  const audience = payload.aud;
  return (
    payload.client_id ??
    payload.clientId ??
    payload.azp ??
    (Array.isArray(audience) ? audience[0] : audience)
  );
}

/** Structural checks only. A local payload never proves a phone number. */
export function parseOneLinkAccessToken(
  token: unknown,
  allowedClientIds: readonly string[],
  nowMs?: number,
): OneLinkAccessTokenParseResult {
  const decoded = decodeJwt(token);
  if (!decoded.ok) return decoded;
  const { payload } = decoded;
  const sub = payload.sub;
  if (!validSubject(sub)) return { ok: false, reason: 'invalid_sub' };
  if ('exp' in payload && payload.exp !== undefined) {
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return { ok: false, reason: 'invalid_payload' };
    }
    if (payload.exp * 1000 <= (nowMs ?? epochMs())) {
      return { ok: false, reason: 'expired' };
    }
  }
  const clientId = jwtClientId(payload) ?? null;
  if (clientId !== null) {
    if (typeof clientId !== 'string' || !clientId) return { ok: false, reason: 'invalid_payload' };
    if (clientId === ROUTER_CLIENT_ID) return { ok: false, reason: 'router_client_rejected' };
    if (!allowedClientIds.includes(clientId)) return { ok: false, reason: 'client_id_mismatch' };
  }
  const issuer = payload.iss ?? payload.issuer;
  if (issuer !== undefined && typeof issuer !== 'string')
    return { ok: false, reason: 'invalid_payload' };
  return { ok: true, sub, clientId, ...(issuer !== undefined && { issuer }) };
}

export interface OneLinkVerifiedIdentity {
  readonly issuer: string;
  readonly clientId: string | null;
  readonly subject: string;
  readonly phone: string | null;
  readonly nickname: string | null;
  readonly avatarUrl: string | null;
  readonly identityTrust: 'verified' | 'unverified';
}

type VerificationResult =
  | { readonly ok: true; readonly identity: OneLinkVerifiedIdentity }
  | { readonly ok: false; readonly reason: 'unavailable' | 'rejected' | 'identity_mismatch' };

function asClaims(value: unknown): Claims {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Claims) : {};
}

function profileFields(sources: Claims[]) {
  let phone: string | null = null;
  let nickname: string | null = null;
  let avatarUrl: string | null = null;
  for (const source of sources) {
    if (!phone) {
      for (const key of [
        'phone',
        'phoneNumber',
        'phone_number',
        'mobile',
        'mobilePhone',
        'mobile_phone',
        'tel',
        'telephone',
      ]) {
        const mobile = source[key];
        if (typeof mobile !== 'string' && typeof mobile !== 'number') continue;
        const match = /^(?:(?:\+86|0086|86)[ -]?)?(1[3-9]\d[ -]?\d{4}[ -]?\d{4})$/.exec(
          String(mobile).trim(),
        );
        if (match) {
          phone = '+86' + match[1]!.replace(/[ -]/g, '');
          break;
        }
      }
    }
    const name =
      source.nickname ??
      source.nickName ??
      source.userName ??
      source.username ??
      source.name ??
      source.displayName;
    if (!nickname && typeof name === 'string' && name.trim() && !CONTROL_CHARS.test(name)) {
      nickname = name.trim().slice(0, 50);
    }
    const avatar =
      source.avatar ??
      source.avatarUrl ??
      source.avatar_url ??
      source.headImg ??
      source.headImgUrl ??
      source.headImgURL ??
      source.portrait;
    if (
      !avatarUrl &&
      typeof avatar === 'string' &&
      avatar.length <= 500 &&
      !CONTROL_CHARS.test(avatar) &&
      avatar.startsWith('https://') &&
      URL.canParse(avatar)
    ) {
      avatarUrl = avatar;
    }
  }
  return { phone, nickname, avatarUrl };
}

function introspectedIdentity(
  config: OneLinkSsoConfig,
  accessToken: string,
  allowedClientIds: readonly string[],
  data: Claims,
): VerificationResult {
  const user = asClaims(data.userDetails);
  const token = asClaims(data.tokenDetails);
  const decoded = decodeJwt(accessToken);
  const claims = decoded.ok ? decoded.payload : {};
  const raw =
    user.userId ??
    user.user_id ??
    user.id ??
    user.openId ??
    user.open_id ??
    token.subject ??
    token.sub ??
    token.userId ??
    token.user_id ??
    claims.sub ??
    claims.subject ??
    claims.userId ??
    claims.user_id;
  const subject = typeof raw === 'number' && Number.isSafeInteger(raw) ? String(raw) : raw;
  if (!validSubject(subject)) return { ok: false, reason: 'rejected' };

  let clientId =
    token.clientId ?? token.client_id ?? jwtClientId(claims) ?? allowedClientIds[0] ?? null;
  if (
    typeof clientId === 'string' &&
    clientId !== ROUTER_CLIENT_ID &&
    clientId.toLowerCase() === config.clientName.toLowerCase() &&
    allowedClientIds[0]
  ) {
    clientId = allowedClientIds[0];
  }
  const issuer =
    token.issuer ??
    token.iss ??
    claims.iss ??
    claims.issuer ??
    config.issuer ??
    new URL(config.introspectUrl!).origin;
  if (
    (clientId !== null &&
      (typeof clientId !== 'string' ||
        clientId === ROUTER_CLIENT_ID ||
        !allowedClientIds.includes(clientId))) ||
    typeof issuer !== 'string' ||
    !issuer ||
    (config.issuer !== null && issuer !== config.issuer)
  ) {
    return { ok: false, reason: 'identity_mismatch' };
  }
  const profile = profileFields([user, data, token, claims]);
  if (
    [subject, clientId, profile.nickname, profile.avatarUrl, profile.phone].some(
      (value) => value?.includes(accessToken) || value?.includes(config.encryptionKey),
    )
  ) {
    return { ok: false, reason: 'rejected' };
  }
  return {
    ok: true,
    identity: { issuer, clientId, subject, ...profile, identityTrust: 'verified' },
  };
}

export async function verifyOneLinkAccessToken(
  config: OneLinkSsoConfig,
  accessToken: string,
  allowedClientIds: readonly string[],
  options?: { transport?: OneLinkSsoRegisterTransport; timeoutMs?: number; nowMs?: number },
): Promise<VerificationResult> {
  if (config.verifierMode === 'strict') return { ok: false, reason: 'unavailable' };
  if (config.verifierMode === 'local_unverified') {
    if (config.environment.toLowerCase() === 'production')
      return { ok: false, reason: 'unavailable' };
    const parsed = parseOneLinkAccessToken(accessToken, allowedClientIds, options?.nowMs);
    if (!parsed.ok)
      return {
        ok: false,
        reason: parsed.reason === 'client_id_mismatch' ? 'identity_mismatch' : 'rejected',
      };
    if (config.issuer !== null && parsed.issuer !== config.issuer)
      return { ok: false, reason: 'identity_mismatch' };
    if (parsed.sub.includes(config.encryptionKey)) return { ok: false, reason: 'rejected' };
    return {
      ok: true,
      identity: {
        issuer: parsed.issuer ?? '',
        clientId: parsed.clientId,
        subject: parsed.sub,
        phone: null,
        nickname: null,
        avatarUrl: null,
        identityTrust: 'unverified',
      },
    };
  }

  const signal = AbortSignal.timeout(options?.timeoutMs ?? DEFAULT_INTROSPECT_TIMEOUT_MS);
  const transport = options?.transport ?? fetch;
  for (const clientType of new Set([config.clientName, 'router', 'web'])) {
    let body: unknown;
    try {
      const response = await transport(config.introspectUrl!, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ token: accessToken, clientType }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return { ok: false, reason: 'unavailable' };
      }
      const text = await readBoundedText(response, MAX_VERIFY_RESPONSE_BYTES);
      if (text === null) return { ok: false, reason: 'unavailable' };
      body = JSON.parse(text);
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    const data = asClaims(asClaims(body).data);
    if (data.active === true)
      return introspectedIdentity(config, accessToken, allowedClientIds, data);
  }
  return { ok: false, reason: 'rejected' };
}

export function maskOneLinkPhone(phone: string | null): string | null {
  return phone ? phone.slice(-11, -8) + '****' + phone.slice(-4) : null;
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
