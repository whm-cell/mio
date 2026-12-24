import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { spawnSync } from 'node:child_process';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import Tools from '@deepseek-ai/dsh-tools';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import * as NativeExecutor from '@deepseek-ai/dsh-tool-executor-native';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import * as Mio from '../../src/plugin.ts';
import * as AssetServices from '../../src/assets/service.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { registerAssetHistory } from '../../src/asset-library/history.ts';
import { serveCanvas } from '../canvas/fixture.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { authDatabase } from '../support/auth-database.ts';

const cloud = vi.hoisted(() => ({
  origin: '',
  bytes: new Map<string, Buffer>(),
  sizes: new Map<string, number>(),
  copies: [] as string[],
  failNextHead: false,
  headGate: undefined as
    undefined | { entered: (signal: AbortSignal | undefined) => void; release: Promise<void> },
  deleteGate: undefined as
    undefined | { entered: (signal: AbortSignal | undefined) => void; release: Promise<void> },
}));

vi.mock('../../src/integrations/cos.ts', () => ({
  createCosStorage: () => ({
    uploadUrl(key: string, size: number) {
      cloud.sizes.set(key, size);
      return `${cloud.origin}/${key}`;
    },
    downloadUrl: (key: string) => `${cloud.origin}/${key}?response-content-disposition=attachment`,
    originalUrl: (key: string) => `${cloud.origin}/${key}`,
    audioPlaybackUrl: (key: string) => `${cloud.origin}/${key}?audio`,
    async head(key: string, signal?: AbortSignal) {
      if (cloud.failNextHead) {
        cloud.failNextHead = false;
        throw { statusCode: 503 };
      }
      if (cloud.headGate) {
        const gate = cloud.headGate;
        cloud.headGate = undefined;
        gate.entered(signal);
        await gate.release;
      }
      const value = cloud.bytes.get(key);
      if (!value) throw { statusCode: 404 };
      return { size: value.length, etag: createHash('sha256').update(value).digest('hex') };
    },
    async copy(source: string, target: string) {
      cloud.copies.push(`${source}->${target}`);
      throw new Error('direct uploads must not copy');
    },
    async readPrefix(
      key: string,
      etag: string,
      size: number,
      maxBytes: number,
      signal?: AbortSignal,
    ) {
      signal?.throwIfAborted();
      const value = cloud.bytes.get(key);
      if (!value) throw { statusCode: 404 };
      const currentEtag = createHash('sha256').update(value).digest('hex');
      if (etag !== currentEtag || size !== value.length) throw { statusCode: 412 };
      return value.subarray(0, Math.min(maxBytes, value.length));
    },
    async delete(key: string, signal?: AbortSignal) {
      if (cloud.deleteGate) {
        const gate = cloud.deleteGate;
        cloud.deleteGate = undefined;
        gate.entered(signal);
        await gate.release;
      }
      cloud.bytes.delete(key);
    },
  }),
}));

let database: Awaited<ReturnType<typeof authDatabase>>;
let observer: Pool;
let ctx: Context;
let plugin: ReturnType<Context['plugin']>;
let service: ReturnType<typeof AssetServices.createAssetService>;
let server: Server;
let origin: string;
let ownerCookie: string;
let otherCookie: string;
const secret = randomBytes(40).toString('hex');
const password = 'assets-test-password-strong-2026';

const call = (
  path: string,
  value?: unknown,
  cookie = ownerCookie,
  extra: Record<string, string> = {},
) =>
  fetch(`${origin}${path}`, {
    method: value === undefined ? 'GET' : 'POST',
    headers: {
      origin,
      ...(value === undefined ? {} : { 'content-type': 'application/json' }),
      ...(cookie ? { cookie } : {}),
      ...extra,
    },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });
const cookies = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((item) => item.split(';')[0])
    .join('; ');
