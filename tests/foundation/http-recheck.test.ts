import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { createAdminHandler } from '../../src/admin/http.ts';
import { createAssetLibraryHandler } from '../../src/asset-library/http.ts';
import { createAssetHandler } from '../../src/assets/http.ts';
import { createStorageUsageHandler } from '../../src/assets/storage-http.ts';
import { createAudioHandler } from '../../src/audio/http.ts';
import { createCanvasHandler } from '../../src/canvas/http.ts';
import { createMediaHandler } from '../../src/compute/media/http.ts';
import { createComputeOpsHandler } from '../../src/compute/observability/http.ts';
import { createComputeHandler } from '../../src/compute/transcode/http.ts';
import { createConversationHandler } from '../../src/conversations/http.ts';
import { ConversationError } from '../../src/conversations/contracts.ts';
import { createDramaHandler } from '../../src/drama/http.ts';
import { createGenerationHandler } from '../../src/generations/image/http.ts';
import { createVideoGenerationHandler } from '../../src/generations/video/http.ts';
import { createMaterialHandler } from '../../src/materials/http.ts';
import { createCreationLogHandler } from '../../src/notifications/creation-http.ts';
import { createNotificationHandler } from '../../src/notifications/http.ts';
import { createPersonalLibraryHandler } from '../../src/personal-library/http.ts';
import { createProviderHandler } from '../../src/providers/http.ts';
import { createHandler } from '../../src/http.ts';

let server: Server | undefined;
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

const origin = 'https://client.fixture';
const origins = [origin];
const id = '00000000-0000-4000-8000-000000000001';
const requestId = '00000000-0000-4000-8000-000000000002';
const actor = { userId: 'owner', id: 'admin', username: 'fixture-admin', sessionId: 'session' };
type Identity = () => Promise<typeof actor | null>;
type Mutation = () => Promise<unknown>;
type Handler = (request: IncomingMessage, response: ServerResponse) => Promise<void>;
type WriteRoute = {
  path: string;
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  status: number;
  body?: Record<string, unknown>;
  chunked?: true;
  admin?: true;
  handler(identity: Identity, mutate: Mutation): Handler;
};

