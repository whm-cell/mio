import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import sharp from 'sharp';
import { onTestFinished, vi } from 'vitest';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { createAssetHandler } from '../../src/assets/http.ts';
import { createAssetService } from '../../src/assets/service.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { createPersonalLibraryHandler } from '../../src/personal-library/http.ts';
import { PersonalUploadStore } from '../../src/personal-library/upload-store.ts';
import { createPersonalUploads } from '../../src/personal-library/uploads.ts';
import { listenLoopback } from '../support/http-server.ts';
import { libraryFixture } from './fixture.ts';

interface StoredObject {
  readonly bytes: Uint8Array;
  readonly size: number;
  readonly etag: string;
  readonly contentType: string;
}

/** Small real images and header-only media keep the 20 MiB tests independent of full media reads. */
export async function uploadSamples() {
  const image = { create: { width: 3, height: 2, channels: 3 as const, background: '#abcdef' } };
  const jpeg = await sharp(image).jpeg().toBuffer();
  const png = await sharp(image).png().toBuffer();
  const mp4 = Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex');
  const mp3 = Buffer.from('49443304000000000000', 'hex');
  return [
    { filename: '照片.jpg', contentType: 'image/jpeg' as const, bytes: jpeg },
    { filename: '照片.jpeg', contentType: 'image/jpeg' as const, bytes: jpeg },
    { filename: '照片.png', contentType: 'image/png' as const, bytes: png },
    { filename: '片段.mp4', contentType: 'video/mp4' as const, bytes: mp4 },
    { filename: '配乐.mp3', contentType: 'audio/mpeg' as const, bytes: mp3 },
  ];
}

function controlledObjects() {
  const stored = new Map<string, StoredObject>();
  const owned = (key: string, etag?: string, size?: number, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const object = stored.get(key);
    if (!object) throw Object.assign(new Error('fixture object missing'), { statusCode: 404 });
    if (
      (etag !== undefined && etag !== object.etag) ||
      (size !== undefined && size !== object.size)
    )
      throw Object.assign(new Error('fixture object changed'), { statusCode: 412 });
    return object;
  };
  const objects = {
    uploadUrl: vi.fn<AssetObjectStore['uploadUrl']>(
      (key, size) => `https://cos.invalid/${key}?size=${size}`,
    ),
    downloadUrl: vi.fn<AssetObjectStore['downloadUrl']>(
      (key) => `https://cos.invalid/${key}?download`,
    ),
    originalUrl: (key: string, type: string) =>
      `https://cos.invalid/${key}?inline=${encodeURIComponent(type)}`,
    head: vi.fn<AssetObjectStore['head']>(async (key, signal) => {
      const object = owned(key, undefined, undefined, signal);
      return { size: object.size, etag: object.etag, contentType: object.contentType };
    }),
    putImage: vi.fn<NonNullable<AssetObjectStore['putImage']>>(
      async (key, bytes, format, sha256, signal, acl) => {
        signal.throwIfAborted();
        if (
          acl !== 'private' ||
          stored.has(key) ||
          createHash('sha256').update(bytes).digest('hex') !== sha256
        )
          throw new Error('invalid fixture PUT');
        const etag = 'etag-' + randomUUID();
        const contentType = 'image/' + format;
        stored.set(key, { bytes, size: bytes.byteLength, etag, contentType });
        return { key, sizeBytes: bytes.byteLength, sha256, etag, contentType };
      },
    ),
    readImage: vi.fn<NonNullable<AssetObjectStore['readImage']>>(
      async (key, etag, size, signal) => owned(key, etag, size, signal).bytes,
    ),
    readPrefix: vi.fn<NonNullable<AssetObjectStore['readPrefix']>>(
      async (key, etag, size, limit, signal) =>
        owned(key, etag, size, signal).bytes.subarray(0, limit),
    ),
    readMedia: vi.fn<NonNullable<AssetObjectStore['readMedia']>>(async () => {
      throw new Error('personal uploads must not read a complete video');
    }),
    readAudio: vi.fn<NonNullable<AssetObjectStore['readAudio']>>(async () => {
      throw new Error('personal uploads must not read complete audio');
    }),
    ensureAudioPrivate: vi.fn<NonNullable<AssetObjectStore['ensureAudioPrivate']>>(
      async (key, expected, signal) => {
        owned(key, expected.etag, expected.sizeBytes, signal);
      },
    ),
    copy: vi.fn<AssetObjectStore['copy']>(async (source, target, etag, _acl, options) => {
      const object = owned(source, etag, undefined, options.signal);
      const copied = { ...object, etag: `"raw-${randomUUID()}"` };
      stored.set(target, copied);
      return { etag: copied.etag };
    }),
    delete: vi.fn<AssetObjectStore['delete']>(async (key, signal) => {
      signal.throwIfAborted();
      stored.delete(key);
    }),
  } satisfies AssetObjectStore;
  return { stored, objects };
}

/** Every request uses isolated PostgreSQL and in-memory COS; no signed URL is fetched. */
export async function uploadsFixture(readInputTypes?: () => Promise<readonly string[]>) {
  const f = await libraryFixture(true);
  const { stored, objects } = controlledObjects();
  const uploadStore = new PersonalUploadStore(f.pool, true);
  const uploads = createPersonalUploads(uploadStore, objects, undefined, readInputTypes);
  // The generic service owns a separate pool; uploads.close() must not end f.pool.
  const assetStore = new AssetStore(new Pool({ connectionString: f.database.url }), true);
  const assets = createAssetService(assetStore, objects);
  await assets.cleanup();
  const origin = 'https://app.invalid';
  const identity = vi.fn(async (headers: Headers) => {
    if (headers.get('cookie') === 'owner') return f.actor;
    if (headers.get('cookie') === 'other') return { userId: f.otherId, sessionId: randomUUID() };
    return null;
  });
  const personal = createPersonalLibraryHandler(f.store.personal, identity, [origin], uploads);
  const generic = createAssetHandler(assets, identity, [origin]);
  const server = createServer((request, response) => {
    const handler = request.url?.startsWith('/api/v1/assets/') ? generic : personal;
    void handler(request, response);
  });
  const address = await listenLoopback(server);
  const base = `http://127.0.0.1:${address.port}`;
  onTestFinished(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await uploads.close();
    await assets.close();
  });
  const call = (prefix: string, path: string, body?: unknown, cookie = 'owner', method?: string) =>
    fetch(base + prefix + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        origin,
        cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(5000),
    });
  return {
    ...f,
    objects,
    stored,
    uploads,
    uploadStore,
    assetStore,
    assets,
    origin,
    base,
    personalCall: (path: string, body?: unknown, cookie?: string, method?: string) =>
      call('/api/v1/personal-library', path, body, cookie, method),
    genericCall: (path: string, body?: unknown, cookie?: string, method?: string) =>
      call('/api/v1/assets', path, body, cookie, method),
    stage(
      target: string | { assetId: string; uploadUrl: string },
      bytes: Uint8Array,
      contentType: string,
      overrides: Partial<StoredObject> = {},
    ) {
      // Simulate the browser's direct COS PUT to the signed immutable raw key.
      const key = typeof target === 'string' ? target : new URL(target.uploadUrl).pathname.slice(1);
      const assetId =
        typeof target === 'string' ? (target.split('/')[2] ?? target) : target.assetId;
      stored.set(key, {
        bytes,
        size: bytes.byteLength,
        etag: `"direct-${assetId}"`,
        contentType,
        ...overrides,
      });
      return key;
    },
    uploadIdentity: identity,
  };
}
