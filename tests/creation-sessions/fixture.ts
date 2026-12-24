import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import sharp from 'sharp';
import { expect, onTestFinished, vi } from 'vitest';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { AssetStore } from '../../src/assets/store.ts';
import type { Authentication } from '../../src/auth/service.ts';
import { createAudioHandler } from '../../src/audio/http.ts';
import type { AudioInspector } from '../../src/audio/jobs/execution.ts';
import { submitAudio as sendAudio } from '../../src/integrations/onelink/audio.ts';
import { createAudioJobService, readWorkbenchJobs } from '../../src/audio/jobs/service.ts';
import { ComputeBroker } from '../../src/integrations/rabbitmq.ts';
import { computeSchemaSQL } from '../../src/compute/schema.ts';
import { createMediaService } from '../../src/compute/media/service.ts';
import { MediaStore } from '../../src/compute/media/store.ts';
import { createCreationHandler } from '../../src/creation-sessions/http.ts';
import { createCreationService } from '../../src/creation-sessions/service.ts';
import { createGenerationService } from '../../src/generations/image/service.ts';
import { GenerationStore } from '../../src/generations/image/store.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { createVideoGenerationHandler } from '../../src/generations/video/http.ts';
import { createVideoInputResolver } from '../../src/generations/video/inputs.ts';
import { createVideoGenerationService } from '../../src/generations/video/service.ts';
import { createPersonalLibraryHandler } from '../../src/personal-library/http.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { libraryFixture } from '../asset-library/fixture.ts';
import { makeAudioRouteFixture } from '../providers/fixtures/onelink-audio-route.ts';
import { findFixtureRoute } from '../providers/fixtures/onelink-routes-fixture.ts';
import { authDatabase } from '../support/auth-database.ts';
import { listenLoopback } from '../support/http-server.ts';

const origin = 'https://workbench.invalid';
const imageId = 'gpt-image-2';
const videoId = 'vega-1.5-pro';
const audioId = 'speech-2.8-turbo';

async function providerFixture(actor: { userId: string; sessionId: string }) {
  const database = await authDatabase();
  onTestFinished(() => database.close());
  const pool = new Pool({ connectionString: database.url });
  onTestFinished(() => pool.end());
  await pool.query(providerSchemaSQL);
  const config = { databaseURL: database.url, masterKey: randomBytes(32), masterKeyId: 'test' };
  const provider = createProviderService(
    await createProviderStore(config),
    config,
    async () => Response.json({ data: [imageId, videoId, audioId].map((id) => ({ id })) }),
    true,
  );
  onTestFinished(() => provider.close());
  await provider.save(actor, 0, 'synthetic-fixture');
  await provider.discover(actor);
  await provider.importRoutes([
    findFixtureRoute(imageId, 'image.generate'),
    ...legacyVideoRouteEntries([videoId]),
    makeAudioRouteFixture(audioId),
    makeAudioRouteFixture(audioId, 'audio.voices.list'),
  ]);
  await pool.query(
    `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq,
      registration_model_key,registration_evidence)
     SELECT c.id,'system','fixture-upstream','测试音色','[]',1,m.model_key,'fixture'
     FROM mio_provider_configs c JOIN mio_provider_models m ON m.provider_id=c.id
     WHERE c.owner_id=$1 AND m.raw_model_id=$2`,
    [actor.userId, audioId],
  );
  const voiceRef = (await provider.voices.list(actor.userId, new URLSearchParams())).items[0]!
    .voiceRef;
  const imageRef = (await provider.catalog(actor, 'image')).items.find(
    (m) => m.modelId === imageId,
  )!.modelRef;
  const videoRef = (await provider.catalog(actor, 'video')).items.find(
    (m) => m.modelId === videoId,
  )!.modelRef;
  const { capabilitiesVersion } = await provider.videoCapabilities(actor, videoRef);
  const audioRef = (await provider.listAudioModels(actor, 'tts')).find(
    (m) => m.modelId === audioId,
  )!.modelRef;
  return {
    provider,
    providerPool: pool,
    imageInput: { modelRef: imageRef, parameters: { prompt: '图像测试' } },
    videoInput: {
      modelRef: videoRef,
      expectedCapabilitiesVersion: capabilitiesVersion,
      parameters: {
        mode: 'text_to_video',
        prompt: '视频测试',
        resolution: '480p',
        durationSeconds: 4,
      },
    },
    audioInput: { modelRef: audioRef, voiceRef, mode: 'standard', text: '配音测试' },
  };
}

