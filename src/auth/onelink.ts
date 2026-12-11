import { sha256Utf8 } from '@mio/foundation/hash';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { BetterAuthPlugin, GenericEndpointContext } from 'better-auth';
import { APIError, createAuthEndpoint, getSession } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { isUserDisabled } from './account.ts';
import { withAuthTransaction } from './transaction.ts';
import type { OneLinkSsoConfig } from '../integrations/onelink/sso.ts';
import {
  buildOneLinkStartResult,
  maskOneLinkPhone,
  OneLinkVerificationError,
  verifyOneLinkTokens,
} from '../integrations/onelink/sso.ts';
import { normalizeMainlandPhone } from './phone.ts';
import { consumePhoneLoginChallenge } from './phone-store.ts';
import {
  claimOneLinkFlowForVerification,
  consumeOneLinkFlowInTransaction,
  createOneLinkEmptyUser,
  createOneLinkFlow,
  createOneLinkPhoneUser,
  failOneLinkFlow,
  insertOneLinkIdentity,
  lockOneLinkIdentity,
  lockUserById,
  lockUserByPhone,
  markOneLinkFlowVerified,
  markOneLinkUserLogin,
  oneLinkFlowSchema,
  readOneLinkFlowById,
  readOneLinkFlowByIdFromPool,
  readOneLinkFlowByCompletionHash,
  readOneLinkFlowByStateHash,
  readOneLinkUser,
} from './onelink-store.ts';
import type {
  OneLinkCredentialMode,
  OneLinkFlowIntent,
  OneLinkFlowRecord,
} from './onelink-store.ts';

export interface OneLinkSsoRuntimePolicy {
  readonly enabled: boolean;
  readonly clientName: string;
  readonly allowedClientIds: readonly string[];
}

export type OneLinkSsoPolicyReader = () => OneLinkSsoRuntimePolicy;

const STATE_COOKIE_NAME = 'onelink_state';
const COMPLETION_COOKIE_NAME = 'onelink_completion';
const SHARED_COMPLETION_COOKIE_NAME = 'onelink_completion_shared';
const STATE_COOKIE_PATH = '/api/auth/callback/onelink';
const COMPLETION_COOKIE_PATH = '/api/auth/onelink';
const MAX_RETURN_ORIGIN_LENGTH = 256;
const MAX_REQUEST_TOKEN_LENGTH = 512;
const PRINTABLE_TOKEN = /^[\x21-\x7e]{8,512}$/;
const SIX_OR_FEWER_DIGITS = /^\d{4,6}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

type StartInput = {
  readonly intent: OneLinkFlowIntent;
  readonly credentialMode: OneLinkCredentialMode;
  readonly returnOrigin: string | null;
};

type CompleteInput = {
  readonly choice: 'create' | 'link_existing' | null;
  readonly phone: string | null;
  readonly smsCode: string | null;
  readonly flowId: string | null;
};

type AuthenticatedResult = {
  readonly kind: 'authenticated';
  readonly userId: string;
  readonly phoneBound: boolean;
  readonly accountAction: 'merged' | 'created' | 'bound_phone' | 'merge_blocked' | null;
};

type BoundResult = { readonly kind: 'bound' };

type CompleteResult = AuthenticatedResult | BoundResult;

function requireOneLinkReady(
  oneLinkConfig: OneLinkSsoConfig | undefined,
  getPolicy: OneLinkSsoPolicyReader,
  headers?: HeadersInit,
): { readonly config: OneLinkSsoConfig; readonly policy: OneLinkSsoRuntimePolicy } {
  const policy = getPolicy();
  if (!oneLinkConfig || !policy.enabled) {
    throw new APIError(
      'SERVICE_UNAVAILABLE',
      { code: 'ONELINK_UNAVAILABLE', message: 'OneLink authentication is unavailable' },
      headers,
    );
  }
  return { config: oneLinkConfig, policy };
}

function invalidInput(headers?: HeadersInit): never {
  throw new APIError('BAD_REQUEST', { code: 'INVALID_INPUT', message: 'Invalid input' }, headers);
}

function authUnavailable(headers?: HeadersInit): never {
  throw new APIError(
    'SERVICE_UNAVAILABLE',
    { code: 'AUTH_UNAVAILABLE', message: 'Authentication unavailable' },
    headers,
  );
}

function parseStartBody(body: unknown): StartInput | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const input = body as Record<string, unknown>;
  if (
    Object.keys(input).some((key) => key !== 'intent' && key !== 'mode' && key !== 'returnOrigin')
  )
    return null;
  if (input.intent !== 'login' && input.intent !== 'bind') return null;
  if (input.mode !== undefined && input.mode !== 'token') return null;
  if (input.returnOrigin !== undefined && input.mode !== 'token') return null;
  if (input.returnOrigin !== undefined && typeof input.returnOrigin !== 'string') return null;
  return {
    intent: input.intent,
    credentialMode: input.mode === 'token' ? 'token' : 'cookie',
    returnOrigin: typeof input.returnOrigin === 'string' ? input.returnOrigin : null,
  };
}

