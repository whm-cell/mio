import { createHash } from 'node:crypto';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { parseJsonBody } from '../http-request.ts';
import { AUTH_BASE_PATH } from './config.ts';
import type { Authentication } from './service.ts';

const endpoints = new Map([
  [AUTH_BASE_PATH + '/send-code', '/phone-number/send-otp'],
  [AUTH_BASE_PATH + '/verify-code-login', '/phone-number/verify'],
  [AUTH_BASE_PATH + '/refresh', '/get-session'],
  [AUTH_BASE_PATH + '/logout', '/sign-out'],
]);

export function legacyPostTarget(path: string) {
  return endpoints.get(path);
}

// Non-secret correlation markers for the old same-origin UI. They cannot authenticate a
// request. The HttpOnly cookie remains mandatory and revocation is checked by Mio.
function marker(sessionId: string, kind: 'access' | 'refresh') {
  return createHash('sha256')
    .update(JSON.stringify(['mio-legacy', kind, sessionId]))
    .digest('base64url');
}

export function matchesLegacySession(headers: Headers, sessionId: string) {
  return headers.get('authorization') === 'Bearer ' + marker(sessionId, 'access');
}

function tokens(sessionId: string) {
  return {
    access_token: marker(sessionId, 'access'),
    refresh_token: marker(sessionId, 'refresh'),
    token_type: 'bearer',
  };
}

function error(status: number, detail: string) {
  return Response.json({ detail }, { status });
}

export async function legacySessionRequest(
  auth: Authentication,
  baseURL: string,
  target: string,
  headers: Headers,
  raw: string,
): Promise<Response> {
  const logout = target === '/sign-out';
  const refresh = target === '/get-session';
  const input = logout && !raw ? {} : parseJsonBody(Buffer.from(raw), true);
  const keys = Object.keys(input);
  if (logout || refresh) {
    const current = await auth.identity(headers);
    if (!current) return error(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
    if (logout && (keys.length || !matchesLegacySession(headers, current.sessionId)))
      return error(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
    if (
      refresh &&
      (keys.length !== 1 || input.refresh_token !== marker(current.sessionId, 'refresh'))
    )
      return error(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
  } else {
    const verify = target === '/phone-number/verify';
    if (
      !keys.includes('phone') ||
      keys.some((key) => key !== 'phone' && !(verify && key === 'code'))
    )
      return error(HTTP_STATUS.BAD_REQUEST, 'INVALID_INPUT');
  }
  const forwarded = new Headers(headers);
  forwarded.delete('authorization');
  if (refresh) forwarded.delete('content-type');
  else forwarded.set('content-type', 'application/json');
  const result = await auth.handler(
    new Request(baseURL + AUTH_BASE_PATH + target, {
      method: refresh ? 'GET' : 'POST',
      headers: forwarded,
      ...(refresh
        ? {}
        : { body: JSON.stringify(logout ? {} : { phoneNumber: input.phone, code: input.code }) }),
    }),
  );
  if (!result.ok || logout) return result;
  const responseHeaders = new Headers(result.headers);
  responseHeaders.delete('content-length');
  const cookies = result.headers.getSetCookie();
  if (target === '/phone-number/send-otp')
    return Response.json(
      { success: true, message: '验证码已发送', expires_in: 300, debug_code: null },
      { headers: responseHeaders },
    );
  const sessionHeaders = new Headers();
  if (refresh) sessionHeaders.set('cookie', headers.get('cookie') ?? '');
  else sessionHeaders.set('cookie', cookies.map((value) => value.split(';')[0]).join('; '));
  const identity = await auth.identity(sessionHeaders);
  if (!identity) return error(HTTP_STATUS.UNAUTHORIZED, 'UNAUTHORIZED');
  return Response.json(tokens(identity.sessionId), { headers: responseHeaders });
}
