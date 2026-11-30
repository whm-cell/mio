import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { createVideoInputResolver } from '../../src/generations/video-inputs.ts';
import { createVideoGenerationService } from '../../src/generations/video-service.ts';
import { VideoGenerationStore } from '../../src/generations/video-store.ts';
import { createVideoRunner } from '../../src/generations/video-runner.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import type { ProviderService } from '../../src/providers/service.ts';
import type { VideoCreateRequest } from '../../src/generations/video-contracts.ts';
import type { VideoProtocol } from '../../src/generations/video-execution.ts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const database = await authDatabase();
  cleanups.push(database.close);
  const pool = new Pool({ connectionString: database.url });
  cleanups.push(() => pool.end());
  await pool.query(assetSchemaSQL);
  await pool.query(assetLibrarySchemaSQL);
  await pool.query(generationSchemaSQL);
  const owner = randomUUID(),
    asset = randomUUID();
  const rawKey = `mio/raw/${asset}/${randomUUID()}`;
  await pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,source_etag)
     VALUES($1,$2,'input.png','image/png',4,$3,$4,'ready',now(),'staging-etag')`,
    [asset, owner, `mio/staging/${asset}`, rawKey],
  );
  const head = vi.fn<AssetObjectStore['head']>().mockResolvedValue({ size: 4, etag: 'raw-etag' });
  const sign = vi.fn((key: string) => 'https://objects.fixture/' + key);
  const resolver = createVideoInputResolver(database.url, {
    head,
    materialUrl: sign,
  } as unknown as AssetObjectStore);
  cleanups.push(() => resolver.close());
  const store = new VideoGenerationStore(pool),
    execution = store.executorStore();
  cleanups.push(() => execution.close());
  await execution.startExecutor(() => {});
  const request: VideoCreateRequest = {
    requestId: randomUUID(),
    modelRef: 'onelink:model:input-fixture',
    expectedCapabilitiesVersion: 'input-v1',
    parameters: {
      mode: 'first_frame',
      prompt: 'tiny input fixture',
      firstFrame: { assetId: asset },
    },
  };
  const provider = {
    videoCapabilities: vi.fn(async () => ({
      available: true,
      capabilitiesVersion: 'input-v1',
      modes: [{ mode: 'first_frame', supported: true }],
    })),
    snapshotVideo: vi.fn(async () => ({
      providerConfigId: randomUUID(),
      credentialVersion: 1,
      capabilitiesVersion: 'input-v1',
      credential: {},
      modelRef: request.modelRef,
      modelId: 'synthetic-video',
      profile: 'volcengine-ark-videos',
      route: {
        driver: 'volcengine-ark-videos',
        vendor: 'volcengine',
        submitPath: '/volc/api/v3/contents/generations/tasks',
        queryPathTemplate: '/volc/api/v3/contents/generations/tasks/{task_id}',
        paramSpec: {
          supportedModes: ['first_frame'],
          parameters: {
            ratios: [],
            resolutions: [],
            durations: [],
            maxPromptCodepoints: 5000,
            maxImages: 2,
            maxVideos: 0,
            maxAudios: 0,
            maxInputs: 2,
            maxSubjects: 0,
            maxSubjectImages: 0,
            generateAudio: false,
            watermark: false,
            offPeak: false,
            audioSettings: [],
            requiresResolution: false,
            referenceAudioRequiresVisual: false,
            referenceDurations: [],
          },
        },
        requestDefaults: {},
        outputSpec: {},
      },
    })),
    openImageSnapshot: vi.fn(() => 'synthetic-video-key'),
    recordVerification: vi.fn(async () => {}),
  };
  const wake = vi.fn();
  const service = createVideoGenerationService(
    store,
    () => provider as unknown as ProviderService,
    { wake },
    resolver.snapshot,
  );
  cleanups.push(() => service.close());
  const submit = vi
    .fn<VideoProtocol['submit']>()
    .mockResolvedValue({ state: 'submitted', upstreamTaskId: 'synthetic-task' });
  const query = vi.fn<VideoProtocol['query']>().mockResolvedValue({ state: 'processing' });
  const protocol: VideoProtocol = { submit, query };
  const run = createVideoRunner(
    execution,
    () => provider as unknown as ProviderService,
    vi.fn(),
    new AbortController().signal,
    {
      protocol: () => protocol,
      references: (row, signal) =>
        resolver.resolve(row.owner_id, row.command.inputSnapshot, signal, row.command.inputObjects),
    },
  );
  const create = () => service.create({ userId: owner }, request);
  const claim = async () => {
    const row = await execution.claim();
    expect(row).toBeDefined();
    return row!;
  };
  return {
    pool,
    owner,
    asset,
    rawKey,
    head,
    sign,
    resolver,
    store,
    execution,
    request,
    service,
    provider,
    wake,
    submit,
    query,
    run,
    create,
    claim,
  };
}

describe('frozen video input identity', () => {
  it.each([null, ''])(
    'rejects raw key %s before any object call or durable admission',
    async (key) => {
      const f = await fixture();
      await f.pool.query('UPDATE mio_assets SET raw_key=$1 WHERE id=$2', [key, f.asset]);
      await expect(f.create()).rejects.toMatchObject({ code: 'VIDEO_INPUT_INVALID' });
      expect(f.head).not.toHaveBeenCalled();
      expect(f.sign).not.toHaveBeenCalled();
      expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rowCount).toBe(0);
      expect(f.wake).not.toHaveBeenCalled();
    },
  );

  it('freezes the actual raw ETag internally and returns the original job without rechecking on replay', async () => {
    const f = await fixture();
    const first = await f.create();
    const command = (
      await f.pool.query('SELECT command FROM mio_video_jobs WHERE id=$1', [first.job.id])
    ).rows[0].command;
    expect(command.inputObjects).toEqual([
      {
        assetId: f.asset,
        rawKey: f.rawKey,
        contentType: 'image/png',
        sizeBytes: 4,
        etag: 'raw-etag',
      },
    ]);
    expect(first.job.inputSnapshot).toEqual([
      { assetId: f.asset, mediaType: 'image', role: 'first_frame' },
    ]);
    expect(JSON.stringify(first.job)).not.toContain('raw-etag');
    expect(JSON.stringify(first.job)).not.toContain(f.rawKey);
    f.head.mockResolvedValue({ size: 4, etag: 'replacement' });
    expect((await f.create()).job.id).toBe(first.job.id);
    expect(f.head).toHaveBeenCalledTimes(1);
    expect(f.sign).not.toHaveBeenCalled();
    expect(f.wake).toHaveBeenCalledTimes(1);
  });

  it.each(['etag', 'size', 'key', 'type', 'state'])(
    'rejects changed %s at execution before any signed URL or supplier POST',
    async (change) => {
      const f = await fixture();
      const job = (await f.create()).job;
      if (change === 'etag') f.head.mockResolvedValue({ size: 4, etag: 'same-size-replacement' });
      if (change === 'size') f.head.mockResolvedValue({ size: 5, etag: 'raw-etag' });
      if (change === 'key')
        await f.pool.query('UPDATE mio_assets SET raw_key=$1 WHERE id=$2', [
          f.rawKey + '-replacement',
          f.asset,
        ]);
      if (change === 'type')
        await f.pool.query("UPDATE mio_assets SET content_type='image/jpeg' WHERE id=$1", [
          f.asset,
        ]);
      if (change === 'state')
        await f.pool.query("UPDATE mio_assets SET state='expired' WHERE id=$1", [f.asset]);
      await f.run(await f.claim());
      expect(await f.store.get(f.owner, job.id)).toMatchObject({
        state: 'rejected',
        error: { code: 'VIDEO_INPUT_OR_CREDENTIAL_UNAVAILABLE' },
      });
      expect(f.submit).not.toHaveBeenCalled();
      expect(f.sign).not.toHaveBeenCalled();
      expect(
        (
          await f.pool.query(
            "SELECT id FROM mio_library_references WHERE consumer_kind='video-generation-task'",
          )
        ).rowCount,
      ).toBe(0);
    },
  );

  it('rejects metadata drift between HEAD and the admission transaction without leaving a job or reference', async () => {
    const f = await fixture();
    f.head.mockImplementationOnce(async () => {
      await f.pool.query('UPDATE mio_assets SET raw_key=$1 WHERE id=$2', [
        f.rawKey + '-moved',
        f.asset,
      ]);
      return { size: 4, etag: 'raw-etag' };
    });
    await expect(f.create()).rejects.toMatchObject({ code: 'VIDEO_INPUT_INVALID' });
    expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rowCount).toBe(0);
    expect(
      (
        await f.pool.query(
          "SELECT id FROM mio_library_references WHERE consumer_kind='video-generation-task'",
        )
      ).rowCount,
    ).toBe(0);
    expect(f.wake).not.toHaveBeenCalled();
  });

  it('does not accept or sign a HEAD response after cancellation', async () => {
    const f = await fixture(),
      abort = new AbortController();
    f.head.mockImplementationOnce(async () => {
      abort.abort();
      return { size: 4, etag: 'raw-etag' };
    });
    await expect(
      f.resolver.snapshot(f.owner, [{ assetId: f.asset }], abort.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.sign).not.toHaveBeenCalled();
  });

  it('deduplicates raw object checks while preserving every logical input position', async () => {
    const f = await fixture();
    f.request.parameters = {
      mode: 'start_end',
      prompt: 'same object in both frames',
      firstFrame: { assetId: f.asset },
      lastFrame: { assetId: f.asset },
    };
    const snapshot = await f.resolver.snapshot(
      f.owner,
      [{ assetId: f.asset }, { assetId: f.asset }],
      AbortSignal.timeout(5000),
    );
    expect(snapshot).toHaveLength(1);
    expect(f.head).toHaveBeenCalledTimes(1);
    await expect(
      f.resolver.resolve(
        f.owner,
        [{ assetId: f.asset }, { assetId: f.asset }],
        AbortSignal.timeout(5000),
        snapshot,
      ),
    ).resolves.toEqual({ [f.asset]: 'https://objects.fixture/' + f.rawKey });
    expect(f.head).toHaveBeenCalledTimes(2);
    expect(f.sign).toHaveBeenCalledTimes(1);
  });

  it('rejects legacy unsubmitted media without a frozen raw identity and permits an unchanged frozen input', async () => {
    const f = await fixture();
    const job = (await f.create()).job;
    await f.pool.query("UPDATE mio_video_jobs SET command=command-'inputObjects' WHERE id=$1", [
      job.id,
    ]);
    await f.run(await f.claim());
    expect((await f.store.get(f.owner, job.id)).state).toBe('rejected');
    expect(f.submit).not.toHaveBeenCalled();
    f.request.requestId = randomUUID();
    await f.create();
    await f.run(await f.claim());
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(f.sign).toHaveBeenCalledTimes(1);
    expect(f.submit.mock.calls[0]![1]).toEqual({
      [f.asset]: 'https://objects.fixture/' + f.rawKey,
    });
  });

  it('does not read another owner, sign a partial set, or accept a conflicting media type at a repeated position', async () => {
    const f = await fixture(),
      signal = AbortSignal.timeout(5000);
    await expect(f.resolver.snapshot(randomUUID(), [{ assetId: f.asset }], signal)).rejects.toThrow(
      'VIDEO_INPUT_UNAVAILABLE',
    );
    expect(f.head).not.toHaveBeenCalled();
    await expect(
      f.resolver.snapshot(f.owner, [{ assetId: f.asset }, { assetId: randomUUID() }], signal),
    ).rejects.toThrow('VIDEO_INPUT_UNAVAILABLE');
    await expect(
      f.resolver.snapshot(
        f.owner,
        [{ assetId: f.asset }, { assetId: f.asset, mediaType: 'video' }],
        signal,
      ),
    ).rejects.toThrow('VIDEO_INPUT_INVALID');
    expect(f.sign).not.toHaveBeenCalled();
  });

  it('continues querying an already submitted legacy job without resolving inputs or resubmitting', async () => {
    const f = await fixture();
    const job = (await f.create()).job;
    await f.run(await f.claim());
    await f.pool.query("UPDATE mio_video_jobs SET command=command-'inputObjects' WHERE id=$1", [
      job.id,
    ]);
    await f.pool.query('UPDATE mio_video_executions SET next_query_at=now() WHERE job_id=$1', [
      job.id,
    ]);
    f.head.mockClear();
    f.sign.mockClear();
    // A current credential is required for queries; no supplier or COS network is used.
    Object.assign(f.provider, {
      resolveImageTaskCredential: vi.fn(async () => 'current-fixture-key'),
    });
    await f.run(await f.claim());
    expect(f.query).toHaveBeenCalledTimes(1);
    expect(f.submit).toHaveBeenCalledTimes(1);
    expect(f.head).not.toHaveBeenCalled();
    expect(f.sign).not.toHaveBeenCalled();
    expect((await f.store.get(f.owner, job.id)).state).toBe('processing');
  });
});
