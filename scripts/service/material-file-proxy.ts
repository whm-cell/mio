import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AssetConfig } from '../../src/assets/config.ts';
import { createCosStorage } from '../../src/integrations/cos.ts';

const keyPattern = /^mio\/(raw|derived|thumbnails)\/[A-Za-z0-9._/-]+$/;
const defaultSecretPath = '.runtime/dev/material-file-hmac.secret';
const maxTtlSeconds = 600;
const maxBytes = 50 * 1024 * 1024;

export type MaterialFileObject = { body: Buffer; contentType: string };
export type MaterialFileReader = (key: string) => Promise<MaterialFileObject>;

export function isMaterialFileKey(key: string): boolean {
  return keyPattern.test(key) && !key.includes('..');
}

export function signMaterialFileQuery(secret: Buffer, key: string, exp: string): string {
  return createHmac('sha256', secret).update(`${exp}\n${key}`).digest('hex');
}

export function mintMaterialFileUrl(
  origin: string,
  key: string,
  secret: Buffer,
  ttlSeconds = maxTtlSeconds,
  now = Math.floor(Date.now() / 1000),
): string {
  if (!/^https:\/\/[A-Za-z0-9.-]+(?::[0-9]+)?$/.test(origin)) throw new Error('ORIGIN_INVALID');
  if (!isMaterialFileKey(key)) throw new Error('KEY_INVALID');
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > maxTtlSeconds)
    throw new Error('TTL_INVALID');
  const exp = String(now + ttlSeconds);
  const url = new URL('/f', origin);
  url.searchParams.set('key', key);
  url.searchParams.set('exp', exp);
  url.searchParams.set('sig', signMaterialFileQuery(secret, key, exp));
  return url.toString();
}

function safeEqualHex(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
}

function fail(response: ServerResponse, status: number, code: string): void {
  response
    .writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    })
    .end(code);
}

/** Loopback-only signed file reader for a task-owned HTTPS tunnel. */
export function createMaterialFileProxy(
  secret: Buffer,
  readObject: MaterialFileReader,
  now: () => number = () => Math.floor(Date.now() / 1000),
) {
  if (secret.length < 32) throw new Error('FILE_PROXY_HMAC');
  let active = 0;
  return (request: IncomingMessage, response: ServerResponse): void => {
    const raw = request.url ?? '';
    if (request.method !== 'GET' || raw.length > 4096) {
      fail(response, 404, 'NOT_FOUND');
      return;
    }
    let url: URL;
    try {
      url = new URL(raw, 'http://file.invalid');
    } catch {
      fail(response, 404, 'NOT_FOUND');
      return;
    }
    if (url.pathname !== '/f') {
      fail(response, 404, 'NOT_FOUND');
      return;
    }
    const names = [...url.searchParams.keys()];
    if (
      names.some((name) => !['key', 'exp', 'sig'].includes(name)) ||
      url.searchParams.getAll('key').length !== 1 ||
      url.searchParams.getAll('exp').length !== 1 ||
      url.searchParams.getAll('sig').length !== 1
    ) {
      fail(response, 400, 'QUERY_INVALID');
      return;
    }
    const key = url.searchParams.get('key') ?? '';
    const exp = url.searchParams.get('exp') ?? '';
    const sig = url.searchParams.get('sig') ?? '';
    if (!isMaterialFileKey(key) || !/^[0-9]{10}$/.test(exp) || !/^[0-9a-f]{64}$/.test(sig)) {
      fail(response, 404, 'NOT_FOUND');
      return;
    }
    const expires = Number(exp);
    const current = now();
    if (!Number.isInteger(expires) || expires < current || expires > current + maxTtlSeconds) {
      fail(response, 403, 'EXPIRED');
      return;
    }
    if (!safeEqualHex(sig, signMaterialFileQuery(secret, key, exp))) {
      fail(response, 403, 'FORBIDDEN');
      return;
    }
    if (active >= 4) {
      response.setHeader('retry-after', '3');
      fail(response, 429, 'FILE_QUERY_LIMITED');
      return;
    }
    active++;
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      active--;
    };
    void readObject(key)
      .then((file) => {
        if (file.body.length > maxBytes) {
          fail(response, 413, 'FILE_TOO_LARGE');
          return;
        }
        response.writeHead(200, {
          'content-type': file.contentType || 'application/octet-stream',
          'content-length': String(file.body.length),
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'x-content-type-options': 'nosniff',
        });
        response.end(file.body);
      })
      .catch((error: unknown) => {
        const status = (error as { statusCode?: number }).statusCode;
        fail(
          response,
          status === 404 ? 404 : 502,
          status === 404 ? 'NOT_FOUND' : 'FILE_UNAVAILABLE',
        );
      })
      .finally(done);
    response.once('close', done);
  };
}