const routes: WriteRoute[] = [
  {
    path: '/api/v1/providers/onelink/credential',
    method: 'PUT',
    status: 200,
    body: { expectedRevision: 0, apiKey: 'fixture-key' },
    handler: (identity, save) => createProviderHandler({ save } as never, identity, origins),
  },
  {
    path: '/api/v1/personal-library/folders',
    method: 'POST',
    status: 200,
    body: { name: 'Fixture folder' },
    handler: (identity, createFolder) =>
      createPersonalLibraryHandler({ createFolder } as never, identity, origins),
  },
  {
    path: '/api/v1/announcements/' + id + '/read',
    method: 'POST',
    status: 200,
    handler: (identity, markRead) =>
      createNotificationHandler({ markRead } as never, identity, origins),
  },
  {
    path: '/api/v1/notifications/' + id + '/read',
    method: 'PATCH',
    status: 200,
    handler: (identity, markRead) =>
      createCreationLogHandler({ markRead } as never, identity, origins),
  },
  {
    path: '/api/v1/notifications/read-all',
    method: 'POST',
    status: 200,
    body: { type: 'creation_log' },
    handler: (identity, markAllRead) =>
      createCreationLogHandler({ markAllRead } as never, identity, origins),
  },
  {
    path: '/api/v1/notifications/' + id,
    method: 'DELETE',
    status: 204,
    chunked: true,
    handler: (identity, remove) => createCreationLogHandler({ remove } as never, identity, origins),
  },
  {
    path: '/api/v1/materials/groups',
    method: 'POST',
    status: 201,
    body: { requestId, type: 'aigc', name: 'Fixture group' },
    handler: (identity, createGroup) =>
      createMaterialHandler({ createGroup } as never, identity, origins),
  },
  {
    path: '/api/v1/conversations',
    method: 'POST',
    status: 201,
    handler: (identity, create) =>
      createConversationHandler({ create } as never, identity, origins).handler,
  },
  {
    path: '/api/v1/asset-history/deletions',
    method: 'POST',
    status: 200,
    body: { requestId, historyIds: [id] },
    handler: (identity, deleteHistory) =>
      createAssetLibraryHandler({ deleteHistory } as never, identity, origins),
  },
  {
    path: '/api/v1/assets/uploads',
    method: 'POST',
    status: 201,
    body: { filename: 'fixture.png', contentType: 'image/png', size: 1 },
    handler: (identity, create) => createAssetHandler({ create } as never, identity, origins),
  },
  {
    path: '/api/v1/me/storage-usage/reminders/ack',
    method: 'POST',
    status: 204,
    body: { reminderVersion: 'storage:v1:warning:1:0' },
    handler: (identity, acknowledge) =>
      createStorageUsageHandler(() => ({ acknowledge }) as never, identity, origins),
  },
  {
    path: '/api/v1/drama-projects/' + id + '/copies',
    method: 'POST',
    status: 202,
    body: { requestId, baseRevision: 1 },
    handler: (identity, createCopy) =>
      createDramaHandler({ createCopy } as never, identity, origins),
  },
  {
    path: '/api/v1/audio/voices/refresh',
    method: 'POST',
    status: 200,
    handler: (identity, refresh) =>
      createAudioHandler({ voices: { refresh } } as never, identity, origins),
  },
  {
    path: '/api/v1/compute/images',
    method: 'POST',
    status: 202,
    body: { requestId, modelRef: 'fixture-model', parameters: { prompt: 'Fixture' } },
    handler: (identity, createImage) =>
      createGenerationHandler({ createImage } as never, identity, origins),
  },
  {
    path: '/api/v1/compute/videos',
    method: 'POST',
    status: 202,
    body: {
      requestId,
      modelRef: 'onelink:model:00000000-0000-4000-8000-000000000011',
      expectedCapabilitiesVersion: 'known',
      parameters: { mode: 'text_to_video', prompt: 'Fixture' },
    },
    handler: (identity, create) =>
      createVideoGenerationHandler({ create } as never, identity, origins),
  },
  {
    path: '/api/v1/compute/jobs',
    method: 'POST',
    status: 202,
    body: { requestId, assetId: id },
    handler: (identity, create) => createComputeHandler({ create } as never, identity, origins),
  },
  {
    path: '/api/v1/admin/compute/workers/worker-a/limits',
    method: 'PUT',
    status: 202,
    body: { expectedRevision: 0, total: 1, encode: 0, probe: 1 },
    admin: true,
    handler: (identity, request) =>
      createComputeOpsHandler({} as never, { request } as never, identity, origins, () => {}),
  },
  {
    path: '/api/v1/compute/media',
    method: 'POST',
    status: 202,
    body: { requestId, operation: 'media.probe', inputs: [{ assetId: id }], parameters: {} },
    handler: (identity, create) => createMediaHandler({ create } as never, identity, origins),
  },
  {
    path: '/api/v1/canvas-projects',
    method: 'POST',
    status: 201,
    body: { requestId, name: 'Fixture project' },
    handler: (identity, createProject) =>
      createCanvasHandler({ createProject } as never, identity, origins),
  },
  {
    path: '/api/v1/admin/settings/storage',
    method: 'PATCH',
    status: 200,
    body: { expectedRevision: 0, quotaBytes: 8589934592 },
    admin: true,
    handler: (authenticate, updateStorageSettings) =>
      createAdminHandler({ authenticate, updateStorageSettings } as never, origins),
  },
];

async function writeRequest(handler: Handler, route: WriteRoute, body: string, cookie?: string) {
  const request = Object.assign(new PassThrough(), {
    method: route.method,
    url: route.path,
    headers: {
      origin,
      ...(cookie ? { cookie } : {}),
      ...(route.chunked
        ? { 'transfer-encoding': 'chunked' }
        : { 'content-type': 'application/json' }),
    },
  });
  const read = vi.spyOn(request, 'on');
  const response = {
    statusCode: 200,
    setHeader: vi.fn(),
    writeHead: vi.fn().mockReturnThis(),
    end: vi.fn(),
  };
  request.end(body);
  await handler(request as unknown as IncomingMessage, response as unknown as ServerResponse);
  const index = read.mock.calls.findIndex(([event]) => event === 'data');
  return {
    status: response.writeHead.mock.calls[0]?.[0] ?? response.statusCode,
    body: response.end.mock.calls[0]?.[0],
    readOrder: read.mock.invocationCallOrder[index],
    buffered: request.readableLength,
  };
}