async function create(
  bytes = Buffer.from('example video'),
  contentType = 'video/mp4',
  canvasId?: string,
  filename = contentType.replace('/', '.'),
) {
  const response = await call('/api/v1/assets/uploads', {
    filename,
    contentType,
    canvasId,
    size: bytes.length,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  const value = (await response.json()) as {
    assetId: string;
    uploadUrl: string;
    uploadHeaders?: Record<string, string>;
  };
  expect(value.uploadHeaders).toEqual({
    'x-cos-acl': 'private',
    'x-cos-forbid-overwrite': 'true',
  });
  const key = decodeURIComponent(new URL(value.uploadUrl).pathname.slice(1));
  expect(key).toMatch(new RegExp(`^mio/raw/${value.assetId}/[0-9a-f-]{36}$`));
  expect(
    (
      await fetch(value.uploadUrl, {
        method: 'PUT',
        ...(value.uploadHeaders ? { headers: value.uploadHeaders } : {}),
        body: bytes,
      })
    ).status,
  ).toBe(200);
  return { ...value, key };
}

beforeAll(async () => {
  server = createServer(async (request, response) => {
    const key = decodeURIComponent(new URL(request.url!, cloud.origin).pathname.slice(1));
    if (request.method === 'PUT') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const data = Buffer.concat(chunks);
      if (cloud.sizes.get(key) !== data.length) {
        response.writeHead(400).end();
        return;
      }
      cloud.bytes.set(key, data);
      response.writeHead(200).end();
      return;
    }
    const data = cloud.bytes.get(key);
    if (!data) response.writeHead(404).end();
    else response.writeHead(200).end(data);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake cloud address missing');
  cloud.origin = `http://127.0.0.1:${address.port}`;
  database = await authDatabase();
  observer = new Pool({ connectionString: database.observerURL });
  ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(Tools);
  await ctx.plugin(NativeExecutor);
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  origin = ctx.webServer.getOrigin();
  vi.stubEnv('MIO_API_TOKEN', secret);
  vi.stubEnv('MIO_AUTH_DATABASE_URL', database.url);
  vi.stubEnv('MIO_AUTH_BASE_URL', origin);
  vi.stubEnv('MIO_AUTH_SECRET', secret);
  vi.stubEnv('MIO_AUTH_RATE_LIMIT_BACKEND', 'database');
  vi.stubEnv('MIO_AUTH_ALLOWED_ORIGINS', '[]');
  vi.stubEnv('MIO_ASSETS_DATABASE_URL', database.url);
  vi.stubEnv('MIO_COS_BUCKET', 'mio-test-1234567890');
  vi.stubEnv('MIO_COS_REGION', 'ap-shanghai');
  vi.stubEnv('MIO_COS_SECRET_ID', 'test-secret-id');
  vi.stubEnv('MIO_COS_SECRET_KEY', 'test-secret-key');
  for (const file of ['scripts/service/migrate-auth.ts', 'scripts/service/migrate-assets.ts']) {
    const result = spawnSync(process.execPath, [file, '--apply'], {
      encoding: 'utf8',
      timeout: 30000,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  }
  const original = AssetServices.createAssetService;
  vi.spyOn(AssetServices, 'createAssetService').mockImplementation((...args) => {
    service = original(...args);
    return service;
  });
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
  const owner = await call(
    '/api/auth/sign-up/email',
    { name: 'Owner', email: 'assets-owner@example.test', password },
    '',
  );
  expect(owner.status, await owner.clone().text()).toBe(200);
  ownerCookie = cookies(owner);
  const other = await call(
    '/api/auth/sign-up/email',
    { name: 'Other', email: 'assets-other@example.test', password },
    '',
  );
  expect(other.status, await other.clone().text()).toBe(200);
  otherCookie = cookies(other);
}, 45000);

afterAll(async () => {
  try {
    if (ctx) await ctx.fiber.dispose();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (observer) await observer.end();
    if (database) await database.close();
    if (server)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
  }
}, 30000);

it('rejects a scoped upload through the registered plugin when canvas tables are absent', async () => {
  const count = async () =>
    (
      await observer.query(
        "SELECT count(*)::int AS n FROM mio_assets WHERE filename='no-canvas.png'",
      )
    ).rows[0].n;
  expect((await observer.query("SELECT to_regclass('mio_canvases') AS installed")).rows).toEqual([
    { installed: null },
  ]);
  const before = await count();
  const response = await call('/api/v1/assets/uploads', {
    filename: 'no-canvas.png',
    contentType: 'image/png',
    size: 42,
    canvasId: randomUUID(),
  });
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
  expect(await count()).toBe(before);
});

it('enforces cookie, Origin, ownership and input boundaries through the registered plugin', async () => {
  const value = { filename: 'video.mp4', contentType: 'video/mp4', size: 4 };
  expect((await call('/api/v1/assets/uploads', value, '')).status).toBe(401);
  expect(
    (await call('/api/v1/assets/uploads', value, '', { authorization: `Bearer ${secret}` })).status,
  ).toBe(401);
  expect(
    (
      await fetch(`${origin}/api/v1/assets/uploads`, {
        method: 'POST',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        body: JSON.stringify(value),
      })
    ).status,
  ).toBe(403);
  expect(
    (await call('/api/v1/assets/uploads', value, ownerCookie, { origin: 'https://other.invalid' }))
      .status,
  ).toBe(403);
  expect((await call('/api/v1/assets/uploads', { ...value, owner: 'forged' })).status).toBe(400);
  expect((await call('/api/v1/assets/uploads', { ...value, size: 1024 ** 3 + 1 })).status).toBe(
    400,
  );
  const asset = await create();
  expect((await call(`/api/v1/assets/${asset.assetId}`, undefined, otherCookie)).status).toBe(404);
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {}, otherCookie)).status).toBe(
    404,
  );
});

it('signs direct video playback separately on complete, replay and read until GC claims it', async () => {
  const asset = await create();
  const pending = await call(`/api/v1/assets/${asset.assetId}`);
  expect(pending.status).toBe(200);
  expect(await pending.json()).not.toHaveProperty('playbackUrl');
  const done = await call(`/api/v1/assets/${asset.assetId}/complete`, {});
  expect(done.status, await done.clone().text()).toBe(200);
  const result = (await done.json()) as { downloadUrl: string; playbackUrl: string };
  expect(result).toMatchObject({
    status: 'ready',
    playbackUrl: `${cloud.origin}/${asset.key}`,
    downloadUrl: `${cloud.origin}/${asset.key}?response-content-disposition=attachment`,
  });
  expect(await (await fetch(result.downloadUrl)).text()).toBe('example video');
  expect(await (await fetch(result.playbackUrl)).text()).toBe('example video');
  const repeated = await call(`/api/v1/assets/${asset.assetId}/complete`, {});
  expect(repeated.status).toBe(200);
  expect(await repeated.json()).toEqual(result);
  const read = await call(`/api/v1/assets/${asset.assetId}`);
  expect(read.status).toBe(200);
  expect(await read.json()).toEqual(result);
  expect((await call(`/api/v1/assets/${asset.assetId}`, undefined, otherCookie)).status).toBe(404);
  await observer.query(
    `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state)
     SELECT raw_key,owner_id,'pending' FROM mio_assets WHERE id=$1`,
    [asset.assetId],
  );
  expect((await call(`/api/v1/assets/${asset.assetId}`)).status).toBe(404);
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(404);
});

it('keeps audio playback separate and images download-only', async () => {
  for (const type of ['audio/mpeg', 'audio/aac', 'audio/ogg', 'audio/x-wav']) {
    const audio = await create(Buffer.from('audio'), type);
    const sound = await call(`/api/v1/assets/${audio.assetId}/complete`, {});
    expect(await sound.json()).toMatchObject({
      status: 'ready',
      playbackUrl: `${cloud.origin}/${audio.key}?audio`,
    });
  }
  const image = await create(Buffer.from('image'), 'image/png');
  const picture = await call(`/api/v1/assets/${image.assetId}/complete`, {});
  expect(picture.status).toBe(200);
  expect(await picture.json()).not.toHaveProperty('playbackUrl');
});

it('does not sign generated raw videos or private HLS files for original playback', async () => {
  await observer.query(computeSchemaSQL);
  const source = await create();
  for (const [name, contentType] of [
    ['generated.mp4', 'video/mp4'],
    ['master.m3u8', 'application/vnd.apple.mpegurl'],
    ['segment.ts', 'video/mp2t'],
  ] as const) {
    const id = randomUUID();
    const generated = name === 'generated.mp4';
    const key = generated ? `mio/raw/${id}/${randomUUID()}` : `mio/media/${id}/${name}`;
    await observer.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,raw_key,state,expires_at,asset_kind)
       SELECT $1,owner_id,$2,$3,1,$4,'ready',now(),'derived' FROM mio_assets WHERE id=$5`,
      [id, name, contentType, key, source.assetId],
    );
    const response = await call(`/api/v1/assets/${id}`);
    expect(response.status).toBe(200);
    const asset = await response.json();
    expect(asset).not.toHaveProperty('playbackUrl');
    if (generated) expect(asset.downloadUrl).toContain(key);
    else expect(asset).not.toHaveProperty('downloadUrl');
  }
});

it('registers U1 history, deletion and resolve before the generic assets/API fallback', async () => {
  const asset = await create(Buffer.from('U1 registered result'));
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(200);
  const owner = (
    await observer.query<{ owner_id: string }>('SELECT owner_id FROM mio_assets WHERE id=$1', [
      asset.assetId,
    ])
  ).rows[0]!.owner_id;
  const client = await observer.connect();
  let historyId: string;
  try {
    await client.query('BEGIN');
    const record = await registerAssetHistory(client, {
      ownerId: owner,
      producerKind: 'plugin-test',
      businessTaskId: asset.assetId,
      outputIndex: 0,
      assetId: asset.assetId,
      mediaType: 'video',
      completedAt: '2026-11-28T12:00:00Z',
      outputKind: 'generation',
      displayPrompt: '测试结果',
      transcript: null,
      sourceLabel: '视频',
      sourceSnapshot: { name: '插件注册回归' },
      width: null,
      height: null,
      durationSeconds: null,
    });
    historyId = record.historyId;
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  const listed = await call('/api/v1/asset-history');
  expect(listed.status).toBe(200);
  expect((await listed.json()).items).toEqual([
    expect.objectContaining({ historyId, assetId: asset.assetId }),
  ]);
  const resolved = await call('/api/v1/assets/resolve', { assetIds: [asset.assetId] });
  expect(resolved.status).toBe(200);
  expect((await resolved.json()).assets[0].available).toBe(true);
  const deletion = await call('/api/v1/asset-history/deletions', {
    requestId: asset.assetId,
    historyIds: [historyId],
  });
  expect(deletion.status).toBe(200);
  expect((await call('/api/v1/asset-history').then((r) => r.json())).items).toEqual([]);
  const denied = await call('/api/v1/assets/resolve', { assetIds: [asset.assetId] });
  expect((await denied.json()).assets).toEqual([{ assetId: asset.assetId, available: false }]);
});

it('keeps direct derivative previews but omits HLS when restarting a migrated media database with compute disabled', async () => {
  const asset = await create(Buffer.from('video with existing derivatives'));
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(200);
  const owner = (
    await observer.query<{ owner_id: string }>('SELECT owner_id FROM mio_assets WHERE id=$1', [
      asset.assetId,
    ])
  ).rows[0]!.owner_id;
  await observer.query(computeSchemaSQL);
  const jobId = randomUUID(),
    requestId = randomUUID();
  await observer.query(
    `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,
    profile,state,attempt,attempt_id,command_id)
    VALUES($1,$2,$3,'fixture','video.derivatives','{"profile":"ordinary"}',$4,'standard-media','succeeded',1,$5,$6)`,
    [
      jobId,
      owner,
      requestId,
      JSON.stringify([{ assetId: asset.assetId }]),
      randomUUID(),
      randomUUID(),
    ],
  );
  await observer.query(
    `INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile,request_id,job_id)
    VALUES($1,$2,'ordinary',$3,$4)`,
    [asset.assetId, owner, requestId, jobId],
  );
  const keys = new Map<string, string>();
  for (const [name, role, contentType] of [
    ['poster.webp', 'poster', 'image/webp'],
    ['preview.mp4', 'preview', 'video/mp4'],
    ['master.m3u8', 'hls', 'application/vnd.apple.mpegurl'],
  ]) {
    const id = randomUUID(),
      key = `mio/media/${jobId}/${name}`;
    keys.set(role!, key);
    await observer.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,
      state,expires_at,asset_kind,storage_class) VALUES($1,$2,$3,$4,1,NULL,$5,'ready',now(),'derived','internal')`,
      [id, owner, name, contentType, key],
    );
    await observer.query(
      `INSERT INTO mio_media_files(asset_id,job_id,name,role,object_key,size_bytes,etag,sha256,content_type)
      VALUES($1,$2,$3,$4,$5,1,'etag','sha256',$6)`,
      [id, jobId, name, role, key, contentType],
    );
  }
  const client = await observer.connect();
  let historyId: string;
  try {
    await client.query('BEGIN');
    const history = await registerAssetHistory(client, {
      ownerId: owner,
      producerKind: 'plugin-hls',
      businessTaskId: asset.assetId,
      outputIndex: 0,
      assetId: asset.assetId,
      mediaType: 'video',
      completedAt: '2026-11-28T12:00:00Z',
      outputKind: 'generation',
      displayPrompt: null,
      transcript: null,
      sourceLabel: '视频',
      sourceSnapshot: { name: '已有派生' },
      width: null,
      height: null,
      durationSeconds: null,
    });
    historyId = history.historyId;
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  vi.stubEnv('MIO_COMPUTE_ENABLED', undefined);
  await plugin.dispose();
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
  const result = await call('/api/v1/assets/resolve', { assetIds: [asset.assetId] });
  expect(result.status).toBe(200);
  expect((await result.json()).assets).toEqual([
    expect.objectContaining({
      assetId: asset.assetId,
      available: true,
      hlsUrl: null,
      originalUrl: expect.stringContaining(`/mio/raw/${asset.assetId}/`),
      downloadUrl: expect.stringContaining(`/mio/raw/${asset.assetId}/`),
      posterUrl: `${cloud.origin}/${keys.get('poster')}`,
      previewVideoUrl: `${cloud.origin}/${keys.get('preview')}`,
    }),
  ]);
  const listed = await call('/api/v1/asset-history').then((response) => response.json());
  expect(
    listed.items.find((item: { historyId: string }) => item.historyId === historyId).preview,
  ).toMatchObject({ hlsUrl: null, posterUrl: `${cloud.origin}/${keys.get('poster')}` });
  expect(
    (
      await fetch(`${origin}/api/v1/compute/media/${jobId}/hls`, {
        headers: { cookie: ownerCookie },
      })
    ).status,
  ).toBe(404);
  expect(
    (await call(`/api/v1/assets/${asset.assetId}`).then((response) => response.json())).derivatives,
  ).toEqual({ enabled: false, status: 'disabled', profiles: [] });
  expect(
    (
      await call('/api/v1/asset-history/deletions', {
        requestId: randomUUID(),
        historyIds: [historyId],
      })
    ).status,
  ).toBe(200);
});

