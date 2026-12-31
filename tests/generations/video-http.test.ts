import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Pool } from 'pg';
import COS from 'cos-nodejs-sdk-v5';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { MediaProbe } from '@mio/compute-contracts';
import { HttpError } from '@mio/foundation/errors';
import type { MockInstance } from 'vitest';
import { probeVideoFile } from '../../compute/src/adapters/media.ts';
import { mediaTemplateSeeds } from '../../src/admin/media-protocols.ts';
import { MAX_ASSET_BYTES } from '../../src/assets/contracts.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { AssetLibraryStore } from '../../src/asset-library/store.ts';
import { createAssetLibraryService } from '../../src/asset-library/service.ts';
import { createCreationHandler } from '../../src/creation-sessions/http.ts';
import { createCreationService } from '../../src/creation-sessions/service.ts';
import { HistoryStore } from '../../src/asset-library/history-store.ts';
import { createAssetService } from '../../src/assets/service.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { createAssetStore } from '../../src/assets/store.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { createVideoExecutor } from '../../src/generations/video/executor.ts';
import { VIDEO_QUOTA_LOCK } from '../../src/generations/video/execution.ts';
import { createVideoGenerationHandler } from '../../src/generations/video/http.ts';
import { createVideoInputResolver } from '../../src/generations/video/inputs.ts';
import { createVideoMaterializer } from '../../src/generations/video/media.ts';
import type { VideoProbe } from '../../src/generations/video/media.ts';
import { createVideoRunner } from '../../src/generations/video/runner.ts';
import type { VideoTransports } from '../../src/generations/video/runner.ts';
import { createVideoGenerationService } from '../../src/generations/video/service.ts';
import { VideoGenerationStore } from '../../src/generations/video/store.ts';
import { checkWanMedia } from '../../src/generations/video/wan-media.ts';
import { VideoSubmissionReceipts } from '../../src/generations/video/submission-receipts.ts';
import type {
  PublicVideoParameters,
  VideoAssetReference,
  VideoCapabilitiesView,
  VideoCreateRequest,
  VideoJobView,
} from '../../src/generations/video/contracts.ts';
import { createMaterialUpstream } from '../../src/integrations/onelink/materials.ts';
import { MaterialAuthStore } from '../../src/materials/auth-store.ts';
import { materialSchemaSQL } from '../../src/materials/schema.ts';
import { createMaterialService } from '../../src/materials/service.ts';
import { MaterialStore } from '../../src/materials/store.ts';
import { createCosStorage } from '../../src/integrations/cos.ts';
import { createVideoProtocol } from '../../src/integrations/onelink/video/index.ts';
import type { withPublicHttps } from '../../src/integrations/outbound/http.ts';
import { ProviderError } from '../../src/providers/contracts.ts';
import type { VideoAdmissionSnapshot, VideoRouteConfig } from '../../src/providers/contracts.ts';
import {
  validateVideoRouteConfig,
  videoCapabilityModes,
} from '../../src/providers/onelink/video-route.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { createProviderService } from '../../src/providers/service.ts';
import type { ProviderService } from '../../src/providers/service.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import { legacyVideoRouteEntries } from '../../scripts/service/legacy-video-routes.ts';
import { authDatabase } from '../support/auth-database.ts';
import { observeOwnerStateReads } from '../support/provider-state-queries.ts';
import { writeVideoProbeFixture } from '../support/video-probe-fixtures.ts';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { createAssetGc, createMediaAssetGc } from '../../src/assets/gc.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import {
  deleteGenerationFiles,
  deleteGenerationRows,
} from '../../src/generations/account-deletion.ts';
import { subtitleWorker } from './subtitle-worker.ts';
import { measuredVideo, upscaleMedia } from './video-upscale-media.ts';

const actor = { userId: randomUUID(), sessionId: 'video-http-test' };
const origin = 'https://demo.fixture';
const jobId = randomUUID();
const requestId = randomUUID();
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
  'base64',
);
const wave = Buffer.from(
  '524946462800000057415645666d74201000000001000100401f0000803e000002001000646174610400000000000000',
  'hex',
);

type ResponseFixture = {
  status: number;
  headers: Map<string, string | number | readonly string[]>;
  body: string;
};

async function send(
  handler: ReturnType<typeof createVideoGenerationHandler>,
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<ResponseFixture> {
  const request = Readable.from(body === undefined ? [] : [Buffer.from(body)]);
  Object.assign(request, { method, url, headers });
  const response: ResponseFixture & {
    setHeader(name: string, value: string | number | readonly string[]): void;
    writeHead(status: number, headers?: Record<string, string>): typeof response;
    end(body?: string): typeof response;
  } = {
    status: 200,
    headers: new Map(),
    body: '',
    setHeader(name, value) {
      this.headers.set(name.toLowerCase(), value);
    },
    writeHead(status, responseHeaders) {
      this.status = status;
      for (const [name, value] of Object.entries(responseHeaders ?? {}))
        this.headers.set(name.toLowerCase(), value);
      return this;
    },
    end(value = '') {
      this.body = value;
      return this;
    },
  };
  await handler(request as IncomingMessage, response as unknown as ServerResponse);
  return response;
}

describe('video generation HTTP boundary', () => {
  it('supports owner scoped reads, keyset query parameters, and a single explicit create request', async () => {
    const service = {
      capabilities: vi.fn().mockResolvedValue({ available: false, modes: [] }),
      create: vi.fn().mockResolvedValue({ created: true, job: { id: jobId } }),
      get: vi.fn().mockResolvedValue({ id: jobId }),
      list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createVideoGenerationService>;
    const identity = vi.fn(async () => actor);
    const handler = createVideoGenerationHandler(service, identity, [origin]);
    const base = '/api/v1/compute';

    const cursor = Buffer.from(
      JSON.stringify({ createdAt: '2026-11-23T12:00:00.123456Z', id: randomUUID() }),
    ).toString('base64url');
    const listResponse = await send(handler, 'GET', `${base}/videos?limit=2&cursor=${cursor}`);
    expect(listResponse.status).toBe(200);
    expect(service.list).toHaveBeenCalledWith(actor, 2, cursor);

    const duplicateQuery = await send(handler, 'GET', `${base}/videos?limit=2&limit=3`);
    expect(duplicateQuery.status).toBe(400);
    expect(service.list).toHaveBeenCalledTimes(1);

    const jobResponse = await send(handler, 'GET', `${base}/videos/${jobId}`);
    expect(jobResponse.status).toBe(200);
    expect(service.get).toHaveBeenCalledWith(actor, jobId);

    const options = await send(handler, 'OPTIONS', `${base}/videos`, { origin });
    expect(options.status).toBe(204);
    expect(options.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS');

    expect(identity).toHaveBeenCalledTimes(2);
    identity.mockClear();
    const body = {
      requestId,
      modelRef: `onelink:model:${randomUUID()}`,
      expectedCapabilitiesVersion: 'cap-v1',
      parameters: { mode: 'text_to_video', prompt: 'one explicit request' },
    };
    const created = await send(
      handler,
      'POST',
      `${base}/videos`,
      { origin, 'content-type': 'application/json' },
      JSON.stringify(body),
    );
    expect(created.status).toBe(202);
    expect(JSON.parse(created.body)).toEqual({ id: jobId });
    expect(service.create).toHaveBeenCalledWith(actor, body, undefined, {
      source: 'workbench',
      certifiedSlots: [],
    });
    expect(identity).toHaveBeenCalledOnce();
  });

  it('rejects untrusted origins, unsupported methods, and unknown query parameters', async () => {
    const service = {
      capabilities: vi.fn(),
      create: vi.fn(),
      get: vi.fn(),
      list: vi.fn(),
      close: vi.fn(),
    } as unknown as ReturnType<typeof createVideoGenerationService>;
    const handler = createVideoGenerationHandler(service, async () => actor, [origin]);
    const base = '/api/v1/compute/videos';

    expect((await send(handler, 'GET', base, { origin: 'https://untrusted.fixture' })).status).toBe(
      403,
    );
    expect((await send(handler, 'GET', `${base}?ownerId=${randomUUID()}`)).status).toBe(400);
    expect((await send(handler, 'DELETE', base)).status).toBe(405);
    expect(service.list).not.toHaveBeenCalled();
    expect(service.create).not.toHaveBeenCalled();
  });
});

type VideoHttpDatabase = Awaited<ReturnType<typeof authDatabase>>;

interface AssetHttpFixtureOptions {
  withExecutor?: boolean;
  withCertifiedMaterial?: boolean;
  certifiedMaterialType?: 'image' | 'video';
  workbenchPath?: boolean;
  maxInputs?: number;
  beforeGetMaterial?: () => Promise<void>;
  discoverProvider?: boolean;
  providerModelIds?: readonly string[];
  realOutput?: Buffer<ArrayBuffer>;
  alternate?: { route: VideoRouteConfig; modelId: string };
  migrateGenerations?: (pool: Pool, database: VideoHttpDatabase) => Promise<unknown>;
}

async function assetHttpFixture(options: AssetHttpFixtureOptions = {}) {
  const cleanups: (() => Promise<void>)[] = [];
  const close = async () => {
    const errors: unknown[] = [];
    for (const cleanup of cleanups.splice(0).reverse()) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'video HTTP fixture cleanup failed');
  };
  try {
    return { ...(await startAssetHttpFixture(options, cleanups)), close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'video HTTP fixture setup and cleanup failed',
        {
          cause: error,
        },
      );
    }
    throw error;
  }
}

async function startAssetHttpFixture(
  {
    withExecutor = false,
    withCertifiedMaterial = false,
    certifiedMaterialType = 'image',
    workbenchPath = false,
    maxInputs = 6,
    beforeGetMaterial,
    providerModelIds,
    discoverProvider = true,
    realOutput,
    alternate,
    migrateGenerations = (pool) => pool.query(generationSchemaSQL),
  }: AssetHttpFixtureOptions,
  cleanups: (() => Promise<void>)[],
) {
  const database = await authDatabase();
  cleanups.push(() => database.close());
  const pool = new Pool({ connectionString: database.url });
  cleanups.push(() => pool.end());
  await pool.query(assetSchemaSQL);
  await migrateGenerations(pool, database);
  const assets = await createAssetStore(database.url);
  const store = new VideoGenerationStore(pool);
  const execution = store.executorStore();
  cleanups.push(() => execution.close());
  const resumeClaim = Promise.withResolvers<void>();
  if (withExecutor) {
    const claim = execution.claim.bind(execution);
    vi.spyOn(execution, 'claim').mockImplementation(async (...args) => {
      // Keep the real executor from picking up the jobs used to exercise HTTP admission.
      await resumeClaim.promise;
      return claim(...args);
    });
  } else await execution.startExecutor(() => {});
  const directory = await mkdtemp(join(tmpdir(), 'mio-video-http-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const heads = new Map<string, Awaited<ReturnType<AssetObjectStore['head']>>>();
  const inputBytes = new Map<string, Uint8Array>();
  const generatedVideo = 'https://video.fixture/render.mp4';
  const outputBytes = realOutput ?? Buffer.from('video for a fixture Worker');
  const probePath = realOutput && join(directory, 'worker-input.media');
  const objects = {
    uploadUrl: vi.fn(),
    downloadUrl: vi.fn(),
    copy: vi.fn<AssetObjectStore['copy']>(async (source, target, etag, acl) => {
      const head = heads.get(source);
      if (!head || head.etag !== etag || heads.has(target) || acl !== 'private')
        throw new Error('unexpected video copy');
      const copied = { ...head, etag: 'fixture-raw-etag' };
      heads.set(target, copied);
      return { etag: copied.etag };
    }),
    delete: vi.fn(),
    materialUrl: vi.fn((key) => `https://cos.fixture/${key}?signature=fixture`),
    head: vi.fn<AssetObjectStore['head']>(async (key) => {
      const head = heads.get(key);
      if (!head) throw Object.assign(new Error('private COS error'), { statusCode: 404 });
      return head;
    }),
    readPrefix: vi.fn<NonNullable<AssetObjectStore['readPrefix']>>(
      async (key, etag, size, limit, signal) => {
        signal.throwIfAborted();
        const object = heads.get(key);
        const bytes = inputBytes.get(key);
        if (!object || !bytes)
          throw Object.assign(new Error('missing COS object'), { statusCode: 404 });
        if (etag !== object.etag || object.size !== size || bytes.byteLength !== size)
          throw Object.assign(new Error('changed COS object'), { statusCode: 412 });
        return bytes.subarray(0, Math.min(size - 1, limit));
      },
    ),
    putVideo: vi.fn<NonNullable<AssetObjectStore['putVideo']>>(
      async (key, stream, sizeBytes, sha256) => {
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        const bytes = Buffer.concat(chunks);
        if (!bytes.equals(outputBytes)) throw new Error('unexpected video bytes');
        if (probePath) await writeFile(probePath, bytes, { mode: 0o600 });
        const etag = 'fixture-staging-etag';
        const contentType = 'video/mp4';
        heads.set(key, { size: sizeBytes, etag, sha256, contentType });
        return { key, etag, sha256, sizeBytes, contentType };
      },
    ),
  } satisfies AssetObjectStore;
  const assetService = createAssetService(assets, objects);
  let assetsClosed = false;
  const closeAssets = async () => {
    if (assetsClosed) return;
    await assetService.close();
    assetsClosed = true;
  };
  cleanups.push(closeAssets);
  const inputs = createVideoInputResolver(assets, objects);
  const capabilitiesVersion = 'asset-http-capabilities';
  const route: VideoRouteConfig = alternate?.route ?? {
    driver: 'volcengine-ark-videos',
    vendor: 'volcengine',
    submitPath: '/volc/api/v3/contents/generations/tasks',
    queryPathTemplate: '/volc/api/v3/contents/generations/tasks/{task_id}',
    paramSpec: {
      supportedModes: ['full'],
      parameters: {
        ratios: ['16:9'],
        resolutions: ['480P'],
        durations: [4],
        maxPromptCodepoints: 1000,
        maxImages: Math.min(4, maxInputs),
        maxVideos: 1,
        maxAudios: 1,
        allowedInputMedia: { image: ['image/png'], video: ['video/mp4'], audio: ['audio/wav'] },
        maxInputs,
        maxSubjects: 0,
        maxSubjectImages: 0,
        generateAudio: false,
        watermark: false,
        offPeak: false,
        audioSettings: [],
        requiresResolution: false,
        referenceAudioRequiresVisual: true,
        referenceDurations: [4],
      },
    },
    requestDefaults: {},
    outputSpec: {},
  };
  const modelId = alternate?.modelId ?? 'doubao-seedance-2-0-fast';
  const providerConfigId = randomUUID();
  const videoCapabilities = vi.fn(async () => ({
    capabilitiesVersion,
    available: true,
    modes: videoCapabilityModes(route, true, modelId),
  }));
  const makeSnapshot = () => ({
    modelRef,
    capabilitiesVersion,
    route,
    modelId,
    providerConfigId,
    credentialVersion: 1,
    credential: {},
  });
  const admissionSnapshot = vi.fn(makeSnapshot);
  const videoAdmission = vi.fn(async () => ({
    capabilitiesVersion,
    available: true,
    supportedModes: route.paramSpec.supportedModes,
    snapshot: admissionSnapshot,
  }));
  const snapshotVideo = vi.fn(async () => makeSnapshot());
  let provider = {
    videoCapabilities,
    videoAdmission,
    snapshotVideo,
    openImageSnapshot: vi.fn(() => 'fixture-key'),
    resolveImageTaskCredential: vi.fn(async () => 'fixture-key'),
  } as unknown as ProviderService;
  let modelRef = 'onelink:model:' + randomUUID();
  if (providerModelIds) {
    const config = {
      databaseURL: database.url,
      masterKey: randomBytes(32),
      masterKeyId: 'video-http-fixture',
    };
    await pool.query(providerSchemaSQL);
    const providerStore = await createProviderStore(config);
    provider = createProviderService(
      providerStore,
      config,
      async () => Response.json({ data: providerModelIds.map((id) => ({ id })) }),
      true,
    );
    cleanups.push(provider.close);
    await provider.save(actor, 0, 'synthetic-video-http-key');
    if (discoverProvider) await provider.discover(actor);
    const routes: unknown[] = legacyVideoRouteEntries(providerModelIds);
    if (providerModelIds.includes('wan3.0-video')) {
      const template = mediaTemplateSeeds.find((item) => item.template_key === 'video-wanxiang-3')!;
      routes.push({ ...template.route_template, rawModelId: 'wan3.0-video' });
    }
    await providerStore.importRoutes(routes);
    modelRef = (await provider.catalog(actor, 'video')).items[0]!.modelRef;
  }
  const upstream = vi.fn<typeof fetch>(async (_url, options) => {
    if (options?.method === 'POST') {
      if (route.driver === 'kling-videos')
        return Response.json({ code: 0, data: { task_id: 'fixture-task' } });
      if (route.driver === 'happyhorse-videos')
        return Response.json({ output: { task_id: 'fixture-task' } });
      return Response.json({ id: 'fixture-task' });
    }
    return Response.json({
      id: 'fixture-task',
      status: 'succeeded',
      content: { video_url: generatedVideo },
    });
  });
  const stop = new AbortController();
  const receipts = new VideoSubmissionReceipts(directory);
  cleanups.push(() => receipts.close());
  let expiredResult = false;
  let downloads = 0;
  const download: typeof withPublicHttps = async (url, signal, consume) => {
    expect(url.href).toBe(generatedVideo);
    signal.throwIfAborted();
    downloads++;
    return consume(expiredResult ? new Response(null, { status: 410 }) : new Response(outputBytes));
  };
  const probe = vi.fn<VideoProbe>(async ({ source }, signal) => {
    if (probePath) {
      expect(heads.get(source.stagingKey)).toMatchObject({
        size: source.sizeBytes,
        sha256: source.sha256,
        etag: source.etag,
      });
      try {
        return await probeVideoFile(probePath, signal);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'SOURCE_INVALID') throw error;
        throw new Error('VIDEO_SOURCE_INVALID', { cause: error });
      }
    }
    return {
      container: 'mp4',
      videoCodec: 'h264',
      width: 640,
      height: 360,
      durationSeconds: 4,
      hasAudio: false,
      audioCodec: null,
    };
  });
  const materialize = await createVideoMaterializer(objects, directory, probe, download);
  let materials: ReturnType<typeof createMaterialService> | undefined;
  const wake = vi.fn();
  const materialId = randomUUID();
  const upstreamAssetId = 'asset-20261130000000-W1Fix';
  const upstreamGroupId = 'group-20261130000000-W1Fix';
  const materialLookups: string[] = [];
  let materialStatus = 'Active';
  let assetSupplierId: string | null = '33';
  let onlySuppliers: Record<string, string[]> = { [modelId]: ['33'] };
  let keySupplierFailure: { status: 429 | 503; retryAfter?: string } | undefined;
  let materialCredentialAvailable = true;
  if (withCertifiedMaterial) {
    const groupId = randomUUID();
    const sourceAssetId = randomUUID();
    const sourceKey = `mio/raw/${sourceAssetId}/${randomUUID()}`;
    const sourceContentType = certifiedMaterialType === 'video' ? 'video/mp4' : 'image/png';
    const sourceHead = { size: png.byteLength, etag: '"raw-etag"', contentType: sourceContentType };
    heads.set(sourceKey, sourceHead);
    inputBytes.set(sourceKey, png);
    await pool.query(materialSchemaSQL);
    await pool.query(
      `INSERT INTO mio_assets(
        id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,
        expires_at,staging_deleted_at,asset_kind,storage_class)
       VALUES($1,$2,'fixture',$3,$4,$5,$6,'ready',$7,now(),now(),'original','content')`,
      [
        sourceAssetId,
        actor.userId,
        sourceContentType,
        sourceHead.size,
        `mio/staging/${sourceAssetId}`,
        sourceKey,
        sourceHead.etag,
      ],
    );
    const groupBindingId = randomUUID();
    await pool.query(
      `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,
        group_type,name,auth_status,state)
        VALUES($1,$2,'onelink',$3,'aigc','group','not_applicable','ready')`,
      [groupId, actor.userId, providerConfigId],
    );
    await pool.query(
      `INSERT INTO mio_material_group_bindings(
        id,owner_id,provider_type,group_id,supplier_id,upstream_group_id,state)
       VALUES($1,$2,'onelink',$3,'33',$4,'ready')`,
      [groupBindingId, actor.userId, groupId, upstreamGroupId],
    );
    await pool.query(
      `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,asset_type,
        name,state,upstream_status,registration_credential_version)
        VALUES($1,$2,'onelink',$3,$4,$5,'material','active','Active',1)`,
      [materialId, actor.userId, groupId, sourceAssetId, certifiedMaterialType],
    );
    await pool.query(
      `INSERT INTO mio_material_asset_bindings(
        id,owner_id,provider_type,material_id,group_binding_id,supplier_id,upstream_asset_id,
        upstream_status,state)
       VALUES($1,$2,'onelink',$3,$4,'33',$5,'Active','active')`,
      [randomUUID(), actor.userId, materialId, groupBindingId, upstreamAssetId],
    );
    const materialUpstream = createMaterialUpstream(async (url) => {
      if (new URL(String(url)).pathname === '/v1/key/suppliers') {
        if (keySupplierFailure)
          return new Response('', {
            status: keySupplierFailure.status,
            headers: keySupplierFailure.retryAfter
              ? { 'Retry-After': keySupplierFailure.retryAfter }
              : {},
          });
        return Response.json({
          asset_supplier_id: assetSupplierId,
          only_suppliers: onlySuppliers,
        });
      }
      const action = new URL(String(url)).searchParams.get('Action')!;
      materialLookups.push(action);
      const metadata = { Action: action, Version: '2024-01-01', Service: 'ark' };
      if (action === 'GetAssetGroup')
        return Response.json({ ResponseMetadata: metadata, Result: { Id: upstreamGroupId } });
      expect(action).toBe('GetAsset');
      await beforeGetMaterial?.();
      if (materialStatus === 'offline') throw new TypeError('material fixture offline');
      return Response.json({
        ResponseMetadata: metadata,
        Result: {
          Id: upstreamAssetId,
          GroupId: upstreamGroupId,
          AssetType: certifiedMaterialType === 'video' ? 'Video' : 'Image',
          Status: materialStatus,
          Name: 'material',
        },
      });
    });
    materials = createMaterialService(
      new MaterialStore(
        new Pool({ connectionString: database.url }),
        new MaterialAuthStore(new Pool({ connectionString: database.url })),
        false,
      ),
      {
        snapshotAccount: async () => makeSnapshot() as unknown as VideoAdmissionSnapshot,
        openAccountSnapshot: () => {
          if (!materialCredentialAvailable) throw new Error('fixture credential unavailable');
          return 'fixture-key';
        },
      },
      materialUpstream,
    );
    cleanups.push(materials.close);
  }
  const transports: VideoTransports = {
    protocol: createVideoProtocol,
    transport: upstream,
    ...(materials ? { materials, materialUrl: assetService.materialUrl } : {}),
    references: (row, signal) =>
      inputs.resolve(row.owner_id, row.command.inputSnapshot, signal, row.command.inputObjects),
  };
  const run = createVideoRunner(
    execution,
    () => provider,
    materialize,
    stop.signal,
    transports,
    receipts,
  );
  const worker = withExecutor
    ? await createVideoExecutor(store, () => provider, materialize, transports, directory)
    : undefined;
  wake.mockImplementation(() => worker?.wake());
  if (worker)
    cleanups.push(async () => {
      const workerClose = worker.close();
      resumeClaim.resolve();
      await workerClose;
    });
  const service = createVideoGenerationService(
    store,
    () => provider,
    { wake, signal: worker?.signal ?? stop.signal },
    inputs.inspect,
    materials,
  );
  cleanups.push(service.close);
  const otherActor = { userId: randomUUID(), sessionId: 'video-http-other' };
  const handler = createVideoGenerationHandler(
    service,
    async (headers) => {
      const session = headers.get('cookie');
      if (session === 'session=fixture') return actor;
      if (session === 'session=other') return otherActor;
      return null;
    },
    [origin],
  );
  const server = createServer(handler);
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('video test server address missing');
  const endpoint = `http://127.0.0.1:${address.port}/api/v1/compute/videos`;
  const request = (
    references: VideoAssetReference[],
    id: string = randomUUID(),
  ): Omit<VideoCreateRequest, 'sceneKey'> => ({
    requestId: id,
    modelRef,
    expectedCapabilitiesVersion: capabilitiesVersion,
    parameters: { mode: 'full', prompt: 'ordered references', references },
  });
  const createPath = workbenchPath ? new URL('/api/v1/generations/videos', endpoint) : endpoint;
  const postRequest = (
    body:
      | (Omit<VideoCreateRequest, 'parameters'> & { parameters: PublicVideoParameters })
      | { requestId: string; sceneKey: string; parameters: { sourceAssetId: string } },
    session = 'fixture',
    signal?: AbortSignal,
  ) =>
    fetch(createPath, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json', cookie: `session=${session}` },
      body: JSON.stringify(body),
      signal: signal ?? null,
    });
  return {
    pool,
    store,
    service,
    inputs,
    assets,
    provider,
    modelRef,
    materialId,
    materials,
    upstreamAssetId,
    materialLookups,
    setMaterialStatus: (status: string) => {
      materialStatus = status;
    },
    setAssetSupplierId: (supplierId: string | null) => {
      assetSupplierId = supplierId;
    },
    setKeySuppliers: (
      supplierId: string | null,
      suppliers: Readonly<Record<string, readonly string[]>>,
    ) => {
      assetSupplierId = supplierId;
      onlySuppliers = Object.fromEntries(
        Object.entries(suppliers).map(([model, values]) => [model, [...values]]),
      );
      keySupplierFailure = undefined;
    },
    setKeySupplierFailure: (status: 429 | 503, retryAfter?: string) => {
      keySupplierFailure = retryAfter === undefined ? { status } : { status, retryAfter };
    },
    disableMaterialCredential: (disabled: boolean) => {
      materialCredentialAvailable = !disabled;
    },
    execution,
    receipts,
    server,
    directory,
    applicationName: database.applicationName,
    databaseUrl: database.url,
    transports,
    request,
    postRequest,
    videoAdmission,
    admissionSnapshot,
    snapshotVideo,
    heads,
    inputBytes,
    objects,
    probe,
    upstream,
    expireResult: () => {
      expiredResult = true;
    },
    downloadCount: () => downloads,
    wake,
    closeAdmissions: service.close,
    stopRunner: (reason?: unknown) => stop.abort(reason),
    async loseExecutorLease() {
      if (!worker) throw new Error('real video executor required');
      const { rows } = await pool.query(
        `SELECT pg_terminate_backend(a.pid) AS terminated
         FROM pg_locks l JOIN pg_stat_activity a USING(pid)
         WHERE a.application_name=$1 AND l.locktype='advisory' AND l.objsubid=2 AND l.granted`,
        [database.applicationName],
      );
      expect(rows).toEqual([{ terminated: true }]);
      await vi.waitFor(() => expect(worker.signal.aborted).toBe(true));
    },
    async addAsset(
      assetOwner = actor.userId,
      state = 'ready',
      contentType = 'image/png',
      derived = false,
      bytes: Uint8Array = png,
    ) {
      const assetId = randomUUID();
      const key = `mio/raw/${assetId}/${randomUUID()}`;
      const head = { size: bytes.byteLength, etag: '"raw-etag"' };
      heads.set(key, head);
      inputBytes.set(key, bytes);
      await pool.query(
        `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,
         raw_key,state,source_etag,expires_at,staging_deleted_at,asset_kind)
         VALUES($1,$2,'fixture',$3,$4,$5,$6,$7,$8,now(),now(),$9)`,
        [
          assetId,
          assetOwner,
          contentType,
          head.size,
          derived ? null : `mio/staging/${assetId}`,
          key,
          state,
          derived ? head.etag : 'staging-etag',
          derived ? 'derived' : 'original',
        ],
      );
      return { assetId, key, head };
    },
    post(references: VideoAssetReference[], id?: string, signal?: AbortSignal) {
      return postRequest(request(references, id), 'fixture', signal);
    },
    capabilities(ref = modelRef) {
      const url = new URL(
        `/api/v1/compute/video-capabilities/${encodeURIComponent(ref)}`,
        endpoint,
      );
      return fetch(url, { headers: { cookie: 'session=fixture' } });
    },
    get(id: string) {
      return fetch(`${endpoint}/${id}`, { headers: { cookie: 'session=fixture' } });
    },
    recover(id: string, body = {}, session = 'fixture') {
      return fetch(`${endpoint}/${id}/recover`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', cookie: `session=${session}` },
        body: JSON.stringify(body),
      });
    },
    list(session = 'fixture') {
      return fetch(endpoint, { headers: { cookie: `session=${session}` } });
    },
    async runNext() {
      const row = await execution.claim();
      if (!row) throw new Error('video fixture has no ready execution');
      await run(row);
      return row;
    },
    closeAssets,
  };
}

