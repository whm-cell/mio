import { createServer, request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createDownloadHandler } from '../../src/asset-library/downloads-http.ts';
import type { DownloadResolutionSource } from '../../src/asset-library/download-contracts.ts';
import { DownloadError } from '../../src/asset-library/download-contracts.ts';

const routes = ['/api/v1/downloads/resolve', '/api/v1/downloads/manifest'] as const;

async function fixture(revoked = false, path = '/api/v1/downloads/resolve') {
  const resolve = vi.fn(async (_owner: string, source: unknown) => ({
    source: source as DownloadResolutionSource,
    assetId: randomUUID(),
    filename: 'logical.mp4',
    contentType: 'video/mp4',
    sizeBytes: 23597725,
    sha256: null,
    downloadUrl: 'https://private.invalid/ticket',
    expiresAt: '2026-11-27T12:05:00.000Z',
  }));
  const manifestResult = {
    manifestVersion: 1 as const,
    directories: [],
    files: [],
    fileCount: 0,
    directoryCount: 0,
    totalBytes: 0,
  };
  const manifest = vi.fn<(owner: string, value: unknown) => Promise<typeof manifestResult>>(
    async () => manifestResult,
  );
  const identity = vi.fn(async (headers: Headers) =>
    headers.get('cookie') === 'session=owner' ? { userId: 'owner', sessionId: 'session' } : null,
  );
  if (revoked)
    identity
      .mockResolvedValueOnce({ userId: 'owner', sessionId: 'session' })
      .mockResolvedValueOnce(null);
  const origin = 'http://frontend.test';
  const server = createServer(createDownloadHandler({ resolve, manifest }, identity, [origin]));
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
  const request = (
    body: unknown,
    extra: {
      method?: string;
      path?: string;
      headers?: Record<string, string>;
      rawBody?: string;
    } = {},
  ) =>
    fetch(base + (extra.path ?? path), {
      method: extra.method ?? 'POST',
      headers: {
        origin,
        cookie: 'session=owner',
        'content-type': 'application/json',
        ...extra.headers,
      },
      ...(extra.method === 'GET' || extra.method === 'OPTIONS'
        ? {}
        : { body: extra.rawBody ?? JSON.stringify(body) }),
    });
  return { resolve, manifest, manifestResult, identity, request, origin, base };
}

it('passes only the rechecked Cookie actor and logical source and returns no-store JSON', async () => {
  const f = await fixture();
  const source = { kind: 'generation_history', historyId: randomUUID() };
  const response = await f.request({ source });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    source,
    filename: 'logical.mp4',
    sizeBytes: 23597725,
    expiresAt: expect.any(String),
  });
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(response.headers.get('access-control-allow-origin')).toBe(f.origin);
  expect(f.identity).toHaveBeenCalledTimes(2);
  expect(f.identity.mock.calls[0]![0].get('authorization')).toBeNull();
  expect(f.resolve).toHaveBeenCalledWith('owner', source);
});

it('rechecks a revoked Cookie after body reception and does not issue a ticket', async () => {
  const f = await fixture(true);
  const response = await f.request({
    source: { kind: 'generation_history', historyId: randomUUID() },
  });
  expect(response.status).toBe(401);
  expect(f.identity).toHaveBeenCalledTimes(2);
  expect(f.resolve).not.toHaveBeenCalled();
});

it.each([
  [{ source: {} }, { headers: { origin: '' } }, 403, 'ORIGIN_DENIED'],
  [{ source: {} }, { headers: { origin: 'http://other.test' } }, 403, 'ORIGIN_DENIED'],
  [{ source: {} }, { headers: { 'content-type': 'text/plain' } }, 415, 'JSON_REQUIRED'],
  [
    { source: {} },
    { headers: { cookie: '', authorization: 'Bearer service-token' } },
    401,
    'UNAUTHORIZED',
  ],
  [{ source: {}, owner: 'owner' }, {}, 400, 'BODY_INVALID'],
  [{ assetId: randomUUID() }, {}, 400, 'BODY_INVALID'],
  [{ source: {} }, { path: '/api/v1/downloads/resolve?context=canvas' }, 400, 'QUERY_INVALID'],
  [{ source: {} }, { method: 'GET' }, 405, 'METHOD_NOT_ALLOWED'],
  [{ source: {} }, { path: '/api/v1/downloads/resolve/extra' }, 404, 'NOT_FOUND'],
  [{ source: {}, padding: 'x'.repeat(9000) }, {}, 413, 'BODY_TOO_LARGE'],
] as const)(
  'keeps HTTP identity, Origin, strict body, query and method boundaries',
  async (body, options, status, code) => {
    const f = await fixture();
    const response = await f.request(body, options);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(f.resolve).not.toHaveBeenCalled();
  },
);