export async function loadMaterialFileSecret(
  env: NodeJS.ProcessEnv = process.env,
  secretPath = resolve(defaultSecretPath),
): Promise<Buffer> {
  const fromEnv = env.MIO_MATERIAL_FILE_HMAC_SECRET?.trim();
  if (fromEnv) {
    const secret = Buffer.from(fromEnv, 'utf8');
    if (secret.length < 32) throw new Error('FILE_PROXY_HMAC');
    return secret;
  }
  try {
    const secret = await readFile(secretPath);
    if (secret.length < 32) throw new Error('FILE_PROXY_HMAC');
    return secret;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await mkdir(dirname(secretPath), { recursive: true });
  const secret = randomBytes(32);
  await writeFile(secretPath, secret, { mode: 0o600 });
  return secret;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`FILE_PROXY_MISSING_${name}`);
  return value;
}

export function createCosMaterialFileReader(
  env: NodeJS.ProcessEnv = process.env,
): MaterialFileReader {
  const token = env.MIO_COS_SESSION_TOKEN;
  const config: AssetConfig = {
    databaseURL: env.MIO_ASSETS_DATABASE_URL ?? 'postgres://unused',
    bucket: required(env, 'MIO_COS_BUCKET'),
    region: required(env, 'MIO_COS_REGION'),
    secretId: required(env, 'MIO_COS_SECRET_ID'),
    secretKey: required(env, 'MIO_COS_SECRET_KEY'),
    ...(token ? { sessionToken: token } : {}),
  };
  const objects = createCosStorage(config);
  return async (key) => {
    const signal = AbortSignal.timeout(60_000);
    const head = await objects.head(key, signal);
    if (!objects.readMedia) throw Object.assign(new Error('FILE_UNAVAILABLE'), { statusCode: 502 });
    const bytes = await objects.readMedia(key, head.etag, head.size, signal);
    return {
      body: Buffer.from(bytes),
      contentType: head.contentType ?? 'application/octet-stream',
    };
  };
}

export async function startMaterialFileProxy(
  secret: Buffer,
  readObject: MaterialFileReader,
  port: number,
) {
  const server = createServer(createMaterialFileProxy(secret, readObject));
  server.maxConnections = 16;
  server.listen(port, '127.0.0.1');
  try {
    await once(server, 'listening');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    throw new Error(`FILE_PROXY_BUSY: 127.0.0.1:${port} 已被占用，请先检查素材文件代理端口`, {
      cause: error,
    });
  }
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('FILE_PROXY_LISTENER');
  console.log(
    JSON.stringify({
      event: 'MATERIAL_FILE_PROXY_READY',
      origin: `http://127.0.0.1:${address.port}`,
      publicPaths: 'GET /f?key&exp&sig',
    }),
  );
  return () => {
    server.close();
    server.closeAllConnections();
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2);
  const secret = await loadMaterialFileSecret();
  if (command === 'mint') {
    const [origin, key, ttl] = args;
    if (!origin || !key)
      throw new Error('Usage: material-file-proxy mint <https://origin> <cos-key> [ttlSeconds]');
    console.log(mintMaterialFileUrl(origin, key, secret, ttl ? Number(ttl) : maxTtlSeconds));
  } else {
    const port = Number(command ?? process.env.MIO_TUNNEL_FILE_PORT ?? '18081');
    if (!Number.isInteger(port) || port < 0 || port > 65535)
      throw new Error(
        'Usage: material-file-proxy [local-port] | mint <https://origin> <cos-key> [ttlSeconds]',
      );
    const stop = await startMaterialFileProxy(secret, createCosMaterialFileReader(), port);
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  }
}