it.each(['mp4', 'attached-cover', 'truncated-mp4', 'corrupt-mp4', 'mov', '3gp'] as const)(
  'publishes only verified MP4 from actual staged %s bytes',
  async (kind) => {
    const directory = await mkdtemp(join(tmpdir(), 'mio-video-http-fixture-'));
    let bytes: Buffer<ArrayBuffer>;
    try {
      bytes = await readFile(writeVideoProbeFixture(directory, kind));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    const f = await assetHttpFixture({ realOutput: bytes });
    try {
      const reference = await f.addAsset();
      const accepted = await f.post([{ assetId: reference.assetId }]);
      expect(accepted.status).toBe(202);
      const { id } = await accepted.json();
      await f.runNext();

      await f.pool.query('UPDATE mio_video_executions SET next_query_at=now() WHERE job_id=$1', [
        id,
      ]);
      await f.runNext();
      expect(f.downloadCount()).toBe(1);
      expect(f.objects.putVideo).toHaveBeenCalledTimes(1);
      expect(f.probe).toHaveBeenCalledOnce();
      expect(f.upstream.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET']);

      const response = await f.get(id);
      expect(response.status).toBe(200);
      const view: VideoJobView = await response.json();
      const { rows } = await f.pool.query(
        `SELECT id,owner_id,filename,content_type,raw_key,source_etag,state
         FROM mio_assets WHERE asset_kind='derived'`,
      );
      const raw = [...f.heads.keys()].filter(
        (key) => key !== reference.key && key.startsWith('mio/raw/'),
      );
      if (kind === 'mp4') {
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        expect(view).toMatchObject({
          state: 'completed',
          outputs: [
            {
              index: 0,
              status: 'registered',
              width: 320,
              height: 240,
              assetId: expect.any(String),
              sizeBytes: bytes.length,
              sha256,
            },
          ],
        });
        const assetId = view.outputs[0]!.assetId;
        const command = f.probe.mock.calls[0]![0];
        const rawKey = `mio/raw/${assetId}/${command.attemptId}`;
        expect(raw).toEqual([rawKey]);
        expect(f.heads.get(rawKey)).toMatchObject({ contentType: 'video/mp4', sha256 });
        expect(rows).toEqual([
          {
            id: assetId,
            owner_id: actor.userId,
            filename: 'video-0.mp4',
            content_type: 'video/mp4',
            raw_key: rawKey,
            source_etag: 'fixture-raw-etag',
            state: 'ready',
          },
        ]);
        expect(f.objects.copy).toHaveBeenCalledExactlyOnceWith(
          command.source.stagingKey,
          rawKey,
          command.source.etag,
          'private',
          { contentType: 'video/mp4', sha256, signal: expect.any(AbortSignal) },
        );
      } else {
        expect(view).toMatchObject({
          state: 'materialization_failed',
          outputs: [
            { index: 0, status: 'failed', assetId: null, errorCode: 'VIDEO_SOURCE_INVALID' },
          ],
        });
        expect(rows).toEqual([]);
        expect(raw).toEqual([]);
        expect(f.objects.copy).not.toHaveBeenCalled();
        await f.pool.query('UPDATE mio_video_executions SET next_query_at=now() WHERE job_id=$1', [
          id,
        ]);
        expect(await f.execution.claim()).toBeUndefined();
      }
    } finally {
      await f.close();
    }
  },
);

it('reports global and Seedance prompt limits over authenticated HTTP before any asset work', async () => {
  const f = await assetHttpFixture({ providerModelIds: ['doubao-seedance-2-0'] });
  try {
    const view: VideoCapabilitiesView = await (await f.capabilities()).json();
    for (const [prompt, message] of [
      ['  ', '请填写视频提示词或连接包含文本的上游节点'],
      [
        '海'.repeat(5462),
        '视频提示词共 5462 字，超出单次最高 5000 字上限（当前所选模型上限可能更低，请精简后重试）',
      ],
      [
        '海'.repeat(6668),
        '视频提示词共 6668 字，超出单次最高 5000 字上限（当前所选模型上限可能更低，请精简后重试）',
      ],
      ['🌊'.repeat(3500), '视频提示词共 3500 字，超出当前模型 3000 字上限，请精简后重试'],
    ] as const) {
      const response = await f.postRequest({
        ...f.request([]),
        parameters: { mode: 'text_to_video', prompt },
        expectedCapabilitiesVersion: view.capabilitiesVersion,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          code: 'VIDEO_INPUT_INVALID',
          message,
          requestId: response.headers.get('x-request-id'),
        },
      });
    }
    expect(f.objects.head).not.toHaveBeenCalled();
    expect(f.upstream).not.toHaveBeenCalled();
    expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rows).toEqual([]);
  } finally {
    await f.close();
  }
});

it('returns only the existing code for malformed and reserved video fields', async () => {
  const f = await assetHttpFixture({ workbenchPath: true });
  try {
    for (const patch of [
      { unknown: true },
      { prompt: 123 },
      { prompt: 'x\0y' },
      { prompt: '\ud800' },
      { references: [{ assetId: 'invalid' }] },
      { references: [{ assetId: randomUUID(), role: 'unknown' }] },
      { audioType: 'voice' },
      { multiShot: false },
      { ratio: 1 },
      { resolution: 'x\0y' },
      { durationSeconds: '0' },
      { shots: [{ prompt: 'shot', durationSeconds: 0 }] },
      { shots: [] },
      { multiframeSegments: [] },
      { shots: [{ prompt: '', durationSeconds: 1 }] },
      {
        multiframeSegments: [
          { prompt: '海'.repeat(5001), keyImage: { assetId: randomUUID() }, durationSeconds: 1 },
        ],
      },
      { shots: [{ prompt: 'shot', durationSeconds: 1 }] },
      {
        multiframeSegments: [
          { prompt: 'frame', keyImage: { assetId: randomUUID() }, durationSeconds: 1 },
        ],
      },
    ]) {
      const request = f.request([]);
      Object.assign(request.parameters, patch);
      const response = await f.postRequest(request);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          code: 'VIDEO_INPUT_INVALID',
          message: 'VIDEO_INPUT_INVALID',
          requestId: expect.any(String),
        },
      });
    }
    expect(f.objects.head).not.toHaveBeenCalled();
    expect(f.upstream).not.toHaveBeenCalled();
    expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rows).toEqual([]);
  } finally {
    await f.close();
  }
});

it('rejects excess certified total slots in both admission paths before any upstream lookup', async () => {
  const f = await assetHttpFixture({
    withCertifiedMaterial: true,
    certifiedMaterialType: 'video',
    maxInputs: 1,
  });
  try {
    const raw = f.request([]);
    const material = { materialId: f.materialId };
    const request = { ...raw, parameters: { ...raw.parameters, references: [material, material] } };
    f.setMaterialStatus('offline');
    const direct = await f.postRequest(request);
    expect(direct.status).toBe(400);
    const message = '参考素材总数（2 个）超出当前模型上限（最多 1 个）';
    expect(await direct.json()).toMatchObject({ error: { code: 'VIDEO_INPUT_INVALID', message } });
    await expect(
      f.service.preflightForBusiness(actor, [
        {
          ...request,
          providerPrompt: raw.parameters.prompt,
          history: {
            context: { contextType: 'canvas', contextId: randomUUID(), projectId: randomUUID() },
            sourceLabel: 'fixture',
            sourceSnapshot: {},
          },
        },
      ]),
    ).rejects.toMatchObject({ status: 400, code: 'VIDEO_INPUT_INVALID', publicMessage: message });
    expect(f.materialLookups).toEqual([]);
    expect(f.upstream).not.toHaveBeenCalled();
    expect((await f.pool.query('SELECT material_id FROM mio_material_references')).rows).toEqual(
      [],
    );
  } finally {
    await f.close();
  }
});

it('attaches a video certification through the generations HTTP path, counts it as video and freezes the in-flight hold', async () => {
  const f = await assetHttpFixture({
    withCertifiedMaterial: true,
    certifiedMaterialType: 'video',
    workbenchPath: true,
  });
  try {
    const ordinary = f.request([]);
    const material = { materialId: f.materialId };
    const duplicateVideo = await f.postRequest({
      ...ordinary,
      parameters: { ...ordinary.parameters, references: [material, material] },
    });
    expect(duplicateVideo.status).toBe(400);
    expect(await duplicateVideo.json()).toMatchObject({ error: { code: 'VIDEO_INPUT_INVALID' } });
    expect((await f.pool.query('SELECT 1 FROM mio_material_references')).rowCount).toBe(0);
    const request = { ...ordinary, parameters: { ...ordinary.parameters, references: [material] } };
    const accepted = await f.postRequest(request);
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const job: VideoJobView = await accepted.json();
    expect(job.effectiveParameters.references).toEqual([material]);
    expect(JSON.stringify(job)).not.toContain(f.upstreamAssetId);
    expect(
      (
        await f.pool.query(
          'SELECT material_id,input_index,asset_type,state,video_job_id FROM mio_material_references',
        )
      ).rows,
    ).toEqual([
      {
        material_id: f.materialId,
        input_index: 0,
        asset_type: 'video',
        state: 'attached',
        video_job_id: job.id,
      },
    ]);
    await expect(
      f.materials!.remove(actor, 'material', f.materialId, randomUUID(), 1, 'local'),
    ).rejects.toMatchObject({
      status: 409,
      code: 'RESOURCE_IN_USE',
    });
    expect((await f.postRequest(request)).status).toBe(200);
    const row = await f.runNext();
    expect(row.command.certifiedImages).toEqual([
      {
        index: 0,
        materialId: f.materialId,
        upstreamAssetId: f.upstreamAssetId,
        mediaType: 'video',
      },
    ]);
    expect(JSON.parse(String(f.upstream.mock.calls[0]![1]?.body)).content).toEqual([
      { type: 'text', text: ordinary.parameters.prompt },
      {
        type: 'video_url',
        video_url: { url: 'asset://' + f.upstreamAssetId },
        role: 'reference_video',
      },
    ]);
    expect(f.objects.readPrefix).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it('rechecks a pinned material supplier after release and rejects a cross-line recovery', async () => {
  const f = await assetHttpFixture({ withCertifiedMaterial: true });
  try {
    const raw = f.request([]);
    const request = {
      ...raw,
      parameters: { ...raw.parameters, references: [{ materialId: f.materialId }] },
    };
    const accepted = await f.postRequest(request);
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const job: VideoJobView = await accepted.json();

    f.setMaterialStatus('Processing');
    await f.pool.query(
      `UPDATE mio_material_asset_bindings
          SET state='processing',upstream_status='Processing',next_query_at=now()
        WHERE material_id=$1`,
      [f.materialId],
    );
    await f.runNext();
    expect(
      (
        await f.pool.query<{ supplierId: string; deadlineAt: string }>(
          `SELECT material_prep->>'supplierId' AS "supplierId",
                  material_prep->>'deadlineAt' AS "deadlineAt"
             FROM mio_video_executions WHERE job_id=$1`,
          [job.id],
        )
      ).rows,
    ).toEqual([{ supplierId: '33', deadlineAt: expect.any(String) }]);

    f.setMaterialStatus('Active');
    f.setAssetSupplierId('44');
    await f.pool.query(`UPDATE mio_video_executions SET next_query_at=now() WHERE job_id=$1`, [
      job.id,
    ]);
    await f.pool.query(
      `UPDATE mio_material_asset_bindings SET next_query_at=now() WHERE material_id=$1`,
      [f.materialId],
    );
    await f.runNext();

    expect(
      (
        await f.pool.query(
          `SELECT j.state,j.error_code,e.checkpoint
             FROM mio_video_jobs j
             JOIN mio_video_executions e ON e.job_id=j.id
            WHERE j.id=$1`,
          [job.id],
        )
      ).rows,
    ).toEqual([{ state: 'failed', error_code: 'MATERIAL_SUPPLIER_CHANGED', checkpoint: null }]);
    expect(
      (
        await f.pool.query('SELECT state FROM mio_material_references WHERE video_job_id=$1', [
          job.id,
        ])
      ).rows,
    ).toEqual([{ state: 'released' }]);
  } finally {
    await f.close();
  }
});

it.each([
  ['missing asset supplier', null, {}, 'MATERIAL_SUPPLIER_NOT_PINNED'],
  [
    'self-operated supplier',
    null,
    { 'doubao-seedance-2-0-fast': ['-1'] },
    'MATERIAL_SELF_OPERATED_UNSUPPORTED',
  ],
  [
    'asset supplier unsupported',
    null,
    { 'doubao-seedance-2-0-fast': ['33'] },
    'MATERIAL_SUPPLIER_ASSET_UNSUPPORTED',
  ],
  ['model supplier missing', '33', {}, 'MATERIAL_MODEL_SUPPLIER_NOT_CONFIGURED'],
  [
    'model supplier mismatch',
    '33',
    { 'doubao-seedance-2-0-fast': ['44', '55'] },
    'MATERIAL_MODEL_SUPPLIER_MISMATCH',
  ],
] as const)(
  'persists the three null-supplier and model-line guards for %s',
  async (_name, supplierId, suppliers, code) => {
    const f = await assetHttpFixture({ withCertifiedMaterial: true });
    try {
      f.setKeySuppliers(supplierId, suppliers);
      const raw = f.request([]);
      const request = {
        ...raw,
        parameters: { ...raw.parameters, references: [{ materialId: f.materialId }] },
      };
      const accepted = await f.postRequest(request);
      expect(accepted.status, await accepted.clone().text()).toBe(202);
      const job: VideoJobView = await accepted.json();
      await f.runNext();
      expect(
        (
          await f.pool.query(
            `SELECT j.state,j.error_code,e.checkpoint
             FROM mio_video_jobs j
             JOIN mio_video_executions e ON e.job_id=j.id
            WHERE j.id=$1`,
            [job.id],
          )
        ).rows,
      ).toEqual([{ state: 'failed', error_code: code, checkpoint: null }]);
      expect(
        (
          await f.pool.query('SELECT state FROM mio_material_references WHERE video_job_id=$1', [
            job.id,
          ])
        ).rows,
      ).toEqual([{ state: 'released' }]);
    } finally {
      await f.close();
    }
  },
);

it('persists a null-supplier 429 backoff, heals it on recovery, and times out without a checkpoint', async () => {
  const f = await assetHttpFixture({ withCertifiedMaterial: true });
  try {
    const raw = f.request([]);
    const request = {
      ...raw,
      parameters: { ...raw.parameters, references: [{ materialId: f.materialId }] },
    };
    const accepted = await f.postRequest(request);
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const job: VideoJobView = await accepted.json();

    f.setKeySupplierFailure(429, '1');
    await f.runNext();
    expect(
      (
        await f.pool.query(
          `SELECT material_prep->>'supplierId' AS "supplierId",
                  material_prep->>'deadlineAt' AS "deadlineAt",
                  phase FROM mio_video_executions WHERE job_id=$1`,
          [job.id],
        )
      ).rows,
    ).toEqual([{ supplierId: null, deadlineAt: expect.any(String), phase: 'ready' }]);

    await f.pool.query(
      `UPDATE mio_video_executions
          SET material_prep=jsonb_set(material_prep,'{deadlineAt}',to_jsonb((clock_timestamp()-interval '1 second')::text)),
              next_query_at=now()
        WHERE job_id=$1`,
      [job.id],
    );
    await f.pool.query(
      `UPDATE mio_material_asset_bindings
          SET state='processing',upstream_status='Processing',next_query_at=clock_timestamp()+interval '1 hour'
        WHERE material_id=$1`,
      [f.materialId],
    );
    f.setKeySuppliers('33', { 'doubao-seedance-2-0-fast': ['33'] });
    await f.runNext();

    expect(
      (
        await f.pool.query(
          `SELECT j.state,j.error_code,e.checkpoint
             FROM mio_video_jobs j
             JOIN mio_video_executions e ON e.job_id=j.id
            WHERE j.id=$1`,
          [job.id],
        )
      ).rows,
    ).toEqual([{ state: 'failed', error_code: 'MATERIAL_PREP_TIMEOUT', checkpoint: null }]);
    expect(
      (
        await f.pool.query('SELECT state FROM mio_material_references WHERE video_job_id=$1', [
          job.id,
        ])
      ).rows,
    ).toEqual([{ state: 'released' }]);
  } finally {
    await f.close();
  }
});

it('verifies public certified material live, attaches it atomically and preserves reference audio in output history', async () => {
  const f = await assetHttpFixture({ withCertifiedMaterial: true });
  try {
    const audio = await f.addAsset(actor.userId, 'ready', 'audio/wav', false, wave);
    const referenceAudio = {
      assetId: audio.assetId,
      mediaType: 'audio',
      role: 'reference_audio',
    } as const;
    const ordinary = f.request([]);
    const parameters = {
      ...ordinary.parameters,
      references: [referenceAudio, { materialId: f.materialId }],
    };
    const request = { ...ordinary, parameters };
    const capability = await f.capabilities();
    expect(capability.status).toBe(200);
    expect(await capability.json()).toMatchObject({
      modes: [{ mode: 'full', parameters: { certifiedImages: true } }],
    });
    for (const [session, patch, status, code] of [
      ['other', parameters, 404, 'MATERIAL_NOT_FOUND'],
      ['fixture', { ...parameters, mode: 'text_to_video' }, 400, 'VIDEO_MATERIAL_MODE_UNSUPPORTED'],
      [
        'fixture',
        { ...parameters, references: [{ materialId: f.materialId, assetId: audio.assetId }] },
        400,
        'VIDEO_INPUT_INVALID',
      ],
    ] as const) {
      const denied = await f.postRequest(
        { ...request, parameters: { ...patch, references: [...patch.references] } },
        session,
      );
      expect(denied.status).toBe(status);
      expect(await denied.json()).toMatchObject({ error: { code } });
    }
    f.setMaterialStatus('Rejected');
    f.disableMaterialCredential(true);
    expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rowCount).toBe(0);
    expect((await f.pool.query('SELECT 1 FROM mio_material_references')).rowCount).toBe(0);
    const accepted = await f.postRequest(request);
    expect(accepted.status, await accepted.clone().text()).toBe(202);
    const view: VideoJobView = await accepted.json();
    expect(view.effectiveParameters).toEqual(parameters);
    expect(view.inputSnapshot).toEqual([referenceAudio]);
    expect(JSON.stringify(view)).not.toContain(f.upstreamAssetId);
    expect(
      (
        await f.pool.query(
          'SELECT input_index,material_id,state,video_job_id FROM mio_material_references',
        )
      ).rows,
    ).toEqual([
      { input_index: 1, material_id: f.materialId, state: 'attached', video_job_id: view.id },
    ]);
    expect((await f.postRequest(request)).status).toBe(200);
    expect(
      (
        await f.postRequest({
          ...request,
          parameters: { ...parameters, references: [...parameters.references].reverse() },
        })
      ).status,
    ).toBe(409);
    expect(f.materialLookups).toEqual([]);

    f.setMaterialStatus('Active');
    const row = await f.runNext();
    expect(f.materialLookups).toEqual(['GetAsset']);
    expect(row.command.providerPrompt).toBeUndefined();
    const payload = JSON.parse(String(f.upstream.mock.calls[0]![1]?.body));
    expect(payload.content).toMatchObject([
      { type: 'text', text: parameters.prompt },
      { type: 'audio_url', role: 'reference_audio' },
      {
        type: 'image_url',
        role: 'reference_image',
        image_url: { url: 'asset://' + f.upstreamAssetId },
      },
    ]);
    await f.pool.query('UPDATE mio_video_executions SET next_query_at=now() WHERE job_id=$1', [
      view.id,
    ]);
    await f.runNext();
    const ready = await f.get(view.id).then((response) => response.json());
    expect(ready).toMatchObject({
      state: 'completed',
      effectiveParameters: parameters,
      inputSnapshot: [referenceAudio],
    });
    const histories = (
      await f.pool.query(
        'SELECT id,context_type,source_snapshot FROM mio_asset_history WHERE business_task_id=$1',
        [view.id],
      )
    ).rows;
    expect(histories).toEqual([
      {
        id: expect.any(String),
        context_type: 'workbench',
        source_snapshot: { modelRef: f.modelRef, parameters },
      },
    ]);
    expect(
      (
        await f.pool.query(
          "SELECT asset_id FROM mio_asset_holders WHERE holder_type='history_input' AND holder_id=$1",
          [histories[0].id],
        )
      ).rows,
    ).toEqual([{ asset_id: audio.assetId }]);
    expect(JSON.stringify(histories)).not.toContain(f.upstreamAssetId);

    // The earlier canvas queue calls the native service without HTTP's source marker.
    const ordinaryAsset = await f.addAsset();
    const internal = await f.service.create(
      actor,
      f.request([{ assetId: ordinaryAsset.assetId }]),
      new AbortController().signal,
    );
    await f.runNext();
    await f.pool.query('UPDATE mio_video_executions SET next_query_at=now() WHERE job_id=$1', [
      internal.job.id,
    ]);
    await f.runNext();
    const history = new HistoryStore(f.pool);
    const query = { mediaType: 'video', source: 'workbench', limit: 20, cursor: null } as const;
    expect((await history.list(actor.userId, query)).map((row) => row.business_task_id)).toEqual([
      view.id,
    ]);
    expect(
      await history.clear(actor.userId, {
        source: 'workbench',
        mediaType: 'video',
        requestId: randomUUID(),
      }),
    ).toEqual({ clearedCount: 1 });
    expect(
      (await history.list(actor.userId, { ...query, source: null })).map(
        (row) => row.business_task_id,
      ),
    ).toEqual([internal.job.id]);
  } finally {
    await f.close();
  }
});

it('replays a concurrent certified video admission without upstream material verification', async () => {
  const f = await assetHttpFixture({ withCertifiedMaterial: true });
  const ordinary = f.request([]);
  const request = {
    ...ordinary,
    parameters: { ...ordinary.parameters, references: [{ materialId: f.materialId }] },
  };
  const first = f.postRequest(request);
  try {
    const second = f.postRequest(request);
    const responses = await Promise.all([first, second]);
    const accepted = responses.find((response) => response.status === 202);
    const replayed = responses.find((response) => response.status === 200);
    expect(accepted).toBeDefined();
    expect(replayed).toBeDefined();
    const job: VideoJobView = await accepted!.json();
    expect(await replayed!.json()).toEqual(job);
    expect(f.materialLookups).toEqual([]);
    expect(f.wake).toHaveBeenCalledOnce();
    expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rows).toEqual([{ id: job.id }]);
    expect(
      (await f.pool.query('SELECT material_id,video_job_id,state FROM mio_material_references'))
        .rows,
    ).toEqual([{ material_id: f.materialId, video_job_id: job.id, state: 'attached' }]);
  } finally {
    await Promise.allSettled([first]);
    await f.close();
  }
});

it('recovers the private video from its downloaded checkpoint after the supplier URL expires', async () => {
  const f = await assetHttpFixture();
  try {
    const asset = await f.addAsset();
    const accepted = await f.post([{ assetId: asset.assetId }]);
    expect(accepted.status).toBe(202);
    const { id } = await accepted.json();
    await f.runNext();
    const due = () =>
      f.pool.query('UPDATE mio_video_executions SET next_query_at=now() WHERE job_id=$1', [id]);
    await due();
    f.objects.putVideo.mockRejectedValueOnce(new Error('fixture upload outage'));
    await f.runNext();
    expect(f.downloadCount()).toBe(1);
    await f.pool.query(
      `UPDATE mio_video_executions SET checkpoint=checkpoint||'{"materializationAttempts":3}'::jsonb
      WHERE job_id=$1`,
      [id],
    );
    await due();
    await f.runNext();
    const failed = await f.get(id);
    expect(await failed.json()).toMatchObject({
      state: 'materialization_failed',
      recovery: { available: true },
      outputs: [{ index: 0, status: 'failed', assetId: null }],
    });
    f.expireResult();
    expect((await f.recover(id, { invalid: true })).status).toBe(400);
    expect((await f.recover(id, {}, 'other')).status).toBe(404);
    const recovery = await f.recover(id);
    expect(recovery.status).toBe(202);
    expect(await recovery.json()).toMatchObject({ id, state: 'materializing' });
    await f.runNext();
    const detail = await f.get(id);
    expect(detail.status).toBe(200);
    const completed = await detail.json();
    expect(completed).toMatchObject({
      state: 'completed',
      recovery: { available: false },
      outputs: [{ index: 0, status: 'registered', width: 640, height: 360 }],
    });
    expect(JSON.stringify(completed)).not.toContain('https://video.fixture/');
    expect(f.downloadCount()).toBe(1);
    expect(f.upstream.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET']);
  } finally {
    await f.close();
  }
});

function waitForLock(
  f: Awaited<ReturnType<typeof assetHttpFixture>>,
  key: number,
  query: string,
  count: number,
) {
  return vi.waitFor(
    async () => {
      const { rows } = await f.pool.query<{ pid: number; query: string }>(
        `SELECT a.pid,a.query FROM pg_locks l JOIN pg_stat_activity a USING(pid)
         WHERE a.application_name=$1 AND l.locktype='advisory'
           AND l.classid=0 AND l.objid=$2::oid AND NOT l.granted`,
        [f.applicationName, key],
      );
      expect(rows).toHaveLength(count);
      for (const row of rows) expect(row.query).toContain(query);
      return rows.map((row) => row.pid);
    },
    { timeout: 4000 },
  );
}

describe('video admission cancellation', () => {
  const expectUnadmitted = async (f: Awaited<ReturnType<typeof assetHttpFixture>>) => {
    const { rows } = await f.pool.query(`SELECT
      (SELECT count(*) FROM mio_video_jobs) AS jobs,
      (SELECT count(*) FROM mio_video_executions) AS executions`);
    expect(rows[0]).toEqual({ jobs: '0', executions: '0' });
    expect(f.wake).not.toHaveBeenCalled();
    expect(f.upstream).not.toHaveBeenCalled();
  };

  it.each(['provider state', 'material inspection'] as const)(
    'stops admission when a tool turn is cancelled during %s',
    async (stage) => {
      const f = await assetHttpFixture();
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const pause = async () => {
        entered.resolve();
        await resume.promise;
      };
      const controller = new AbortController();
      try {
        const asset = await f.addAsset();
        if (stage === 'provider state') {
          const query = f.videoAdmission.getMockImplementation()!;
          f.videoAdmission.mockImplementationOnce(async () => {
            await pause();
            return query();
          });
        } else {
          f.objects.head.mockImplementationOnce(async () => {
            await pause();
            return asset.head;
          });
        }
        const pending = f.service.create(
          actor,
          f.request([{ assetId: asset.assetId }]),
          controller.signal,
        );
        await Promise.race([
          entered.promise,
          pending.then(() => {
            throw new Error('video admitted before the cancellation barrier');
          }),
        ]);
        controller.abort();
        if (stage === 'material inspection')
          expect(f.objects.head.mock.calls[0]?.[1]?.aborted).toBe(true);
        else resume.resolve();
        await expect(pending).rejects.toBe(controller.signal.reason);
        await expectUnadmitted(f);
        if (stage === 'provider state') expect(f.admissionSnapshot).not.toHaveBeenCalled();
        expect(f.snapshotVideo).not.toHaveBeenCalled();
        if (stage !== 'material inspection') expect(f.objects.head).not.toHaveBeenCalled();
        if (stage === 'material inspection') expect(f.objects.materialUrl).not.toHaveBeenCalled();
      } finally {
        resume.resolve();
        await f.close();
      }
    },
  );

  it.each(['quota lock', 'both inserts'] as const)(
    'rolls back a video tool submission cancelled at %s before COMMIT',
    async (stage) => {
      const f = await assetHttpFixture();
      const gate = await f.pool.connect();
      const lock = stage === 'quota lock' ? VIDEO_QUOTA_LOCK : randomInt(1, 2147483647);
      let pending: ReturnType<typeof f.service.create> | undefined;
      try {
        await gate.query('SELECT pg_advisory_lock($1)', [lock]);
        if (stage === 'quota lock') {
          // A sequence increment survives rollback, so this detects even a transient insert.
          await f.pool.query(`CREATE SEQUENCE video_job_insert_attempts;
            CREATE FUNCTION observe_video_job_insert() RETURNS trigger LANGUAGE plpgsql AS $$
              BEGIN PERFORM nextval('video_job_insert_attempts'); RETURN NEW; END $$;
            CREATE TRIGGER observe_video_job_insert AFTER INSERT ON mio_video_jobs
              FOR EACH ROW EXECUTE FUNCTION observe_video_job_insert()`);
        } else {
          await f.pool
            .query(`CREATE FUNCTION pause_video_execution_insert() RETURNS trigger LANGUAGE plpgsql AS $$
              BEGIN PERFORM pg_advisory_xact_lock(${lock}); RETURN NEW; END $$;
            CREATE TRIGGER pause_video_execution_insert AFTER INSERT ON mio_video_executions
              FOR EACH ROW EXECUTE FUNCTION pause_video_execution_insert()`);
        }
        const asset = await f.addAsset();
        const controller = new AbortController();
        pending = f.service.create(
          actor,
          f.request([{ assetId: asset.assetId }]),
          controller.signal,
        );
        void pending.catch(() => {});
        await waitForLock(
          f,
          lock,
          stage === 'quota lock' ? 'pg_advisory_xact_lock' : 'INSERT INTO mio_video_executions',
          1,
        );
        controller.abort();
        await gate.query('SELECT pg_advisory_unlock($1)', [lock]);
        await expect(pending).rejects.toBe(controller.signal.reason);
        await expectUnadmitted(f);
        if (stage === 'quota lock') {
          const { rows } = await f.pool.query('SELECT is_called FROM video_job_insert_attempts');
          expect(rows[0]?.is_called).toBe(false);
        }
      } finally {
        await gate.query('SELECT pg_advisory_unlock($1)', [lock]);
        gate.release();
        await Promise.allSettled([pending]);
        await f.close();
      }
    },
  );

  it('wakes a committed job after tool cancellation and completes only its original upstream task', async () => {
    const f = await assetHttpFixture();
    const committed = Promise.withResolvers<string>();
    const resume = Promise.withResolvers<void>();
    const create = f.store.create.bind(f.store);
    const admission = vi.spyOn(f.store, 'create').mockImplementationOnce(async (...args) => {
      const stored = await create(...args);
      committed.resolve(stored.jobId);
      await resume.promise;
      return stored;
    });
    const controller = new AbortController();
    try {
      const asset = await f.addAsset();
      const request = f.request([{ assetId: asset.assetId }]);
      const pending = f.service.create(actor, request, controller.signal);
      const id = await Promise.race([
        committed.promise,
        pending.then(() => {
          throw new Error('video admission settled before the post-COMMIT barrier');
        }),
      ]);
      expect(await f.store.get(actor.userId, id)).toMatchObject({
        state: 'accepted',
        stage: 'ready',
      });
      expect(f.wake).not.toHaveBeenCalled();
      controller.abort();
      resume.resolve();
      await expect(pending).resolves.toMatchObject({ created: true, job: { id } });
      expect(f.wake).toHaveBeenCalledTimes(1);
      await f.runNext();
      await f.pool.query('UPDATE mio_video_executions SET next_query_at=now() WHERE job_id=$1', [
        id,
      ]);
      await f.runNext();
      const replay = await f.service.create(actor, request);
      expect(replay).toMatchObject({
        created: false,
        job: { id, state: 'completed', outputs: [{ status: 'registered' }] },
      });
      expect(f.wake).toHaveBeenCalledTimes(1);
      expect(f.objects.putVideo).toHaveBeenCalledTimes(1);
      expect(f.objects.copy).toHaveBeenCalledTimes(1);
      expect(
        f.upstream.mock.calls.map(([url, options]) => [
          new URL(String(url)).pathname,
          options?.method,
        ]),
      ).toEqual([
        ['/volc/api/v3/contents/generations/tasks', 'POST'],
        ['/volc/api/v3/contents/generations/tasks/fixture-task', 'GET'],
      ]);
      expect(await f.execution.claim()).toBeUndefined();
    } finally {
      resume.resolve();
      admission.mockRestore();
      await f.close();
    }
  });

  it('keeps ordinary HTTP admission running after the authenticated client disconnects', async () => {
    const f = await assetHttpFixture();
    const entered = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const controller = new AbortController();
    try {
      f.server.prependOnceListener('request', (_request, response) => {
        response.once('close', () => disconnected.resolve());
      });
      const readAdmission = f.videoAdmission.getMockImplementation()!;
      f.videoAdmission.mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        return readAdmission();
      });
      const asset = await f.addAsset();
      const id = randomUUID();
      const pending = f.post([{ assetId: asset.assetId }], id, controller.signal);
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('HTTP replied before the disconnect barrier');
        }),
      ]);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      await disconnected.promise;
      resume.resolve();
      await vi.waitFor(() => expect(f.wake).toHaveBeenCalledTimes(1));
      const durable = await f.store.byRequest(actor.userId, id);
      expect(durable?.jobId).toBeDefined();
      expect(await f.store.get(actor.userId, durable!.jobId)).toMatchObject({ state: 'accepted' });
      await f.runNext();
      expect(f.upstream).toHaveBeenCalledTimes(1);
      expect(await f.store.get(actor.userId, durable!.jobId)).toMatchObject({ state: 'submitted' });
    } finally {
      resume.resolve();
      await f.close();
    }
  });
});