it('requires Origin for POST and supports exact preflight without authentication', async () => {
  const f = await fixture();
  const response = await fetch(f.base + '/api/v1/downloads/resolve', {
    method: 'POST',
    headers: { cookie: 'session=owner', 'content-type': 'application/json' },
    body: '{}',
  });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: { code: 'ORIGIN_REQUIRED' } });
  const preflight = await f.request({}, { method: 'OPTIONS', headers: { cookie: '' } });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
  expect(f.identity).not.toHaveBeenCalled();
});

it('keeps typed unavailable sources distinct and sanitizes signing or database errors', async () => {
  const f = await fixture();
  const source = { kind: 'generation_history', historyId: randomUUID() };
  f.resolve.mockRejectedValueOnce(new DownloadError(409, 'DOWNLOAD_SOURCE_UNAVAILABLE'));
  const missing = await f.request({ source });
  expect(missing.status).toBe(409);
  expect(await missing.json()).toMatchObject({ error: { code: 'DOWNLOAD_SOURCE_UNAVAILABLE' } });
  f.resolve.mockRejectedValueOnce(new Error('postgres://secret:private@host COS key'));
  const unavailable = await f.request({ source });
  expect(unavailable.status).toBe(503);
  const text = await unavailable.text();
  expect(text).toContain('DOWNLOAD_UNAVAILABLE');
  expect(text).not.toMatch(/private|postgres|COS key/);
});