it('rejects PNG/JPEG/WebP uploads whose bytes do not match the declared MIME', async () => {
  const jpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  ]);
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const mismatched = await create(jpeg, 'image/png');
  const rejected = await call(`/api/v1/assets/${mismatched.assetId}/complete`, {});
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toMatchObject({ error: { code: 'ASSET_INPUT_INVALID' } });
  const matched = await create(png, 'image/png');
  const done = await call(`/api/v1/assets/${matched.assetId}/complete`, {});
  expect(done.status, await done.clone().text()).toBe(200);
  expect(((await done.json()) as { status: string }).status).toBe('ready');
});

it('validates direct upload existence, size and frozen ETag via single HEAD without copying', async () => {
  const asset = await create(Buffer.from('first'));
  cloud.failNextHead = true;
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(503);
  await observer.query('UPDATE mio_assets SET source_etag=$2 WHERE id=$1', [
    asset.assetId,
    createHash('sha256').update(Buffer.from('first')).digest('hex'),
  ]);
  cloud.bytes.set(asset.key, Buffer.from('other'));
  const changed = await call(`/api/v1/assets/${asset.assetId}/complete`, {});
  expect(changed.status).toBe(409);
  expect(await changed.json()).toMatchObject({ error: { code: 'ASSET_SOURCE_CHANGED' } });
  cloud.bytes.set(asset.key, Buffer.from('first'));
  const completed = await call(`/api/v1/assets/${asset.assetId}/complete`, {});
  expect(completed.status).toBe(200);
  expect(cloud.copies).toEqual([]);
  const oversized = await create(Buffer.from('small'));
  cloud.bytes.set(oversized.key, Buffer.from('larger'));
  expect(
    await (await call(`/api/v1/assets/${oversized.assetId}/complete`, {})).json(),
  ).toMatchObject({ error: { code: 'ASSET_SIZE_MISMATCH' } });
  const missing = await create(Buffer.from('gone'));
  cloud.bytes.delete(missing.key);
  const notFound = await call(`/api/v1/assets/${missing.assetId}/complete`, {});
  expect(notFound.status).toBe(409);
  expect(await notFound.json()).toMatchObject({ error: { code: 'ASSET_UPLOAD_NOT_FOUND' } });
});