describe('video admission replay', () => {
  it('explains specific model unavailability only after matching capability versions', async () => {
    const f = await assetHttpFixture();
    try {
      const admission = await f.videoAdmission.getMockImplementation()!();
      for (const [unavailableReason, message] of [
        ['MODEL_DISABLED', '当前视频模型已停用，请启用或更换模型'],
        ['MODEL_ROUTE_DISABLED', '当前视频模型的生成通道已停用，请更换模型'],
        ['ROUTE_NOT_CONFIGURED', '当前视频模型尚未配置生成通道，请更换模型'],
        ['ADAPTER_PENDING', '当前视频模型尚未完成适配，请更换模型'],
        ['INTERNAL_UNKNOWN', 'VIDEO_UNAVAILABLE'],
      ] as const) {
        f.videoAdmission.mockImplementationOnce(async () => ({
          ...admission,
          available: false,
          unavailableReason,
        }));
        const response = await f.postRequest(f.request([]));
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({
          error: { code: 'VIDEO_UNAVAILABLE', message },
        });
      }
      expect(f.upstream).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });
  it('reads current owner state once at HTTP admission and refreshes it after dispatch reference checks', async () => {
    const f = await assetHttpFixture({ providerModelIds: ['vega-1.5-pro'] });
    const { expectReads: expectStateReads, restore } = observeOwnerStateReads(actor.userId);
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let dispatch: ReturnType<typeof f.runNext> | undefined;
    try {
      const capabilityResponse = await f.capabilities();
      expect(capabilityResponse.status).toBe(200);
      const current: VideoCapabilitiesView = await capabilityResponse.json();
      expect(current).toMatchObject({ modelRef: f.modelRef, available: true });
      expectStateReads(1);

      const asset = await f.addAsset();
      const unsupported: VideoCreateRequest = {
        requestId: randomUUID(),
        modelRef: f.modelRef,
        expectedCapabilitiesVersion: current.capabilitiesVersion,
        parameters: {
          mode: 'full',
          prompt: 'A lake at dawn',
          references: [{ assetId: asset.assetId }],
        },
      };
      const modeRejected = await f.postRequest(unsupported);
      expect(modeRejected.status).toBe(400);
      expect(await modeRejected.json()).toMatchObject({
        error: {
          code: 'VIDEO_MODE_UNSUPPORTED',
          message: '当前视频模型不支持所选生成模式，请切换模式或模型',
        },
      });
      expectStateReads(1);

      const request: VideoCreateRequest = {
        ...unsupported,
        requestId: randomUUID(),
        parameters: {
          mode: 'first_frame',
          prompt: 'A lake at dawn',
          resolution: '480p',
          durationSeconds: 4,
          firstFrame: { assetId: asset.assetId },
        },
      };
      const accepted = await f.postRequest(request);
      expect(accepted.status).toBe(202);
      const { id } = await accepted.json();
      expectStateReads(1);
      expect(
        (
          await f.pool.query(
            `SELECT j.route_snapshot, e.snapshot FROM mio_video_jobs j
         JOIN mio_video_executions e ON e.job_id = j.id WHERE j.id=$1`,
            [id],
          )
        ).rows,
      ).toMatchObject([
        {
          route_snapshot: {
            capabilitiesVersion: current.capabilitiesVersion,
            modelId: 'vega-1.5-pro',
          },
          snapshot: { credentialVersion: 1, credential: { ciphertext: expect.any(String) } },
        },
      ]);

      const readPrefix = f.objects.readPrefix.getMockImplementation()!;
      f.objects.readPrefix.mockImplementationOnce(async (...args) => {
        entered.resolve();
        await resume.promise;
        return readPrefix(...args);
      });
      dispatch = f.runNext();
      await Promise.race([
        entered.promise,
        dispatch.then(() => {
          throw new Error('dispatch settled before reference inspection');
        }),
      ]);
      expectStateReads(0);
      await f.provider.settings(actor, (await f.provider.get(actor))!.revision, { enabled: false });
      resume.resolve();
      await dispatch;
      expect(f.objects.materialUrl).toHaveBeenCalledExactlyOnceWith(asset.key);
      expectStateReads(1);
      expect(f.upstream).not.toHaveBeenCalled();
      expect(await f.store.get(actor.userId, id)).toMatchObject({
        state: 'rejected',
        error: { code: 'VIDEO_INPUT_OR_CREDENTIAL_UNAVAILABLE' },
      });

      const replay = await f.postRequest(request);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ id, state: 'rejected' });
      expectStateReads(0);
      const stale = await f.postRequest(unsupported);
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: { code: 'PROVIDER_DISABLED' } });
      expectStateReads(1);

      const disabled: VideoCapabilitiesView = await (await f.capabilities()).json();
      expect(disabled).toMatchObject({ available: false, unavailableReason: 'PROVIDER_DISABLED' });
      expectStateReads(1);
      const matching = await f.postRequest({
        ...unsupported,
        expectedCapabilitiesVersion: disabled.capabilitiesVersion,
      });
      expect(matching.status).toBe(409);
      expect(await matching.json()).toMatchObject({ error: { code: 'PROVIDER_DISABLED' } });
      expectStateReads(1);
      expect(f.wake).toHaveBeenCalledOnce();
    } finally {
      restore();
      resume.resolve();
      await Promise.allSettled([dispatch]);
      await f.close();
    }
  });

  it.each([
    ['changed capabilities version', 409, 'VIDEO_CAPABILITIES_STALE'],
    ['unavailable matching version', 503, 'VIDEO_UNAVAILABLE'],
    ['provider read error', 503, 'PROVIDER_UNAVAILABLE'],
  ] as const)(
    'compares concurrent submissions to the committed winner after a %s',
    async (stage, status, code) => {
      const f = await assetHttpFixture();
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const pending: Promise<Response>[] = [];
      let waiting = 0;
      const pause = async () => {
        if (++waiting === 3) entered.resolve();
        await resume.promise;
      };
      const readAdmission = f.videoAdmission.getMockImplementation()!;
      try {
        f.videoAdmission.mockImplementation(async () => {
          await pause();
          if (stage === 'provider read error') throw new ProviderError(status, code);
          const admission = await readAdmission();
          if (stage === 'unavailable matching version') return { ...admission, available: false };
          return { ...admission, capabilitiesVersion: 'changed-capabilities' };
        });
        const asset = await f.addAsset();
        const request = f.request([{ assetId: asset.assetId }]);
        const changed = {
          ...request,
          parameters: { ...request.parameters, prompt: 'different input' },
        };
        const replay = f.postRequest(request);
        const conflict = f.postRequest(changed);
        const otherOwner = f.postRequest(request, 'other');
        pending.push(replay, conflict, otherOwner);
        await Promise.race([
          entered.promise,
          ...pending.map((post) =>
            post.then(() => {
              throw new Error('video replied before reaching the provider barrier');
            }),
          ),
        ]);
        f.videoAdmission.mockImplementationOnce(readAdmission);

        const accepted = await f.postRequest(request);
        expect(accepted.status).toBe(202);
        const job = await accepted.json();
        expect(f.upstream).not.toHaveBeenCalled();
        await f.runNext();
        resume.resolve();
        const repeated = await replay;
        expect(repeated.status).toBe(200);
        expect(await repeated.json()).toMatchObject({ id: job.id });
        const rejected = await conflict;
        expect(rejected.status).toBe(409);
        expect(await rejected.json()).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
        const fresh = f.postRequest({ ...request, requestId: randomUUID() });
        pending.push(fresh);
        for (const response of await Promise.all([otherOwner, fresh])) {
          expect(response.status).toBe(status);
          expect(await response.json()).toMatchObject({ error: { code } });
        }
        const hash = createHash('sha256').update(JSON.stringify(request), 'utf8').digest('hex');
        expect(
          (await f.pool.query('SELECT id,owner_id,request_id,input_hash FROM mio_video_jobs')).rows,
        ).toEqual([
          { id: job.id, owner_id: actor.userId, request_id: request.requestId, input_hash: hash },
        ]);
        expect((await f.pool.query('SELECT job_id FROM mio_video_executions')).rows).toEqual([
          { job_id: job.id },
        ]);
        expect(f.wake).toHaveBeenCalledTimes(1);
        expect(f.videoAdmission).toHaveBeenCalledTimes(5);
        expect(f.admissionSnapshot).toHaveBeenCalledOnce();
        expect(f.snapshotVideo).toHaveBeenCalledOnce();
        expect(f.upstream.mock.calls.map(([, options]) => options?.method)).toEqual(['POST']);
        expect(await (await f.get(job.id)).json()).toMatchObject({ state: 'submitted' });
      } finally {
        resume.resolve();
        await Promise.allSettled(pending);
        await f.close();
      }
    },
  );

  it.each(['tool cancellation', 'PostgreSQL failure'] as const)(
    'preserves %s even if a concurrent request commits',
    async (failure) => {
      const f = await assetHttpFixture();
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const controller = new AbortController();
      let pending: ReturnType<typeof f.service.create> | undefined;
      try {
        f.videoAdmission.mockImplementationOnce(async () => {
          entered.resolve();
          await resume.promise;
          if (failure === 'PostgreSQL failure') await f.pool.query('SELECT 1 / 0');
          throw new ProviderError(503, 'PROVIDER_UNAVAILABLE');
        });
        const asset = await f.addAsset();
        const request = f.request([{ assetId: asset.assetId }]);
        pending = f.service.create(actor, request, controller.signal);
        await Promise.race([
          entered.promise,
          pending.then(() => {
            throw new Error('video admitted before reaching the provider barrier');
          }),
        ]);
        const accepted = await f.postRequest(request);
        expect(accepted.status).toBe(202);
        await accepted.json();
        if (failure === 'tool cancellation') controller.abort();
        resume.resolve();
        if (failure === 'tool cancellation')
          await expect(pending).rejects.toBe(controller.signal.reason);
        else await expect(pending).rejects.toMatchObject({ code: '22012' });
        expect(f.wake).toHaveBeenCalledTimes(1);
      } finally {
        resume.resolve();
        await Promise.allSettled([pending]);
        await f.close();
      }
    },
  );

  it('preserves tool cancellation during the detail read for a concurrent replay', async () => {
    const f = await assetHttpFixture();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const controller = new AbortController();
    let pending: ReturnType<typeof f.service.create> | undefined;
    try {
      f.videoAdmission.mockImplementationOnce(async () => {
        entered.resolve();
        await resume.promise;
        throw new ProviderError(503, 'PROVIDER_UNAVAILABLE');
      });
      const asset = await f.addAsset();
      const request = f.request([{ assetId: asset.assetId }]);
      pending = f.service.create(actor, request, controller.signal);
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error('video admitted before reaching the provider barrier');
        }),
      ]);
      const accepted = await f.postRequest(request);
      expect(accepted.status).toBe(202);
      const { id } = await accepted.json();

      const gate = await f.pool.connect();
      try {
        await gate.query('BEGIN');
        // The request lookup can finish while the job detail SELECT waits for its outputs.
        await gate.query('LOCK TABLE mio_video_outputs IN ACCESS EXCLUSIVE MODE');
        resume.resolve();
        await vi.waitFor(
          async () => {
            const { rows } = await f.pool.query<{ query: string }>(
              `SELECT a.query FROM pg_locks l JOIN pg_stat_activity a USING(pid)
               WHERE a.application_name=$1 AND l.relation='mio_video_outputs'::regclass AND NOT l.granted`,
              [f.applicationName],
            );
            expect(rows).toHaveLength(1);
            expect(rows[0]?.query).toContain('WHERE j.owner_id=$1 AND j.id=$2');
          },
          { timeout: 4000 },
        );
        controller.abort();
      } finally {
        await gate.query('ROLLBACK');
        gate.release();
      }
      await expect(pending).rejects.toBe(controller.signal.reason);
      expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rows).toEqual([{ id }]);
      expect((await f.pool.query('SELECT job_id FROM mio_video_executions')).rows).toEqual([
        { job_id: id },
      ]);
      expect(f.wake).toHaveBeenCalledTimes(1);
      expect(f.upstream).not.toHaveBeenCalled();
      await f.runNext();
      expect(f.upstream.mock.calls.map(([, options]) => options?.method)).toEqual(['POST']);
    } finally {
      resume.resolve();
      await Promise.allSettled([pending]);
      await f.close();
    }
  });
});