function parseCompleteBody(body: unknown): CompleteInput | null {
  if (body === undefined || body === null) {
    return { choice: null, phone: null, smsCode: null, flowId: null };
  }
  if (typeof body !== 'object' || Array.isArray(body)) return null;
  const input = body as Record<string, unknown>;
  if (Object.keys(input).some((key) => !['choice', 'phone', 'smsCode', 'flow'].includes(key)))
    return null;
  const choice = input.choice;
  if (choice !== undefined && choice !== 'create' && choice !== 'link_existing') return null;
  if (input.flow !== undefined && (typeof input.flow !== 'string' || !isUuidV4(input.flow)))
    return null;
  if (choice === 'link_existing') {
    if (typeof input.phone !== 'string' || typeof input.smsCode !== 'string') return null;
    const phone = normalizeMainlandPhone(input.phone);
    if (!phone || !SIX_OR_FEWER_DIGITS.test(input.smsCode)) return null;
    return { choice, phone, smsCode: input.smsCode, flowId: input.flow ?? null };
  }
  if (input.phone !== undefined || input.smsCode !== undefined) return null;
  return {
    choice: (choice as 'create' | undefined) ?? null,
    phone: null,
    smsCode: null,
    flowId: input.flow ?? null,
  };
}

function parseReturnOrigin(value: string, allowed: readonly string[]): string | null {
  if (
    !value ||
    value.length > MAX_RETURN_ORIGIN_LENGTH ||
    CONTROL_CHARS.test(value) ||
    !allowed.includes(value)
  )
    return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (
    parsed.origin !== value ||
    parsed.username ||
    parsed.password ||
    (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback))
  )
    return null;
  return parsed.origin;
}

function readCredential(headers: Headers | undefined): string | null {
  const authorization = headers?.get('authorization')?.trim();
  if (authorization?.toLowerCase().startsWith('bearer ')) {
    const token = authorization.slice(7).trim();
    if (PRINTABLE_TOKEN.test(token) && token.length <= MAX_REQUEST_TOKEN_LENGTH) return token;
  }
  const requestToken = headers?.get('x-onlink-request-token')?.trim();
  if (
    requestToken &&
    PRINTABLE_TOKEN.test(requestToken) &&
    requestToken.length <= MAX_REQUEST_TOKEN_LENGTH
  )
    return requestToken;
  return null;
}

function credentialHash(credential: string): string {
  return sha256Utf8(`onelink-token:${credential}`);
}

function readStateCookie(ctx: GenericEndpointContext): string | null {
  return ctx.getCookie(ctx.context.createAuthCookie(STATE_COOKIE_NAME).name) ?? null;
}

function setStateCookie(ctx: GenericEndpointContext, value: string, maxAge: number): void {
  const cookie = ctx.context.createAuthCookie(STATE_COOKIE_NAME, {
    maxAge,
    path: STATE_COOKIE_PATH,
  });
  ctx.setCookie(cookie.name, value, cookie.attributes);
}

function clearStateCookie(ctx: GenericEndpointContext): void {
  const cookie = ctx.context.createAuthCookie(STATE_COOKIE_NAME, {
    maxAge: 0,
    path: STATE_COOKIE_PATH,
  });
  ctx.setCookie(cookie.name, '', cookie.attributes);
}

function completionCookieName(ctx: GenericEndpointContext, shared: boolean): string {
  return ctx.context.createAuthCookie(
    shared ? SHARED_COMPLETION_COOKIE_NAME : COMPLETION_COOKIE_NAME,
  ).name;
}

function readCompletionCookie(ctx: GenericEndpointContext, shared: boolean): string | null {
  return ctx.getCookie(completionCookieName(ctx, shared)) ?? null;
}

function setCompletionCookie(
  ctx: GenericEndpointContext,
  value: string,
  maxAge: number,
  domain: string,
): void {
  const shared = Boolean(domain);
  const cookie = ctx.context.createAuthCookie(
    shared ? SHARED_COMPLETION_COOKIE_NAME : COMPLETION_COOKIE_NAME,
    {
      maxAge,
      path: COMPLETION_COOKIE_PATH,
      ...(shared ? { domain } : {}),
      sameSite: ctx.context.baseURL.startsWith('https:') ? 'none' : 'lax',
    },
  );
  ctx.setCookie(cookie.name, value, cookie.attributes);
}