it.each(routes)('$method $path authenticates once before reading and writing', async (route) => {
  const identity = vi.fn<Identity>().mockResolvedValue(null);
  const mutate = vi.fn(async () => ({
    created: true,
    job: { id },
    operation: { state: 'succeeded' },
  }));
  const handler = route.handler(identity, mutate);
  const denied = await writeRequest(handler, route, '{');
  expect(denied.status).toBe(401);
  expect(JSON.parse(denied.body)).toMatchObject({
    error: { code: route.admin ? 'ADMIN_UNAUTHORIZED' : 'UNAUTHORIZED' },
  });
  expect(identity).toHaveBeenCalledOnce();
  expect(denied.readOrder).toBeUndefined();
  expect(denied.buffered).toBe(1);
  expect(mutate).not.toHaveBeenCalled();

  identity.mockClear().mockResolvedValue(actor);
  const accepted = await writeRequest(
    handler,
    route,
    route.chunked ? '' : JSON.stringify(route.body ?? {}),
    'session=fixture; mio.admin_session=fixture',
  );
  expect(accepted.status).toBe(route.status);
  expect(identity).toHaveBeenCalledOnce();
  expect(accepted.readOrder).toBeGreaterThan(identity.mock.invocationCallOrder[0]!);
  expect(mutate).toHaveBeenCalledOnce();
  expect(mutate.mock.invocationCallOrder[0]).toBeGreaterThan(accepted.readOrder!);
});

it('correlates an HTTP failure with the response ID without logging request data', async () => {
  server = createServer(
    createHandler({ token: 'a'.repeat(32), allowedOrigins: [], instanceId: 'instance' }),
  );
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing address');
  let output = '';
  const sink = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/v1/capabilities`, {
      headers: { cookie: 'password=secret', authorization: 'Bearer secret' },
    });
    expect(response.status).toBe(401);
    expect(JSON.parse(output)).toMatchObject({
      event: 'HTTP_REQUEST_FAILED',
      requestId: response.headers.get('x-request-id'),
    });
    expect(output).not.toMatch(/password|secret|cookie|Bearer/);
  } finally {
    sink.mockRestore();
  }
});

it('correlates only unexpected conversation HTTP failures and excludes their private diagnostics', async () => {
  const secret = 'fixture-private-diagnostic';
  const create = vi
    .fn<Mutation>()
    .mockRejectedValueOnce(new TypeError(`https://fixture.invalid/?token=${secret}`))
    .mockRejectedValueOnce(new ConversationError(409, 'CONVERSATION_BUSY', secret));
  server = createServer(
    createConversationHandler({ create } as never, async () => actor, origins).handler,
  );
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing address');
  const post = (body: string) =>
    fetch(`http://127.0.0.1:${address.port}/api/v1/conversations`, {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        'x-request-id': secret,
        cookie: `session=${secret}`,
      },
      body,
    });
  let output = '';
  const sink = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  try {
    for (const [body, status, code] of [
      ['{}', 503, 'CONVERSATION_UNAVAILABLE'],
      ['{}', 409, 'CONVERSATION_BUSY'],
      [`{${secret}`, 400, 'BODY_INVALID'],
    ] as const) {
      const response = await post(body);
      const responseId = response.headers.get('x-request-id');
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({
        error: { code, message: code, requestId: responseId },
      });
      if (status === 503)
        expect(JSON.parse(output)).toEqual({
          timestamp: expect.any(String),
          level: 'error',
          service: 'app',
          component: 'conversations',
          event: 'CONVERSATION_HTTP_FAILED',
          requestId: responseId,
          errorName: 'TypeError',
        });
    }
    expect(create).toHaveBeenCalledTimes(2);
    expect(output.trim().split('\n')).toHaveLength(1);
    expect(output).not.toMatch(/fixture-private|fixture\.invalid|cookie|token|stack/);
  } finally {
    sink.mockRestore();
  }
});