/** Keep the two stores separate. Only the remote object, protocol and media transports are synthetic. */
export async function creationFixture(
  mode:
    | 'enabled'
    | 'read-only'
    | 'compute'
    | 'mp3'
    | {
        media: AudioInspector;
        gateway: typeof fetch;
        identity: Authentication['identity'];
        owner: { userId: string; cookie: string };
      } = 'enabled',
) {
  const protocol = typeof mode === 'object' ? mode : undefined;
  const f = await libraryFixture(false, protocol?.owner.userId);
  await f.pool.query(generationSchemaSQL);
  const p = await providerFixture(f.actor);
  const dataDirectory = await mkdtemp(join(tmpdir(), 'mio-creation-'));
  onTestFinished(() => rm(dataDirectory, { recursive: true, force: true }));
  const png = await sharp({ create: { width: 16, height: 9, channels: 4, background: '#7799bb' } })
    .png()
    .toBuffer();
  const content = new Map<string, Buffer>();
  const stored = new Map<string, { size: number; etag: string; sha256: string }>();
  const put = async (key: string, bytes: Uint8Array, contentType: string, sha256: string) => {
    const etag = randomUUID();
    content.set(key, Buffer.from(bytes));
    stored.set(key, { size: bytes.length, etag, sha256 });
    return { key, sizeBytes: bytes.length, etag, contentType, sha256 };
  };
  const objects: AssetObjectStore = {
    ...f.objects,
    hasPendingWrites: () => false,
    async delete(key) {
      stored.delete(key);
      content.delete(key);
    },
    head: async (key) => {
      const item = stored.get(key);
      if (!item) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return item;
    },
    async readAudio(key, etag, size) {
      const item = stored.get(key);
      if (item?.etag !== etag || item.size !== size) throw new Error('INPUT_CHANGED');
      return content.get(key)!;
    },
    readImage: async (key) => content.get(key)!,
    readMedia: async (key) => content.get(key)!,
    readPrefix: async (key, _etag, size, limit) =>
      content.get(key)!.subarray(0, Math.min(size - 1, limit)),
    materialUrl: (key) => 'https://material.invalid/' + key,
    putImage: (key, bytes, format, hash) => put(key, bytes, 'image/' + format, hash),
    putAudio: (key, bytes, format, hash) => put(key, bytes, 'audio/' + format, hash),
    putAudioManifest: (key, bytes, hash) => put(key, bytes, 'application/json', hash),
  };
  const reference = async (bytes = png, contentType = 'image/png', frameKey?: string) => {
    const assetId = randomUUID();
    const key = frameKey ?? `mio/raw/${assetId}/${randomUUID()}`;
    const metadata = await put(
      key,
      bytes,
      contentType,
      createHash('sha256').update(bytes).digest('hex'),
    );
    await f.pool.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at,asset_kind)
      VALUES($1,$2,'ref.png',$6,$3,CASE WHEN $7='derived' THEN NULL ELSE $4 END,$4,'ready',$5,now()+interval '1 day',$7)`,
      [
        assetId,
        f.ownerId,
        bytes.length,
        key,
        metadata.etag,
        contentType,
        frameKey ? 'derived' : 'original',
      ],
    );
    await f.pool.query(
      `INSERT INTO mio_asset_thumbnails(asset_id,owner_id,thumbnail_key,content_type,size_bytes,width,height)
      VALUES ($1,$2,$3,'image/webp',42,3,2)`,
      [assetId, f.ownerId, 'thumb/' + assetId],
    );
    return assetId;
  };
  const result = { b64_json: png.toString('base64') };
  const transport = vi.fn<typeof fetch>(async () => Response.json({ data: [result] }));
  const store = new GenerationStore(new Pool({ connectionString: f.database.url }));
  const images = await createGenerationService(
    store,
    objects,
    { dataDirectory },
    () => p.provider,
    {
      transport,
      download: async () => {
        throw new Error('unexpected image download');
      },
    },
  );
  onTestFinished(() => images.close());
  const assets = new AssetStore(f.pool);
  const videos = createVideoGenerationService(
    store.videoStore(),
    () => p.provider,
    {
      signal: new AbortController().signal,
      wake: vi.fn(),
    },
    createVideoInputResolver(assets, objects).inspect,
  );
  onTestFinished(() => videos.close());
  const sample = Buffer.from('sample');
  const submitAudio = vi.fn(async () => ({ bytes: sample }));
  const audio = createAudioJobService(
    p.provider.audioStore,
    p.provider,
    objects,
    protocol?.media ?? {
      inspect: async () => ({
        format: mode === 'mp3' ? 'mp3' : 'wav',
        codec: mode === 'mp3' ? 'mp3' : 'pcm_s16le',
        mimeType: mode === 'mp3' ? 'audio/mpeg' : 'audio/wav',
        durationMs: 1500,
        channels: 1,
        sampleRate: 32000,
        sizeBytes: sample.length,
        sha256: createHash('sha256').update(sample).digest('hex'),
      }),
      close: async () => {},
    },
    assets,
    {
      submit: protocol
        ? (admission, key, input, signal) =>
            sendAudio(admission, key, input, signal, protocol.gateway)
        : submitAudio,
      download: async () => {
        throw new Error('unexpected audio download');
      },
    },
  );
  onTestFinished(() => audio.close());
  let media: ReturnType<typeof createMediaService> | undefined;
  if (mode === 'compute') {
    await f.pool.query(computeSchemaSQL);
    const connect = vi.spyOn(ComputeBroker, 'connect').mockResolvedValue({
      onClose: () => {},
      consumeMedia: async () => {},
      publishMedia: async () => {},
      close: async () => {},
    } as unknown as ComputeBroker);
    const instance = createMediaService(
      new MediaStore(new Pool({ connectionString: f.database.url })),
      objects,
      { brokerURL: 'amqp://127.0.0.1/test', brokerUser: 'a', expectedResultUser: 'b' },
    );
    media = instance;
    onTestFinished(async () => {
      await instance.close();
      connect.mockRestore();
    });
  }
  const service = await createCreationService(
    f.pool,
    images,
    videos,
    mode !== 'read-only'
      ? audio
      : {
          workbenchJobs: (owner, ids) => readWorkbenchJobs(p.provider.audioStore, owner, ids),
        },
    f.service,
    objects,
    media,
  );
  const identity =
    protocol?.identity ??
    (async (headers: Headers) => {
      if (headers.get('cookie') === 'owner') return f.actor;
      if (headers.get('cookie') === 'other') return { userId: f.otherId, sessionId: 'other' };
      return null;
    });
  const handler = createCreationHandler(service, identity, [origin]);
  const audioHandler = createAudioHandler(p.provider, identity, [origin], audio, objects);
  const video = createVideoGenerationHandler(videos, identity, [origin]);
  const personal = createPersonalLibraryHandler(f.store.personal, identity, [origin]);
  const server = createServer((request, response) => {
    if (request.url?.startsWith('/api/v1/audio/')) return audioHandler(request, response);
    if (request.url?.startsWith('/api/v1/compute/videos/')) return video(request, response);
    if (request.url?.startsWith('/api/v1/personal-library/')) return personal(request, response);
    return handler(request, response);
  });
  const address = await listenLoopback(server);
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  const base = `http://127.0.0.1:${address.port}/api/v1/creation`;
  const call = (
    path: string,
    body?: object,
    method = body === undefined ? 'GET' : 'POST',
    cookie = protocol?.owner.cookie ?? 'owner',
  ) =>
    fetch(path.startsWith('/api/v1/') ? new URL(path, base) : base + path, {
      method,
      headers: { origin, cookie, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const settled = async (id: string, state: string) =>
    vi.waitFor(
      async () => {
        const response = await call('/turns/' + id);
        expect(response.status).toBe(200);
        const turn = await response.json();
        expect(turn.state).toBe(state);
        return turn;
      },
      { timeout: 6000 },
    );
  return {
    ...p,
    ...f,
    objects,
    content,
    base,
    call,
    libraryCall: f.call,
    images,
    audio,
    videos,
    reference,
    async uploadResult() {
      const id = randomUUID(),
        claim = randomUUID();
      const ticket = await assets.create(
        id,
        f.ownerId,
        'crop.png',
        'image/png',
        png.length,
        'upload',
      );
      const key = ticket.staging_key!;
      const { etag } = await put(
        key,
        png,
        'image/png',
        createHash('sha256').update(png).digest('hex'),
      );
      await assets.claim(id, f.ownerId, etag, claim);
      await assets.commit(id, f.ownerId, claim, key);
      return id;
    },
    transport,
    result,
    submitAudio,
    settled,
    deliver: () =>
      p.provider.audioStore.assetOutbox.deliver((id, event) =>
        assets.applyAudioAssetEvent(id, event),
      ),
  };
}