function clearCompletionCookie(ctx: GenericEndpointContext, domain: string): void {
  const shared = Boolean(domain);
  const sharedCookie = ctx.context.createAuthCookie(SHARED_COMPLETION_COOKIE_NAME, {
    maxAge: 0,
    path: COMPLETION_COOKIE_PATH,
    ...(shared ? { domain } : {}),
    sameSite: ctx.context.baseURL.startsWith('https:') ? 'none' : 'lax',
  });
  ctx.setCookie(sharedCookie.name, '', sharedCookie.attributes);
  const normalCookie = ctx.context.createAuthCookie(COMPLETION_COOKIE_NAME, {
    maxAge: 0,
    path: COMPLETION_COOKIE_PATH,
    sameSite: ctx.context.baseURL.startsWith('https:') ? 'none' : 'lax',
  });
  ctx.setCookie(normalCookie.name, '', normalCookie.attributes);
}

function redirect303(ctx: GenericEndpointContext, location: string): Response {
  ctx.setHeader('cache-control', 'no-store');
  ctx.setHeader('pragma', 'no-cache');
  ctx.setHeader('referrer-policy', 'no-referrer');
  ctx.setHeader('location', location);
  return new Response(null, { status: 303 });
}

function callbackLocation(base: string, status: string, flowId?: string): string {
  const target = new URL('/onelink/callback', base);
  target.searchParams.set('status', status);
  if (flowId) target.searchParams.set('flow', flowId);
  return target.toString();
}

function flowRedirectBase(config: OneLinkSsoConfig, flow: OneLinkFlowRecord | null): string {
  return flow?.credentialMode === 'token' && flow.returnOrigin
    ? flow.returnOrigin
    : config.frontendOrigin;
}

function redirectFlowStatus(
  ctx: GenericEndpointContext,
  config: OneLinkSsoConfig,
  flow: OneLinkFlowRecord | null,
  status: string,
): Response {
  clearStateCookie(ctx);
  return redirect303(
    ctx,
    callbackLocation(
      flowRedirectBase(config, flow),
      status,
      flow?.credentialMode === 'token' ? flow.id : undefined,
    ),
  );
}

async function readCurrentSession(
  ctx: GenericEndpointContext,
): Promise<{ readonly userId: string; readonly sessionId: string } | null> {
  const session = await getSession()({
    context: ctx.context,
    headers: ctx.headers ?? new Headers(),
    query: { disableCookieCache: true, disableRefresh: true },
    asResponse: false,
  });
  if (!session) return null;
  if (isUserDisabled(session.user)) {
    await ctx.context.internalAdapter.deleteSession(session.session.token);
    return null;
  }
  return { userId: session.user.id, sessionId: session.session.id };
}

function requireSession(
  ctx: GenericEndpointContext,
): Promise<{ userId: string; sessionId: string }> {
  return readCurrentSession(ctx).then((session) => {
    if (!session)
      throw new APIError(
        'UNAUTHORIZED',
        { code: 'SESSION_REQUIRED', message: 'Mio session required' },
        ctx.responseHeaders,
      );
    return session;
  });
}

function assertFlowIdentity(flow: OneLinkFlowRecord): asserts flow is OneLinkFlowRecord & {
  readonly issuer: string;
  readonly clientId: string;
  readonly subject: string;
} {
  if (!flow.issuer || !flow.clientId || !flow.subject)
    throw new APIError('BAD_REQUEST', {
      code: 'ONELINK_IDENTITY_UNVERIFIED',
      message: 'OneLink identity is not verified',
    });
}

async function ensureIdentityForUser(
  client: Parameters<typeof insertOneLinkIdentity>[0],
  flow: OneLinkFlowRecord & { issuer: string; clientId: string; subject: string },
  userId: string,
): Promise<void> {
  const existing = await lockOneLinkIdentity(client, flow.issuer, flow.clientId, flow.subject);
  if (existing) {
    if (existing.userId !== userId)
      throw new APIError('CONFLICT', {
        code: 'ONELINK_IDENTITY_ALREADY_BOUND',
        message: 'OneLink identity is already bound',
      });
    return;
  }
  const own = await client.query(
    'SELECT "identityKey" FROM "mioOnelinkIdentity" WHERE "userId"=$1 FOR UPDATE',
    [userId],
  );
  if (own.rowCount)
    throw new APIError('CONFLICT', {
      code: 'ONELINK_USER_ALREADY_BOUND',
      message: 'Mio account already has a OneLink identity',
    });
  await insertOneLinkIdentity(client, {
    issuer: flow.issuer,
    clientId: flow.clientId,
    subject: flow.subject,
    userId,
  });
}

