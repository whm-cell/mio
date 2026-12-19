import { createServer, request } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { createAssetHandler } from '../../src/assets/http.ts';
import type { createAssetService } from '../../src/assets/service.ts';

let server: Server | undefined;
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

async function listen(
  identity: (headers: Headers) => Promise<{ userId: string; sessionId: string } | null>,
) {
  const create = vi.fn();
  const service = { create } as unknown as ReturnType<typeof createAssetService>;
  server = createServer(createAssetHandler(service, identity, ['http://127.0.0.1:4173']));
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('listener missing');
  return { url: `http://127.0.0.1:${address.port}/api/v1/assets/uploads`, create };
}
const actor = { userId: 'owner', sessionId: 'session' };
const headers = {
  origin: 'http://127.0.0.1:4173',
  cookie: 'session=example',
  'content-type': 'application/json',
};

it('authenticates asset uploads once before accepting the body', async () => {
  const identity = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(actor);
  const { url, create } = await listen(identity);
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ filename: 'x', contentType: 'video/mp4', size: 1 }),
  });
  expect(response.status).toBe(401);
  expect((await response.json()).error.code).toBe('UNAUTHORIZED');
  expect(identity).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();

  identity.mockClear();
  const accepted = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ filename: 'x', contentType: 'video/mp4', size: 1 }),
  });
  expect(accepted.status).toBe(201);
  expect(identity).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledExactlyOnceWith(actor, 'x', 'video/mp4', 1);
});

it('preserves asset Origin, malformed JSON and body size errors', async () => {
  const identity = vi.fn().mockResolvedValue(actor);
  const { url, create } = await listen(identity);
  expect(
    (
      await fetch(url, {
        method: 'POST',
        headers: { ...headers, origin: 'https://other.invalid' },
        body: '{}',
      })
    ).status,
  ).toBe(403);
  const malformed = await fetch(url, { method: 'POST', headers, body: '{' });
  expect(malformed.status).toBe(400);
  expect((await malformed.json()).error.code).toBe('BODY_INVALID');
  const large = await fetch(url, { method: 'POST', headers, body: `{"x":"${'x'.repeat(8192)}"}` });
  expect(large.status).toBe(413);
  expect((await large.json()).error.code).toBe('BODY_TOO_LARGE');
  expect(create).not.toHaveBeenCalled();
});

it('times out a partial asset request and never creates an asset', async () => {
  const { url, create } = await listen(async () => actor);
  const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const outgoing = request(url, { method: 'POST', headers }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (part: string) => {
        body += part;
      });
      response.on('end', () => {
        outgoing.destroy();
        resolve({ status: response.statusCode!, body });
      });
    });
    outgoing.on('error', reject);
    outgoing.write('{"filename":');
  });
  expect(result.status).toBe(408);
  expect(JSON.parse(result.body).error.code).toBe('BODY_TIMEOUT');
  expect(create).not.toHaveBeenCalled();
}, 15000);

it('only accepts a UUID v4 canvas target on the upload ticket', async () => {
  const { url, create } = await listen(async () => actor);
  const upload = (canvasId: unknown) =>
    fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ filename: 'x', contentType: 'image/png', size: 422, canvasId }),
    });
  for (const id of [null, {}, 123, '', 'abc', '12345678-1234-1321-8123-123456789abc'])
    expect((await upload(id)).status).toBe(400);
  const id = '12345678-1234-4321-8123-123456789abc';
  expect((await upload(id)).status).toBe(201);
  expect(create).toHaveBeenCalledExactlyOnceWith(actor, 'x', 'image/png', 422, id);
});

it('accepts explicit leased uploads without any canvas and never accepts client TTL or type', async () => {
  const { url, create } = await listen(async () => actor);
  const request = (uploadLease: unknown) =>
    fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ filename: 'x', contentType: 'image/png', size: 422, uploadLease }),
    });
  for (const invalid of [null, false, 'upload', 123, { expiresAt: 42 }])
    expect((await request(invalid)).status).toBe(400);
  expect((await request(true)).status).toBe(201);
  expect(create).toHaveBeenCalledExactlyOnceWith(actor, 'x', 'image/png', 422, 'upload');
});
