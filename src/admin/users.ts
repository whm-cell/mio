import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { IncomingMessage } from 'node:http';
import { parseProfilePatch } from '../auth/account.ts';
import type { AdminUserMutation, AdminUserQuery } from '../auth/account.ts';
import type { Authentication } from '../auth/service.ts';
import { readJsonBody } from '../http-request.ts';
import { AdminError } from './contracts.ts';
import type { AdminPrincipal } from './contracts.ts';
import type { AdminService } from './service.ts';

export function userRoute(path: string) {
  if (path === '/users') return { methods: ['GET'], userId: null, action: null };
  const match = /^\/users\/([A-Za-z0-9_-]{1,128})(?:\/(disable|enable))?$/.exec(path);
  if (!match) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'NOT_FOUND');
  const action = match[2] as 'disable' | 'enable' | undefined;
  return { methods: action ? ['POST'] : ['GET', 'PATCH'], userId: match[1]!, action };
}

function pageNumber(raw: string, max: number): number {
  const value = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || value > max)
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  return value;
}

function userQuery(params: URLSearchParams): AdminUserQuery {
  const values = new Map(params);
  if (
    values.size !== params.size ||
    [...values.keys()].some((key) => !['q', 'status', 'page', 'pageSize'].includes(key))
  ) {
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  }
  const q = values.get('q')?.trim() ?? null;
  const status = values.get('status') ?? null;
  if (
    (q !== null && (!q || [...q].length > 100 || q.includes('\0'))) ||
    (status !== null && status !== 'active' && status !== 'disabled' && status !== 'deleted')
  )
    throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  return {
    q,
    status,
    page: pageNumber(values.get('page') ?? '1', 1_000_000),
    pageSize: pageNumber(values.get('pageSize') ?? '20', 100),
  };
}

function userMutation(
  action: 'disable' | 'enable' | undefined,
  body: Record<string, unknown>,
): AdminUserMutation {
  const count = Object.keys(body).length;
  if (action && count === 0) return { action };
  if (!action && count === 1 && 'name' in body) {
    const patch = parseProfilePatch(body);
    if (patch?.name !== undefined) return { action: 'rename', name: patch.name };
  }
  throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
}

export async function handleUserRequest(
  auth: Authentication | undefined,
  route: ReturnType<typeof userRoute>,
  ctx: {
    request: IncomingMessage;
    url: URL;
    method: string;
    isJson: boolean;
    bodyLimit: number;
    principal: AdminPrincipal;
    service: AdminService;
  },
) {
  if (!auth) throw new AdminError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ADMIN_UNAVAILABLE');
  const { userId, action } = route;
  if (userId === null) return auth.listAdminUsers(userQuery(ctx.url.searchParams));
  if (ctx.url.search) throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
  if (ctx.method === 'GET') {
    const user = await auth.readAdminUser(userId);
    if (!user) throw new AdminError(HTTP_STATUS.NOT_FOUND, 'USER_NOT_FOUND');
    return { user };
  }
  if (!ctx.isJson) throw new AdminError(HTTP_STATUS.UNSUPPORTED_MEDIA_TYPE, 'JSON_REQUIRED');
  const body = await readJsonBody(ctx.request, ctx.bodyLimit, true);
  const result = await auth.changeAdminUser(userId, userMutation(action, body), (entry) =>
    ctx.service.recordUserOperation(ctx.principal, userId, entry),
  );
  if (result === 'USER_NOT_FOUND') throw new AdminError(HTTP_STATUS.NOT_FOUND, result);
  if (result === 'ACCOUNT_DELETED') throw new AdminError(HTTP_STATUS.CONFLICT, result);
  return result;
}
