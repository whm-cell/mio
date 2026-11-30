import { createServer, request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { expect, it, vi, onTestFinished } from 'vitest';
import { createCanvasExecutionHandler } from '../../src/canvas/execution-http.ts';
import { CanvasError, CanvasRevisionConflict } from '../../src/canvas/contracts.ts';
import { CanvasOutputConflict } from '../../src/canvas/result-input.ts';
import { HistoryCursorError } from '../../src/asset-library/history.ts';

async function fixture() {
  const canvasId = randomUUID(),
    executionId = randomUUID(),
    actor = { userId: 'owner', sessionId: 'session' };
  const value = {
    executionId,
    projectId: randomUUID(),
    canvasId,
    nodeId: 'image',
    nodeInstanceId: randomUUID(),
    status: 'pending',
    canCancel: false,
    canRecover: true,
    jobId: null,
    requestedCount: 1,
    errorCode: null,
    outputs: [],
    createdOutputVersion: null,
    createdAt: '2026-11-27T10:00:00Z',
  };
  const create = vi.fn<
    (identity: typeof actor, canvas: string, body: unknown) => Promise<typeof value>
  >(async () => value);
  const get = vi.fn<(identity: typeof actor, canvas: string, id: string) => Promise<typeof value>>(
    async () => value,
  );
  const list = vi.fn<
    (
      identity: typeof actor,
      canvas: string,
      query: URLSearchParams,
    ) => Promise<{ items: (typeof value)[]; nextCursor: null }>
  >(async () => ({ items: [value], nextCursor: null }));
  const recover = vi.fn<
    (identity: typeof actor, canvas: string, id: string) => Promise<typeof value>
  >(async () => value);
  const listCanvas = vi.fn<
    (
      owner: string,
      canvas: string,
      options: unknown,
    ) => Promise<{ items: never[]; nextCursor: null }>
  >(async () => ({ items: [], nextCursor: null }));
  const identity = vi.fn(async (headers: Headers) =>
    headers.get('cookie') === 'session=owner' ? actor : null,
  );
  const origin = 'http://canvas.test';
  const server = createServer(
    createCanvasExecutionHandler(
      {
        executions: { create, get, list, recover, close: async () => {} },
        history: { listCanvas },
      },
      identity,
      [origin],
    ),
  );
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((done, fail) =>
      server.close((error) => (error ? fail(error) : done())),
    );
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('LISTENER');
  const base = `http://127.0.0.1:${address.port}`;
  const path = '/api/v1/canvases/' + canvasId;
  const request = (
    suffix: string,
    body?: unknown,
    headers: Record<string, string> = {},
    method = body === undefined ? 'GET' : 'POST',
  ) =>
    fetch(base + path + suffix, {
      method,
      headers: {
        origin,
        cookie: 'session=owner',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return {
    canvasId,
    executionId,
    actor,
    value,
    origin,
    base,
    path,
    request,
    create,
    get,
    list,
    recover,
    listCanvas,
    identity,
  };
}
const body = () => ({
  requestId: randomUUID(),
  nodeId: 'image',
  baseRevision: '1',
  expectedOutputVersion: '0',
  operation: 'image.generate',
  modelRef: 'server-ref',
  parameters: { prompt: '真实执行' },
});
it('passes only the rechecked Cookie actor to execution admission and returns a private202', async () => {
  const f = await fixture(),
    input = body();
  f.identity
    .mockResolvedValueOnce({ userId: 'old', sessionId: 'old' })
    .mockResolvedValueOnce(f.actor);
  const response = await f.request('/executions', input, { authorization: 'Bearer ignored' });
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual(f.value);
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(response.headers.get('access-control-allow-origin')).toBe(f.origin);
  expect(f.create).toHaveBeenCalledExactlyOnceWith(f.actor, f.canvasId, input);
  expect(f.identity).toHaveBeenCalledTimes(2);
  for (const [headers] of f.identity.mock.calls)
    expect([...headers]).toEqual([['cookie', 'session=owner']]);
  expect(f.listCanvas).not.toHaveBeenCalled();
});
it('rechecks revoked Cookie after receiving the body before executing', async () => {
  const f = await fixture();
  f.identity.mockResolvedValueOnce(f.actor).mockResolvedValueOnce(null);
  const response = await f.request('/executions', body());
  expect(response.status).toBe(401);
  expect(f.create).not.toHaveBeenCalled();
});
it('routes query, detail, recovery and contextual history without interchanging identities', async () => {
  const f = await fixture();
  expect((await f.request('/executions?nodeId=image&status=pending&limit=2')).status).toBe(200);
  expect(f.list).toHaveBeenCalledWith(f.actor, f.canvasId, expect.any(URLSearchParams));
  expect((await f.request('/executions/' + f.executionId)).status).toBe(200);
  expect(f.get).toHaveBeenCalledExactlyOnceWith(f.actor, f.canvasId, f.executionId);
  expect((await f.request('/executions/' + f.executionId + '/recover', {})).status).toBe(202);
  expect(f.recover).toHaveBeenCalledExactlyOnceWith(f.actor, f.canvasId, f.executionId);
  expect((await f.request('/generation-history?nodeId=image&mediaType=image&limit=2')).status).toBe(
    200,
  );
  expect(f.listCanvas).toHaveBeenCalledExactlyOnceWith('owner', f.canvasId, {
    nodeId: 'image',
    mediaType: 'image',
    limit: 2,
  });
});
it.each([
  ['/executions', {}, { origin: 'http://evil.test' }, 'POST', 403, 'ORIGIN_DENIED'],
  ['/executions', {}, { cookie: '', authorization: 'Bearer owner' }, 'POST', 401, 'UNAUTHORIZED'],
  ['/executions', {}, { 'content-type': 'text/plain' }, 'POST', 415, 'JSON_REQUIRED'],
  ['/executions?x=1', {}, {}, 'POST', 400, 'QUERY_INVALID'],
  ['/executions', {}, {}, 'PUT', 405, 'METHOD_NOT_ALLOWED'],
  ['/executions/anything?x=1', undefined, {}, 'GET', 400, 'QUERY_INVALID'],
  ['/executions/anything/recover', { requestId: randomUUID() }, {}, 'POST', 400, 'BODY_INVALID'],
  ['/executions/anything/extra', undefined, {}, 'GET', 404, 'NOT_FOUND'],
  ['/generation-history', {}, {}, 'POST', 405, 'METHOD_NOT_ALLOWED'],
  ['/generation-history?projectId=x', undefined, {}, 'GET', 400, 'QUERY_INVALID'],
  [
    '/generation-history?mediaType=image&mediaType=video',
    undefined,
    {},
    'GET',
    400,
    'QUERY_INVALID',
  ],
  ['/generation-history?limit=01', undefined, {}, 'GET', 400, 'QUERY_INVALID'],
  ['/generation-history?cursor=', undefined, {}, 'GET', 400, 'CURSOR_INVALID'],
  ['/generation-history?nodeId=', undefined, {}, 'GET', 400, 'NODE_ID_INVALID'],
] as const)('enforces boundary %s', async (suffix, value, headers, method, status, code) => {
  const f = await fixture(),
    response = await f.request(suffix, value, headers, method);
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
  for (const service of [f.create, f.get, f.recover, f.list, f.listCanvas])
    expect(service).not.toHaveBeenCalled();
});
it.each(['/executions', '/generation-history'])(
  'requires approved Origin for preflight %s',
  async (suffix) => {
    const f = await fixture();
    const response = await f.request(suffix, undefined, { cookie: '' }, 'OPTIONS');
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
    expect(f.identity).not.toHaveBeenCalled();
    const missing = await fetch(f.base + f.path + suffix, { method: 'OPTIONS' });
    expect(missing.status).toBe(403);
  },
);
it('requires Origin for mutations, including an otherwise authenticated Cookie', async () => {
  const f = await fixture(),
    response = await fetch(f.base + f.path + '/executions', {
      method: 'POST',
      headers: { cookie: 'session=owner', 'content-type': 'application/json' },
      body: JSON.stringify(body()),
    });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: 'ORIGIN_REQUIRED' } });
  expect(f.create).not.toHaveBeenCalled();
});
it('checks raw160000-byte create and8192-byte recovery limits before service calls', async () => {
  const f = await fixture();
  for (const [suffix, json, limit] of [
    ['/executions', JSON.stringify(body()), 160000],
    ['/executions/' + f.executionId + '/recover', '{}', 8192],
  ] as const) {
    const send = (text: string) =>
      fetch(f.base + f.path + suffix, {
        method: 'POST',
        headers: { cookie: 'session=owner', origin: f.origin, 'content-type': 'application/json' },
        body: text,
      });
    expect((await send(json + ' '.repeat(limit - Buffer.byteLength(json)))).status).toBe(202);
    f.create.mockClear();
    f.recover.mockClear();
    const tooLarge = await send(json + ' '.repeat(limit - Buffer.byteLength(json) + 1));
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toMatchObject({ error: { code: 'BODY_TOO_LARGE' } });
    expect(f.create).not.toHaveBeenCalled();
    expect(f.recover).not.toHaveBeenCalled();
  }
});
it('rejects malformed raw UTF8 before the second identity lookup', async () => {
  const f = await fixture();
  const response = await new Promise<{ status: number | undefined; body: string }>((done, fail) => {
    const request = httpRequest(
      f.base + f.path + '/executions',
      {
        method: 'POST',
        headers: { cookie: 'session=owner', origin: f.origin, 'content-type': 'application/json' },
      },
      (incoming) => {
        let value = '';
        incoming.setEncoding('utf8');
        incoming.on('data', (chunk: string) => {
          value += chunk;
        });
        incoming.on('end', () => done({ status: incoming.statusCode, body: value }));
        incoming.on('error', fail);
      },
    );
    request.on('error', fail);
    request.end(
      Buffer.concat([Buffer.from('{"prompt":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}')]),
    );
  });
  expect(response.status).toBe(400);
  expect(JSON.parse(response.body)).toMatchObject({ error: { code: 'BODY_INVALID' } });
  expect(f.identity).toHaveBeenCalledTimes(1);
  expect(f.create).not.toHaveBeenCalled();
});
it('preserves typed conflicts and sanitizes unexpected database/provider details', async () => {
  const f = await fixture();
  for (const [error, status, code, version] of [
    [new CanvasRevisionConflict('7'), 409, 'REVISION_CONFLICT', { currentRevision: '7' }],
    [new CanvasOutputConflict('9'), 409, 'OUTPUT_VERSION_CONFLICT', { currentOutputVersion: '9' }],
    [new CanvasError(409, 'EXECUTION_INPUT_UNAVAILABLE'), 409, 'EXECUTION_INPUT_UNAVAILABLE', {}],
    [new Error('postgres://secret/private-key'), 503, 'CANVAS_UNAVAILABLE', {}],
  ] as const) {
    f.create.mockRejectedValueOnce(error);
    const response = await f.request('/executions', body());
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code, ...version } });
  }
  f.listCanvas.mockRejectedValueOnce(new HistoryCursorError());
  const response = await f.request('/generation-history?cursor=bad');
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: 'CURSOR_INVALID' } });
});