it('does not let a delayed expired lease overwrite a newer successful completion', async () => {
  const asset = await create();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const originalCommit = AssetStore.prototype.commit;
  const spy = vi.spyOn(AssetStore.prototype, 'commit').mockImplementationOnce(async function (
    this: AssetStore,
    ...args
  ) {
    entered.resolve();
    await release.promise;
    return originalCommit.apply(this, args);
  });
  try {
    const first = call(`/api/v1/assets/${asset.assetId}/complete`, {});
    await entered.promise;
    await observer.query(
      "UPDATE mio_assets SET lease_until=now()-interval '1 second' WHERE id=$1",
      [asset.assetId],
    );
    const second = await call(`/api/v1/assets/${asset.assetId}/complete`, {});
    expect(second.status, await second.clone().text()).toBe(200);
    const winner = (await second.json()) as { downloadUrl: string };
    release.resolve();
    const old = await first;
    expect(old.status).toBe(200);
    expect(await old.json()).toEqual(winner);
    expect(cloud.copies).toEqual([]);
    expect(await (await fetch(winner.downloadUrl)).text()).toBe('example video');
  } finally {
    release.resolve();
    spy.mockRestore();
  }
});

it('does not commit after its lease expires even without a replacement claimant', async () => {
  const asset = await create();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const originalCommit = AssetStore.prototype.commit;
  const spy = vi.spyOn(AssetStore.prototype, 'commit').mockImplementationOnce(async function (
    this: AssetStore,
    ...args
  ) {
    entered.resolve();
    await release.promise;
    return originalCommit.apply(this, args);
  });
  try {
    const first = call(`/api/v1/assets/${asset.assetId}/complete`, {});
    await entered.promise;
    await observer.query(
      "UPDATE mio_assets SET lease_until=now()-interval '1 second' WHERE id=$1",
      [asset.assetId],
    );
    release.resolve();
    expect(await (await first).json()).toMatchObject({
      error: { code: 'ASSET_FINALIZE_SUPERSEDED' },
    });
    expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(200);
  } finally {
    release.resolve();
    spy.mockRestore();
  }
});