async function backfillPhone(
  client: Parameters<typeof lockUserByPhone>[0],
  flow: OneLinkFlowRecord & { issuer: string; clientId: string; subject: string },
  user: { readonly id: string; readonly phoneNumber: string | null },
): Promise<'bound_phone' | 'merge_blocked' | null> {
  if (!flow.phone || user.phoneNumber) return null;
  const holder = await lockUserByPhone(client, flow.phone);
  if (holder && holder.id !== user.id) return 'merge_blocked';
  await client.query(
    'UPDATE "user" SET "phoneNumber"=$2, "phoneNumberVerified"=true, "updatedAt"=clock_timestamp() WHERE id=$1',
    [user.id, flow.phone],
  );
  return 'bound_phone';
}

async function completeBindFlow(
  client: Parameters<typeof lockUserById>[0],
  flow: OneLinkFlowRecord & { issuer: string; clientId: string; subject: string },
  userId: string,
): Promise<BoundResult> {
  if (flow.userId !== userId)
    throw new APIError('FORBIDDEN', {
      code: 'ONELINK_BIND_SESSION_CHANGED',
      message: 'The initiating account changed',
    });
  await ensureIdentityForUser(client, flow, userId);
  const consumed = await consumeOneLinkFlowInTransaction(client, flow.id);
  if (!consumed)
    throw new APIError('BAD_REQUEST', {
      code: 'ONELINK_FLOW_REPLAYED',
      message: 'OneLink flow is already used',
    });
  return { kind: 'bound' };
}

async function completeExistingIdentity(
  client: Parameters<typeof lockUserById>[0],
  flow: OneLinkFlowRecord & { issuer: string; clientId: string; subject: string },
  identityUserId: string,
  placeholderDomain: string,
  phoneAutoAccount: boolean,
): Promise<AuthenticatedResult> {
  const user = await lockUserById(client, identityUserId);
  if (!user || user.deletedAt) {
    return completeCreateOrAuto(client, flow, null, null, placeholderDomain, phoneAutoAccount);
  }
  if (user.disabled) {
    throw new APIError('FORBIDDEN', {
      code: 'ONELINK_ACCOUNT_UNAVAILABLE',
      message: 'Mio account is disabled',
    });
  }
  const accountAction = await backfillPhone(client, flow, user);
  await markOneLinkUserLogin(client, user.id);
  const consumed = await consumeOneLinkFlowInTransaction(client, flow.id);
  if (!consumed)
    throw new APIError('BAD_REQUEST', {
      code: 'ONELINK_FLOW_REPLAYED',
      message: 'OneLink flow is already used',
    });
  return {
    kind: 'authenticated',
    userId: user.id,
    phoneBound: Boolean(user.phoneNumberVerified && (user.phoneNumber || flow.phone)),
    accountAction,
  };
}

