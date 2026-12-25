import { createServer } from 'node:http';
import { expect, it, onTestFinished } from 'vitest';
import {
  createMaterialFileProxy,
  mintMaterialFileUrl,
  signMaterialFileQuery,
} from '../../scripts/service/material-file-proxy.ts';

const secret = Buffer.alloc(32, 7);
const key = 'mio/raw/probe.png';
const body = Buffer.from('png-bytes');

async function listenProxy(
  readObject = async (requested: string) => {
    if (requested !== key) throw Object.assign(new Error('missing'), { statusCode: 404 });
    return { body, contentType: 'image/png' };
  },
  now = () => 1_700_000_000,
) {
  const proxy = createServer(createMaterialFileProxy(secret, readObject, now));
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => proxy.close(() => resolve())));
  const address = proxy.address();
  if (!address || typeof address === 'string') throw new Error();
  return `http://127.0.0.1:${address.port}`;
}

it('serves only HMAC-signed loopback file reads and rejects expired or forged queries', async () => {
  const base = await listenProxy();
  const exp = '1700000300';
  const signed = `${base}/f?key=${encodeURIComponent(key)}&exp=${exp}&sig=${signMaterialFileQuery(secret, key, exp)}`;
  const ok = await fetch(signed);
  expect(ok.status).toBe(200);
  expect(ok.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await ok.arrayBuffer())).toEqual(body);

  expect((await fetch(`${base}/healthz`)).status).toBe(404);
  expect(
    (await fetch(`${base}/f?key=${encodeURIComponent(key)}&exp=${exp}&sig=${'ab'.repeat(32)}`))
      .status,
  ).toBe(403);
  expect(
    (
      await fetch(
        `${base}/f?key=${encodeURIComponent(key)}&exp=1699999999&sig=${signMaterialFileQuery(secret, key, '1699999999')}`,
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await fetch(
        `${base}/f?key=${encodeURIComponent('mio/raw/../secret')}&exp=${exp}&sig=${'ab'.repeat(32)}`,
      )
    ).status,
  ).toBe(404);
  expect((await fetch(signed, { method: 'POST' })).status).toBe(404);
  expect((await fetch(`${signed}&extra=1`)).status).toBe(400);
});

it('mints a short-lived HTTPS file URL for an allowed object key', () => {
  const url = mintMaterialFileUrl('https://files.example.test', key, secret, 600, 1_700_000_000);
  expect(url).toBe(
    `https://files.example.test/f?key=${encodeURIComponent(key)}&exp=1700000600&sig=${signMaterialFileQuery(secret, key, '1700000600')}`,
  );
  expect(() => mintMaterialFileUrl('http://files.example.test', key, secret)).toThrow(
    'ORIGIN_INVALID',
  );
  expect(() => mintMaterialFileUrl('https://files.example.test', 'mio/raw/../x', secret)).toThrow(
    'KEY_INVALID',
  );
});