it('retains ready direct-upload raw data across restart and deletes only expired unfinished uploads and legacy staging', async () => {
  const ready = await create();
  const response = await call(`/api/v1/assets/${ready.assetId}/complete`, {});
  const result = (await response.json()) as { downloadUrl: string };
  const pending = await create();
  const ownerId = (
    await observer.query<{ owner_id: string }>('SELECT owner_id FROM mio_assets WHERE id=$1', [
      ready.assetId,
    ])
  ).rows[0]!.owner_id;
  const legacyId = randomUUID();
  const legacyStaging = `mio/staging/${legacyId}`;
  const legacyRaw = `mio/raw/${legacyId}/${randomUUID()}`;
  cloud.bytes.set(legacyStaging, Buffer.from('legacy-staging'));
  cloud.bytes.set(legacyRaw, Buffer.from('legacy-raw'));
  await observer.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at)
     VALUES($1,$2,'legacy.mp4','video/mp4',10,$3,$4,'ready',now()-interval '1 second')`,
    [legacyId, ownerId, legacyStaging, legacyRaw],
  );
  cloud.bytes.set('mio/staging/not-owned', Buffer.from('foreign'));
  const damaged = await create();
  await plugin.dispose();
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
  expect((await call(`/api/v1/assets/${ready.assetId}`)).status).toBe(200);
  await observer.query(
    "UPDATE mio_assets SET expires_at=now()-interval '1 second' WHERE id=ANY($1::uuid[])",
    [[ready.assetId, pending.assetId, damaged.assetId]],
  );
  await observer.query('UPDATE mio_assets SET staging_key=$2 WHERE id=$1', [
    damaged.assetId,
    'mio/staging/not-owned',
  ]);
  expect(await (await call(`/api/v1/assets/${pending.assetId}`)).json()).toMatchObject({
    status: 'expired',
  });
  await service.clean();
  // Ready direct upload (staging_key = raw_key) is NEVER deleted by staging cleanup.
  expect(cloud.bytes.has(ready.key)).toBe(true);
  // Expired unfinished direct upload (raw_key IS NULL) IS deleted.
  expect(cloud.bytes.has(pending.key)).toBe(false);
  // Legacy separate staging IS deleted while its raw object remains intact.
  expect(cloud.bytes.has(legacyStaging)).toBe(false);
  expect(cloud.bytes.has(legacyRaw)).toBe(true);
  expect(cloud.bytes.has('mio/staging/not-owned')).toBe(true);
  expect(await (await fetch(result.downloadUrl)).text()).toBe('example video');
  expect(await (await call(`/api/v1/assets/${pending.assetId}`)).json()).toMatchObject({
    status: 'expired',
  });
});

it('stops starting additional cleanup deletes when the service closes', async () => {
  const first = await create();
  const second = await create();
  await observer.query(
    "UPDATE mio_assets SET expires_at=now()-interval '1 second' WHERE id=ANY($1::uuid[])",
    [[first.assetId, second.assetId]],
  );
  const entered = Promise.withResolvers<AbortSignal | undefined>();
  const release = Promise.withResolvers<void>();
  cloud.deleteGate = { entered: entered.resolve, release: release.promise };
  const cleaning = service.clean();
  const signal = await entered.promise;
  expect(signal?.aborted).toBe(false);
  const closing = service.close();
  release.resolve();
  await Promise.all([cleaning, closing]);
  const remaining = [first, second].filter((asset) => cloud.bytes.has(asset.key));
  expect(remaining).toHaveLength(1);
  await plugin.dispose();
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
});

it('bounds shutdown of a stalled HEAD without publishing a late result', async () => {
  const asset = await create();
  const entered = Promise.withResolvers<AbortSignal | undefined>();
  const release = Promise.withResolvers<void>();
  cloud.headGate = { entered: entered.resolve, release: release.promise };
  const completing = call(`/api/v1/assets/${asset.assetId}/complete`, {});
  const signal = await entered.promise;
  expect(signal?.aborted).toBe(false);
  const closing = plugin.dispose();
  expect((await completing).status).toBe(503);
  await closing;
  expect(signal?.aborted).toBe(true);
  release.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const row = await observer.query<{ state: string; raw_key: string | null }>(
    'SELECT state,raw_key FROM mio_assets WHERE id=$1',
    [asset.assetId],
  );
  expect(row.rows[0]).toMatchObject({ state: 'pending', raw_key: null });
  plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
  await plugin;
  expect((await call(`/api/v1/assets/${asset.assetId}/complete`, {})).status).toBe(200);
}, 12000);

it('wires scoped issue and confirmation when the plugin detects the canvas installation', async () => {
  await plugin.dispose();
  const api = await serveCanvas(
    database.url,
    { userId: randomUUID(), sessionId: randomUUID() },
    randomUUID(),
    false,
  );
  await api.store.operations.close();
  const pending = await api.project();
  const copy = await api.request('canvases/' + pending.firstCanvasId + '/copies', 'POST', {
    requestId: randomUUID(),
  });
  expect(copy.status).toBe(202);
  const { operationId } = await copy.json();
  const state = async () =>
    (await observer.query('SELECT status FROM mio_canvas_operations WHERE id=$1', [operationId]))
      .rows[0].status;
  expect(await state()).toBe('queued');

  // Both startup paths must wait on this connection. Opening the canvas pool first
  // would start consuming pending copies before the asset schema is known to be usable.
  const gate = await observer.connect();
  let first: string | undefined;
  try {
    await gate.query('BEGIN');
    await gate.query('LOCK TABLE mio_storage_setup,mio_canvas_operations IN ACCESS EXCLUSIVE MODE');
    plugin = ctx.plugin(Mio, { tokenEnv: 'MIO_API_TOKEN', allowedOrigins: [] });
    await expect
      .poll(async () => {
        const { rows } = await gate.query(`SELECT relation::regclass::text AS name FROM pg_locks
        WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
          AND relation IN ('mio_storage_setup'::regclass,'mio_canvas_operations'::regclass)`);
        first = rows[0]?.name;
        return first;
      })
      .toBeDefined();
  } finally {
    await gate.query('ROLLBACK');
    gate.release();
  }
  await plugin;
  expect(first).toBe('mio_storage_setup');
  await expect.poll(state).toBe('succeeded');
  const project = await call('/api/v1/canvas-projects', {
    requestId: randomUUID(),
    name: '限定上传',
  });
  expect(project.status).toBe(201);
  const { firstCanvasId } = await project.json();
  const upload = await create(Buffer.from('canvas clip'), 'video/mp4', firstCanvasId);
  expect((await call(`/api/v1/assets/${upload.assetId}/complete`, {})).status).toBe(200);
  expect(
    (
      await observer.query(
        'SELECT holder_type,holder_id FROM mio_asset_holders WHERE asset_id=$1',
        [upload.assetId],
      )
    ).rows,
  ).toEqual([{ holder_type: 'upload_lease', holder_id: firstCanvasId }]);
});

it('drains an in-flight HEAD before closing the plugin and its metadata pool', async () => {
  const asset = await create();
  const owner = await observer.query<{ owner_id: string }>(
    'SELECT owner_id FROM mio_assets WHERE id=$1',
    [asset.assetId],
  );
  const entered = Promise.withResolvers<AbortSignal | undefined>();
  const release = Promise.withResolvers<void>();
  cloud.headGate = { entered: entered.resolve, release: release.promise };
  const completing = call(`/api/v1/assets/${asset.assetId}/complete`, {});
  await entered.promise;
  let closed = false;
  const closing = plugin.dispose().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  let denial: unknown;
  try {
    await service.get({ userId: owner.rows[0]!.owner_id, sessionId: 'test' }, asset.assetId);
  } catch (error) {
    denial = error;
  }
  expect(denial).toMatchObject({ status: 503, code: 'ASSET_UNAVAILABLE' });
  const closedWhileInFlight = closed;
  release.resolve();
  const response = await completing;
  await closing;
  expect(closedWhileInFlight).toBe(false);
  expect(response.status).toBe(200);
});