async function completeCreateOrAuto(
  client: Parameters<typeof lockUserById>[0],
  flow: OneLinkFlowRecord & { issuer: string; clientId: string; subject: string },
  choice: 'create' | 'link_existing' | null,
  linkUserId: string | null,
  placeholderDomain: string,
  phoneAutoAccount: boolean,
): Promise<AuthenticatedResult> {
  if (linkUserId) {
    const user = await lockUserById(client, linkUserId);
    if (!user || user.deletedAt || user.disabled || !user.phoneNumberVerified || !user.phoneNumber)
      throw new APIError('NOT_FOUND', {
        code: 'ONELINK_EXISTING_ACCOUNT_NOT_FOUND',
        message: 'Existing verified phone account not found',
      });
    await ensureIdentityForUser(client, flow, user.id);
    await markOneLinkUserLogin(client, user.id);
    const consumed = await consumeOneLinkFlowInTransaction(client, flow.id);
    if (!consumed)
      throw new APIError('BAD_REQUEST', {
        code: 'ONELINK_FLOW_REPLAYED',
        message: 'OneLink flow is already used',
      });
    return {
      kind: 'authenticated',
      userId: user.id,
      phoneBound: true,
      accountAction: null,
    };
  }

  if (flow.phone && phoneAutoAccount) {
    const holder = await lockUserByPhone(client, flow.phone);
    if (holder) {
      if (holder.deletedAt || holder.disabled)
        throw new APIError('FORBIDDEN', {
          code: 'ONELINK_ACCOUNT_UNAVAILABLE',
          message: 'Mio account is unavailable',
        });
      if (await userHasOneLinkIdentityInClient(client, holder.id))
        throw new APIError('CONFLICT', {
          code: 'ONELINK_ACCOUNT_MERGE_BLOCKED',
          message: 'Phone account already has a OneLink identity',
        });
      await ensureIdentityForUser(client, flow, holder.id);
      await markOneLinkUserLogin(client, holder.id);
      const consumed = await consumeOneLinkFlowInTransaction(client, flow.id);
      if (!consumed)
        throw new APIError('BAD_REQUEST', {
          code: 'ONELINK_FLOW_REPLAYED',
          message: 'OneLink flow is already used',
        });
      return {
        kind: 'authenticated',
        userId: holder.id,
        phoneBound: true,
        accountAction: 'merged',
      };
    }
    if (!placeholderDomain)
      throw new APIError('SERVICE_UNAVAILABLE', {
        code: 'AUTH_UNAVAILABLE',
        message: 'Authentication unavailable',
      });
    const userId = await createOneLinkPhoneUser(client, {
      phone: flow.phone,
      nickname: flow.profileNickname,
      avatarUrl: flow.profileAvatarUrl,
      placeholderDomain,
    });
    await ensureIdentityForUser(client, flow, userId);
    const consumed = await consumeOneLinkFlowInTransaction(client, flow.id);
    if (!consumed)
      throw new APIError('BAD_REQUEST', {
        code: 'ONELINK_FLOW_REPLAYED',
        message: 'OneLink flow is already used',
      });
    return {
      kind: 'authenticated',
      userId,
      phoneBound: true,
      accountAction: 'created',
    };
  }

  if (choice !== 'create')
    throw new APIError('CONFLICT', {
      code: 'ONELINK_ACCOUNT_CHOICE_REQUIRED',
      message: 'Choose create or link_existing',
    });
  if (!placeholderDomain)
    throw new APIError('SERVICE_UNAVAILABLE', {
      code: 'AUTH_UNAVAILABLE',
      message: 'Authentication unavailable',
    });
  const userId = await createOneLinkEmptyUser(client, placeholderDomain);
  await ensureIdentityForUser(client, flow, userId);
  const consumed = await consumeOneLinkFlowInTransaction(client, flow.id);
  if (!consumed)
    throw new APIError('BAD_REQUEST', {
      code: 'ONELINK_FLOW_REPLAYED',
      message: 'OneLink flow is already used',
    });
  return {
    kind: 'authenticated',
    userId,
    phoneBound: false,
    accountAction: 'created',
  };
}

async function userHasOneLinkIdentityInClient(
  client: Parameters<typeof lockUserById>[0],
  userId: string,
): Promise<boolean> {
  const result = await client.query(
    'SELECT 1 FROM "mioOnelinkIdentity" WHERE "userId"=$1 LIMIT 1',
    [userId],
  );
  return Boolean(result.rowCount);
}

async function completeFlow(
  client: Parameters<typeof lockUserById>[0],
  flow: OneLinkFlowRecord & { issuer: string; clientId: string; subject: string },
  input: CompleteInput,
  currentUserId: string | null,
  linkUserId: string | null,
  placeholderDomain: string,
  phoneAutoAccount: boolean,
): Promise<CompleteResult> {
  if (flow.intent === 'bind') {
    if (!currentUserId)
      throw new APIError('UNAUTHORIZED', {
        code: 'SESSION_REQUIRED',
        message: 'Mio session required',
      });
    return completeBindFlow(client, flow, currentUserId);
  }

  const identity = await lockOneLinkIdentity(client, flow.issuer, flow.clientId, flow.subject);
  if (identity) {
    return completeExistingIdentity(
      client,
      flow,
      identity.userId,
      placeholderDomain,
      phoneAutoAccount,
    );
  }
  if (flow.phone && phoneAutoAccount) {
    return completeCreateOrAuto(
      client,
      flow,
      input.choice,
      null,
      placeholderDomain,
      phoneAutoAccount,
    );
  }
  if (input.choice === 'link_existing') {
    if (!linkUserId)
      throw new APIError('NOT_FOUND', {
        code: 'ONELINK_EXISTING_ACCOUNT_NOT_FOUND',
        message: 'Existing verified phone account not found',
      });
    return completeCreateOrAuto(
      client,
      flow,
      input.choice,
      linkUserId,
      placeholderDomain,
      phoneAutoAccount,
    );
  }
  return completeCreateOrAuto(
    client,
    flow,
    input.choice,
    null,
    placeholderDomain,
    phoneAutoAccount,
  );
}

