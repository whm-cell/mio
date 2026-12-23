import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { Authentication } from '../auth/service.ts';
import type { ExampleManagement } from '../home-examples/management.ts';
import type { PublishInput } from '../home-examples/slots.ts';
import { AdminError, type AdminPrincipal } from './contracts.ts';
import type { AdminService } from './service.ts';

export function homeExampleRoute(path: string | null) {
  if (!path) return;
  if (path === '/home-examples') return { kind: 'list' as const, methods: ['GET'] };
  const userId = /^\/users\/([^/]+)\/example-candidates$/.exec(path)?.[1];
  if (userId) return { kind: 'candidates' as const, userId, methods: ['GET'] };
  const jobId = /^\/home-examples\/jobs\/([^/]+)$/.exec(path)?.[1];
  if (jobId) return { kind: 'job' as const, jobId, methods: ['GET'] };
  const slot = /^\/home-examples\/([^/]+)$/.exec(path)?.[1];
  if (slot) return { kind: 'slot' as const, slot, methods: ['PUT', 'DELETE'] };
}

function invalidInput(): never {
  throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'ADMIN_INPUT_INVALID');
}

function invalidQuery(): never {
  throw new AdminError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
}

function candidateQuery(params: URLSearchParams): Parameters<ExampleManagement['candidates']>[1] {
  const fields = new Map(params);
  const kind = fields.get('kind');
  const q = fields.get('q')?.trim() ?? '';
  const rawLimit = fields.get('limit') ?? '20';
  const limit = Number(rawLimit);
  if (
    fields.size !== params.size ||
    (kind !== 'canvas' && kind !== 'drama') ||
    q.includes('\0') ||
    [...q].length > 100 ||
    !/^[1-9]\d{0,2}$/.test(rawLimit) ||
    limit > 100
  )
    invalidQuery();
  const cursor = fields.get('cursor');
  if (cursor === undefined) return { kind, q, limit };
  const [micros, id, extra] = cursor.split('.');
  // Keep the microseconds as decimal text, bounded below PostgreSQL bigint overflow.
  if (!micros || !/^(0|[1-9]\d{0,17})$/.test(micros) || !id || !isUuidV4(id) || extra !== undefined)
    invalidQuery();
  return { kind, q, limit, cursor: { micros, id } };
}

function sourceId(value: unknown) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) invalidInput();
  return value;
}

async function sourceName(auth: Authentication | undefined, userId: string) {
  if (!auth) throw new AdminError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ADMIN_UNAVAILABLE');
  const user = await auth.readAdminUser(userId);
  return !user || user.status === 'deleted' ? null : user.name;
}

async function requireSourceUser(auth: Authentication | undefined, userId: string) {
  if ((await sourceName(auth, userId)) === null)
    throw new AdminError(HTTP_STATUS.NOT_FOUND, 'USER_NOT_FOUND');
}

function publication(body: Record<string, unknown>, expectedRevision: number): PublishInput {
  const { projectId, title } = body;
  if (typeof projectId !== 'string' || !isUuidV4(projectId)) invalidInput();
  const input: PublishInput = { userId: sourceId(body.userId), projectId, expectedRevision };
  if (title !== undefined) {
    if (typeof title !== 'string' || !title.isWellFormed() || /\p{Cc}/u.test(title)) invalidInput();
    const trimmed = title.trim();
    if (!trimmed || [...trimmed].length > 100) invalidInput();
    input.title = trimmed;
  }
  return input;
}

export async function handleHomeExampleRequest(
  route: NonNullable<ReturnType<typeof homeExampleRoute>>,
  ctx: {
    auth: Authentication | undefined;
    management: ExampleManagement | undefined;
    principal: AdminPrincipal;
    service: AdminService;
    method: string;
    params: URLSearchParams;
    readAuthJson: (keys: readonly string[]) => Promise<{ body: Record<string, unknown> }>;
  },
) {
  const { auth, management, principal, service } = ctx;
  if (!management) throw new AdminError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ADMIN_UNAVAILABLE');
  if (route.kind === 'candidates') {
    const userId = sourceId(route.userId);
    const query = candidateQuery(ctx.params);
    await requireSourceUser(auth, userId);
    return management.candidates(userId, query);
  }
  if (route.kind === 'job') {
    if (!isUuidV4(route.jobId)) invalidQuery();
    return management.job(route.jobId);
  }
  if (route.kind === 'list') {
    const { slots, activeJobs } = await management.read();
    const named = async (slot: typeof slots.canvas) =>
      slot && { ...slot, sourceOwnerName: await sourceName(auth, slot.sourceOwnerId) };
    const [canvas, drama] = await Promise.all([named(slots.canvas), named(slots.drama)]);
    return { slots: { canvas, drama }, activeJobs };
  }

  const { slot } = route;
  if (slot !== 'canvas' && slot !== 'drama') invalidInput();
  const { body } = await ctx.readAuthJson(
    ctx.method === 'DELETE'
      ? ['expectedRevision']
      : ['userId', 'projectId', 'expectedRevision', 'title'],
  );
  const { expectedRevision } = body;
  if (
    typeof expectedRevision !== 'number' ||
    !Number.isInteger(expectedRevision) ||
    expectedRevision < 0 ||
    expectedRevision > 2147483647
  )
    invalidInput();
  if (ctx.method === 'DELETE') {
    await service.recordHomeExampleRequest(principal, { slot, action: 'clear', expectedRevision });
    return management.clear(slot, expectedRevision);
  }
  const input = publication(body, expectedRevision);
  const { userId, projectId } = input;
  await requireSourceUser(auth, userId);
  await service.recordHomeExampleRequest(principal, {
    slot,
    action: 'publish',
    userId,
    projectId,
    expectedRevision,
  });
  return management.publish(principal.admin.id, slot, input);
}