describe('video admission after executor lease loss', () => {
  async function expectUnavailable(response: Response) {
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: 'VIDEO_UNAVAILABLE' } });
  }

  it.each(['object inspection', 'quota lock', 'unrelated PostgreSQL error'] as const)(
    'preserves the request outcome after losing the lease during %s',
    async (stage) => {
      const f = await assetHttpFixture({ withExecutor: true });
      const gate = await f.pool.connect();
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const pending: Promise<Response>[] = [];
      const lookup = vi.spyOn(f.store, 'byRequest');
      let locked = false;
      try {
        const asset = await f.addAsset();
        const request = f.request([{ assetId: asset.assetId }]);
        const changed = { ...request, parameters: { ...request.parameters, prompt: 'changed' } };
        const head = f.objects.head.getMockImplementation()!;
        let inspecting = 0;
        const pause: AssetObjectStore['head'] = async (...args) => {
          if (++inspecting === 2) entered.resolve();
          await resume.promise;
          return head(...args);
        };
        f.objects.head.mockImplementationOnce(pause).mockImplementationOnce(pause);
        const same = f.postRequest(request);
        const conflict = f.postRequest(changed);
        pending.push(same, conflict);
        await Promise.race([
          entered.promise,
          ...pending.map((reply) =>
            reply.then(() => {
              throw new Error('video POST replied before the object inspection barrier');
            }),
          ),
        ]);
        expect(lookup.mock.calls).toEqual([
          [actor.userId, request.requestId],
          [actor.userId, request.requestId],
        ]);

        const winner = await f.postRequest(request);
        expect(winner.status).toBe(202);
        const job = await winner.json();
        let waiters: number[] = [];
        if (stage !== 'object inspection') {
          await gate.query('SELECT pg_advisory_lock($1)', [VIDEO_QUOTA_LOCK]);
          locked = true;
          resume.resolve();
          waiters = await waitForLock(f, VIDEO_QUOTA_LOCK, 'pg_advisory_xact_lock', 2);
        }
        await f.loseExecutorLease();
        if (stage === 'unrelated PostgreSQL error') {
          // Fail the SQL statement itself while the executor signal is already aborted.
          const { rows } = await f.pool.query(
            'SELECT pg_cancel_backend(pid) AS canceled FROM unnest($1::int[]) AS waiters(pid)',
            [waiters],
          );
          expect(rows).toEqual([{ canceled: true }, { canceled: true }]);
        } else if (locked) {
          await gate.query('SELECT pg_advisory_unlock($1)', [VIDEO_QUOTA_LOCK]);
          locked = false;
        }

        const [repeated, rejected] = await Promise.all([same, conflict]);
        if (stage === 'unrelated PostgreSQL error') {
          await expectUnavailable(repeated);
          await expectUnavailable(rejected);
          expect(lookup).toHaveBeenCalledTimes(3);
        } else {
          expect(repeated.status).toBe(200);
          expect(await repeated.json()).toEqual(job);
          expect(rejected.status).toBe(409);
          expect(await rejected.json()).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
          expect(lookup).toHaveBeenCalledTimes(5);
        }
        expect(f.videoAdmission).toHaveBeenCalledTimes(3);
        expect(f.admissionSnapshot).toHaveBeenCalledTimes(3);
        expect(f.snapshotVideo).not.toHaveBeenCalled();
        expect((await f.pool.query('SELECT id,state FROM mio_video_jobs')).rows).toEqual([
          { id: job.id, state: 'accepted' },
        ]);
        expect((await f.pool.query('SELECT job_id FROM mio_video_executions')).rows).toEqual([
          { job_id: job.id },
        ]);
        expect(f.wake).toHaveBeenCalledOnce();
        expect(f.upstream).not.toHaveBeenCalled();
      } finally {
        if (locked) await gate.query('SELECT pg_advisory_unlock($1)', [VIDEO_QUOTA_LOCK]);
        gate.release();
        resume.resolve();
        await Promise.allSettled(pending);
        await f.close();
      }
    },
  );

  it.each(['quota lock', 'both inserts'] as const)(
    'rolls back writes at the %s and keeps owner reads and old-hash replay available',
    async (stage) => {
      const f = await assetHttpFixture({ withExecutor: true });
      const gate = await f.pool.connect();
      const lock = stage === 'quota lock' ? VIDEO_QUOTA_LOCK : randomInt(1, 2147483647);
      let pending: Promise<Response> | undefined;
      let recovery: ReturnType<typeof f.service.recover> | undefined;
      try {
        const asset = await f.addAsset();
        const references = [{ assetId: asset.assetId }];
        const original = f.request(references);
        const accepted = await f.postRequest(original);
        expect(accepted.status).toBe(202);
        const { id } = await accepted.json();
        const hash = createHash('sha256').update(JSON.stringify(original), 'utf8').digest('hex');
        await f.pool.query(
          `UPDATE mio_video_jobs SET state='materialization_failed',error_code='VIDEO_MATERIALIZATION_FAILED',
           completed_at=now(),input_hash=$2,command=command-'inputObjects' WHERE id=$1`,
          [id, hash],
        );
        await f.pool.query(
          `UPDATE mio_video_executions SET phase='done',checkpoint=$2 WHERE job_id=$1`,
          [
            id,
            { videos: [{ url: 'https://fixture.invalid/output.mp4' }], materializationAttempts: 3 },
          ],
        );
        const before = await f.store.get(actor.userId, id);
        const executionState = 'SELECT job_id,phase,claim_id,checkpoint FROM mio_video_executions';
        const beforeExecution = (await f.pool.query(executionState)).rows;
        expect(before).toMatchObject({ recovery: { available: true } });

        await gate.query('SELECT pg_advisory_lock($1)', [lock]);
        if (stage === 'both inserts')
          await f.pool
            .query(`CREATE FUNCTION pause_video_execution_insert() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN PERFORM pg_advisory_xact_lock(${lock}); RETURN NEW; END $$;
            CREATE TRIGGER pause_video_execution_insert AFTER INSERT ON mio_video_executions
              FOR EACH ROW EXECUTE FUNCTION pause_video_execution_insert()`);
        pending = f.post(references);
        void pending.catch(() => {});
        await waitForLock(
          f,
          lock,
          stage === 'quota lock' ? 'pg_advisory_xact_lock' : 'INSERT INTO mio_video_executions',
          1,
        );
        recovery = f.service.recover(actor, id);
        void recovery.catch(() => {});
        await waitForLock(
          f,
          VIDEO_QUOTA_LOCK,
          'pg_advisory_xact_lock',
          stage === 'quota lock' ? 2 : 1,
        );
        await f.loseExecutorLease();
        f.videoAdmission.mockClear();
        f.snapshotVideo.mockClear();
        f.objects.head.mockClear();

        await expectUnavailable(await f.post(references));
        await expectUnavailable(await f.postRequest(original, 'other'));
        await expect(f.service.recover(actor, id)).rejects.toMatchObject({
          status: 503,
          code: 'VIDEO_UNAVAILABLE',
        });
        const same = await f.postRequest(original);
        expect(same.status).toBe(200);
        expect(await same.json()).toEqual(before);
        const changed = await f.postRequest({
          ...original,
          parameters: { ...original.parameters, prompt: 'different input' },
        });
        expect(changed.status).toBe(409);
        expect(await changed.json()).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
        const detail = await f.get(id);
        expect(detail.status).toBe(200);
        expect(await detail.json()).toEqual(before);
        const list = await f.list();
        expect(list.status).toBe(200);
        expect(await list.json()).toMatchObject({ items: [{ id }] });
        expect(await (await f.list('other')).json()).toMatchObject({ items: [] });
        expect(f.videoAdmission).not.toHaveBeenCalled();
        expect(f.snapshotVideo).not.toHaveBeenCalled();
        expect(f.objects.head).not.toHaveBeenCalled();

        await gate.query('SELECT pg_advisory_unlock($1)', [lock]);
        await expectUnavailable(await pending);
        await expect(recovery).rejects.toMatchObject({ status: 503, code: 'VIDEO_UNAVAILABLE' });
        expect((await f.pool.query('SELECT id,state FROM mio_video_jobs')).rows).toEqual([
          { id, state: 'materialization_failed' },
        ]);
        expect((await f.pool.query(executionState)).rows).toEqual(beforeExecution);
        expect(await f.store.get(actor.userId, id)).toEqual(before);
        expect(f.wake).toHaveBeenCalledTimes(1);
        expect(f.upstream).not.toHaveBeenCalled();
      } finally {
        await gate.query('SELECT pg_advisory_unlock($1)', [lock]);
        gate.release();
        await Promise.allSettled([pending, recovery]);
        await f.close();
      }
    },
  );

  it('returns an already committed HTTP job without waking a stopped executor', async () => {
    const f = await assetHttpFixture();
    const committed = Promise.withResolvers<string>();
    const resume = Promise.withResolvers<void>();
    const create = f.store.create.bind(f.store);
    vi.spyOn(f.store, 'create').mockImplementationOnce(async (...args) => {
      const result = await create(...args);
      committed.resolve(result.jobId);
      await resume.promise;
      return result;
    });
    try {
      const asset = await f.addAsset();
      const references = [{ assetId: asset.assetId }];
      const request = f.request(references);
      const pending = f.postRequest(request);
      const id = await Promise.race([
        committed.promise,
        pending.then(() => {
          throw new Error('HTTP POST replied before the post-COMMIT barrier');
        }),
      ]);
      f.stopRunner(new ProviderError(409, 'FIXTURE_PRIVATE_EXECUTOR_REASON'));
      resume.resolve();
      const reply = await pending;
      expect(reply.status).toBe(202);
      expect(await reply.json()).toMatchObject({ id, state: 'accepted' });
      const replay = await f.postRequest(request);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ id });
      await expectUnavailable(await f.post(references));
      expect(f.wake).not.toHaveBeenCalled();
      expect(f.upstream).not.toHaveBeenCalled();
    } finally {
      resume.resolve();
      await f.close();
    }
  });
});