async function issueSession(
  ctx: GenericEndpointContext,
  pool: Pool,
  userId: string,
): Promise<void> {
  const user = await readOneLinkUser(pool, userId);
  if (!user || user.deletedAt || user.disabled)
    throw new APIError('FORBIDDEN', {
      code: 'ONELINK_ACCOUNT_UNAVAILABLE',
      message: 'Mio account is unavailable',
    });
  let session;
  try {
    session = await ctx.context.internalAdapter.createSession(user.id);
  } catch {
    return authUnavailable(ctx.responseHeaders);
  }
  if (!session) return authUnavailable(ctx.responseHeaders);
  const owned = await pool.query(
    `SELECT 1 FROM "user" u JOIN "session" s ON s."userId"=u.id
     JOIN "mioOnelinkIdentity" i ON i."userId"=u.id
     WHERE u.id=$1 AND s.id=$2 AND s."expiresAt">clock_timestamp()
       AND COALESCE(u.disabled,false)=false
       AND EXISTS (SELECT 1 FROM "mioOnelinkIdentity" i2 WHERE i2."userId"=u.id)`,
    [user.id, session.id],
  );
  if (!owned.rowCount) {
    await ctx.context.internalAdapter.deleteSession(session.token);
    throw new APIError('BAD_REQUEST', {
      code: 'ONELINK_FLOW_REPLAYED',
      message: 'OneLink identity is no longer current',
    });
  }
  await setSessionCookie(ctx, { session, user });
}