describe.each(routes)('%s boundaries', (path) => {
  const manifest = path.endsWith('/manifest');
  const source = { kind: 'generation_history', historyId: randomUUID() };
  const body = manifest
    ? { sources: [source, { kind: 'personal_folder', folderId: randomUUID() }] }
    : { source };

  it('calls only the matching service method with the rechecked Cookie user', async () => {
    const f = await fixture(false, path);
    f.identity
      .mockResolvedValueOnce({ userId: 'old-owner', sessionId: 'old-session' })
      .mockResolvedValueOnce({ userId: 'new-owner', sessionId: 'new-session' });
    const response = await f.request(body, { headers: { authorization: 'Bearer ignored' } });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('access-control-allow-origin')).toBe(f.origin);
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
    expect(response.headers.get('vary')).toBe('Origin');
    expect(f.identity).toHaveBeenCalledTimes(2);
    for (const [headers] of f.identity.mock.calls)
      expect([...headers.entries()]).toEqual([['cookie', 'session=owner']]);
    if (manifest) {
      expect(await response.json()).toEqual(f.manifestResult);
      expect(f.manifest).toHaveBeenCalledExactlyOnceWith('new-owner', body);
      expect(f.resolve).not.toHaveBeenCalled();
    } else {
      expect(f.resolve).toHaveBeenCalledExactlyOnceWith('new-owner', source);
      expect(f.manifest).not.toHaveBeenCalled();
    }
  });

  it('rejects a revoked identity after reading the body without calling either service', async () => {
    const f = await fixture(true, path);
    const response = await f.request(body);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
    expect(f.identity).toHaveBeenCalledTimes(2);
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.manifest).not.toHaveBeenCalled();
  });

  it.each([
    '',
    'null',
    'http://other.test',
    'http://frontend.test/',
    'http://frontend.test.evil.test',
    'https://frontend.test',
    'http://FRONTEND.test',
    'http://frontend.test:80',
  ])('requires strict Origin %j', async (origin) => {
    const f = await fixture(false, path);
    const response = await f.request(body, { headers: { origin } });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'ORIGIN_DENIED' } });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(f.identity).not.toHaveBeenCalled();
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.manifest).not.toHaveBeenCalled();
  });

  it.each([
    [{ headers: { 'content-type': 'text/plain' } }, 415, 'JSON_REQUIRED'],
    [{ headers: { cookie: '', authorization: 'Bearer token' } }, 401, 'UNAUTHORIZED'],
    [{ method: 'GET' }, 405, 'METHOD_NOT_ALLOWED'],
    [{ method: 'PUT' }, 405, 'METHOD_NOT_ALLOWED'],
  ] as const)('enforces JSON, Cookie and method boundaries: %j', async (options, status, code) => {
    const f = await fixture(false, path);
    const response = await f.request(body, options);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
    expect(response.headers.get('cache-control')).toContain('no-store');
    if (status === 405) expect(response.headers.get('allow')).toBe('POST, OPTIONS');
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.manifest).not.toHaveBeenCalled();
  });

  it.each(['?owner=owner', '/extra', '/'])('rejects non-exact route %s', async (suffix) => {
    const f = await fixture(false, path);
    const response = await f.request(body, { path: path + suffix });
    expect(response.status).toBe(suffix.startsWith('?') ? 400 : 404);
    expect(await response.json()).toMatchObject({
      error: { code: suffix.startsWith('?') ? 'QUERY_INVALID' : 'NOT_FOUND' },
    });
    expect(f.identity).not.toHaveBeenCalled();
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.manifest).not.toHaveBeenCalled();
  });

  it.each(['', '{', 'null', 'true', '42', '"text"', '[]'])(
    'rejects invalid envelope %j',
    async (rawBody) => {
      const f = await fixture(false, path);
      const response = await f.request({}, { rawBody });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
      expect(f.resolve).not.toHaveBeenCalled();
      expect(f.manifest).not.toHaveBeenCalled();
    },
  );

  it.each(['owner', 'assetId', 'downloadUrl', 'rawKey', 'path', '__proto__'])(
    'rejects hidden envelope field %s',
    async (field) => {
      const f = await fixture(false, path);
      const response = await f.request({ ...body, [field]: 'client-controlled' });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
      expect(f.identity).toHaveBeenCalledTimes(2);
      expect(f.resolve).not.toHaveBeenCalled();
      expect(f.manifest).not.toHaveBeenCalled();
    },
  );

  it('rejects missing keys, the other route envelope and mixed keys', async () => {
    const f = await fixture(false, path);
    for (const value of [
      {},
      manifest ? { source } : { sources: [source] },
      { source, sources: [source] },
    ]) {
      const response = await f.request(value);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
    }
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.manifest).not.toHaveBeenCalled();
  });

  it('accepts the exact byte limit and rejects one more byte', async () => {
    const f = await fixture(false, path);
    const limit = manifest ? 32768 : 8192;
    const json = JSON.stringify(body);
    const rawBody = json + ' '.repeat(limit - Buffer.byteLength(json));
    expect(Buffer.byteLength(rawBody)).toBe(limit);
    expect((await f.request(body, { rawBody })).status).toBe(200);
    f.resolve.mockClear();
    f.manifest.mockClear();
    const response = await f.request(body, { rawBody: rawBody + ' ' });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: 'BODY_TOO_LARGE' } });
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.manifest).not.toHaveBeenCalled();
  });

  it.each(['POST', 'OPTIONS'])('requires Origin for %s', async (method) => {
    const f = await fixture(false, path);
    const response = await fetch(f.base + path, {
      method,
      headers: { cookie: 'session=owner', 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'ORIGIN_REQUIRED' } });
    expect(f.identity).not.toHaveBeenCalled();
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.manifest).not.toHaveBeenCalled();
  });

  it('allows unauthenticated preflight only for the exact route and approved Origin', async () => {
    const f = await fixture(false, path);
    const response = await f.request({}, { method: 'OPTIONS', headers: { cookie: '' } });
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expect(response.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
    expect(response.headers.get('access-control-allow-headers')).toBe('Content-Type');
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
    expect(response.headers.get('access-control-allow-origin')).toBe(f.origin);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const denied = await f.request(
      {},
      { method: 'OPTIONS', headers: { origin: 'http://other.test' } },
    );
    expect(denied.status).toBe(403);
    const query = await f.request({}, { method: 'OPTIONS', path: path + '?owner=owner' });
    expect(query.status).toBe(400);
    const missing = await f.request({}, { method: 'OPTIONS', path: path + '/extra' });
    expect(missing.status).toBe(404);
    expect(f.identity).not.toHaveBeenCalled();
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.manifest).not.toHaveBeenCalled();
  });

  it.each([
    [400, 'BODY_INVALID'],
    [409, 'DOWNLOAD_SOURCE_UNAVAILABLE'],
    [409, 'DOWNLOAD_INTEGRITY_UNAVAILABLE'],
    [409, 'DOWNLOAD_EXPANSION_LIMIT'],
    [503, 'DOWNLOAD_UNAVAILABLE'],
  ] as const)('preserves typed %s %s without leaking details', async (status, code) => {
    const f = await fixture(false, path);
    const service = manifest ? f.manifest : f.resolve;
    const error = new DownloadError(status, code);
    error.message = 'postgres://secret:private@host COS key';
    service.mockRejectedValueOnce(error);
    const response = await f.request(body);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({
      error: { code, message: code, requestId: response.headers.get('x-request-id') },
    });
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(manifest ? f.resolve : f.manifest).not.toHaveBeenCalled();
  });

  it('sanitizes unexpected database and signing failures', async () => {
    const f = await fixture(false, path);
    (manifest ? f.manifest : f.resolve).mockRejectedValueOnce(
      new Error('postgres://secret:private@host COS key'),
    );
    const response = await f.request(body);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: {
        code: 'DOWNLOAD_UNAVAILABLE',
        message: 'DOWNLOAD_UNAVAILABLE',
        requestId: response.headers.get('x-request-id'),
      },
    });
    expect(manifest ? f.resolve : f.manifest).not.toHaveBeenCalled();
  });
});