it('completes and verifies a platform video before discovery with a submitted receipt surviving disable', async () => {
  const modelId = 'vega-1.5-pro';
  const f = await assetHttpFixture({ providerModelIds: [modelId], discoverProvider: false });
  try {
    const current = (await f.provider.get(actor))!;
    expect(current.catalog.version).toBeNull();
    expect((await f.pool.query('SELECT 1 FROM mio_provider_models')).rowCount).toBe(0);
    const view: VideoCapabilitiesView = await (await f.capabilities()).json();
    expect(view.available).toBe(true);
    const response = await f.postRequest({
      ...f.request([]),
      expectedCapabilitiesVersion: view.capabilitiesVersion,
      parameters: {
        mode: 'text_to_video',
        prompt: 'A stream at dawn.',
        resolution: '480p',
        durationSeconds: 4,
      },
    });
    expect(response.status).toBe(202);
    const job: VideoJobView = await response.json();
    const dispatched = await f.runNext();
    expect(dispatched.admitted.catalogVersion).toBeNull();
    expect(await f.store.get(actor.userId, job.id)).toMatchObject({ state: 'submitted' });
    await f.provider.settings(actor, current.revision, { enabled: false });
    await f.pool.query('UPDATE mio_video_executions SET next_query_at=now() WHERE job_id=$1', [
      job.id,
    ]);
    await f.runNext();
    expect(await f.store.get(actor.userId, job.id)).toMatchObject({
      state: 'completed',
      outputs: [{ status: 'registered' }],
    });
    expect(f.upstream.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET']);
    expect(
      (
        await f.pool.query(
          'SELECT raw_model_id, verification_status, tested_tuple FROM mio_provider_model_verifications WHERE provider_id=$1',
          [current.id],
        )
      ).rows,
    ).toEqual([
      {
        raw_model_id: modelId,
        verification_status: 'verified',
        tested_tuple: expect.objectContaining({
          catalogVersion: null,
          credentialVersion: 1,
          operation: 'video.generate',
        }),
      },
    ]);
  } finally {
    await f.close();
  }
});

it('admits historical video references and preserves original HTTP retry identity when storing a platform reference', async () => {
  const id = 'vega-1.5-pro';
  const f = await assetHttpFixture({ providerModelIds: [id] });
  try {
    const platform = (await f.provider.catalog(actor, 'video')).items[0]!;
    const personal = (
      await f.pool.query<{ model_key: string }>(
        'SELECT model_key FROM mio_provider_models WHERE raw_model_id=$1',
        [id],
      )
    ).rows[0]!;
    const oldRef = `onelink:model:${personal.model_key}`;
    const view: VideoCapabilitiesView = await (await f.capabilities(oldRef)).json();
    expect(view).toMatchObject({ modelRef: platform.modelRef, available: true });
    expect(await (await f.capabilities(`onelink:video:${id}`)).json()).toEqual(view);
    const request: VideoCreateRequest = {
      ...f.request([]),
      modelRef: oldRef,
      expectedCapabilitiesVersion: view.capabilitiesVersion,
      parameters: {
        mode: 'text_to_video',
        prompt: 'A stream at dawn.',
        resolution: '480p',
        durationSeconds: 4,
      },
    };
    const response = await f.postRequest(request);
    expect(response.status).toBe(202);
    const job: VideoJobView = await response.json();
    expect(job.modelRef).toBe(platform.modelRef);
    expect(
      (await f.pool.query('SELECT input_hash FROM mio_video_jobs WHERE id=$1', [job.id])).rows[0]!
        .input_hash,
    ).toBe(createHash('sha256').update(JSON.stringify(request)).digest('hex'));

    await f.pool.query(
      'UPDATE mio_provider_catalog_models SET user_visible=false WHERE raw_model_id=$1',
      [id],
    );
    const replay = await f.postRequest(request);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ id: job.id, modelRef: platform.modelRef });
    const hidden = await f.postRequest({ ...request, requestId: randomUUID() });
    expect(hidden.status).toBe(409);
    expect(await hidden.json()).toMatchObject({ error: { code: 'MODEL_HIDDEN' } });
    await f.pool.query(
      'UPDATE mio_provider_catalog_models SET user_visible=true WHERE raw_model_id=$1',
      [id],
    );
    // Reproduce an accepted command carrying a capability version predating the platform cutover.
    await f.pool.query(
      `UPDATE mio_video_jobs SET command=jsonb_set(command,'{request,expectedCapabilitiesVersion}',to_jsonb('pre-cutover-caps-v1'::text))
       WHERE id=$1`,
      [job.id],
    );
    await f.runNext();
    expect(await f.store.get(actor.userId, job.id)).toMatchObject({
      state: 'rejected',
      error: { code: 'VIDEO_INPUT_OR_CREDENTIAL_UNAVAILABLE' },
    });
    expect(f.upstream).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it('blocks video discovery and HTTP admission for previously accepted invalid routes', async () => {
  const q2 = 'video-vidu-q2';
  const turbo = 'kling-v2-5-turbo';
  const invalidId = 'video-vidu/fixture';
  const alias = 'video-vidu-fixture:v2.1';
  const f = await assetHttpFixture({ providerModelIds: [q2, turbo, invalidId, alias] });
  try {
    // Reproduce what the previous platform importer could persist for these discovered IDs.
    await f.pool.query(
      `INSERT INTO mio_provider_model_routes (raw_model_id,operation,vendor,driver,classification,
        submit_path,query_path_template,param_spec,capability_metadata,source_kind,source,source_version)
       SELECT model_id,operation,vendor,driver,classification,submit_path,query_path_template,
        param_spec,capability_metadata,source_kind,source,source_version
       FROM mio_provider_model_routes CROSS JOIN unnest($2::text[]) AS model_id
       WHERE raw_model_id=$1 AND operation='video.generate'`,
      [q2, [invalidId, alias]],
    );
    await f.pool.query(
      `UPDATE mio_provider_model_routes SET param_spec=jsonb_set(param_spec,'{parameters,resolutions}','["720p"]')
       WHERE raw_model_id=$1 AND operation='video.generate'`,
      [q2],
    );
    await f.pool.query(
      `UPDATE mio_provider_model_routes SET param_spec=jsonb_set(param_spec,'{parameters,generateAudio}','true')
       WHERE raw_model_id=$1 AND operation='video.generate'`,
      [turbo],
    );

    await f.pool.query(
      `INSERT INTO mio_provider_catalog_models(raw_model_id, category, user_visible)
       SELECT raw_model_id, 'video', true FROM mio_provider_model_routes
       WHERE raw_model_id=ANY($1::text[]) AND operation='video.generate'
       ON CONFLICT(provider_type,raw_model_id) DO NOTHING`,
      [[invalidId, alias]],
    );
    const catalog = await f.provider.catalog(actor);
    for (const [modelId, parameters] of [
      [q2, { resolution: '720p' }],
      [turbo, { generateAudio: true }],
      [invalidId, {}],
    ] as const) {
      const member = catalog.items.find((item) => item.modelId === modelId)!;
      expect.soft(member).toMatchObject({
        discovered: true,
        video: { runnable: false, adaptation: null, modes: [] },
      });
      const response = await f.capabilities(member.modelRef);
      expect(response.status).toBe(200);
      const capability: VideoCapabilitiesView = await response.json();
      expect.soft(capability).toMatchObject({
        available: false,
        unavailableReason: 'ROUTE_NOT_CONFIGURED',
        modes: [],
      });
      const rejected = await f.postRequest({
        ...f.request([]),
        modelRef: member.modelRef,
        expectedCapabilitiesVersion: capability.capabilitiesVersion,
        parameters: { mode: 'text_to_video', prompt: 'A spring morning.', ...parameters },
      });
      expect.soft(rejected.status).toBe(503);
      expect.soft(await rejected.json()).toEqual({
        error: {
          code: 'VIDEO_UNAVAILABLE',
          message: '当前视频模型尚未配置生成通道，请更换模型',
          requestId: expect.stringMatching(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
          ),
        },
      });
    }

    const dynamic = catalog.items.find((item) => item.modelId === alias)!;
    expect(dynamic).toMatchObject({ discovered: true, video: { runnable: true } });
    const capability: VideoCapabilitiesView = await (await f.capabilities(dynamic.modelRef)).json();
    expect(capability).toMatchObject({ available: true });
    const accepted = await f.postRequest({
      ...f.request([]),
      modelRef: dynamic.modelRef,
      expectedCapabilitiesVersion: capability.capabilitiesVersion,
      parameters: { mode: 'text_to_video', prompt: 'A spring morning.', generateAudio: true },
    });
    expect(accepted.status).toBe(202);
    const job: VideoJobView = await accepted.json();
    expect(job).toMatchObject({ state: 'accepted', effectiveParameters: { generateAudio: true } });
    expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rows).toEqual([{ id: job.id }]);
    expect(f.upstream).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

it.each([true, false])(
  'freezes the Kling audio default and preserves the raw intent on HTTP replay (override: %s)',
  async (override) => {
    const modelId = 'video-kling-v3';
    const declaration = legacyVideoRouteEntries([modelId])[0]!;
    const original = validateVideoRouteConfig({
      ...declaration,
      editPath: null,
      requestDefaults: {},
      outputSpec: {},
    })!;
    const route = {
      ...original,
      paramSpec: {
        ...original.paramSpec,
        parameters: { ...original.paramSpec.parameters!, generateAudio: override },
      },
    };
    const f = await assetHttpFixture({ alternate: { route, modelId } });
    try {
      const request: VideoCreateRequest = {
        ...f.request([]),
        parameters: { mode: 'text_to_video', prompt: 'A pebble falls in a pond.' },
      };
      const initial = await f.postRequest(request);
      expect(initial.status).toBe(202);
      const first = await initial.json();
      expect(first.effectiveParameters.generateAudio).toBe(true);
      const persisted = (
        await f.pool.query('SELECT command,input_hash FROM mio_video_jobs WHERE id=$1', [first.id])
      ).rows[0];
      expect(persisted.command.request.parameters.generateAudio).toBe(true);
      expect(persisted.input_hash).toBe(
        createHash('sha256').update(JSON.stringify(request)).digest('hex'),
      );
      expect(f.upstream).not.toHaveBeenCalled();
      expect((await f.runNext()).id).toBe(first.id);
      expect(f.upstream).toHaveBeenCalledTimes(1);
      const [endpoint, outbound] = f.upstream.mock.calls[0]!;
      expect(new URL(String(endpoint)).pathname).toBe('/kling/v1/videos/text2video');
      expect(JSON.parse(String(outbound?.body))).toMatchObject({
        model_name: modelId,
        sound: 'on',
        settings: { audio: 'native' },
      });

      f.snapshotVideo.mockClear();
      const replay = await f.postRequest(request);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({
        id: first.id,
        state: 'submitted',
        effectiveParameters: { generateAudio: true },
      });
      const different = await f.postRequest({
        ...request,
        parameters: { ...request.parameters, generateAudio: true },
      });
      expect(different.status).toBe(409);
      expect(await different.json()).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
      expect(f.snapshotVideo).not.toHaveBeenCalled();
      expect(f.upstream).toHaveBeenCalledTimes(1);

      const explicit = await f.postRequest({
        ...request,
        requestId: randomUUID(),
        parameters: { ...request.parameters, generateAudio: false },
      });
      if (override) {
        expect(explicit.status).toBe(202);
        const second = await explicit.json();
        expect(second.effectiveParameters.generateAudio).toBe(false);
        expect((await f.runNext()).id).toBe(second.id);
        expect(f.upstream).toHaveBeenCalledTimes(2);
        expect(JSON.parse(String(f.upstream.mock.calls[1]![1]?.body))).toMatchObject({
          sound: 'off',
          settings: { audio: 'off' },
        });
      } else {
        expect(explicit.status).toBe(400);
        expect(await explicit.json()).toMatchObject({ error: { code: 'VIDEO_INPUT_INVALID' } });
        expect(f.upstream).toHaveBeenCalledTimes(1);
      }
    } finally {
      await f.close();
    }
  },
);

it('rejects an over-budget HappyHorse prompt before admission and submits the exact limit', async () => {
  const modelId = 'happyhorse-1.1-r2v';
  const route = validateVideoRouteConfig({
    ...legacyVideoRouteEntries([modelId])[0]!,
    editPath: null,
    requestDefaults: {},
    outputSpec: {},
  })!;
  const limit = route.paramSpec.parameters!.maxPromptCodepoints;
  const header = '[Image 1]、[Image 2] 为 "领队🐎"；[Image 3] 为 "旅人"。\n';
  const prompt = '跃' + '😀'.repeat(limit - [...header].length - 1);
  const f = await assetHttpFixture({ alternate: { route, modelId } });
  try {
    const first = await f.addAsset();
    const second = await f.addAsset();
    const subjects = [
      { name: '领队🐎', images: [{ assetId: first.assetId }, { assetId: second.assetId }] },
      { name: '旅人', images: [{ assetId: first.assetId }] },
    ];
    const request: VideoCreateRequest = {
      ...f.request([]),
      parameters: { mode: 'reference_subjects', prompt, subjects },
    };
    const over = prompt + '潮';
    expect([...over].length).toBeLessThan(limit);
    expect([...(header + over)].length).toBe(limit + 1);
    const rejected = await f.postRequest({
      ...request,
      parameters: { ...request.parameters, prompt: over },
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: 'VIDEO_INPUT_INVALID' } });
    const { rows } = await f.pool.query(
      'SELECT (SELECT count(*) FROM mio_video_jobs) AS jobs,' +
        ' (SELECT count(*) FROM mio_video_executions) AS executions',
    );
    expect(rows).toEqual([{ jobs: '0', executions: '0' }]);
    expect(f.wake).not.toHaveBeenCalled();
    expect(f.objects.head).not.toHaveBeenCalled();
    expect(f.objects.readPrefix).not.toHaveBeenCalled();
    expect(f.objects.materialUrl).not.toHaveBeenCalled();
    expect(f.upstream).not.toHaveBeenCalled();

    const accepted = await f.postRequest(request);
    expect(accepted.status).toBe(202);
    const job: VideoJobView = await accepted.json();
    expect(job).toMatchObject({ state: 'accepted', effectiveParameters: { prompt, subjects } });
    expect((await f.runNext()).id).toBe(job.id);
    expect(f.upstream).toHaveBeenCalledOnce();
    const [endpoint, outbound] = f.upstream.mock.calls[0]!;
    expect(new URL(String(endpoint)).pathname).toBe(route.submitPath);
    expect(outbound?.method).toBe('POST');
    const body = JSON.parse(String(outbound?.body));
    expect(body.input).toEqual({
      prompt: header + prompt,
      media: [first, second, first].map(({ key }) => ({
        type: 'reference_image',
        url: 'https://cos.fixture/' + key + '?signature=fixture',
      })),
    });
    expect([...body.input.prompt].length).toBe(limit);
    expect(await (await f.get(job.id)).json()).toMatchObject({ state: 'submitted' });
  } finally {
    await f.close();
  }
});

describe('video asset admission over HTTP', () => {
  it('enforces the same live image, video and audio lists sent to the catalog and capability view before any COS reads', async () => {
    const modelId = 'doubao-seedance-2-0';
    const f = await assetHttpFixture({ providerModelIds: [modelId] });
    try {
      const route = legacyVideoRouteEntries([modelId])[0]!;
      const allowedInputMedia = {
        image: ['image/png'],
        video: ['video/quicktime'],
        audio: ['audio/wav'],
      };
      await f.provider.importRoutes([
        {
          ...route,
          paramSpec: {
            ...route.paramSpec,
            parameters: { ...route.paramSpec.parameters!, allowedInputMedia },
          },
        },
      ]);
      const view: VideoCapabilitiesView = await (await f.capabilities()).json();
      const catalog = (await f.provider.catalog(actor, 'video')).items[0]!;
      expect(
        catalog.video.modes.find((entry) => entry.mode === 'full')?.parameters?.allowedInputMedia,
      ).toEqual(allowedInputMedia);
      expect(view.modes.find((entry) => entry.mode === 'full')?.parameters).toMatchObject({
        allowedInputMedia,
        referenceAudioLimits: { contentTypes: ['audio/wav'] },
      });
      const image = await f.addAsset();
      const post = (references: VideoAssetReference[]) =>
        f.postRequest({
          ...f.request([{ assetId: image.assetId }, ...references]),
          expectedCapabilitiesVersion: view.capabilitiesVersion,
        });
      for (const [mediaType, contentType, label] of [
        ['image', 'image/webp', '图片'],
        ['video', 'video/mp4', '视频'],
        ['audio', 'audio/mpeg', '音频'],
      ] as const) {
        const blocked = await f.addAsset(actor.userId, 'ready', contentType);
        const response = await post([{ assetId: blocked.assetId, mediaType }]);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: {
            code: 'VIDEO_INPUT_INVALID',
            message: `参考${label}格式（${contentType}）不受当前模型支持`,
          },
        });
      }
      const other = await f.addAsset(randomUUID(), 'ready', 'image/webp');
      expect((await post([{ assetId: other.assetId }])).status).toBe(404);
      expect(f.objects.head).not.toHaveBeenCalled();
      expect(f.objects.readPrefix).not.toHaveBeenCalled();
      expect(f.wake).not.toHaveBeenCalled();
      expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rowCount).toBe(0);
      const mov = await readFile(writeVideoProbeFixture(f.directory, 'mov'));
      const video = await f.addAsset(actor.userId, 'ready', 'video/quicktime', true, mov);
      const audio = await f.addAsset(actor.userId, 'ready', 'audio/x-wav', true, wave);
      const accepted = await post([
        { assetId: video.assetId, mediaType: 'video' },
        { assetId: audio.assetId, mediaType: 'audio' },
      ]);
      expect(accepted.status).toBe(202);
      expect(f.objects.readPrefix).toHaveBeenCalledTimes(3);
      expect(f.upstream).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it('disposes the pool and random schema when later setup DDL fails', async () => {
    let setup:
      | {
          pool: Pool;
          database: VideoHttpDatabase;
          endPool: MockInstance<Pool['end']>;
          closeDatabase: MockInstance<VideoHttpDatabase['close']>;
        }
      | undefined;
    let ddlError: unknown;
    try {
      const failure = await assetHttpFixture({
        async migrateGenerations(pool, database) {
          setup = {
            pool,
            database,
            endPool: vi.spyOn(pool, 'end'),
            closeDatabase: vi.spyOn(database, 'close'),
          };
          expect((await pool.query('SELECT current_schema() AS schema')).rows).toEqual([
            { schema: database.applicationName },
          ]);
          try {
            await pool.query(`${generationSchemaSQL}\nCREATE TABLE mio_video_jobs (id uuid);`);
          } catch (error) {
            ddlError = error;
            throw error;
          }
        },
      }).then(
        async (fixture) => {
          await fixture.close();
          throw new Error('generation DDL unexpectedly succeeded');
        },
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({
        code: '42P07',
        message: 'relation "mio_video_jobs" already exists',
      });
      expect(failure).toBe(ddlError);
      if (!setup) throw new Error('generation DDL was not reached');
      const observer = new Pool({
        connectionString: setup.database.observerURL,
        connectionTimeoutMillis: 5000,
      });
      try {
        if (process.env.MIO_TEST_DATABASE_URL) {
          const { rows } = await observer.query(
            'SELECT nspname FROM pg_namespace WHERE nspname=$1',
            [setup.database.applicationName],
          );
          expect(rows).toEqual([]);
        } else {
          // With a temporary cluster the fixture also owns the listening process.
          await expect(observer.query('SELECT 1')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
        }
      } finally {
        await observer.end();
      }
      expect(setup.endPool).toHaveBeenCalledOnce();
    } finally {
      if (setup) {
        try {
          if (!setup.endPool.mock.calls.length) await setup.pool.end();
        } finally {
          if (!setup.closeDatabase.mock.calls.length) await setup.database.close();
        }
      }
    }
  });

  it.each(['success', 'out-of-order failure'] as const)(
    'bounds known reference reads at four and preserves input order on %s',
    async (scenario) => {
      const f = await assetHttpFixture();
      const gates = Array.from({ length: 6 }, () => Promise.withResolvers<void>());
      let turn: Promise<unknown> | undefined;
      try {
        const files = await Promise.all(
          gates.map(() => f.addAsset(actor.userId, 'ready', 'image/png', true)),
        );
        const refs = files.map(({ assetId }) => ({ assetId }));
        const order: number[] = [];
        let active = 0;
        let peak = 0;
        const original = f.objects.readPrefix.getMockImplementation()!;
        f.objects.readPrefix.mockImplementation(async (...args) => {
          const index = files.findIndex(({ key }) => key === args[0]);
          active++;
          peak = Math.max(peak, active);
          order.push(index);
          try {
            await gates[index]!.promise;
            if (scenario !== 'success') {
              if (index === 2) throw Object.assign(new Error('later change'), { statusCode: 412 });
              if (index === 0) return Buffer.alloc(8);
            }
            return await original(...args);
          } finally {
            active--;
          }
        });
        turn = f.inputs.resolve(actor.userId, refs, AbortSignal.timeout(5000));
        const observed = Promise.allSettled([turn]);
        await vi.waitFor(() => expect(order).toEqual([0, 1, 2, 3]));
        gates[2]!.resolve();
        if (scenario === 'success') {
          await vi.waitFor(() => expect(order).toContain(4));
          gates[3]!.resolve();
          await vi.waitFor(() => expect(order).toContain(5));
          gates.forEach(({ resolve }) => resolve());
          expect(Object.keys((await turn) as object)).toEqual(refs.map(({ assetId }) => assetId));
          expect(f.objects.materialUrl.mock.calls).toEqual(files.map(({ key }) => [key]));
        } else {
          await vi.waitFor(() => expect(active).toBe(3));
          gates.forEach(({ resolve }) => resolve());
          const [failure] = await observed;
          expect(failure).toMatchObject({
            status: 'rejected',
            reason: { status: 400, code: 'VIDEO_INPUT_INVALID' },
          });
          expect(order).toEqual([0, 1, 2, 3]);
          expect(f.objects.materialUrl).not.toHaveBeenCalled();
        }
        expect(peak).toBe(4);
        expect(f.objects.head).not.toHaveBeenCalled();
      } finally {
        gates.forEach(({ resolve }) => resolve());
        await turn?.catch(() => {});
        await f.close();
      }
    },
  );

  it('submits from persisted frozen input objects with ordered, duplicated reference slots', async () => {
    const f = await assetHttpFixture();
    try {
      const audio = await f.addAsset(actor.userId, 'ready', 'audio/x-wav', true, wave);
      const image = await f.addAsset(actor.userId, 'ready', 'image/png', true);
      const references: VideoAssetReference[] = [
        { assetId: image.assetId },
        { assetId: audio.assetId, mediaType: 'audio' },
        { assetId: image.assetId },
        { assetId: image.assetId },
      ];
      const frozen = {
        [image.assetId]: { key: image.key, etag: image.head.etag },
        [audio.assetId]: { key: audio.key, etag: audio.head.etag },
      };
      const accepted = await f.post(references);
      expect(accepted.status).toBe(202);
      const job: VideoJobView = await accepted.json();
      expect(job).toMatchObject({ state: 'accepted', inputSnapshot: references });
      const persisted = await f.pool.query(
        "SELECT owner_id, command->'inputObjects' AS input_objects FROM mio_video_jobs WHERE id=$1",
        [job.id],
      );
      expect(persisted.rows).toEqual([{ owner_id: actor.userId, input_objects: frozen }]);
      const reads = [image, audio].map(({ key, head }) => [
        key,
        head.etag,
        head.size,
        expect.any(Number),
        expect.any(AbortSignal),
      ]);
      expect(f.objects.head).not.toHaveBeenCalled();
      expect(f.objects.readPrefix.mock.calls).toEqual(reads);
      expect(f.objects.materialUrl).not.toHaveBeenCalled();
      expect(f.upstream).not.toHaveBeenCalled();

      expect((await f.runNext()).id).toBe(job.id);
      expect(f.objects.head).not.toHaveBeenCalled();
      expect(f.objects.readPrefix.mock.calls).toEqual([...reads, ...reads]);
      expect(f.objects.materialUrl.mock.calls).toEqual([[image.key], [audio.key]]);
      expect(f.upstream).toHaveBeenCalledOnce();
      const submittedReads = f.objects.readPrefix.mock.invocationCallOrder.slice(reads.length);
      const [firstSignature, lastSignature] = f.objects.materialUrl.mock.invocationCallOrder;
      expect(Math.max(...submittedReads)).toBeLessThan(firstSignature!);
      expect(lastSignature!).toBeLessThan(f.upstream.mock.invocationCallOrder[0]!);
      const [endpoint, outbound] = f.upstream.mock.calls[0]!;
      expect(new URL(String(endpoint)).pathname).toBe('/volc/api/v3/contents/generations/tasks');
      expect(outbound?.method).toBe('POST');
      const imageContent = {
        type: 'image_url',
        image_url: { url: `https://cos.fixture/${image.key}?signature=fixture` },
        role: 'reference_image',
      };
      expect(JSON.parse(String(outbound?.body)).content).toEqual([
        { type: 'text', text: 'ordered references' },
        imageContent,
        {
          type: 'audio_url',
          audio_url: { url: `https://cos.fixture/${audio.key}?signature=fixture` },
          role: 'reference_audio',
        },
        imageContent,
        imageContent,
      ]);
      const submitted = await f.pool.query(
        `SELECT j.state, e.phase, e.upstream_task_id
         FROM mio_video_jobs j JOIN mio_video_executions e ON e.job_id=j.id WHERE j.id=$1`,
        [job.id],
      );
      expect(submitted.rows).toEqual([
        { state: 'submitted', phase: 'waiting', upstream_task_id: 'fixture-task' },
      ]);
      const read = await f.get(job.id);
      expect(read.status).toBe(200);
      expect(await read.json()).toMatchObject({ id: job.id, state: 'submitted' });
    } finally {
      await f.close();
    }
  });

  it('checks real PNG, WAV and MP4 bytes over conditional COS reads at both boundaries', async () => {
    const f = await assetHttpFixture();
    const requests: {
      method?: string | undefined;
      key: string;
      range?: string | undefined;
      etag?: string | undefined;
    }[] = [];
    const rangeErrors = new Map<string, number>();
    const cos = createServer((request, response) => {
      const key = request.url?.slice(1) ?? '';
      const range = request.headers.range;
      const etag = request.headers['if-match'];
      requests.push({ method: request.method, key, range, etag });
      const head = f.heads.get(key);
      const body = f.inputBytes.get(key);
      if (!head || !body) return response.writeHead(404).end();
      if (request.method === 'HEAD')
        return response
          .writeHead(200, {
            'content-length': head.size,
            etag: head.etag,
            'content-type': 'application/octet-stream',
          })
          .end();
      if (etag !== head.etag) return response.writeHead(412).end();
      const failed = rangeErrors.get(key);
      if (failed) return response.writeHead(failed).end();
      const end = /^bytes=0-(\d+)$/.exec(range ?? '');
      if (!end) return response.writeHead(400).end();
      const length = Math.min(head.size, Number(end[1]) + 1);
      return response
        .writeHead(206, {
          'content-length': length,
          'content-range': `bytes 0-${length - 1}/${head.size}`,
          etag: head.etag,
        })
        .end(body.subarray(0, length));
    });
    await new Promise<void>((resolve) => cos.listen(0, '127.0.0.1', resolve));
    const address = cos.address();
    if (!address || typeof address === 'string') throw new Error('COS fixture address missing');
    const original = COS.prototype.headObject;
    const pointToFixture = vi.spyOn(COS.prototype, 'headObject').mockImplementation(function (
      this: COS,
      ...args
    ) {
      const client = this as unknown as { options: { Domain: string; Protocol: string } };
      client.options.Domain = `http://127.0.0.1:${address.port}`;
      client.options.Protocol = 'http:';
      return original.apply(this, args);
    });
    const getObject = COS.prototype.getObject;
    const getToFixture = vi.spyOn(COS.prototype, 'getObject').mockImplementation(function (
      this: COS,
      ...args
    ) {
      const client = this as unknown as { options: { Domain: string; Protocol: string } };
      client.options.Domain = `http://127.0.0.1:${address.port}`;
      client.options.Protocol = 'http:';
      return getObject.apply(this, args);
    });
    try {
      const storage = createCosStorage({
        databaseURL: 'postgresql://example.invalid/media',
        bucket: 'mio-test-1234567890',
        region: 'ap-shanghai',
        secretId: 'fixture',
        secretKey: 'fixture',
      });
      f.objects.head.mockImplementation(storage.head);
      f.objects.readPrefix.mockImplementation(storage.readPrefix!);
      const image = await f.addAsset(actor.userId, 'ready', 'Image/PNG');
      const fake = await f.addAsset(actor.userId, 'ready', 'Image/PNG', false, wave);
      const audio = await f.addAsset(actor.userId, 'ready', 'audio/x-wav', false, wave);
      const videos = new Map(
        await Promise.all(
          (['mp4', 'mov', '3gp'] as const).map(
            async (kind) =>
              [kind, await readFile(writeVideoProbeFixture(f.directory, kind))] as const,
          ),
        ),
      );
      const video = await f.addAsset(actor.userId, 'ready', 'video/mp4', true, videos.get('mp4')!);
      const oneByte = await f.addAsset(actor.userId, 'ready', 'image/png', true, Buffer.from([0]));
      const tiny = await f.post([{ assetId: oneByte.assetId }]);
      expect(tiny.status).toBe(400);
      const imageError = {
        code: 'VIDEO_INPUT_INVALID',
        message: '参考图片文件内容与格式不匹配或已损坏，请重新上传',
      };
      expect(await tiny.json()).toMatchObject({ error: imageError });
      expect(requests.splice(0)).toEqual([
        { method: 'HEAD', key: oneByte.key, range: undefined, etag: undefined },
      ]);
      const shrunk = await f.addAsset(actor.userId, 'ready', 'image/png', true);
      f.heads.set(shrunk.key, { ...shrunk.head, size: 2 });
      f.inputBytes.set(shrunk.key, png.subarray(0, 2));
      const changed = await f.post([{ assetId: shrunk.assetId }]);
      expect(changed.status).toBe(409);
      expect(await changed.json()).toMatchObject({ error: { code: 'VIDEO_INPUT_CHANGED' } });
      expect(requests.splice(0)).toEqual([
        { method: 'GET', key: shrunk.key, range: expect.any(String), etag: shrunk.head.etag },
      ]);
      const invalid = await f.post([{ assetId: fake.assetId }]);
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: imageError });
      const wrongAudio = await f.addAsset(actor.userId, 'ready', 'audio/wav', true, png);
      const sound = await f.post([
        { assetId: image.assetId },
        { assetId: wrongAudio.assetId, mediaType: 'audio' },
      ]);
      expect(sound.status).toBe(400);
      expect(await sound.json()).toMatchObject({
        error: {
          code: 'VIDEO_INPUT_INVALID',
          message: '参考音频文件内容与格式不匹配或已损坏，请重新上传',
        },
      });
      for (const kind of ['mov', '3gp'] as const) {
        const wrong = await f.addAsset(actor.userId, 'ready', 'video/mp4', true, videos.get(kind)!);
        const response = await f.post([{ assetId: wrong.assetId, mediaType: 'video' }]);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          error: {
            code: 'VIDEO_INPUT_INVALID',
            message: '参考视频文件内容与格式不匹配或已损坏，请重新上传',
          },
        });
      }
      for (const [status, expected, code] of [
        [412, 409, 'VIDEO_INPUT_CHANGED'],
        [409, 503, 'VIDEO_UNAVAILABLE'],
        [206, 503, 'VIDEO_UNAVAILABLE'],
        [503, 503, 'VIDEO_UNAVAILABLE'],
      ] as const) {
        rangeErrors.set(image.key, status);
        const response = await f.post([{ assetId: image.assetId }]);
        expect(response.status).toBe(expected);
        expect(await response.json()).toMatchObject({ error: { code } });
      }
      rangeErrors.delete(image.key);
      expect((await f.pool.query('SELECT count(*) FROM mio_video_jobs')).rows[0].count).toBe('0');
      expect(f.objects.materialUrl).not.toHaveBeenCalled();
      expect(f.upstream).not.toHaveBeenCalled();

      const refs: VideoAssetReference[] = [
        { assetId: image.assetId },
        { assetId: audio.assetId, mediaType: 'audio' },
        { assetId: video.assetId, mediaType: 'video' },
      ];
      requests.length = 0;
      const expectedReads = [image, audio, video].map(({ key, head }) => ({
        method: 'GET',
        key,
        range: `bytes=0-${Math.min(head.size - 1, 1024) - 1}`,
        etag: head.etag,
      }));
      const expectedAdmission = [
        ...[image, audio].map(({ key }) => ({
          method: 'HEAD',
          key,
          range: undefined,
          etag: undefined,
        })),
        ...expectedReads,
      ];
      const accepted = await f.post(refs);
      expect(accepted.status).toBe(202);
      const job = await accepted.json();
      expect(job.inputSnapshot).toEqual(refs);
      expect(requests).toHaveLength(expectedAdmission.length);
      expect(requests).toEqual(expect.arrayContaining(expectedAdmission));
      expect(f.objects.materialUrl).not.toHaveBeenCalled();
      const row = await f.runNext();
      expect(row.id).toBe(job.id);
      expect(row.command.inputObjects).toEqual(
        Object.fromEntries(
          [image, audio, video].map(({ assetId, key, head }) => [
            assetId,
            { key, etag: head.etag },
          ]),
        ),
      );
      const outboundReads = requests.slice(expectedAdmission.length);
      expect(outboundReads).toHaveLength(expectedReads.length);
      expect(outboundReads).toEqual(expect.arrayContaining(expectedReads));
      expect(f.objects.materialUrl.mock.calls).toEqual([[image.key], [audio.key], [video.key]]);
      expect(f.upstream).toHaveBeenCalledTimes(1);
      expect(f.upstream.mock.calls[0]![1]?.method).toBe('POST');
      expect(JSON.parse(String(f.upstream.mock.calls[0]![1]?.body)).content).toMatchObject([
        { type: 'text' },
        { type: 'image_url' },
        { type: 'audio_url' },
        { type: 'video_url' },
      ]);
    } finally {
      pointToFixture.mockRestore();
      getToFixture.mockRestore();
      cos.closeAllConnections();
      cos.close();
      await once(cos, 'close');
      await f.close();
    }
  });

  it('distinguishes asset rejection from PG and COS failure with zero upstream POSTs', async () => {
    const f = await assetHttpFixture();
    try {
      const outside = await f.addAsset(randomUUID());
      const pending = await f.addAsset(actor.userId, 'pending');
      const original = await f.addAsset();
      const derived = await f.addAsset(actor.userId, 'ready', 'video/mp4', true);
      const missing = await f.addAsset();
      f.heads.delete(missing.key);
      f.heads.set(derived.key, { ...derived.head, etag: 'replaced-etag' });
      const rejected = async (
        reference: VideoAssetReference,
        status: number,
        code: string,
        message = code,
      ) => {
        const response = await f.post([reference]);
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual({
          error: { code, message, requestId: expect.any(String) },
        });
      };
      await rejected({ assetId: randomUUID() }, 404, 'ASSET_NOT_FOUND');
      await rejected({ assetId: outside.assetId }, 404, 'ASSET_NOT_FOUND');
      await rejected({ assetId: pending.assetId }, 404, 'ASSET_NOT_FOUND');
      await rejected(
        { assetId: original.assetId, mediaType: 'video' },
        400,
        'VIDEO_INPUT_INVALID',
        '参考视频格式（image/png）不受当前模型支持',
      );
      expect(f.objects.head).not.toHaveBeenCalled();
      await rejected({ assetId: missing.assetId }, 409, 'VIDEO_INPUT_CHANGED');
      await rejected({ assetId: derived.assetId, mediaType: 'video' }, 409, 'VIDEO_INPUT_CHANGED');
      f.objects.head.mockResolvedValueOnce({ ...original.head, size: original.head.size + 1 });
      await rejected({ assetId: original.assetId }, 409, 'VIDEO_INPUT_CHANGED');
      f.objects.head.mockRejectedValueOnce(
        Object.assign(new Error('private COS error'), { statusCode: 503 }),
      );
      await rejected({ assetId: original.assetId }, 503, 'VIDEO_UNAVAILABLE');
      await f.closeAssets();
      await rejected({ assetId: original.assetId }, 503, 'VIDEO_UNAVAILABLE');
      expect((await f.pool.query('SELECT count(*) FROM mio_video_jobs')).rows[0].count).toBe('0');
      expect(f.wake).not.toHaveBeenCalled();
      expect(f.objects.materialUrl).not.toHaveBeenCalled();
      expect(f.upstream).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it('checks raw identity again and keeps ordered references, privacy and idempotency', async () => {
    const f = await assetHttpFixture();
    try {
      const first = await f.addAsset();
      const bytes = await readFile(writeVideoProbeFixture(f.directory, 'mp4'));
      const second = await f.addAsset(actor.userId, 'ready', 'video/mp4', true, bytes);
      const references: VideoAssetReference[] = [
        { assetId: second.assetId, mediaType: 'video' },
        { assetId: first.assetId },
        { assetId: first.assetId },
      ];
      const id = randomUUID();
      const accepted = await f.post(references, id);
      expect(accepted.status).toBe(202);
      const job = await accepted.json();
      expect(job.inputSnapshot).toEqual(references);
      expect(JSON.stringify(job)).not.toMatch(/mio\/raw|raw-etag|signature=/);
      expect(f.objects.head.mock.calls).toEqual([[first.key, expect.any(AbortSignal)]]);
      expect(f.objects.materialUrl).not.toHaveBeenCalled();
      f.heads.set(first.key, { ...first.head, etag: 'replaced-etag' });
      const row = await f.runNext();
      expect(row.command.inputObjects?.[first.assetId]).toEqual({
        key: first.key,
        etag: first.head.etag,
      });
      const read = await f.get(job.id);
      expect(await read.json()).toMatchObject({
        state: 'rejected',
        error: { code: 'VIDEO_INPUT_OR_CREDENTIAL_UNAVAILABLE' },
      });
      expect(f.upstream).not.toHaveBeenCalled();
      expect(f.objects.materialUrl).not.toHaveBeenCalled();
      const replay = await f.post(references, id);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ id: job.id, state: 'rejected' });

      f.heads.set(first.key, first.head);
      const legacy = await f.post(references);
      expect(legacy.status).toBe(202);
      const legacyJob = await legacy.json();
      await f.pool.query("UPDATE mio_video_jobs SET command=command-'inputObjects' WHERE id=$1", [
        legacyJob.id,
      ]);
      await f.runNext();
      expect(f.upstream).toHaveBeenCalledTimes(1);
      const outbound = f.upstream.mock.calls[0]![1];
      expect(outbound?.method).toBe('POST');
      expect(JSON.parse(String(outbound?.body)).content).toMatchObject([
        { type: 'text' },
        { video_url: { url: `https://cos.fixture/${second.key}?signature=fixture` } },
        { image_url: { url: `https://cos.fixture/${first.key}?signature=fixture` } },
        { image_url: { url: `https://cos.fixture/${first.key}?signature=fixture` } },
      ]);
      expect(f.objects.materialUrl.mock.calls).toEqual([[second.key], [first.key]]);
    } finally {
      await f.close();
    }
  });

  it.each([
    ['key', 1, 4],
    ['key', 4, 4],
    ['etag', 1, 4],
    ['etag', 4, 4],
    ['condition', 1, 1],
  ] as const)(
    'rejects a change to frozen input %s in slot %s of %s before signing',
    async (change, slot, count) => {
      const f = await assetHttpFixture();
      try {
        const files = await Promise.all(
          Array.from({ length: count }, () => f.addAsset(actor.userId, 'ready', 'image/png', true)),
        );
        const input = files[slot - 1]!;
        const response = await f.post(files.map(({ assetId }) => ({ assetId })));
        expect(response.status).toBe(202);
        const job = await response.json();
        expect(f.objects.readPrefix).toHaveBeenCalledTimes(count);
        f.objects.readPrefix.mockClear();
        f.objects.head.mockClear();
        if (change === 'key') {
          const replacement = input.key + '-replaced';
          f.heads.set(replacement, input.head);
          f.inputBytes.set(replacement, png);
          await f.pool.query('UPDATE mio_assets SET raw_key=$1 WHERE id=$2', [
            replacement,
            input.assetId,
          ]);
        } else if (change === 'etag') {
          await f.pool.query('UPDATE mio_assets SET source_etag=$1 WHERE id=$2', [
            'changed-registered-etag',
            input.assetId,
          ]);
        } else {
          f.objects.readPrefix.mockRejectedValueOnce(
            Object.assign(new Error('COS conditional read failed'), { statusCode: 412 }),
          );
        }
        await f.runNext();
        expect(await (await f.get(job.id)).json()).toMatchObject({
          state: 'rejected',
          error: { code: 'VIDEO_INPUT_OR_CREDENTIAL_UNAVAILABLE' },
        });
        expect(f.objects.readPrefix).toHaveBeenCalledTimes(change === 'condition' ? 1 : 0);
        expect(f.objects.head).not.toHaveBeenCalled();
        expect(f.objects.readPrefix.mock.calls.every(([key]) => key === input.key)).toBe(true);
        expect(f.objects.materialUrl).not.toHaveBeenCalled();
        expect(f.upstream).not.toHaveBeenCalled();
      } finally {
        await f.close();
      }
    },
  );

  it.each(['first', 'last'] as const)(
    'reports the %s oversized registered reference before any storage call',
    async (position) => {
      const f = await assetHttpFixture();
      try {
        const oversized = await f.addAsset();
        const other = await f.addAsset(position === 'first' ? randomUUID() : actor.userId);
        const refs = position === 'first' ? [oversized, other] : [other, oversized];
        const readyOwned = f.assets.readyOwned.bind(f.assets);
        // The current database constraint forbids persisting an oversized registration.
        vi.spyOn(f.assets, 'readyOwned').mockImplementationOnce(async (...args) =>
          (await readyOwned(...args)).map((asset) =>
            asset.id === oversized.assetId
              ? { ...asset, size_bytes: String(MAX_ASSET_BYTES + 1) }
              : asset,
          ),
        );
        const response = await f.post(refs.map(({ assetId }) => ({ assetId })));
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: { code: 'VIDEO_INPUT_CHANGED' } });
        expect(f.objects.head).not.toHaveBeenCalled();
        expect(f.objects.readPrefix).not.toHaveBeenCalled();
        expect(f.objects.materialUrl).not.toHaveBeenCalled();
        expect(f.upstream).not.toHaveBeenCalled();
        expect(f.wake).not.toHaveBeenCalled();
        expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rows).toEqual([]);
      } finally {
        await f.close();
      }
    },
  );

  it('replays a persisted pre-Foundation input hash and rejects changed new inputs', async () => {
    const f = await assetHttpFixture();
    try {
      const first = await f.addAsset();
      const last = await f.addAsset();
      const references = [{ assetId: first.assetId }, { assetId: last.assetId }];
      const id = randomUUID();
      const created = await f.post(references, id);
      expect(created.status).toBe(202);
      const job = await created.json();
      const original: VideoCreateRequest = {
        requestId: id,
        modelRef: job.modelRef,
        expectedCapabilitiesVersion: 'asset-http-capabilities',
        parameters: { mode: 'full', prompt: 'ordered references', references },
      };
      const legacy = createHash('sha256').update(JSON.stringify(original), 'utf8').digest('hex');
      const current = await f.pool.query('SELECT input_hash FROM mio_video_jobs WHERE id=$1', [
        job.id,
      ]);
      expect(current.rows[0]?.input_hash).toBe(legacy);
      await f.pool.query(
        "UPDATE mio_video_jobs SET input_hash=$2,command=command-'inputObjects' WHERE id=$1",
        [job.id, legacy],
      );
      f.objects.head.mockClear();
      const replay = await f.post(references, id);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ id: job.id });
      expect(f.objects.head).not.toHaveBeenCalled();

      const freshId = randomUUID();
      expect((await f.post(references, freshId)).status).toBe(202);
      const conflicting = await f.post(references.toReversed(), freshId);
      expect(conflicting.status).toBe(409);
      expect(await conflicting.json()).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
      expect(f.wake).toHaveBeenCalledTimes(2);
      expect(f.upstream).not.toHaveBeenCalled();
    } finally {
      await f.close();
    }
  });

  it.each(['admission', 'submission', 'legacy-admission'] as const)(
    'halts a hung historical HEAD during video %s without signing or submitting',
    async (stage) => {
      const f = await assetHttpFixture();
      const reply = Promise.withResolvers<COS.HeadObjectResult>();
      const started = Promise.withResolvers<void>();
      const head = vi.spyOn(COS.prototype, 'headObject').mockImplementation(() => {
        started.resolve();
        return reply.promise;
      });
      const storage = createCosStorage({
        databaseURL: 'postgresql://example.invalid/media',
        bucket: 'mio-test-1234567890',
        region: 'ap-shanghai',
        secretId: 'fixture',
        secretKey: 'fixture',
      });
      try {
        const asset = await f.addAsset();
        const references = [{ assetId: asset.assetId }];
        const legacyHead = async (key: string) => {
          expect(key).toBe(asset.key);
          started.resolve();
          const actual = await reply.promise;
          return { size: Number(actual.headers?.['content-length']), etag: actual.ETag };
        };
        if (stage !== 'submission') {
          f.objects.head.mockImplementationOnce(
            stage === 'legacy-admission' ? legacyHead : storage.head,
          );
          const pending = f.post(references);
          await started.promise;
          await f.closeAdmissions();
          const response = await pending;
          expect(response.status).toBe(503);
          expect(await response.json()).toMatchObject({ error: { code: 'VIDEO_UNAVAILABLE' } });
          expect((await f.pool.query('SELECT count(*) FROM mio_video_jobs')).rows[0].count).toBe(
            '0',
          );
          expect(f.wake).not.toHaveBeenCalled();
        } else {
          const accepted = await f.post(references);
          expect(accepted.status).toBe(202);
          const job = await accepted.json();
          await f.pool.query(
            "UPDATE mio_video_jobs SET command=command-'inputObjects' WHERE id=$1",
            [job.id],
          );
          f.objects.head.mockImplementationOnce(storage.head);
          const pending = f.runNext();
          await started.promise;
          f.stopRunner();
          await pending;
          expect(await (await f.get(job.id)).json()).toMatchObject({
            state: 'accepted',
            stage: 'ready',
          });
        }
        reply.resolve({
          ETag: asset.head.etag,
          headers: { 'content-length': String(asset.head.size) },
        });
        await reply.promise;
        expect(f.objects.materialUrl).not.toHaveBeenCalled();
        expect(f.upstream).not.toHaveBeenCalled();
      } finally {
        f.stopRunner();
        reply.resolve({ ETag: '', headers: {} });
        head.mockRestore();
        await f.close();
      }
    },
  );
});