/** OneLink 1.5.1-compatible start, direct backend callback, completion and token-bound mode. */
export function oneLinkPlugin(
  config: { readonly baseURL: string; readonly secret: string },
  pool: Pool,
  oneLinkConfig: OneLinkSsoConfig | undefined,
  getPolicy: OneLinkSsoPolicyReader,
  _sms: unknown,
  placeholderDomain: string,
): BetterAuthPlugin {
  return {
    id: 'mio-onelink',
    schema: oneLinkFlowSchema,
    endpoints: {
      startOneLink: createAuthEndpoint('/onelink/start', { method: 'POST' }, async (ctx) => {
        const { config: ssoConfig, policy } = requireOneLinkReady(oneLinkConfig, getPolicy);
        const input = parseStartBody(ctx.body);
        if (!input) invalidInput(ctx.responseHeaders);

        let userId: string | null = null;
        if (input.intent === 'bind') {
          userId = (await requireSession(ctx)).userId;
        }

        let ownerHash: string | null = null;
        let returnOrigin: string | null = null;
        if (input.credentialMode === 'token') {
          if (!ssoConfig.tokenModeEnabled) invalidInput(ctx.responseHeaders);
          returnOrigin = input.returnOrigin
            ? parseReturnOrigin(input.returnOrigin, ssoConfig.allowedReturnOrigins)
            : null;
          if (!returnOrigin) invalidInput(ctx.responseHeaders);
          const credential = readCredential(ctx.headers);
          if (!credential)
            throw new APIError(
              'UNAUTHORIZED',
              { code: 'ONELINK_REQUEST_TOKEN_REQUIRED', message: 'Request token required' },
              ctx.responseHeaders,
            );
          ownerHash = credentialHash(credential);
        }

        const state = randomBytes(32).toString('base64url');
        await createOneLinkFlow(pool, {
          stateHash: sha256Utf8(state),
          intent: input.intent,
          userId,
          credentialMode: input.credentialMode,
          ownerHash,
          returnOrigin,
          clientKey: input.credentialMode === 'token' ? policy.clientName : null,
          ttlSeconds: ssoConfig.stateTtlSeconds,
        });
        if (input.credentialMode === 'cookie')
          setStateCookie(ctx, state, ssoConfig.stateTtlSeconds);
        return ctx.json(buildOneLinkStartResult(ssoConfig, state));
      }),

      callbackOneLink: createAuthEndpoint('/callback/onelink', { method: 'GET' }, async (ctx) => {
        ctx.setHeader('cache-control', 'no-store');
        ctx.setHeader('pragma', 'no-cache');
        ctx.setHeader('referrer-policy', 'no-referrer');
        const { config: ssoConfig, policy } = requireOneLinkReady(oneLinkConfig, getPolicy, {
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
        });

        const query = (ctx.query ?? {}) as Record<string, unknown>;
        const queryState = typeof query.state === 'string' ? query.state : '';
        const stateCookie = readStateCookie(ctx);
        const accessToken = typeof query.access_token === 'string' ? query.access_token : '';
        const openId =
          typeof query.openId === 'string'
            ? query.openId
            : typeof query.open_id === 'string'
              ? query.open_id
              : '';
        const secret = typeof query.secret === 'string' ? query.secret : '';
        const unauthorized =
          typeof query.unauthorized === 'string' &&
          query.unauthorized.trim().toLowerCase() === 'true';
        const providerInitiated = !queryState && !stateCookie && Boolean(accessToken);

        let flow: OneLinkFlowRecord | null = null;
        if (providerInitiated) {
          const flowId = await createOneLinkFlow(pool, {
            stateHash: sha256Utf8(randomBytes(32).toString('base64url')),
            intent: 'login',
            userId: null,
            credentialMode: 'cookie',
            ownerHash: null,
            returnOrigin: null,
            clientKey: null,
            ttlSeconds: ssoConfig.stateTtlSeconds,
          });
          flow = await readOneLinkFlowByIdFromPool(pool, flowId);
        } else {
          if (!queryState && !stateCookie)
            return redirectFlowStatus(ctx, ssoConfig, null, 'state_missing');
          if (queryState) {
            flow = await readOneLinkFlowByStateHash(pool, sha256Utf8(queryState));
            if (flow?.credentialMode !== 'token' && stateCookie && queryState !== stateCookie)
              return redirectFlowStatus(ctx, ssoConfig, flow, 'state_mismatch');
            if (flow?.credentialMode !== 'token' && !stateCookie)
              return redirectFlowStatus(ctx, ssoConfig, flow, 'state_mismatch');
          } else if (stateCookie) {
            flow = await readOneLinkFlowByStateHash(pool, sha256Utf8(stateCookie));
          }
        }

        if (!flow) return redirectFlowStatus(ctx, ssoConfig, null, 'state_invalid');
        if (flow.status !== 'pending')
          return redirectFlowStatus(ctx, ssoConfig, flow, 'state_replayed');
        if (flow.expired) {
          await failOneLinkFlow(pool, flow.id, 'expired');
          return redirectFlowStatus(ctx, ssoConfig, flow, 'state_expired');
        }
        if (unauthorized) {
          await failOneLinkFlow(pool, flow.id, 'rejected');
          return redirectFlowStatus(ctx, ssoConfig, flow, 'unauthorized');
        }
        if (!accessToken && openId && secret) {
          await failOneLinkFlow(pool, flow.id, 'failed');
          return redirectFlowStatus(ctx, ssoConfig, flow, 'cross_client_unsupported');
        }
        if (!accessToken) {
          await failOneLinkFlow(pool, flow.id, 'failed');
          return redirectFlowStatus(ctx, ssoConfig, flow, 'invalid_response');
        }
        if (
          providerInitiated &&
          ssoConfig.verifierMode === 'local_unverified' &&
          !ssoConfig.allowUnverifiedProviderLogin
        ) {
          await failOneLinkFlow(pool, flow.id, 'failed');
          return redirectFlowStatus(ctx, ssoConfig, flow, 'verification_unavailable');
        }
        if (!(await claimOneLinkFlowForVerification(pool, flow.id)))
          return redirectFlowStatus(ctx, ssoConfig, flow, 'state_replayed');

        let identity;
        try {
          identity = await verifyOneLinkTokens(ssoConfig, accessToken, policy.allowedClientIds);
        } catch (error) {
          const reason = error instanceof OneLinkVerificationError ? error.reason : 'unavailable';
          await failOneLinkFlow(pool, flow.id, 'failed');
          return redirectFlowStatus(
            ctx,
            ssoConfig,
            flow,
            reason === 'identity_mismatch'
              ? 'identity_mismatch'
              : reason === 'rejected'
                ? 'verification_failed'
                : 'verification_unavailable',
          );
        }

        const completion = randomBytes(32).toString('base64url');
        const verified = await markOneLinkFlowVerified(
          pool,
          flow.id,
          {
            issuer: identity.issuer,
            clientId: identity.clientId,
            subject: identity.subject,
            phone: identity.phone,
            phoneMasked: maskOneLinkPhone(identity.phone),
            profileNickname: identity.nickname,
            profileAvatarUrl: identity.avatarUrl,
            identityTrust: identity.identityTrust,
          },
          sha256Utf8(completion),
          ssoConfig.completionTtlSeconds,
        );
        if (!verified) return redirectFlowStatus(ctx, ssoConfig, flow, 'state_replayed');

        clearStateCookie(ctx);
        if (flow.credentialMode === 'token') {
          return redirect303(
            ctx,
            callbackLocation(flow.returnOrigin ?? ssoConfig.frontendOrigin, 'continue', flow.id),
          );
        }
        setCompletionCookie(
          ctx,
          completion,
          ssoConfig.completionTtlSeconds,
          ssoConfig.completionCookieDomain,
        );
        return redirect303(ctx, callbackLocation(ssoConfig.frontendOrigin, 'continue'));
      }),

      completeOneLink: createAuthEndpoint('/onelink/complete', { method: 'POST' }, async (ctx) => {
        const { config: ssoConfig } = requireOneLinkReady(oneLinkConfig, getPolicy);
        const input = parseCompleteBody(ctx.body);
        if (!input) invalidInput(ctx.responseHeaders);

        let flow: OneLinkFlowRecord | null = null;
        let currentUserId: string | null = null;
        let linkUserId: string | null = null;

        if (input.flowId) {
          if (!ssoConfig.tokenModeEnabled) invalidInput(ctx.responseHeaders);
          const credential = readCredential(ctx.headers);
          if (!credential)
            throw new APIError(
              'UNAUTHORIZED',
              { code: 'ONELINK_REQUEST_TOKEN_REQUIRED', message: 'Request token required' },
              ctx.responseHeaders,
            );
          flow = await readOneLinkFlowByIdFromPool(pool, input.flowId);
          if (!flow) {
            throw new APIError('BAD_REQUEST', {
              code: 'ONELINK_FLOW_NOT_FOUND',
              message: 'OneLink flow not found',
            });
          }
          if (flow.credentialMode !== 'token' || flow.ownerHash !== credentialHash(credential))
            throw new APIError('FORBIDDEN', {
              code: 'ONELINK_REQUEST_TOKEN_MISMATCH',
              message: 'Request token does not own this flow',
            });
        } else {
          const completion =
            readCompletionCookie(ctx, Boolean(ssoConfig.completionCookieDomain)) ??
            readCompletionCookie(ctx, false);
          if (!completion) {
            throw new APIError('BAD_REQUEST', {
              code: 'ONELINK_FLOW_NOT_FOUND',
              message: 'OneLink flow not found',
            });
          }
          flow = await readOneLinkFlowByCompletionHash(pool, sha256Utf8(completion));
          if (!flow) {
            throw new APIError('BAD_REQUEST', {
              code: 'ONELINK_FLOW_NOT_FOUND',
              message: 'OneLink flow not found',
            });
          }
          if (flow.credentialMode !== 'cookie')
            throw new APIError('FORBIDDEN', {
              code: 'ONELINK_REQUEST_TOKEN_MISMATCH',
              message: 'Request token required for this flow',
            });
        }

        if (
          input.choice === 'link_existing' &&
          !(flow.phone && ssoConfig.phoneAutoAccount) &&
          flow.intent === 'login'
        ) {
          if (!input.phone || !input.smsCode) invalidInput(ctx.responseHeaders);
          const consumed = await consumePhoneLoginChallenge(
            pool,
            config.secret,
            input.phone,
            input.smsCode,
          );
          if (consumed.status === 'invalid')
            throw new APIError('BAD_REQUEST', {
              code: 'ONELINK_SMS_CODE_INVALID',
              message: 'Invalid verification code',
            });
          if (consumed.status === 'disabled')
            throw new APIError('FORBIDDEN', {
              code: 'ONELINK_ACCOUNT_UNAVAILABLE',
              message: 'Mio account is unavailable',
            });
          if (!consumed.userId)
            throw new APIError('NOT_FOUND', {
              code: 'ONELINK_EXISTING_ACCOUNT_NOT_FOUND',
              message: 'Existing verified phone account not found',
            });
          linkUserId = consumed.userId;
        }

        if (flow.intent === 'bind') currentUserId = (await requireSession(ctx)).userId;

        const flowId = flow.id;
        const result = await withAuthTransaction(pool, async (client) => {
          const locked = await readOneLinkFlowById(client, flowId);
          if (!locked) {
            throw new APIError('BAD_REQUEST', {
              code: 'ONELINK_FLOW_NOT_FOUND',
              message: 'OneLink flow not found',
            });
          }
          if (locked.status === 'consumed') {
            throw new APIError('BAD_REQUEST', {
              code: 'ONELINK_FLOW_REPLAYED',
              message: 'OneLink flow is already used',
            });
          }
          if (locked.status !== 'verified' || locked.expired) {
            throw new APIError('BAD_REQUEST', {
              code: 'ONELINK_FLOW_NOT_FOUND',
              message: 'OneLink flow not found',
            });
          }
          if (locked.credentialMode === 'cookie') {
            const completion =
              readCompletionCookie(ctx, Boolean(ssoConfig.completionCookieDomain)) ??
              readCompletionCookie(ctx, false);
            if (!completion || locked.completionHash !== sha256Utf8(completion)) {
              throw new APIError('BAD_REQUEST', {
                code: 'ONELINK_FLOW_NOT_FOUND',
                message: 'OneLink flow not found',
              });
            }
          }
          assertFlowIdentity(locked);
          return completeFlow(
            client,
            locked,
            input,
            currentUserId,
            linkUserId,
            placeholderDomain,
            ssoConfig.phoneAutoAccount,
          );
        });

        clearCompletionCookie(ctx, ssoConfig.completionCookieDomain);
        if (result.kind === 'bound') return ctx.json({ status: 'bound' });
        await issueSession(ctx, pool, result.userId);
        return ctx.json({
          status: 'authenticated',
          phone_bound: result.phoneBound,
          account_action: result.accountAction,
        });
      }),
    },
  };
}