it.each([
  null,
  [],
  {},
  'invalid',
  [{ kind: 'personal_folder', folderId: 'not-a-uuid' }],
  [{ kind: 'personal_library', libraryItemId: randomUUID(), owner: 'other' }],
  [{ kind: 'generation_history', historyId: randomUUID(), assetId: randomUUID() }],
  [{ kind: 'personal_folder', folderId: randomUUID(), path: '../private' }],
])('delegates manifest source validation with the full parsed body: %j', async (sources) => {
  const f = await fixture(false, routes[1]);
  const body = { sources };
  f.manifest.mockRejectedValueOnce(new DownloadError(400, 'BODY_INVALID'));
  const response = await f.request(body);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  expect(f.manifest).toHaveBeenCalledExactlyOnceWith('owner', body);
  expect(f.resolve).not.toHaveBeenCalled();
});

it('times out an unfinished manifest body after ten seconds', async () => {
  const f = await fixture(false, routes[1]);
  const response = await new Promise<{ status: number | undefined; body: string }>((done, fail) => {
    const request = httpRequest(
      f.base + routes[1],
      {
        method: 'POST',
        headers: {
          origin: f.origin,
          cookie: 'session=owner',
          'content-type': 'application/json',
          'transfer-encoding': 'chunked',
        },
      },
      (incoming) => {
        let body = '';
        incoming.setEncoding('utf8');
        incoming.on('data', (chunk: string) => (body += chunk));
        incoming.on('end', () => {
          request.destroy();
          done({ status: incoming.statusCode, body });
        });
        incoming.on('error', fail);
      },
    );
    request.on('error', fail);
    onTestFinished(() => {
      request.destroy();
    });
    request.write('{"sources":[');
  });
  expect(response.status).toBe(408);
  expect(JSON.parse(response.body)).toMatchObject({ error: { code: 'BODY_TIMEOUT' } });
  expect(f.identity).toHaveBeenCalledTimes(1);
  expect(f.resolve).not.toHaveBeenCalled();
  expect(f.manifest).not.toHaveBeenCalled();
});

it.each(['business_reference', 'project_upload'] as const)(
  'passes exact %s identity with the rechecked Cookie actor',
  async (kind) => {
    const f = await fixture();
    const canvasId = randomUUID();
    const source =
      kind === 'business_reference'
        ? { kind, module: 'canvas', canvasId, resultId: randomUUID() }
        : { kind, module: 'canvas', canvasId, assetId: randomUUID() };
    const response = await f.request({ source });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ source });
    expect(f.resolve).toHaveBeenCalledExactlyOnceWith('owner', source);
    expect(f.identity).toHaveBeenCalledTimes(2);
    expect(f.manifest).not.toHaveBeenCalled();
  },
);

it.each(routes)('rejects malformed UTF-8 before calling %s services', async (path) => {
  const f = await fixture(false, path);
  // A replacement decoder would accept these bytes as JSON; strict decoding must reject them.
  const prefix = path.endsWith('/manifest') ? '{"sources":["' : '{"source":"';
  const suffix = path.endsWith('/manifest') ? '"]}' : '"}';
  const bytes = Buffer.concat([
    Buffer.from(prefix),
    Buffer.from([0xc3, 0x28]),
    Buffer.from(suffix),
  ]);
  const response = await new Promise<{ status: number | undefined; body: string }>((done, fail) => {
    const request = httpRequest(
      f.base + path,
      {
        method: 'POST',
        headers: { origin: f.origin, cookie: 'session=owner', 'content-type': 'application/json' },
      },
      (incoming) => {
        let body = '';
        incoming.setEncoding('utf8');
        incoming.on('data', (chunk: string) => {
          body += chunk;
        });
        incoming.on('end', () => done({ status: incoming.statusCode, body }));
        incoming.on('error', fail);
      },
    );
    request.on('error', fail);
    request.end(bytes);
  });
  expect(response.status).toBe(400);
  expect(JSON.parse(response.body)).toMatchObject({ error: { code: 'BODY_INVALID' } });
  expect(f.identity).toHaveBeenCalledTimes(1);
  expect(f.resolve).not.toHaveBeenCalled();
  expect(f.manifest).not.toHaveBeenCalled();
});