describe('workbench video editing scenes', () => {
  const subtitles = 'video.subtitle_remove';
  const hd = 'video.smart_upscale_1080p';
  const uhd = 'video.smart_upscale_4k';
  const happyHorse = 'happyhorse-1.0-video-edit';
  const seedance = 'doubao-seedance-2-0';
  const fallback = 'doubao-seedance-2-0-fast';
  const sourceVideo = measuredVideo(4.5, 854, 480, true);
  const resultVideo = measuredVideo(4.46, 1920, 1078, false);

  async function setup(
    sceneKey: typeof hd | typeof uhd | typeof subtitles,
    source: MediaProbe,
    output: MediaProbe,
    remux: 'success' | 'failure' = 'success',
    models = sceneKey === uhd ? [seedance, fallback] : [happyHorse],
    cuts?: readonly number[] | 'reconcile' | 'missing',
  ) {
    const f = await assetHttpFixture({ providerModelIds: models, workbenchPath: sceneKey === hd });
    onTestFinished(f.close);
    await f.pool.query(`
      UPDATE mio_provider_configs SET default_video_watermark=true;
      UPDATE mio_provider_catalog_models SET user_visible=false;
    `);
    await f.pool.query(
      'INSERT INTO mio_provider_scene_bindings(scene_key,enabled) VALUES ($1,true)',
      [sceneKey],
    );
    await f.pool.query(
      `INSERT INTO mio_provider_scene_binding_models(scene_key,priority,raw_model_id)
       SELECT $1,ordinality-1,id FROM unnest($2::text[]) WITH ORDINALITY m(id,ordinality)`,
      [sceneKey, models],
    );
    const mp4 = Buffer.from('000000106674797069736f6d0000000000', 'hex');
    const { assetId, key } = await f.addAsset(actor.userId, 'ready', 'video/mp4', false, mp4);
    const worker = cuts
      ? await subtitleWorker(f, assetId, source, output, cuts)
      : await upscaleMedia(f, assetId, source, output, remux);
    onTestFinished(worker.close);
    f.transports.media = worker.media;
    f.probe.mockResolvedValue({
      container: 'mp4',
      videoCodec: 'h264',
      width: output.width!,
      height: output.height!,
      durationSeconds: output.durationSeconds,
      hasAudio: output.hasAudio,
      audioCodec: output.audioCodec,
    });
    const ark = f.upstream.getMockImplementation()!;
    f.upstream.mockImplementation(async (url, options) => {
      const path = new URL(String(url)).pathname;
      const submit = options?.method === 'POST';
      const task_id = 'fixture-task';
      const video_url = 'https://video.fixture/render.mp4';
      if (path.startsWith('/kling/'))
        return Response.json({
          code: 0,
          data: submit
            ? { task_id }
            : {
                task_id,
                task_status: 'succeed',
                task_result: { videos: [{ url: video_url }] },
              },
        });
      if (path.startsWith('/happyhorse/') || path.startsWith('/wanxiang/'))
        return Response.json({
          output: submit ? { task_id } : { task_id, task_status: 'SUCCEEDED', video_url },
        });
      return ark(url, options);
    });
    const body = { requestId: randomUUID(), sceneKey, parameters: { sourceAssetId: assetId } };
    async function advance(id: string) {
      await vi.waitFor(
        async () => {
          const pending = await f.pool.query(
            "SELECT operation,state FROM mio_media_jobs WHERE state NOT IN ('succeeded','failed')",
          );
          expect(pending.rows).toEqual([]);
        },
        { interval: 10, timeout: 3000 },
      );
      await f.pool.query('UPDATE mio_video_executions SET next_query_at=now() WHERE job_id=$1', [
        id,
      ]);
      await f.runNext();
      return read(id);
    }
    async function submit() {
      const response = await f.postRequest(body);
      const job: VideoJobView = await response.json();
      expect(response.status, JSON.stringify(job)).toBe(202);
      expect(job).toMatchObject({ requestId: body.requestId, state: 'accepted' });
      await f.runNext();
      expect(f.upstream).not.toHaveBeenCalled();
      expect(await read(job.id)).toMatchObject({ state: 'accepted', stage: 'ready' });
      const inspected = await advance(job.id);
      if (inspected.stage === 'ready') await advance(job.id);
      return job;
    }
    async function read(id: string): Promise<VideoJobView> {
      const response = await f.get(id);
      expect(response.status).toBe(200);
      return response.json();
    }
    async function publish(id: string) {
      expect(await read(id)).toMatchObject({ state: 'submitted', outputs: [] });
      let job = await advance(id);
      for (let step = 0; step < 3 && job.stage === 'materializing'; step++) {
        expect(job.outputs.some((output) => output.assetId)).toBe(false);
        expect(await history()).toEqual([]);
        job = await advance(id);
      }
      return job;
    }
    async function history() {
      return (
        await f.pool.query(
          `SELECT asset_id,business_task_id,producer_kind,context_type,media_type,display_prompt,source_snapshot,width,height
         FROM mio_asset_history WHERE owner_id=$1`,
          [actor.userId],
        )
      ).rows;
    }
    async function outputHolders(id: string) {
      return (
        await f.pool.query(
          "SELECT asset_id FROM mio_asset_holders WHERE holder_type='video_output' AND holder_id=$1",
          [id],
        )
      ).rows;
    }
    async function checkFinal(created: VideoJobView, done: VideoJobView, prompt: string) {
      expect(done).toMatchObject({
        id: created.id,
        state: 'completed',
        outputs: [
          { status: 'registered', mediaType: 'video', width: output.width, height: output.height },
        ],
      });
      const resultId = done.outputs[0]!.assetId;
      expect(resultId).toBeTruthy();
      expect(resultId).not.toBe(assetId);
      const rows = await history();
      expect(rows).toMatchObject([
        {
          asset_id: resultId,
          business_task_id: created.id,
          producer_kind: 'video',
          context_type: 'workbench',
          media_type: 'video',
          display_prompt: null,
          source_snapshot: { sceneKey, parameters: { sourceAssetId: assetId } },
          width: output.width,
          height: output.height,
        },
      ]);
      expect(prompt.trim().length).toBeGreaterThan(0);
      const listed = await f.list();
      expect(listed.status).toBe(200);
      const list = await listed.json();
      expect(list.items).toMatchObject([{ id: created.id, state: 'completed' }]);
      const exposed = JSON.stringify([created, done, list, rows]);
      expect(exposed).not.toContain('providerPrompt');
      expect(exposed).not.toContain(prompt);
      expect(
        (await f.pool.query('SELECT id,raw_key,state FROM mio_assets WHERE id=$1', [assetId])).rows,
      ).toEqual([{ id: assetId, raw_key: key, state: 'ready' }]);
      expect(f.upstream.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET']);
      expect(worker.commands[0]).toMatchObject({
        operation: 'media.probe',
        parameters: { sourceRanges: true },
        inputs: [{ assetId, key }],
      });
      expect(await outputHolders(created.id)).toEqual([]);
      return resultId;
    }
    return {
      f,
      assetId,
      key,
      body,
      submit,
      advance,
      publish,
      read,
      history,
      outputHolders,
      checkFinal,
      commands: worker.commands,
    };
  }

  async function libraryTurn(
    { f, assetId }: Awaited<ReturnType<typeof setup>>,
    operation: string,
    parameters: object,
  ) {
    const itemId = randomUUID();
    await f.pool.query(
      `WITH item AS (
        INSERT INTO mio_personal_items(id,owner_id,name,asset_id,media_type,source)
        VALUES ($1,$2,'original.mp4',$3,'video','{"kind":"test"}') RETURNING *
      )
      INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      SELECT owner_id,asset_id,'personal_item',id::text FROM item`,
      [itemId, actor.userId, assetId],
    );
    const library = createAssetLibraryService(
      new AssetLibraryStore(f.pool, {
        materials: false,
        derivatives: false,
        automaticDerivatives: false,
      }),
      { ...f.objects, originalUrl: (key) => 'https://cos.fixture/' + key },
      false,
    );
    const creation = await createCreationService(
      f.pool,
      {
        createImage: async () => {
          throw new Error('unexpected image call');
        },
      },
      f.service,
      {
        workbenchJobs: async () => {
          throw new Error('unexpected audio call');
        },
      },
      library,
      f.objects,
    );
    const handler = createCreationHandler(creation, async () => actor, [origin]);
    const body = {
      requestId: randomUUID(),
      kind: 'media.edit',
      input: { operation, source: { type: 'library_item', assetId, itemId }, parameters },
    };
    const url = '/api/v1/creation/turns';
    const submit = (value: object) =>
      send(
        handler,
        'POST',
        url,
        { origin, 'content-type': 'application/json' },
        JSON.stringify(value),
      );
    return { handler, body, url, submit };
  }

  async function runSubtitle(t: Awaited<ReturnType<typeof setup>>, id: string, steps = 85) {
    const { f } = t;
    for (let step = 0; step < steps; step++) {
      const parent = await t.read(id);
      if (parent.stage === 'done') return parent;
      await vi.waitFor(
        async () => {
          const { rows } = await f.pool.query(
            "SELECT operation,state,error_code FROM mio_media_jobs WHERE state NOT IN ('succeeded','failed','reconciling')",
          );
          expect(rows).toEqual([]);
        },
        { interval: 8, timeout: 3000 },
      );
      const { rows } = await f.pool.query(
        `SELECT j.id,j.state,e.phase,e.claim_id FROM mio_video_jobs j JOIN mio_video_executions e ON e.job_id=j.id
          WHERE j.parent_job_id=$1 AND e.phase<>'done'`,
        [id],
      );
      expect(rows.length).toBeLessThanOrEqual(2);
      expect(rows.every((r) => r.claim_id === null)).toBe(true);
      // Give the parent a chance to fill both slots before polling either upstream task.
      const busy = rows.length === 1 && rows[0].phase === 'waiting' && step % 3 !== 0;
      await f.pool.query(
        `UPDATE mio_video_executions SET next_query_at=CASE WHEN job_id=$1 THEN now() ELSE now()+interval '2 seconds' END
         WHERE phase<>'done'`,
        [!busy && rows.length ? rows[0].id : id],
      );
      await f.runNext();
    }
    throw new Error('subtitle pipeline did not settle');
  }

  it.each([400, 503])(
    'drains the sibling slice without another POST after child HTTP %i',
    async (status) => {
      const source = measuredVideo(24, 854, 480, false);
      const t = await setup(subtitles, source, source, 'success', [happyHorse], []);
      const { f } = t;
      f.upstream.mockResolvedValueOnce(Response.json({ error: 'rejected' }, { status }));
      const { id } = await t.submit();
      for (let step = 0; step < 12; step++) {
        await t.advance(id);
        if (
          (await f.pool.query('SELECT id FROM mio_video_jobs WHERE parent_job_id=$1', [id]))
            .rowCount
        )
          break;
      }
      const child = await f.runNext();
      expect(child.parent_job_id).toBe(id);
      if (status === 503) {
        await f.pool.query('UPDATE mio_video_executions SET async_deadline=now() WHERE job_id=$1', [
          child.id,
        ]);
      }
      const done = await runSubtitle(t, id);
      expect(f.upstream.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
      expect(
        (await f.pool.query('SELECT id FROM mio_video_jobs WHERE parent_job_id=$1', [id])).rows,
      ).toEqual([{ id: child.id }]);
      expect(t.commands.filter((c) => c.operation === 'video.slice')).toHaveLength(2);
      const { rows } = await f.pool.query(
        "SELECT checkpoint#>'{subtitlePipeline,chunks}' AS chunks FROM mio_video_executions WHERE job_id=$1",
        [id],
      );
      expect(rows[0].chunks).toMatchObject([
        { state: 'failed', childJobId: child.id },
        { state: 'pending', sliceAssetId: expect.any(String) },
      ]);
      expect(done).toMatchObject({
        state: status === 503 ? 'unknown' : 'failed',
        error: { code: status === 503 ? 'VIDEO_SUBMISSION_UNKNOWN' : 'VIDEO_REJECTED' },
        recovery: { available: false },
        outputs: [],
      });
      expect((await f.recover(id)).status).toBe(409);
      expect(
        (
          await f.pool.query(
            "SELECT asset_id FROM mio_asset_holders WHERE holder_type='video_input' AND holder_id=$1",
            [id],
          )
        ).rows,
      ).toEqual([]);
    },
  );

  it('retains a late slice for HTTP recovery without submitting it after a sibling failure', async () => {
    const source = measuredVideo(36, 854, 480, false);
    const t = await setup(subtitles, source, source, 'success', [happyHorse], []);
    const { f } = t;
    // Delay visibility of slice 1 until slice 0 has been verified and slice 2 dispatched.
    const media = f.transports.media!;
    const find = media.findForBusiness;
    const slices = () => t.commands.filter((c) => c.operation === 'video.slice');
    let delayedLastSlice = false;
    vi.spyOn(media, 'findForBusiness').mockImplementation(async (...args) => {
      const job = await find(...args);
      if (job && job.jobId === slices()[1]?.jobId && slices().length < 3)
        return { ...job, status: 'running', outputs: [] };
      if (job && job.jobId === slices()[2]?.jobId && !delayedLastSlice) {
        delayedLastSlice = true;
        return { ...job, status: 'running', outputs: [] };
      }
      return job;
    });
    const upstream = f.upstream.getMockImplementation()!;
    const posts: string[] = [];
    f.upstream.mockImplementation(async (url, init) => {
      if (init?.method === 'POST') {
        posts.push(JSON.parse(String(init.body)).input.media[0].url);
        if (posts.length === 2) return Response.json({ error: 'rejected' }, { status: 400 });
      }
      return upstream(url, init);
    });
    const { id } = await (await f.postRequest(t.body)).json();
    expect(await runSubtitle(t, id)).toMatchObject({
      state: 'failed',
      recovery: { available: true },
    });
    expect(posts).toHaveLength(2);
    expect(delayedLastSlice).toBe(true);
    const chunks = async () =>
      (
        await f.pool.query(
          "SELECT checkpoint#>'{subtitlePipeline,chunks}' AS chunks FROM mio_video_executions WHERE job_id=$1",
          [id],
        )
      ).rows[0].chunks;
    const before = await chunks();
    expect(before).toMatchObject([
      { state: 'staged_verified' },
      { state: 'failed' },
      { state: 'pending', sliceAssetId: expect.any(String) },
    ]);
    expect(before[2]).not.toHaveProperty('childJobId');
    expect(
      (
        await f.pool.query(
          "SELECT asset_id FROM mio_asset_holders WHERE holder_type='video_input' AND holder_id=$1 AND asset_id=$2",
          [id, before[2].sliceAssetId],
        )
      ).rowCount,
    ).toBe(1);
    expect((await f.recover(id)).status).toBe(202);
    expect(await runSubtitle(t, id)).toMatchObject({ state: 'completed' });
    expect((await chunks())[2]).toMatchObject({
      state: 'staged_verified',
      sliceAssetId: before[2].sliceAssetId,
      childRequestId: before[2].childRequestId,
    });
    expect(slices()).toHaveLength(3);
    expect(posts).toEqual([
      expect.stringContaining(slices()[0]!.jobId),
      expect.stringContaining(slices()[1]!.jobId),
      posts[1],
      expect.stringContaining(slices()[2]!.jobId),
    ]);
  }, 30_000);

  it('resumes only the failed subtitle slice via HTTP and publishes one verified history and card', async () => {
    const source = measuredVideo(25, 854, 480, true);
    source.sourceRanges!.video = { start: 0.5, end: 24.5 };
    const t = await setup(
      subtitles,
      source,
      measuredVideo(24, 854, 480, true),
      'success',
      [happyHorse],
      [12.5],
    );
    const { f } = t;
    const { body, submit } = await libraryTurn(t, subtitles, {
      region: { x: 0.2, y: 0.8, width: 0.6, height: 0.1 },
    });
    const response = await submit(body);
    expect(response.status, response.body).toBe(202);
    const {
      turn: { taskId: id },
    } = JSON.parse(response.body);
    const posts: string[] = [];
    f.upstream.mockImplementation(async (url, opts) => {
      if (opts?.method === 'POST') {
        const payload = JSON.parse(String(opts.body));
        expect(payload.input.prompt).toContain('20.0%〜80.0%');
        expect(payload.parameters.audio_setting).toBe('origin');
        posts.push(payload.input.media[0].url);
        return Response.json({ output: { task_id: 'subtitle-' + posts.length } });
      }
      const task_id = new URL(String(url)).pathname.split('/').at(-1);
      return Response.json({
        output:
          task_id === 'subtitle-2'
            ? { task_id, task_status: 'FAILED', message: 'fixture rejected' }
            : {
                task_id,
                task_status: 'SUCCEEDED',
                video_url: 'https://video.fixture/render.mp4',
              },
      });
    });
    const failed = await runSubtitle(t, id);
    expect(failed).toMatchObject({ state: 'failed', recovery: { available: true }, outputs: [] });
    expect(posts).toHaveLength(2);
    expect(await t.history()).toEqual([]);
    const replay = await submit(body);
    expect(JSON.parse(replay.body).turn.cards).toMatchObject([
      { status: 'failed', recoverable: true },
    ]);
    expect(replay.body).not.toMatch(
      /chunks|childJobId|subtitlePipeline|stagedAssetId|estimatedCost/,
    );
    const {
      rows: [{ chunks }],
    } = await f.pool.query(
      "SELECT checkpoint#>'{subtitlePipeline,chunks}' AS chunks FROM mio_video_executions WHERE job_id=$1",
      [id],
    );
    expect(chunks).toMatchObject([
      { state: 'staged_verified', stagedAssetId: expect.any(String) },
      { state: 'failed' },
    ]);
    const first = chunks[0],
      second = chunks[1];
    await new StorageAccounting(f.pool, () => defaultStoragePolicy).reconcileOwner(actor.userId);
    expect(
      (
        await f.pool.query('SELECT holder_id FROM mio_asset_holders WHERE asset_id=$1', [
          first.stagedAssetId,
        ])
      ).rows,
    ).toEqual([{ holder_id: id }]);
    const gc = createMediaAssetGc(new AccountDomainStore(f.pool), f.objects, [], false);
    expect(await gc.inspect(actor.userId, first.stagedAssetId)).toBeNull();
    expect(await gc.inspect(actor.userId, second.sliceAssetId)).toBeNull();
    expect((await f.get(first.childJobId)).status).toBe(404);
    expect((await f.recover(second.childJobId)).status).toBe(404);
    expect((await f.recover(id, {}, 'other')).status).toBe(404);
    expect((await f.recover(id)).status).toBe(202);
    expect((await f.recover(id)).status).toBe(202);
    const done = await runSubtitle(t, id);
    expect(done).toMatchObject({
      state: 'completed',
      outputs: [{ hasAudio: true, width: 854, height: 480, durationSeconds: 24 }],
    });
    expect(await gc.inspect(actor.userId, first.stagedAssetId)).toMatchObject({
      assetId: first.stagedAssetId,
    });
    expect(posts).toEqual([posts[0], posts[1], posts[1]]);
    expect(posts[0]).not.toEqual(posts[1]);
    const children = await f.pool.query(
      'SELECT request_id,command FROM mio_video_jobs WHERE parent_job_id=$1 ORDER BY created_at',
      [id],
    );
    expect(children.rows).toHaveLength(3);
    expect(children.rows[2].request_id).not.toBe(second.childRequestId);
    expect(
      children.rows.every(
        (r) => r.command.history.publish === false && !r.command.upscale.fallbacks.length,
      ),
    ).toBe(true);
    expect(t.commands.filter((c) => c.operation === 'video.slice')).toMatchObject([
      { parameters: { startSeconds: 0.5, endSeconds: 12.5 } },
      { parameters: { startSeconds: 12.5, endSeconds: 24.5 } },
    ]);
    expect(t.commands.filter((c) => c.operation === 'video.concat')).toMatchObject([
      {
        parameters: { streamCopy: false, width: 854, height: 480, targetDurations: [12, 12] },
        inputs: [{ assetId: first.stagedAssetId }, { assetId: expect.any(String) }],
      },
    ]);
    expect(t.commands.filter((c) => c.operation === 'audio.remux')).toMatchObject([
      {
        parameters: { sourceDurationSeconds: 24 },
        inputs: [{ assetId: expect.any(String) }, { assetId: t.assetId }],
      },
    ]);
    expect((await f.pool.query('SELECT job_id FROM mio_video_outputs')).rows).toEqual([
      { job_id: id },
    ]);
    expect(
      (
        await f.pool.query(
          "SELECT holder_type FROM mio_asset_holders WHERE holder_type IN ('video_input','video_output','media:result','media:input')",
        )
      ).rows,
    ).toEqual([]);
    expect(await t.history()).toMatchObject([
      { business_task_id: id, asset_id: done.outputs[0]!.assetId },
    ]);
    const list = await (await f.list()).json();
    expect(list.items).toMatchObject([{ id }]);
    expect(JSON.stringify([failed, done, list])).not.toMatch(
      /chunk|staged|childJob|estimatedCost/i,
    );
    expect(JSON.parse((await submit(body)).body).turn.cards).toMatchObject([
      { status: 'ready', assetId: done.outputs[0]!.assetId },
    ]);
  }, 30000);

  it.each(['silent', 'truncated', 'lost audio', 'wrong size'] as const)(
    'checks the final subtitle film for %s before publication',
    async (reason) => {
      const source = measuredVideo(35, 854, 480, reason !== 'silent');
      const final = measuredVideo(
        reason === 'truncated' ? 34.64 : 35,
        reason === 'wrong size' ? 852 : 854,
        480,
        reason !== 'silent' && reason !== 'lost audio',
      );
      const t = await setup(subtitles, source, final, 'success', [happyHorse], [10]);
      const response = await t.f.postRequest(t.body);
      expect(response.status).toBe(202);
      const { id } = await response.json();
      const done = await runSubtitle(t, id);
      expect(t.commands.filter((c) => c.operation === 'video.slice')).toHaveLength(3);
      expect(t.commands.filter((c) => c.operation === 'audio.remux')).toHaveLength(
        source.hasAudio ? 1 : 0,
      );
      if (reason === 'silent') {
        expect(done).toMatchObject({
          state: 'completed',
          outputs: [{ hasAudio: false, durationSeconds: 35 }],
        });
        expect(await t.history()).toHaveLength(1);
      } else {
        expect(done).toMatchObject({
          state: 'failed',
          error: { code: 'VIDEO_UPSCALE_OUTPUT_INVALID' },
          outputs: [],
          recovery: { available: true },
        });
        expect(await t.history()).toEqual([]);
      }
    },
    30000,
  );

  it('reconciles an unreadable private subtitle manifest once on the original attempt', async () => {
    const source = measuredVideo(24, 854, 480, false);
    const t = await setup(subtitles, source, source, 'success', [happyHorse], 'reconcile');
    const { id } = await (await t.f.postRequest(t.body)).json();
    expect(await runSubtitle(t, id)).toMatchObject({ state: 'completed' });
    const scenes = t.commands.filter((c) => c.operation === 'scenes.detect');
    expect(scenes).toHaveLength(1);
    expect(
      (await t.f.pool.query('SELECT job_id,attempt_id,action FROM mio_media_controls')).rows,
    ).toEqual([{ job_id: scenes[0]!.jobId, attempt_id: scenes[0]!.attemptId, action: 'recover' }]);
  }, 30_000);

  it('fails a subtitle job with a persistently missing scene list without any generation POST', async () => {
    const source = measuredVideo(24, 854, 480, true);
    const t = await setup(subtitles, source, source, 'success', [happyHorse], 'missing');
    const { id } = await (await t.f.postRequest(t.body)).json();
    expect(await runSubtitle(t, id)).toMatchObject({
      state: 'failed',
      outputs: [],
      error: { code: 'VIDEO_UPSCALE_SOURCE_INVALID' },
      recovery: { available: false },
    });
    expect(t.f.upstream).not.toHaveBeenCalled();
    expect(t.commands.map((c) => c.operation)).toEqual(['media.probe', 'scenes.detect']);
    expect(
      (
        await t.f.pool.query(
          "SELECT state,error_code FROM mio_media_jobs WHERE operation='scenes.detect'",
        )
      ).rows,
    ).toEqual([{ state: 'failed', error_code: 'MEDIA_MANIFEST_MISMATCH' }]);
    expect(
      (
        await t.f.pool.query(
          "SELECT holder_id FROM mio_asset_holders WHERE holder_type IN ('video_input','media:input')",
        )
      ).rows,
    ).toEqual([]);
  }, 30_000);

  it('drives 65 subtitle chunks through two leaf batches and a stream-copy root', async () => {
    const source = measuredVideo(65 * 14.5, 854, 480, false);
    const t = await setup(subtitles, source, source, 'success', [happyHorse], []);
    const { id } = await (await t.f.postRequest(t.body)).json();
    const done = await runSubtitle(t, id, 800);
    expect(done).toMatchObject({
      state: 'completed',
      outputs: [{ durationSeconds: 942.5, hasAudio: false }],
    });
    expect(t.f.upstream.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(65);
    expect(
      t.commands
        .filter((c) => c.operation === 'video.concat')
        .map((c) => [c.inputs.length, c.parameters.streamCopy]),
    ).toEqual([
      [63, false],
      [2, false],
      [2, true],
    ]);
    expect(t.commands.some((c) => c.operation === 'audio.remux')).toBe(false);
    expect((await t.f.pool.query('SELECT job_id FROM mio_video_outputs')).rows).toEqual([
      { job_id: id },
    ]);
  }, 90_000);

  it('keeps a global slot for subtitle children even when the owner is at the top-level limit', async () => {
    const source = measuredVideo(24, 854, 480, false);
    const t = await setup(subtitles, source, source, 'success', [happyHorse], []);
    const { f } = t;
    await f.pool.query(
      `INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state)
       SELECT gen_random_uuid(),gen_random_uuid()::text,gen_random_uuid(),'fixture',
         '{"request":{"sceneKey":"video.subtitle_remove"}}','accepted' FROM generate_series(1,48)`,
    );
    const { id } = await (await f.postRequest(t.body)).json();
    const blocked = await f.postRequest({ ...t.body, requestId: randomUUID() });
    expect(blocked.status).toBe(429);
    await f.pool.query(
      `UPDATE mio_video_jobs SET owner_id=$1 WHERE id IN
        (SELECT id FROM mio_video_jobs WHERE input_hash='fixture' LIMIT 4)`,
      [actor.userId],
    );
    expect(await runSubtitle(t, id)).toMatchObject({ state: 'completed' });
    expect(t.f.upstream.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2);
  }, 30_000);

  it('resumes a subtitle result download on the original child without another POST', async () => {
    const source = measuredVideo(24, 854, 480, false);
    const t = await setup(subtitles, source, source, 'success', [happyHorse], []);
    const { f } = t;
    // The first child has a valid upstream result but exhausts its storage attempts.
    for (let i = 0; i < 3; i++) f.probe.mockRejectedValueOnce(new Error('VIDEO_PROBE_FAILED'));
    const { id } = await (await f.postRequest(t.body)).json();
    expect(await runSubtitle(t, id)).toMatchObject({
      state: 'failed',
      error: { code: 'VIDEO_MATERIALIZATION_FAILED' },
      recovery: { available: true },
    });
    const children = async () =>
      (
        await f.pool.query(
          'SELECT id,request_id FROM mio_video_jobs WHERE parent_job_id=$1 ORDER BY id',
          [id],
        )
      ).rows;
    const before = await children();
    expect(before).toHaveLength(1);
    const posts = () => f.upstream.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts()).toHaveLength(1);
    const {
      rows: [{ chunks }],
    } = await f.pool.query(
      "SELECT checkpoint#>'{subtitlePipeline,chunks}' AS chunks FROM mio_video_executions WHERE job_id=$1",
      [id],
    );
    expect(chunks).toMatchObject([
      {
        state: 'failed',
        errorCode: 'VIDEO_MATERIALIZATION_FAILED',
        childJobId: before[0].id,
        childRequestId: before[0].request_id,
        sliceAssetId: expect.any(String),
      },
      { state: 'pending', sliceAssetId: expect.any(String) },
    ]);
    const heldInputs = async () =>
      (
        await f.pool.query(
          "SELECT asset_id FROM mio_asset_holders WHERE holder_type='video_input' AND holder_id=$1",
          [id],
        )
      ).rows.map((row) => row.asset_id);
    await new StorageAccounting(f.pool, () => defaultStoragePolicy).reconcileOwner(actor.userId);
    expect(await heldInputs()).toEqual(
      expect.arrayContaining([t.assetId, chunks[0].sliceAssetId, chunks[1].sliceAssetId]),
    );
    const gc = createMediaAssetGc(new AccountDomainStore(f.pool), f.objects, [], false);
    expect(await gc.inspect(actor.userId, chunks[1].sliceAssetId)).toBeNull();

    expect((await f.recover(id)).status).toBe(202);
    expect(await runSubtitle(t, id)).toMatchObject({ state: 'completed' });
    const after = await children();
    expect(after).toHaveLength(2);
    expect(after).toContainEqual(before[0]);
    expect(posts()).toHaveLength(2);
    expect(t.commands.filter((c) => c.operation === 'video.slice')).toHaveLength(2);
    expect(await heldInputs()).toEqual([]);
  }, 30_000);

  it('cleans subtitle children before their parent across account deletion batches', async () => {
    const f = await assetHttpFixture();
    onTestFinished(f.close);
    const domain = new AccountDomainStore(f.pool);
    const gc = createAssetGc(domain, f.objects, false);
    const id = '00000000-0000-4000-8000-000000000001';
    await f.pool.query(generationSchemaSQL);
    await f.pool.query(
      "INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state) VALUES($1,$2,$1,'fixture','{}','completed')",
      [id, actor.userId],
    );
    await f.pool.query(
      `WITH children AS (
      INSERT INTO mio_video_jobs(id,parent_job_id,owner_id,request_id,input_hash,command,state)
      SELECT gen_random_uuid(),$1,$2,gen_random_uuid(),'fixture','{}','completed' FROM generate_series(1,26) RETURNING id)
      INSERT INTO mio_video_executions(job_id,phase,snapshot) SELECT id,'done','{}' FROM children`,
      [id, actor.userId],
    );
    await domain.closeAccount(actor.userId, new Date());
    const batch = () =>
      deleteGenerationFiles(
        domain,
        gc,
        actor.userId,
        f.directory,
        new AbortController().signal,
        async () => {},
      );
    const first = await batch();
    expect(first.videos).toHaveLength(25);
    expect(first.videos).not.toContain(id);
    expect(await deleteGenerationRows(domain, actor.userId, first)).toEqual({
      remaining: 2,
      done: false,
    });
    const second = await batch();
    expect(second.videos[1]).toBe(id);
    expect(await deleteGenerationRows(domain, actor.userId, second)).toEqual({
      remaining: 0,
      done: true,
    });
  });

  it.each([
    [hd, 'video.upscale', { resolution: '1080p' }],
    [uhd, 'video.upscale', { resolution: '4k' }],
    [subtitles, 'video.subtitle_remove', {}],
    [subtitles, 'video.subtitle_remove', { region: { x: 0.2, y: 0.8, width: 0.6, height: 0.1 } }],
  ] as const)(
    'runs a library edit through the creation endpoint and %s with %j %j',
    async (sceneKey, operation, parameters) => {
      const source = sceneKey === subtitles ? measuredVideo(4.5, 1920, 1080, true) : sourceVideo;
      const output =
        sceneKey === uhd
          ? measuredVideo(4.5, 3840, 2160, false)
          : measuredVideo(4.5, 1920, 1080, true);
      const t = await setup(sceneKey, source, output);
      const { f, assetId } = t;
      const { handler, body, url, submit } = await libraryTurn(t, operation, parameters);
      if ('region' in parameters) {
        const invalid = await submit({
          ...body,
          input: { ...body.input, parameters: { region: { ...parameters.region, height: 0.25 } } },
        });
        expect(invalid.status).toBe(400);
        expect(JSON.parse(invalid.body).error.code).toBe('BODY_INVALID');
        expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rows).toEqual([]);
      }
      const accepted = await submit(body);
      expect(accepted.status, accepted.body).toBe(202);
      const { turn, session } = JSON.parse(accepted.body);
      expect(session.sessionType).toBe('daily_edit');
      expect(turn).toMatchObject({
        taskKind: 'video',
        mediaType: 'video',
        state: 'accepted',
        input: body.input,
      });
      expect(turn.input).not.toHaveProperty('modelRef');
      const created = await t.read(turn.taskId);
      await f.runNext();
      expect(f.upstream).not.toHaveBeenCalled();
      await t.advance(created.id);
      const done = await t.publish(created.id);
      const payload = JSON.parse(String(f.upstream.mock.calls[0]![1]?.body));
      const prompt = sceneKey === uhd ? payload.content[0].text : payload.input.prompt;
      if (sceneKey === subtitles) {
        expect(done.mode).toBe('video_edit');
        expect(payload).toMatchObject({
          model: happyHorse,
          input: { media: [{ type: 'video', url: expect.stringContaining(t.key) }] },
          parameters: { audio_setting: 'origin', resolution: '1080P' },
        });
        expect(prompt).toContain('仅清除指定区域内随对白出现的字幕主体、描边、阴影及发光效果');
        expect(prompt).toContain('保留区域外所有画面');
        expect(prompt).not.toContain('一并清除');
        expect(prompt).toContain(
          'region' in parameters
            ? '横向 20.0%〜80.0%，纵向 80.0%〜90.0%'
            : '横向 0.0%〜100.0%，纵向 65.0%〜100.0%',
        );
        expect(t.commands.map((c) => c.operation)).toEqual(['media.probe', 'media.probe']);
        expect(done.outputs[0]?.hasAudio).toBe(true);
      } else expect(prompt).toContain(sceneKey === hd ? '1080P' : '4K');
      const finalId = await t.checkFinal(created, done, prompt);
      const [history] = await t.history();
      if (sceneKey === subtitles)
        expect(history.source_snapshot.parameters).toEqual({
          sourceAssetId: assetId,
          ...parameters,
        });
      const replay = await submit(body);
      expect(replay.status).toBe(202);
      expect(JSON.parse(replay.body)).toMatchObject({
        session: { id: session.id },
        turn: {
          id: turn.id,
          taskId: created.id,
          state: 'completed',
          cards: [{ status: 'ready', historyId: expect.any(String), assetId: finalId }],
        },
      });
      const lookup = await send(handler, 'GET', url + '/by-request/' + body.requestId, { origin });
      expect(lookup.status).toBe(200);
      expect(JSON.parse(lookup.body)).toEqual(JSON.parse(replay.body));
      expect(lookup.body).not.toContain(prompt);
      expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rows).toEqual([
        { id: created.id },
      ]);
      expect(await t.history()).toHaveLength(1);
    },
  );

  it.each([429, 503])('defers the same source probe after media HTTP %i', async (status) => {
    const t = await setup(hd, sourceVideo, resultVideo);
    const create = vi
      .spyOn(t.f.transports.media!, 'createForBusiness')
      .mockRejectedValueOnce(new HttpError(status, 'MEDIA_BUSY'));
    const response = await t.f.postRequest(t.body);
    expect(response.status).toBe(202);
    const { id } = (await response.json()) as VideoJobView;
    await t.f.runNext();
    expect(await t.read(id)).toMatchObject({ state: 'accepted', stage: 'ready' });
    const deferred = await t.f.pool.query(
      'SELECT claim_id,next_query_at IS NOT NULL AS deferred FROM mio_video_executions WHERE job_id=$1',
      [id],
    );
    expect(deferred.rows).toEqual([{ claim_id: null, deferred: true }]);
    expect(t.f.upstream).not.toHaveBeenCalled();
    expect(await t.advance(id)).toMatchObject({ state: 'accepted', stage: 'ready' });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]![1]).toEqual(create.mock.calls[0]![1]);
    expect(t.f.upstream).not.toHaveBeenCalled();
    expect(await t.advance(id)).toMatchObject({ state: 'submitted' });
    expect(t.f.upstream.mock.calls.map(([, options]) => options?.method)).toEqual(['POST']);
  });

  it('does not retry a permanent media probe refusal', async () => {
    const t = await setup(hd, sourceVideo, resultVideo);
    vi.spyOn(t.f.transports.media!, 'createForBusiness').mockRejectedValueOnce(
      new HttpError(400, 'MEDIA_INPUT_INVALID'),
    );
    const response = await t.f.postRequest(t.body);
    const { id } = (await response.json()) as VideoJobView;
    await t.f.runNext();
    expect(await t.read(id)).toMatchObject({ state: 'rejected', stage: 'done' });
    expect(t.f.upstream).not.toHaveBeenCalled();
  });

  it.each([subtitles, uhd] as const)(
    'keeps the silent %s trim under media:result until publication',
    async (scene) => {
      const t = await setup(
        scene,
        measuredVideo(4.5, 854, 480, false),
        measuredVideo(4.71, 1920, 1078, false),
      );
      const { id } = await t.submit();
      const { pool } = t.f;
      for (let step = 0; step < 4; step++) {
        await t.advance(id);
        if (
          (await pool.query("SELECT id FROM mio_media_jobs WHERE operation='video.trim'")).rowCount
        )
          break;
      }
      const held = await vi.waitFor(async () => {
        const { rows } = await pool.query(
          `SELECT j.business_context,h.asset_id FROM mio_media_jobs j
           JOIN mio_asset_holders h ON h.holder_id=j.id::text AND h.holder_type='media:result'
           WHERE j.operation='video.trim' AND j.state='succeeded'`,
        );
        expect(rows).toHaveLength(1);
        return rows[0];
      });
      expect(held.business_context).toEqual({
        publish: false,
        output: { role: 'primary' },
        ...(scene === subtitles ? { settleInvalidManifest: true } : {}),
      });
      expect(await t.advance(id)).toMatchObject({
        state: 'completed',
        outputs: [{ assetId: held.asset_id }],
      });
      expect(
        (await pool.query("SELECT 1 FROM mio_asset_holders WHERE holder_type='media:result'"))
          .rowCount,
      ).toBe(0);
    },
  );

  it('settles a corrupt silent subtitle trim manifest after one recheck of the original result', async () => {
    const t = await setup(
      subtitles,
      measuredVideo(4.5, 854, 480, false),
      measuredVideo(4.71, 854, 480, false),
    );
    const { f } = t;
    const head = f.objects.head.getMockImplementation()!;
    let checks = 0;
    f.objects.head.mockImplementation(async (key, signal) => {
      const meta = await head(key, signal);
      const trim = t.commands.find((c) => c.operation === 'video.trim');
      if (trim && key.endsWith(trim.attemptId + '/manifest.json')) {
        checks++;
        return { ...meta, sha256: '0'.repeat(64) };
      }
      return meta;
    });
    const { id } = await t.submit();
    const done = await runSubtitle(t, id, 12);
    expect(done).toMatchObject({
      state: 'failed',
      outputs: [],
      error: { code: 'VIDEO_UPSCALE_POSTPROCESS_FAILED' },
    });
    expect(checks).toBe(2);
    const trims = t.commands.filter((c) => c.operation === 'video.trim');
    expect(trims).toHaveLength(1);
    expect(
      (
        await f.pool.query(
          'SELECT state,error_code,business_context FROM mio_media_jobs WHERE id=$1',
          [trims[0]!.jobId],
        )
      ).rows,
    ).toEqual([
      {
        state: 'failed',
        error_code: 'MEDIA_MANIFEST_MISMATCH',
        business_context: {
          publish: false,
          output: { role: 'primary' },
          settleInvalidManifest: true,
        },
      },
    ]);
    expect(
      (await f.pool.query('SELECT job_id,attempt_id,action FROM mio_media_controls')).rows,
    ).toEqual([{ job_id: trims[0]!.jobId, attempt_id: trims[0]!.attemptId, action: 'recover' }]);
    expect(await t.history()).toEqual([]);
    expect(f.upstream.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  }, 30_000);

  it('rejects invalid subtitle MP4 before staging without public output placeholders', async () => {
    const t = await setup(subtitles, sourceVideo, resultVideo);
    t.f.probe.mockRejectedValueOnce(new Error('VIDEO_SOURCE_INVALID'));
    const { id } = await t.submit();
    expect(await t.publish(id)).toMatchObject({
      state: 'failed',
      error: { code: 'VIDEO_UPSCALE_OUTPUT_INVALID' },
      outputs: [],
    });
    expect(await t.history()).toEqual([]);
  });

  it('rejects short subtitle footage using only the picture range and never submits it', async () => {
    const source = measuredVideo(18, 854, 480, true);
    source.sourceRanges!.video = { start: 1, end: 3.98 };
    const t = await setup(subtitles, source, resultVideo);
    const { id } = await t.submit();
    expect(await t.read(id)).toMatchObject({
      state: 'rejected',
      error: { code: 'VIDEO_UPSCALE_DURATION_UNSUPPORTED' },
    });
    expect(t.f.upstream).not.toHaveBeenCalled();
  });

  it.each([2.99, 15.01])(
    'keeps the inclusive %ss subtitle boundary on the single path',
    async (seconds) => {
      const source = measuredVideo(seconds, 854, 480, true);
      const t = await setup(subtitles, source, source);
      const { id } = await t.submit();
      expect(await t.publish(id)).toMatchObject({
        state: 'completed',
        outputs: [{ hasAudio: true }],
      });
      expect(t.commands.map((c) => c.operation)).toEqual(['media.probe', 'media.probe']);
    },
  );

  it('waits for the original subtitle child receipt after 503 and never retries its POST', async () => {
    const source = measuredVideo(16, 854, 480, false);
    const t = await setup(
      subtitles,
      source,
      source,
      'success',
      [happyHorse, 'happyhorse-1.1-video-edit'],
      [],
    );
    const { f } = t;
    f.upstream.mockResolvedValueOnce(Response.json({ error: 'unavailable' }, { status: 503 }));
    const { id } = await t.submit();
    // Make the parent due only until it has committed its first child.
    for (let step = 0; step < 12; step++) {
      await t.advance(id);
      if (
        (await f.pool.query('SELECT 1 FROM mio_video_jobs WHERE parent_job_id=$1', [id])).rowCount
      )
        break;
    }
    await f.runNext();
    const {
      rows: [child],
    } = await f.pool.query(
      'SELECT id,request_id,state,error_code FROM mio_video_jobs WHERE parent_job_id=$1',
      [id],
    );
    expect(child).toMatchObject({ state: 'unknown', error_code: 'VIDEO_SUBMISSION_UNKNOWN' });
    await t.advance(id);
    await t.advance(id);
    expect(f.upstream).toHaveBeenCalledTimes(1);
    expect(
      await f.receipts.record(
        {
          version: 1,
          ownerId: actor.userId,
          jobId: child.id,
          requestId: child.request_id,
          upstreamTaskId: 'fixture-task',
        },
        (receipt, replay) => f.execution.receive(receipt, replay),
      ),
    ).toBe(true);
    expect(await runSubtitle(t, id)).toMatchObject({ state: 'completed' });
    const posts = f.upstream.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(
      new Set(posts.map(([, init]) => JSON.parse(String(init!.body)).input.media[0].url)).size,
    ).toBe(2);
    expect(String(f.upstream.mock.calls[1]![0])).toContain('fixture-task');
  }, 30_000);

  it('keeps a subtitle 5xx on the original submission without a second POST', async () => {
    const t = await setup(subtitles, sourceVideo, resultVideo, 'success', [
      happyHorse,
      'happyhorse-1.1-video-edit',
    ]);
    expect(await t.f.provider.snapshotSceneVideo(actor, subtitles)).toHaveLength(2);
    t.f.upstream.mockResolvedValueOnce(Response.json({ error: 'unavailable' }, { status: 503 }));
    const { id } = await t.submit();
    expect(await t.read(id)).toMatchObject({ state: 'unknown', outputs: [] });
    const { rows } = await t.f.pool.query('SELECT command FROM mio_video_jobs WHERE id=$1', [id]);
    expect(rows[0].command.upscale.fallbacks).toEqual([]);
    expect(t.f.upstream).toHaveBeenCalledTimes(1);
    expect((await t.f.recover(id)).status).toBe(409);
  });

  it.each([
    [true, false, 4.5, 'audio.remux'],
    [true, true, 4.71, 'audio.remux'],
    [false, false, 4.71, 'video.trim'],
    [false, true, 4.5, 'invalid'],
    [true, true, 4.19, 'invalid'],
  ] as const)(
    'verifies subtitle audio %s -> %s and %ss before %s',
    async (audio, out, seconds, expected) => {
      const t = await setup(
        subtitles,
        measuredVideo(4.5, 854, 480, audio),
        measuredVideo(seconds, 854, 480, out),
      );
      const { id } = await t.submit();
      const done = await t.publish(id);
      if (expected === 'invalid') {
        expect(done).toMatchObject({
          state: 'failed',
          error: { code: 'VIDEO_UPSCALE_OUTPUT_INVALID' },
          outputs: [],
        });
        expect(await t.history()).toEqual([]);
      } else {
        expect(done).toMatchObject({
          state: 'completed',
          outputs: [{ hasAudio: audio, durationSeconds: 4.5 }],
        });
        expect(t.commands.map((c) => c.operation)).toEqual([
          'media.probe',
          'media.probe',
          expected,
        ]);
      }
    },
  );

  it('accepts only a scene and owned ready video without exposing route controls', async () => {
    const { f, body } = await setup(hd, sourceVideo, resultVideo);
    for (const patch of [
      { modelRef: f.modelRef },
      { expectedCapabilitiesVersion: 'fixture' },
      { sceneKey: 'video.smart_upscale_720p' },
      {
        sceneKey: subtitles,
        parameters: { ...body.parameters, region: { x: 0.7, y: 0, width: 0.4, height: 1 } },
      },
      { parameters: { ...body.parameters, prompt: 'override' } },
      { parameters: { ...body.parameters, modelRef: f.modelRef } },
      { parameters: { sourceAssetId: 'not-a-uuid' } },
      { extra: true },
    ]) {
      const invalid = await f.postRequest({ ...body, ...patch });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: { code: 'VIDEO_INPUT_INVALID' } });
    }
    for (const ref of [await f.addAsset(randomUUID()), await f.addAsset(actor.userId, 'pending')]) {
      const missing = await f.postRequest({ ...body, parameters: { sourceAssetId: ref.assetId } });
      expect(missing.status).toBe(404);
    }
    const image = await f.addAsset();
    const invalid = await f.postRequest({ ...body, parameters: { sourceAssetId: image.assetId } });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: 'VIDEO_INPUT_INVALID' } });
    expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rows).toEqual([]);
    expect(f.upstream).not.toHaveBeenCalled();
  });

  it.each([
    [uhd, happyHorse, '4K'],
    [hd, 'happyhorse-1.0-t2v', '1080P'],
  ] as const)(
    'rejects an incompatible first ready route for %s before using a valid backup',
    async (scene, primary, label) => {
      const t = await setup(scene, sourceVideo, resultVideo, 'success', [primary, fallback]);
      const code = 'SCENE_MODEL_CAPABILITY_MISMATCH';
      expect((await t.f.provider.catalog(actor, 'video')).scenes[scene]).toEqual({
        available: false,
        reason: code,
      });
      const response = await t.f.postRequest(t.body);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: {
          code,
          message: `视频智能超清 ${label} 场景绑定的模型不支持该清晰度或视频超清能力，请联系管理员检查配置`,
        },
      });
      expect((await t.f.pool.query('SELECT id FROM mio_video_jobs')).rows).toEqual([]);
      expect(t.commands).toHaveLength(0);
      expect(t.f.upstream).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['wan3.0-video', { durations: [-1] }],
    [seedance, { durations: [4, 6], referenceDurations: [5] }],
    [seedance, { ratios: ['auto', '-16:9', '16:9:1'] }],
  ] as const)(
    'blocks an unusable format for %s in the catalog and before admission',
    async (primary, patch) => {
      const t = await setup(hd, sourceVideo, resultVideo, 'success', [primary, fallback]);
      await t.f.pool.query(
        `UPDATE mio_provider_model_routes SET param_spec=jsonb_set(param_spec,'{parameters}',
       (param_spec->'parameters') || $2::jsonb)
       WHERE raw_model_id=$1 AND operation='video.generate'`,
        [primary, JSON.stringify(patch)],
      );
      const code = 'SCENE_MODEL_CAPABILITY_MISMATCH';
      expect((await t.f.provider.catalog(actor, 'video')).scenes[hd]).toEqual({
        available: false,
        reason: code,
      });
      const response = await t.f.postRequest(t.body);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: { code, message: expect.stringContaining('1080P') },
      });
      expect((await t.f.pool.query('SELECT id FROM mio_video_jobs')).rows).toEqual([]);
      expect(t.commands).toHaveLength(0);
      expect(t.f.upstream).not.toHaveBeenCalled();
    },
  );

  it('excludes an unparseable ratio from the frozen chain and switches to a usable fallback on 429', async () => {
    const t = await setup(hd, sourceVideo, resultVideo, 'success', [
      happyHorse,
      seedance,
      fallback,
    ]);
    await t.f.pool.query(
      `UPDATE mio_provider_model_routes SET param_spec=jsonb_set(param_spec,'{parameters,ratios}','["16:9:1"]')
       WHERE raw_model_id=$1 AND operation='video.generate'`,
      [seedance],
    );
    const candidates = await t.f.provider.snapshotSceneVideo(actor, hd);
    expect(candidates.map((item) => item.modelId)).toEqual([happyHorse, fallback]);
    t.f.upstream.mockResolvedValueOnce(
      Response.json({ error: { message: 'busy' } }, { status: 429 }),
    );
    const { id } = await t.submit();
    expect((await t.publish(id)).state).toBe('completed');
    const posts = t.f.upstream.mock.calls.filter(([, opts]) => opts?.method === 'POST');
    expect(posts.map(([, opts]) => JSON.parse(String(opts?.body)).model)).toEqual([
      happyHorse,
      fallback,
    ]);
    expect(await t.history()).toHaveLength(1);
  });

  it.each([
    [fallback, 'video_ref'],
    ['video-kling-v3-omni', 'video_ref'],
    ['wan3.0-video', 'video_edit'],
  ])('remuxes a 1080P %s output without native audio preservation', async (model, mode) => {
    const t = await setup(hd, sourceVideo, resultVideo, 'success', [model]);
    if (model === 'wan3.0-video') {
      const resolve = t.f.transports.references!;
      t.f.transports.references = async (row, signal) => {
        await checkWanMedia(t.f.transports.media, row.owner_id, row.id, row.command, signal);
        return resolve(row, signal);
      };
    }
    const created = await t.submit();
    const done = await t.publish(created.id);
    expect(done.mode).toBe(mode);
    const payload = JSON.parse(String(t.f.upstream.mock.calls[0]![1]?.body));
    if (model === fallback)
      expect(payload).toMatchObject({
        model,
        resolution: '1080p',
        ratio: 'adaptive',
        duration: 5,
        generate_audio: false,
        watermark: true,
        content: [{ type: 'text' }, { type: 'video_url', role: 'reference_video' }],
      });
    else if (model === 'video-kling-v3-omni')
      expect(payload).toMatchObject({
        model_name: model,
        contents: [
          { type: 'prompt' },
          { type: 'feature_video', url: expect.stringContaining(t.key) },
        ],
        settings: { resolution: '1080p', duration: 5, aspect_ratio: '16:9', audio: 'off' },
      });
    else
      expect(payload).toMatchObject({
        model,
        input: { media: [{ type: 'reference_video', url: expect.stringContaining(t.key) }] },
        parameters: {
          resolution: '1080P',
          ratio: 'adaptive',
          duration: 5,
          audio: false,
          watermark: true,
        },
      });
    const prompt = payload.content?.[0].text ?? payload.contents?.[0].text ?? payload.input.prompt;
    expect(prompt).toContain('1080P');
    const finalId = await t.checkFinal(created, done, prompt);
    expect(t.commands.map((c) => c.operation)).toEqual([
      'media.probe',
      'media.probe',
      'audio.remux',
    ]);
    expect(t.commands[2]!.inputs[1]!.assetId).toBe(t.assetId);
    expect(t.commands[1]!.inputs[0]!.assetId).not.toBe(finalId);
  });

  it('passes a 130ms short 1920x1078 HappyHorse edit through without output probing', async () => {
    const t = await setup(hd, sourceVideo, measuredVideo(4.37, 1920, 1078, true));
    const created = await t.submit();
    const done = await t.publish(created.id);
    const payload = JSON.parse(String(t.f.upstream.mock.calls[0]![1]?.body));
    expect(payload).toMatchObject({
      model: happyHorse,
      input: { media: [{ type: 'video', url: expect.stringContaining(t.key) }] },
      parameters: { audio_setting: 'origin', watermark: true, resolution: '1080P' },
    });
    expect(payload.parameters).not.toHaveProperty('ratio');
    expect(payload.parameters).not.toHaveProperty('duration');
    expect(payload.parameters).not.toHaveProperty('audio');
    expect(done.mode).toBe('video_edit');
    expect(done.outputs[0]?.durationSeconds).toBe(4.37);
    expect(t.commands).toHaveLength(1);
    expect(t.f.probe).toHaveBeenCalledOnce();
    await t.checkFinal(created, done, payload.input.prompt);
  });

  it.each([
    [hd, 1.5],
    [hd, 2.98],
    [hd, 15.02],
    [hd, 32],
    [uhd, 1.98],
    [uhd, 15.01],
  ] as const)('accepts %s at %ss when the route covers the source', async (scene, seconds) => {
    const t = await setup(scene, measuredVideo(seconds, 854, 480, false), resultVideo);
    const { id } = await t.submit();
    expect(await t.read(id)).toMatchObject({ state: 'submitted' });
    expect(t.f.upstream.mock.calls.map(([, options]) => options?.method)).toEqual(['POST']);
  });

  it.each([
    [uhd, 15.02, 854, 480, 'VIDEO_UPSCALE_DURATION_UNSUPPORTED'],
    [hd, 4, 1080, 1080, 'VIDEO_UPSCALE_ALREADY_AT_TARGET'],
    [hd, 4, 800, 1920, 'VIDEO_UPSCALE_ALREADY_AT_TARGET'],
    [uhd, 4, 2160, 2160, 'VIDEO_UPSCALE_ALREADY_AT_TARGET'],
    [uhd, 4, 3840, 1600, 'VIDEO_UPSCALE_ALREADY_AT_TARGET'],
  ] as const)(
    'rejects %s %ss %dx%d before any generation POST',
    async (scene, seconds, width, height, code) => {
      const source = measuredVideo(seconds, width, height, false);
      const t = await setup(scene, source, resultVideo);
      const { id } = await t.submit();
      expect(await t.read(id)).toMatchObject({ state: 'rejected', error: { code }, outputs: [] });
      expect(t.commands).toMatchObject([
        { operation: 'media.probe', parameters: { sourceRanges: true } },
      ]);
      expect(t.f.upstream).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'audio only',
      {
        ...sourceVideo,
        hasVideo: false,
        width: null,
        height: null,
        videoCodec: null,
        sourceRanges: { video: null, audio: { start: 0, end: 4.5 } },
      },
    ],
    [
      'missing video range',
      { ...sourceVideo, sourceRanges: { video: null, audio: { start: 0, end: 4.5 } } },
    ],
    ['missing dimensions', { ...sourceVideo, width: null }],
  ] as const)('rejects %s before dispatch', async (_kind, source) => {
    const t = await setup(hd, source, resultVideo);
    const { id } = await t.submit();
    expect(await t.read(id)).toMatchObject({
      state: 'rejected',
      error: { code: 'VIDEO_UPSCALE_SOURCE_INVALID' },
    });
    expect(t.f.upstream).not.toHaveBeenCalled();
  });

  it.each([4.46, 5])(
    'remuxes the shorter of the 4.5s source range and a %ss Seedance result',
    async (seconds) => {
      const source = {
        ...measuredVideo(5.3, 1080, 1916, true),
        sourceRanges: { video: { start: 0.625, end: 5.125 }, audio: { start: 0, end: 5.3 } },
      };
      const t = await setup(uhd, source, measuredVideo(seconds, 1078, 1920, false));
      const created = await t.submit();
      const done = await t.publish(created.id);
      const payload = JSON.parse(String(t.f.upstream.mock.calls[0]![1]?.body));
      expect(payload).toMatchObject({
        model: seedance,
        ratio: 'adaptive',
        duration: 5,
        resolution: '4k',
        generate_audio: false,
        watermark: true,
        content: [
          { type: 'text' },
          {
            type: 'video_url',
            role: 'reference_video',
            video_url: { url: expect.stringContaining(t.key) },
          },
        ],
      });
      expect(done.mode).toBe('video_ref');
      const finalId = await t.checkFinal(created, done, payload.content[0].text);
      expect(done.outputs[0]?.durationSeconds).toBe(Math.min(4.5, seconds));
      const nativeId = t.commands[1]!.inputs[0]!.assetId;
      expect(nativeId).not.toBe(finalId);
      expect(nativeId).not.toBe(t.assetId);
      expect(t.commands.slice(1)).toMatchObject([
        { operation: 'media.probe', parameters: { sourceRanges: true } },
        {
          operation: 'audio.remux',
          inputs: [{ assetId: nativeId }, { assetId: t.assetId }],
          parameters: { sourceDurationSeconds: Math.min(4.5, seconds) },
        },
      ]);
    },
  );

  it('fails a rejected audio remux without publishing the silent intermediate', async () => {
    const t = await setup(uhd, sourceVideo, resultVideo, 'failure');
    const { id } = await t.submit();
    const done = await t.publish(id);
    expect(t.commands.map((c) => c.operation)).toEqual([
      'media.probe',
      'media.probe',
      'audio.remux',
    ]);
    expect(done.error?.code).toBe('VIDEO_UPSCALE_POSTPROCESS_FAILED');
    expect(done.state).toBe('failed');
    expect(done.outputs.some((o) => o.assetId)).toBe(false);
    expect(await t.history()).toEqual([]);
    expect(await t.outputHolders(id)).toEqual([]);
    expect((await t.f.recover(id)).status).toBe(409);
    expect(t.f.upstream.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET']);
  });

  it.each([
    [4.4, 4.1],
    [7.85, 8.05],
  ])(
    'accepts silent results exactly at the tail tolerance (%ss to %ss)',
    async (original, returned) => {
      const t = await setup(
        uhd,
        measuredVideo(original, 854, 480, false),
        measuredVideo(returned, 1920, 1078, false),
      );
      const { id } = await t.submit();
      const done = await t.publish(id);
      expect(done.state).toBe('completed');
      expect(done.outputs[0]?.durationSeconds).toBe(returned);
      expect(t.commands.map((c) => c.operation)).toEqual(['media.probe', 'media.probe']);
    },
  );

  it.each([12.004, 12.01, 12.011])(
    'applies 10ms tolerance only at the maximum legal reference duration for %ss',
    async (seconds) => {
      const t = await setup(uhd, measuredVideo(seconds, 854, 480, false), resultVideo);
      await t.f.pool.query(
        `UPDATE mio_provider_model_routes SET param_spec=jsonb_set(param_spec,'{parameters,referenceDurations}','[12,4,10]')
         WHERE raw_model_id=$1 AND operation='video.generate'`,
        [seedance],
      );
      const { id } = await t.submit();
      if (seconds > 12.01) {
        expect((await t.read(id)).error?.code).toBe('VIDEO_UPSCALE_DURATION_UNSUPPORTED');
        expect(t.f.upstream).not.toHaveBeenCalled();
      } else {
        expect(await t.read(id)).toMatchObject({ state: 'submitted' });
        expect(JSON.parse(String(t.f.upstream.mock.calls[0]![1]?.body)).duration).toBe(12);
      }
    },
  );

  it('chooses a slot covering the full source even just past an integer second', async () => {
    const t = await setup(uhd, measuredVideo(5.005, 854, 480, false), resultVideo);
    await t.submit();
    expect(JSON.parse(String(t.f.upstream.mock.calls[0]![1]?.body)).duration).toBe(6);
  });

  it.each([4.2, 4.7, 4.71])(
    'trims only silent results more than 200ms long (%ss)',
    async (seconds) => {
      const t = await setup(
        uhd,
        measuredVideo(4.5, 854, 480, false),
        measuredVideo(seconds, 1920, 1078, false),
      );
      const created = await t.submit();
      const done = await t.publish(created.id);
      const payload = JSON.parse(String(t.f.upstream.mock.calls[0]![1]?.body));
      const resultId = await t.checkFinal(created, done, payload.content[0].text);
      const nativeId = t.commands[1]!.inputs[0]!.assetId;
      if (seconds > 4.7) {
        expect(t.commands.slice(2)).toMatchObject([
          {
            operation: 'video.trim',
            inputs: [{ assetId: nativeId }],
            parameters: { startSeconds: 0, endSeconds: 4.5 },
          },
        ]);
        expect(resultId).not.toBe(nativeId);
      } else {
        expect(t.commands).toHaveLength(2);
        expect(resultId).toBe(nativeId);
      }
    },
  );

  it.each(['too short', 'unexpected audio', 'missing video'])(
    'fails 4K with %s and no history',
    async (reason) => {
      const output = measuredVideo(
        reason === 'too short' ? 4.19 : 4.5,
        1920,
        1078,
        reason === 'unexpected audio',
      );
      if (reason === 'missing video') {
        output.hasVideo = false;
        output.sourceRanges!.video = null;
      }
      const t = await setup(uhd, measuredVideo(4.5, 854, 480, false), output);
      const { id } = await t.submit();
      const done = await t.publish(id);
      expect(done.error?.code).toBe('VIDEO_UPSCALE_OUTPUT_INVALID');
      expect(done.state).toBe('failed');
      expect(done.outputs.some((o) => o.assetId)).toBe(false);
      expect(await t.history()).toEqual([]);
      expect(await t.outputHolders(id)).toEqual([]);
      expect(t.commands).toHaveLength(2);
    },
  );

  it.each([true, false])(
    'rebuilds the 1080P request on 429 and follows the final audio strategy (native first %s)',
    async (nativeFirst) => {
      const models = nativeFirst ? [happyHorse, fallback] : [fallback, happyHorse];
      const t = await setup(
        hd,
        sourceVideo,
        measuredVideo(4.5, 1920, 1080, !nativeFirst),
        'success',
        models,
      );
      t.f.upstream.mockResolvedValueOnce(
        Response.json({ error: { message: 'busy' } }, { status: 429 }),
      );
      const { id } = await t.submit();
      const done = await t.publish(id);
      expect(done).toMatchObject({
        state: 'completed',
        mode: nativeFirst ? 'video_ref' : 'video_edit',
      });
      expect(t.f.upstream.mock.calls.map(([, options]) => options?.method)).toEqual([
        'POST',
        'POST',
        'GET',
      ]);
      const posts = t.f.upstream.mock.calls
        .slice(0, 2)
        .map(([, options]) => JSON.parse(String(options?.body)));
      expect(posts.map((p) => p.model)).toEqual(models);
      const edit = posts[nativeFirst ? 0 : 1];
      expect(edit.parameters).toEqual({
        audio_setting: 'origin',
        resolution: '1080P',
        watermark: true,
      });
      const ref = posts[nativeFirst ? 1 : 0];
      expect(ref).toMatchObject({
        resolution: '1080p',
        duration: 5,
        ratio: 'adaptive',
        generate_audio: false,
      });
      expect(t.commands.map((c) => c.operation)).toEqual(
        nativeFirst ? ['media.probe', 'media.probe', 'audio.remux'] : ['media.probe'],
      );
      expect(await t.history()).toHaveLength(1);
    },
  );

  it('uses a declared duration above 15 seconds without adding undeclared audio, ratio or watermark fields', async () => {
    const t = await setup(
      hd,
      measuredVideo(16.4, 854, 480, true),
      measuredVideo(17, 1920, 1080, false),
      'success',
      [fallback],
    );
    await t.f.pool.query(
      `UPDATE mio_provider_model_routes SET param_spec=jsonb_set(param_spec,'{parameters}',
       (param_spec->'parameters') || '{"ratios":[],"durations":[18,17],"generateAudio":false,"watermark":false}'::jsonb)
       WHERE raw_model_id=$1 AND operation='video.generate'`,
      [fallback],
    );
    const { id } = await t.submit();
    expect((await t.publish(id)).state).toBe('completed');
    const payload = JSON.parse(String(t.f.upstream.mock.calls[0]![1]?.body));
    expect(payload).toMatchObject({ duration: 17, resolution: '1080p' });
    for (const field of ['ratio', 'generate_audio', 'watermark'])
      expect(payload).not.toHaveProperty(field);
    expect(t.commands.at(-1)?.operation).toBe('audio.remux');
  });

  it.each([hd, uhd] as const)(
    'skips a short %s fallback and uses the next route within its maximum tolerance',
    async (scene) => {
      const last = 'doubao-seedance-2-0-260128';
      const t = await setup(
        scene,
        measuredVideo(12.004, 854, 480, false),
        measuredVideo(12, 3840, 2160, false),
        'success',
        [seedance, fallback, last],
      );
      await t.f.pool.query(
        `UPDATE mio_provider_model_routes SET param_spec=jsonb_set(param_spec,'{parameters,referenceDurations}',
         CASE WHEN raw_model_id=$1 THEN '[4,10]'::jsonb ELSE '[4,12]'::jsonb END)
       WHERE raw_model_id IN ($1,$2) AND operation='video.generate'`,
        [fallback, last],
      );
      t.f.upstream.mockResolvedValueOnce(
        Response.json({ error: { message: 'busy' } }, { status: 429 }),
      );
      const { id } = await t.submit();
      expect((await t.publish(id)).state).toBe('completed');
      const posts = t.f.upstream.mock.calls
        .filter(([, options]) => options?.method === 'POST')
        .map(([, options]) => JSON.parse(String(options?.body)));
      expect(posts).toMatchObject([
        { model: seedance, duration: 13 },
        { model: last, duration: 12 },
      ]);
      expect(await t.history()).toHaveLength(1);
    },
  );

  it('does not send an MP4 to a fallback accepting only QuickTime', async () => {
    const t = await setup(uhd, sourceVideo, resultVideo);
    await t.f.pool.query(
      `UPDATE mio_provider_model_routes SET param_spec=jsonb_set(param_spec,'{parameters,allowedInputMedia,video}','["video/quicktime"]')
       WHERE raw_model_id=$1 AND operation='video.generate'`,
      [fallback],
    );
    t.f.upstream.mockResolvedValueOnce(
      Response.json({ error: { message: 'unavailable' } }, { status: 429 }),
    );
    const { id } = await t.submit();
    expect((await t.read(id)).state).toBe('rejected');
    expect(t.f.upstream.mock.calls.map(([, options]) => options?.method)).toEqual(['POST']);
    expect(await t.history()).toEqual([]);
  });

  it.each([429, 404, 503])(
    'switches once after an explicit %d response and queries the new task',
    async (status) => {
      const t = await setup(uhd, sourceVideo, resultVideo);
      t.f.upstream.mockResolvedValueOnce(
        Response.json({ error: { message: 'unavailable' } }, { status }),
      );
      const { id } = await t.submit();
      const done = await t.publish(id);
      expect(done.state).toBe('completed');
      expect(t.f.upstream.mock.calls.map(([, options]) => options?.method)).toEqual([
        'POST',
        'POST',
        'GET',
      ]);
      expect(
        t.f.upstream.mock.calls
          .slice(0, 2)
          .map(([, options]) => JSON.parse(String(options?.body)).model),
      ).toEqual([seedance, fallback]);
      expect(await t.history()).toHaveLength(1);
    },
  );

  it.each(['timeout', 'unknown', '400', '401'])(
    'does not resubmit %s on replay or recovery',
    async (failure) => {
      const t = await setup(uhd, sourceVideo, resultVideo);
      if (failure === 'timeout')
        t.f.upstream.mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'));
      else if (failure === 'unknown') t.f.upstream.mockResolvedValueOnce(Response.json({}));
      else
        t.f.upstream.mockResolvedValueOnce(
          Response.json(
            { error: { message: '  参考视频\n未通过校验  ' } },
            { status: Number(failure) },
          ),
        );
      const { id } = await t.submit();
      const job = await t.read(id);
      expect(job.state).toBe(failure === '400' || failure === '401' ? 'rejected' : 'unknown');
      if (failure === '400')
        expect(job.error).toEqual({ code: 'VIDEO_REJECTED', message: '参考视频 未通过校验' });
      const replay = await t.f.postRequest(t.body);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ id, state: job.state });
      const conflict = await t.f.postRequest({ ...t.body, sceneKey: hd });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
      expect((await t.f.recover(id)).status).toBe(409);
      expect(await t.f.execution.claim()).toBeUndefined();
      expect(t.f.upstream.mock.calls.map(([, options]) => options?.method)).toEqual(['POST']);
      expect(await t.history()).toEqual([]);
    },
  );
});
