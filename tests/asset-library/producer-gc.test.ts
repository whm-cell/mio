import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { audioVideoReferenceKey, mediaObjectPrefix } from '@mio/compute-contracts';
import type { MediaManifest, MediaRequest, MediaResult } from '@mio/compute-contracts';
import { sha256Bytes } from '@mio/foundation/hash';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { collectDeletedAccountAssets } from '../../src/assets/account-deletion.ts';
import { createAssetGc, createMediaAssetGc } from '../../src/assets/gc.ts';
import { PersonalLibraryStore } from '../../src/personal-library/store.ts';
import { startCanvasDerivatives } from '../../src/canvas/derivatives.ts';
import { canvasFixture, document, node } from '../canvas/fixture.ts';
import { enqueueVideoDerivativeIntents } from '../../src/assets/media-ready.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { handoffAssetBootstrap } from '../../src/asset-library/references.ts';
import { mediaHls } from '../../src/compute/media/hls.ts';
import type { MediaJobRow } from '../../src/compute/media/model.ts';
import { createMediaService } from '../../src/compute/media/service.ts';
import { ComputeBroker } from '../../src/integrations/rabbitmq.ts';
import { MediaStore } from '../../src/compute/media/store.ts';
import { imageOutputKey } from '../../src/generations/image/contracts.ts';
import { cleanCompletedGeneration } from '../../src/generations/image/materialize.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { createVideoInputResolver } from '../../src/generations/video/inputs.ts';
import { createVideoCleanup } from '../../src/generations/video/media.ts';
import { VideoGenerationStore } from '../../src/generations/video/store.ts';
import { generationFixture } from '../generations/fixture.ts';
import { libraryFixture } from './fixture.ts';

const notFound = () => Object.assign(new Error('fixture object missing'), { statusCode: 404 });
const signal = new AbortController().signal;

async function mediaFixture() {
  const f = await libraryFixture(true);
  const contents = new Map<string, Buffer>();
  const objects = {
    ...f.objects,
    hasPendingWrites: () => false,
    head: vi.fn(async (key: string) => {
      const bytes = contents.get(key);
      if (!bytes) throw notFound();
      const sha256 = sha256Bytes(bytes);
      return { size: bytes.length, etag: sha256, sha256 };
    }),
    readMedia: vi.fn(async (key: string) => {
      const bytes = contents.get(key);
      if (!bytes) throw notFound();
      return bytes;
    }),
    delete: vi.fn(async (key: string) => {
      contents.delete(key);
    }),
  };
  const assetId = await f.asset(f.ownerId, 'video/mp4');
  const { raw_key: key } = (
    await f.pool.query<{ raw_key: string }>('SELECT raw_key FROM mio_assets WHERE id=$1', [assetId])
  ).rows[0]!;
  contents.set(key, Buffer.alloc(42));
  return { ...f, assetId, key, contents, objects, media: new MediaStore(f.pool) };
}

type MediaFixture = Awaited<ReturnType<typeof mediaFixture>>;

function gc(f: MediaFixture, pool = f.pool) {
  return createMediaAssetGc(new AccountDomainStore(pool), f.objects, [], true);
}

async function mediaJob(f: MediaFixture, request: MediaRequest) {
  const { job } = await f.media.create(f.ownerId, request, [
    { assetId: f.assetId, key: f.key, sizeBytes: 42, etag: 'frozen-input' },
  ]);
  await f.transaction((client) => handoffAssetBootstrap(client, f.ownerId, [f.assetId]));
  return job;
}

function resultIdentity(job: MediaJobRow) {
  return {
    type: 'media.result' as const,
    version: 1 as const,
    messageId: randomUUID(),
    jobId: job.id,
    attempt: job.attempt,
    attemptId: job.attempt_id,
    commandId: job.command_id,
  };
}

async function failedJob(f: MediaFixture) {
  const job = await mediaJob(f, {
    requestId: randomUUID(),
    operation: 'video.trim',
    inputs: [{ assetId: f.assetId }],
    parameters: { startSeconds: 0, endSeconds: 1 },
  });
  await f.media.accept({ ...resultIdentity(job), state: 'failed', errorCode: 'INPUT_INVALID' });
  return job;
}

it('returns 404 for a manual retry once GC has claimed its frozen input, before COS deletion', async () => {
  const f = await mediaFixture();
  const job = await failedJob(f);
  const collector = gc(f);
  const claimed = await collector.inspect(f.ownerId, f.assetId);
  expect(claimed).toEqual({ assetId: f.assetId, ownerId: f.ownerId, exactObjectKeys: [f.key] });
  expect(f.contents.has(f.key)).toBe(true);

  const deleteStarted = Promise.withResolvers<void>();
  const allowDelete = Promise.withResolvers<void>();
  f.objects.delete.mockImplementationOnce(async (key) => {
    deleteStarted.resolve();
    await allowDelete.promise;
    f.contents.delete(key);
  });
  const deleting = collector.collect(f.ownerId, signal);
  void deleting.then(
    () => deleteStarted.resolve(),
    () => deleteStarted.resolve(),
  );
  await deleteStarted.promise;
  try {
    expect(f.objects.delete).toHaveBeenCalledExactlyOnceWith(f.key, signal);
    await expect(f.media.retry(f.ownerId, job.id, randomUUID())).rejects.toMatchObject({
      status: 404,
      code: 'ASSET_NOT_FOUND',
    });
    expect(f.contents.has(f.key)).toBe(true);
    expect(await f.media.ownerView(job.id, f.ownerId)).toMatchObject({
      id: job.id,
      inputs: job.inputs,
      state: 'failed',
      attempt: 1,
    });
    expect((await f.pool.query('SELECT * FROM mio_media_retries')).rowCount).toBe(0);
    expect((await f.pool.query('SELECT * FROM mio_media_outbox')).rowCount).toBe(1);
  } finally {
    allowDelete.resolve();
    await deleting;
  }
  expect(f.contents.has(f.key)).toBe(false);
});

it('retains frozen inputs when the real manual retry transaction binds before GC', async () => {
  const f = await mediaFixture();
  const job = await failedJob(f);
  const retryName = 'producer-retry-' + randomUUID();
  const collectorName = 'producer-gc-' + randomUUID();
  const scopedPool = (name: string) => {
    const url = new URL(f.database.url);
    url.searchParams.set('application_name', name);
    return new Pool({ connectionString: url.toString() });
  };
  const retryPool = scopedPool(retryName);
  const gcPool = scopedPool(collectorName);
  onTestFinished(async () => {
    await Promise.all([retryPool.end(), gcPool.end()]);
  });
  await f.pool.query(`CREATE FUNCTION pause_producer_retry() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended('producer-retry:'||NEW.job_id::text,0));
      RETURN NEW;
    END $$;
    CREATE TRIGGER pause_producer_retry BEFORE INSERT ON mio_media_outbox
      FOR EACH ROW EXECUTE FUNCTION pause_producer_retry()`);
  const gate = await f.pool.connect();
  const gatePid = (
    await gate.query<{ pid: number }>(
      "SELECT pg_advisory_lock(hashtextextended('producer-retry:'||$1,0)),pg_backend_pid() AS pid",
      [job.id],
    )
  ).rows[0]!.pid;
  const media = new MediaStore(retryPool);
  const requestId = randomUUID();
  const retrying = media.retry(f.ownerId, job.id, requestId);
  void retrying.catch(() => {});
  try {
    await expect
      .poll(async () => {
        return (
          await f.pool.query<{ waiting: boolean }>(
            `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name=$1
            AND wait_event='advisory' AND $2::int=ANY(pg_blocking_pids(pid))) AS waiting`,
            // Admission also takes the shared compute capacity advisory lock. Only the outbox gate proves binding.
            [retryName, gatePid],
          )
        ).rows[0]!.waiting;
      })
      .toBe(true);
    const inspection = gc(f, gcPool).inspect(f.ownerId, f.assetId);
    void inspection.catch(() => {});
    try {
      await expect
        .poll(async () => {
          return (
            await f.pool.query<{ waiting: boolean }>(
              `SELECT EXISTS(SELECT 1 FROM pg_stat_activity g CROSS JOIN pg_stat_activity r
               WHERE g.application_name=$1 AND r.application_name=$2
                 AND r.pid=ANY(pg_blocking_pids(g.pid))) AS waiting`,
              [collectorName, retryName],
            )
          ).rows[0]!.waiting;
        })
        .toBe(true);
    } finally {
      await gate.query("SELECT pg_advisory_unlock(hashtextextended('producer-retry:'||$1,0))", [
        job.id,
      ]);
      await expect(inspection).resolves.toBeNull();
    }
    const retried = await retrying;
    expect(retried).toMatchObject({
      id: job.id,
      inputs: job.inputs,
      state: 'accepted',
      attempt: 2,
    });
    expect(await media.retry(f.ownerId, job.id, requestId)).toEqual(retried);
    expect((await f.pool.query('SELECT * FROM mio_media_retries')).rowCount).toBe(1);
    expect((await f.pool.query('SELECT * FROM mio_media_outbox')).rowCount).toBe(2);
    expect(f.objects.delete).not.toHaveBeenCalled();
  } finally {
    await gate.query('SELECT pg_advisory_unlock_all()');
    gate.release();
    await retrying.catch(() => {});
  }
});

async function hlsJob(f: MediaFixture) {
  const job = await mediaJob(f, {
    requestId: randomUUID(),
    operation: 'video.derivatives',
    inputs: [{ assetId: f.assetId }],
    parameters: { profile: 'ordinary' },
  });
  return finishPreview(f.media, f.ownerId, job, f.contents);
}

async function finishPreview(
  media: MediaStore,
  owner: string,
  job: MediaJobRow,
  contents: Map<string, Buffer>,
) {
  const prefix = mediaObjectPrefix(job.id, job.attempt_id);
  const put = (name: string, text: string) => {
    const bytes = Buffer.from(text);
    const key = prefix + name;
    const sha256 = sha256Bytes(bytes);
    contents.set(key, bytes);
    return { key, sizeBytes: bytes.length, etag: sha256, sha256 };
  };
  const canvas = 'profile' in job.parameters && job.parameters.profile === 'canvas';
  const child = canvas ? 'sub-720.m3u8' : 'sub-ordinary.m3u8';
  const segment = canvas ? 'seg-720-000.ts' : 'sub-ordinary0.ts';
  const type = 'application/vnd.apple.mpegurl';
  const start = '#EXTM3U\n#EXT-X-VERSION:3\n';
  const manifest: MediaManifest = {
    version: 1,
    jobId: job.id,
    attemptId: job.attempt_id,
    operation: job.operation,
    profile: job.profile,
    data: {
      probe: {
        durationSeconds: 6,
        format: 'mov',
        width: 160,
        height: 90,
        hasVideo: true,
        hasAudio: true,
        rotation: 0,
        sampleAspectRatio: '1:1',
        videoCodec: 'h264',
        audioCodec: 'aac',
        sampleRate: 48000,
        channels: 1,
        fps: 25,
      },
    },
    files: [
      {
        name: 'poster.jpg',
        role: 'poster',
        contentType: 'image/jpeg',
        ...put('poster.jpg', 'poster'),
      },
      {
        name: 'preview.mp4',
        role: 'preview',
        contentType: 'video/mp4',
        ...put('preview.mp4', 'preview'),
      },
      {
        name: 'master.m3u8',
        role: 'hls',
        contentType: type,
        ...put(
          'master.m3u8',
          start + `#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=160x90\n${child}\n`,
        ),
      },
      {
        name: child,
        role: 'hls',
        contentType: type,
        ...put(
          child,
          start +
            `#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:6,\n${segment}\n#EXT-X-ENDLIST\n`,
        ),
      },
      { name: segment, role: 'segment', contentType: 'video/mp2t', ...put(segment, 'segment') },
    ],
  };
  const result: MediaResult = {
    ...resultIdentity(job),
    state: 'succeeded',
    manifest: put('manifest.json', JSON.stringify(manifest)),
  };
  await media.accept(result, manifest);
  const saved = (await media.ownerView(job.id, owner))!;
  return { job, saved, childId: saved.outputs.find(({ name }) => name === child)!.assetId };
}

it('rejects new HLS signatures when GC claims the package during a playlist read and keeps the receipt', async () => {
  const f = await mediaFixture();
  const { job, saved, childId } = await hlsJob(f);
  const signer = vi.fn((key: string) => `https://cos.invalid/${key}`);
  await expect(
    mediaHls(f.media, f.objects, signer, f.ownerId, job.id, childId, signal),
  ).resolves.toContain('sub-ordinary0.ts');
  signer.mockClear();
  const childRead = Promise.withResolvers<void>();
  const finishReading = Promise.withResolvers<void>();
  const read = f.objects.readMedia.getMockImplementation()!;
  f.objects.readMedia.mockImplementation(async (key) => {
    const bytes = await read(key);
    if (key.endsWith('/sub-ordinary.m3u8')) {
      childRead.resolve();
      await finishReading.promise;
    }
    return bytes;
  });
  const playlist = mediaHls(f.media, f.objects, signer, f.ownerId, job.id, childId, signal);
  void playlist.catch(() => childRead.resolve());
  await childRead.promise;
  try {
    const collector = gc(f);
    const prefix = mediaObjectPrefix(job.id, job.attempt_id);
    expect((await collector.inspect(f.ownerId, f.assetId))?.exactObjectKeys.slice().sort()).toEqual(
      [
        f.key,
        ...[
          'manifest.json',
          'master.m3u8',
          'sub-ordinary.m3u8',
          'sub-ordinary0.ts',
          'preview.mp4',
          'poster.jpg',
        ].map((name) => prefix + name),
      ].sort(),
    );
    await collector.collect(f.ownerId, signal);
  } finally {
    finishReading.resolve();
  }
  await expect(playlist).rejects.toMatchObject({ status: 404, code: 'MEDIA_HLS_NOT_FOUND' });
  expect(signer).not.toHaveBeenCalled();
  await expect(
    mediaHls(f.media, f.objects, signer, f.ownerId, job.id, undefined, signal),
  ).rejects.toMatchObject({ status: 404, code: 'MEDIA_HLS_NOT_FOUND' });
  expect(await f.media.ownerView(job.id, f.ownerId)).toEqual(saved);
});

it('reports a late GC claim during video input inspection as 404 and preserves the storage mismatch error', async () => {
  const f = await mediaFixture();
  await failedJob(f);
  const materialUrl = vi.fn(() => 'https://cos.invalid/signed');
  const readPrefix = vi.fn(async () => Buffer.from('fixture'));
  const input = createVideoInputResolver(new AssetStore(f.pool), {
    ...f.objects,
    materialUrl,
    readPrefix,
  });
  const refs = [{ assetId: f.assetId, mediaType: 'video' as const }];
  f.objects.head.mockRejectedValueOnce(notFound());
  await expect(input.resolve(f.ownerId, refs, signal)).rejects.toMatchObject({
    status: 409,
    code: 'VIDEO_INPUT_CHANGED',
  });
  const headStarted = Promise.withResolvers<void>();
  const finishHead = Promise.withResolvers<void>();
  const head = f.objects.head.getMockImplementation()!;
  f.objects.head.mockImplementationOnce(async (key) => {
    headStarted.resolve();
    await finishHead.promise;
    return head(key);
  });
  const resolving = input.resolve(f.ownerId, refs, signal);
  void resolving.catch(() => headStarted.resolve());
  await headStarted.promise;
  try {
    const collector = gc(f);
    expect(await collector.inspect(f.ownerId, f.assetId)).not.toBeNull();
    await collector.collect(f.ownerId, signal);
  } finally {
    finishHead.resolve();
  }
  await expect(resolving).rejects.toMatchObject({ status: 404, code: 'ASSET_NOT_FOUND' });
  expect(readPrefix).not.toHaveBeenCalled();
  expect(materialUrl).not.toHaveBeenCalled();
});

it('resumes completed image file cleanup only after exact deletion is confirmed', async () => {
  const f = await generationFixture();
  onTestFinished(() => f.close());
  await f.admit();
  const claim = (await f.store.claim())!;
  const { checkpoint } = await f.files.receive(
    claim.id,
    claim.command.messageId,
    1,
    [{ base64: f.bytes.toString('base64') }],
    'png',
  );
  const key = imageOutputKey(claim.id, 0, randomUUID(), 'png');
  const output = await f.objects.putImage!(key, f.bytes, 'png', sha256Bytes(f.bytes), signal);
  checkpoint.outputs[0] = output;
  checkpoint.attemptedKeys[0] = [key];
  const ref = await f.files.save(checkpoint);
  expect(await f.store.acceptOutputs(claim, [output], 'completed', ref)).toBe(true);
  const [row] = await f.store.completedCleanup();
  const cleanup = () => cleanCompletedGeneration(row!, f.store, f.files, f.objects.head, signal);
  const receipt = await f.store.imageGet(f.actor.userId, claim.id);
  f.stored.delete(key);
  await f.pool.query(
    `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state) VALUES($1,$2,'pending'),($3,$4,'deleted')`,
    [key, f.actor.userId, key + '.different', f.actor.userId],
  );
  await expect(cleanup()).rejects.toMatchObject({ statusCode: 404 });
  await f.pool.query(
    "UPDATE mio_asset_gc_objects SET state='deleted',owner_id='other' WHERE object_key=$1",
    [key],
  );
  await expect(cleanup()).rejects.toMatchObject({ statusCode: 404 });
  expect(await f.files.read(claim.id, checkpoint.images[0]!)).toEqual(f.bytes);
  await f.pool.query('UPDATE mio_asset_gc_objects SET owner_id=$2 WHERE object_key=$1', [
    key,
    f.actor.userId,
  ]);
  vi.mocked(f.objects.head).mockRejectedValueOnce(
    Object.assign(new Error('access denied'), { statusCode: 403 }),
  );
  await expect(cleanup()).rejects.toMatchObject({ statusCode: 403 });
  await cleanup();
  expect(await f.store.completedCleanup()).toEqual([]);
  expect(await f.store.imageGet(f.actor.userId, claim.id)).toEqual(receipt);
});

it('resumes completed video cleanup only for the same owner and exact acknowledged raw key', async () => {
  const f = await libraryFixture();
  await f.pool.query(generationSchemaSQL);
  const directory = await mkdtemp(join(tmpdir(), 'mio-video-producer-gc-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const jobId = randomUUID(),
    assetId = randomUUID(),
    attemptId = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state)
     VALUES($1,$2,$3,'fixture','{}','completed')`,
    [jobId, f.ownerId, randomUUID()],
  );
  await f.pool.query(
    `INSERT INTO mio_video_executions(job_id,phase,snapshot,checkpoint)
     VALUES($1,'done','{}','{"videos":[{"url":"https://provider.invalid/0"}],"materializationAttempts":1}')`,
    [jobId],
  );
  const bytes = Buffer.from('video');
  const sha256 = sha256Bytes(bytes);
  const raw = `mio/raw/${assetId}/${attemptId}`;
  const staging = `mio/staging/video/${jobId}/0/${attemptId}.media`;
  const work = join(directory, 'video', jobId);
  await mkdir(work, { recursive: true });
  const receipt = join(work, '0.json');
  await writeFile(
    receipt,
    JSON.stringify({
      jobId,
      assetId,
      attemptId,
      index: 0,
      sha256,
      sizeBytes: bytes.length,
      etag: 'staged',
      rawEtag: 'raw',
    }),
  );
  await writeFile(join(work, '0.media'), bytes);
  const execution = new VideoGenerationStore(f.pool).executorStore();
  const [row] = await execution.completedCleanup();
  const objects = {
    ...f.objects,
    head: vi.fn(async (key: string) => {
      if (key === staging)
        return { size: bytes.length, etag: 'staged', sha256, contentType: 'video/mp4' };
      throw notFound();
    }),
    delete: vi.fn(async () => {}),
  };
  const clean = createVideoCleanup(objects, directory);
  const cleanup = () => clean(row!, signal, (key) => execution.isOutputDeleted(f.ownerId, key));
  await f.pool.query(
    `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state) VALUES($1,$2,'deleting')`,
    [raw, f.ownerId],
  );
  await expect(cleanup()).rejects.toMatchObject({ statusCode: 404 });
  expect(await readFile(join(work, '0.media'))).toEqual(bytes);
  expect(objects.delete).not.toHaveBeenCalled();
  await f.pool.query("UPDATE mio_asset_gc_objects SET state='deleted' WHERE object_key=$1", [raw]);
  objects.head.mockRejectedValueOnce(
    Object.assign(new Error('access denied'), { statusCode: 403 }),
  );
  await expect(cleanup()).rejects.toMatchObject({ statusCode: 403 });
  await cleanup();
  expect(objects.delete).toHaveBeenCalledExactlyOnceWith(staging, signal);
  await expect(readFile(receipt)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  { filename: 'voice-reference.mp3', state: 'held' },
  { filename: '字幕.vtt', state: 'held' },
  { filename: 'pack/chapter..final.wav', state: 'pending' },
  { filename: 'receipt.json', state: 'deleting' },
])(
  'protects a $state $filename reservation through the account write window and any active lease',
  async ({ filename, state }) => {
    const f = await mediaFixture();
    const owner = randomUUID(),
      key = `mio/derived/${randomUUID()}/${filename}`;
    const domain = new AccountDomainStore(f.pool),
      store = new AssetStore(f.pool);
    const accountGc = createAssetGc(domain, f.objects, true);
    const mediaGc = createMediaAssetGc(domain, f.objects, [], true);
    const finalizedAt = new Date();
    await store.rememberObject(owner, key);
    await f.pool.query(
      `UPDATE mio_asset_gc_objects SET state=$2,next_attempt_at=now(),
        lease_id=CASE WHEN $2='deleting' THEN gen_random_uuid() END,
        media_asset_id=CASE WHEN $2='deleting' THEN gen_random_uuid() END,
        lease_until=CASE WHEN $2='deleting' THEN now()+interval '1 minute' END
       WHERE object_key=$1`,
      [key, state],
    );
    if (state === 'pending') {
      const runTransaction = domain.transaction.bind(domain);
      vi.spyOn(domain, 'transaction').mockImplementationOnce(async (userId, run) => {
        await domain.closeAccount(owner, finalizedAt);
        return runTransaction(userId, run);
      });
      await mediaGc.collect(owner, signal);
      expect(f.objects.delete).not.toHaveBeenCalled();
    } else {
      await domain.closeAccount(owner, finalizedAt);
    }
    const collect = (closedAt: Date) =>
      collectDeletedAccountAssets(
        domain,
        accountGc,
        owner,
        closedAt,
        signal,
        async () => {},
        async () => {},
      );
    const gcState = async () =>
      (await f.pool.query('SELECT state FROM mio_asset_gc_objects WHERE object_key=$1', [key]))
        .rows[0]?.state;
    expect(await collect(finalizedAt)).toMatchObject({ done: false });
    expect(await gcState()).toBe(state === 'held' ? 'pending' : state);
    await accountGc.collect(owner, signal);
    await mediaGc.collect(owner, signal);
    expect(f.objects.delete).not.toHaveBeenCalled();
    f.contents.set(key, Buffer.from('late private output'));
    const past = new Date(finalizedAt.getTime() - 301_000);
    await domain.closeAccount(owner, past);
    await f.pool.query(
      'UPDATE mio_asset_gc_objects SET next_attempt_at=now() WHERE object_key=$1',
      [key],
    );
    if (state === 'deleting') {
      expect(await collect(past)).toMatchObject({ done: false, remaining: 1 });
      expect(f.objects.delete).not.toHaveBeenCalled();
      await f.pool.query('UPDATE mio_asset_gc_objects SET lease_until=now() WHERE object_key=$1', [
        key,
      ]);
    }
    await mediaGc.collect(owner, signal);
    expect(f.objects.delete).not.toHaveBeenCalled();
    expect(await collect(past)).toMatchObject({ done: true });
    expect(await gcState()).toBe('deleted');
    expect(f.contents.has(key)).toBe(false);
  },
);

it('queues an owned internal raw key on closure while keeping foreign keys, dot segments and manifests strict', async () => {
  const f = await mediaFixture();
  const domain = new AccountDomainStore(f.pool);
  const store = new AssetStore(f.pool);
  const collector = createAssetGc(domain, f.objects, true);
  const assetId = randomUUID();
  const filename = '字幕\\..\tfinal.vtt';
  const prefix = `mio/raw/${assetId}/`;
  const key = prefix + filename;
  const foreign = prefix + '另一个账号.vtt';
  const traversal = prefix + '..';
  await store.rememberObject(f.otherId, foreign);
  await store.rememberObject(f.otherId, traversal);
  await expect(collector.enqueue(f.ownerId, [foreign])).rejects.toThrow('ASSET_GC_KEY_INVALID');
  await expect(collector.enqueue(f.ownerId, [prefix + '未登记.vtt'])).rejects.toThrow(
    'ASSET_GC_KEY_INVALID',
  );
  await expect(collector.enqueue(f.otherId, [traversal])).rejects.toThrow('ASSET_GC_KEY_INVALID');
  await store.publishAudio({
    assetId,
    ownerId: f.ownerId,
    filename,
    contentType: 'text/vtt',
    sizeBytes: 42,
    key,
    etag: 'fixture',
    assetKind: 'derived',
    storageClass: 'internal',
  });
  await expect(
    collector.enqueue(f.ownerId, [key], { key, etag: 'fixture', sha256: '0'.repeat(64) }),
  ).rejects.toThrow('ASSET_GC_KEY_INVALID');
  await store.applyAudioAssetEvent(randomUUID(), {
    ownerId: f.ownerId,
    holders: [],
    bootstrapAssetIds: [assetId],
  });
  f.contents.set(key, Buffer.alloc(42));
  await domain.closeAccount(f.ownerId, new Date());
  await collector.enqueue(f.ownerId, [key]);
  expect(await collector.collect(f.ownerId, signal)).toEqual({ done: true, remaining: 0 });
  expect(f.objects.delete).toHaveBeenCalledExactlyOnceWith(key, signal);
});

it('retires only owned and unpublished reservations, then collects a late PUT by its exact key', async () => {
  const f = await mediaFixture();
  const store = new AssetStore(f.pool);
  const key = `mio/derived/${randomUUID()}/pack/receipt.json`,
    published = `mio/raw/${f.assetId}/cover.webp`,
    otherKey = audioVideoReferenceKey(randomUUID());
  await store.rememberObject(f.ownerId, key);
  await store.rememberObject(randomUUID(), otherKey);
  await store.rememberObject(f.ownerId, published);
  await f.pool.query(
    `UPDATE mio_assets SET content_type='image/webp',filename='cover.webp',raw_key=$2,staging_key=$2,
      source_etag='verified',asset_kind='derived',storage_class='internal' WHERE id=$1`,
    [f.assetId, published],
  );
  f.contents.set(otherKey, Buffer.from('another owner'));
  const event = {
    ownerId: f.ownerId,
    holders: [],
    retireUnpublishedKeys: [key, otherKey, published, audioVideoReferenceKey(randomUUID())],
  };
  const id = randomUUID();
  await store.applyAudioAssetEvent(id, event);
  await store.applyAudioAssetEvent(id, event);
  const before = await f.pool.query(
    'SELECT object_key,state FROM mio_asset_gc_objects WHERE object_key=ANY($1::text[]) ORDER BY object_key',
    [event.retireUnpublishedKeys],
  );
  expect(before.rows).toHaveLength(3);
  expect(before.rows).toEqual(
    expect.arrayContaining([
      { object_key: key, state: 'pending' },
      { object_key: otherKey, state: 'held' },
      { object_key: published, state: 'held' },
    ]),
  );
  const collector = gc(f);
  await collector.collect(f.ownerId, signal);
  expect(f.objects.delete).not.toHaveBeenCalled();
  f.contents.set(key, Buffer.from('late private output'));
  await f.pool.query('UPDATE mio_asset_gc_objects SET next_attempt_at=now() WHERE object_key=$1', [
    key,
  ]);
  expect(await collector.pendingOwners()).toContain(f.ownerId);
  await collector.collect(f.ownerId, signal);
  expect(f.contents.has(key)).toBe(false);
  expect(f.contents.get(otherKey)?.toString()).toBe('another owner');
  expect(await collector.inspect(f.ownerId, f.assetId)).toBeNull();
  await store.applyAudioAssetEvent(randomUUID(), {
    ownerId: f.ownerId,
    holders: [],
    bootstrapAssetIds: [f.assetId],
  });
  expect(await collector.inspect(f.ownerId, f.assetId)).toEqual({
    assetId: f.assetId,
    ownerId: f.ownerId,
    exactObjectKeys: [published],
  });
});

it('retains automatic jobs through retry, reconciliation and pending cancellation; rebinds manually before GC', async () => {
  const f = await mediaFixture();
  await f.transaction((client) =>
    enqueueVideoDerivativeIntents(client, f.ownerId, [f.assetId], true),
  );
  const assets = new AssetStore(f.pool, true);
  const usage = async () =>
    Number(
      (
        await f.pool.query('SELECT used_bytes FROM mio_storage_usage WHERE owner_id=$1', [
          f.ownerId,
        ])
      ).rows[0].used_bytes,
    );
  const intent = (await assets.claimDerivative())!;
  const job = await mediaJob(f, {
    requestId: intent.request_id,
    operation: 'video.derivatives',
    inputs: [{ assetId: f.assetId }],
    parameters: { profile: intent.profile },
  });
  await assets.linkDerivative(intent, job.id);
  await f.media.accept({ ...resultIdentity(job), state: 'failed', errorCode: 'STORAGE_FAILURE' });
  const second = (await f.media.ownerView(job.id, f.ownerId))!;
  expect(second).toMatchObject({ attempt: 2, state: 'accepted' });
  expect(await usage()).toBe(42);
  await f.media.accept({ ...resultIdentity(second), state: 'failed', errorCode: 'INPUT_INVALID' });
  expect(await usage()).toBe(0);
  const retryId = randomUUID();
  const third = await f.media.retry(f.ownerId, job.id, retryId);
  expect(third.attempt).toBe(3);
  expect(await usage()).toBe(42);
  expect((await f.media.control(f.ownerId, job.id, 'cancel')).state).toBe('cancel_requested');
  expect(await usage()).toBe(42);
  const cancelled = { ...resultIdentity(third), state: 'cancelled' as const };
  await f.media.accept(cancelled);
  await f.media.accept(cancelled);
  expect(await usage()).toBe(0);
  expect((await f.media.retry(f.ownerId, job.id, retryId)).state).toBe('cancelled');
  expect(await usage()).toBe(0);
  const late = (await assets.claimDerivative())!;
  await expect(
    mediaJob(f, {
      requestId: late.request_id,
      operation: 'video.derivatives',
      inputs: [{ assetId: f.assetId }],
      parameters: { profile: late.profile },
    }),
  ).rejects.toMatchObject({ status: 404, code: 'ASSET_NOT_FOUND' });
  expect(await usage()).toBe(0);
});

it('does not rebind a terminal automatic derivative after GC claims the released input', async () => {
  const f = await mediaFixture();
  await f.transaction((client) =>
    enqueueVideoDerivativeIntents(client, f.ownerId, [f.assetId], true),
  );
  const late = (await new AssetStore(f.pool, true).claimDerivative())!;
  const usage = async () =>
    Number(
      (
        await f.pool.query('SELECT used_bytes FROM mio_storage_usage WHERE owner_id=$1', [
          f.ownerId,
        ])
      ).rows[0].used_bytes,
    );
  const next = await mediaJob(f, {
    requestId: late.request_id,
    operation: 'video.derivatives',
    inputs: [{ assetId: f.assetId }],
    parameters: { profile: late.profile },
  });
  await f.media.accept({ ...resultIdentity(next), state: 'failed', errorCode: 'INPUT_INVALID' });
  expect(await usage()).toBe(0);
  const collector = gc(f);
  expect(await collector.inspect(f.ownerId, f.assetId)).toMatchObject({ assetId: f.assetId });
  await collector.collect(f.ownerId, signal);
  await expect(f.media.retry(f.ownerId, next.id, randomUUID())).rejects.toMatchObject({
    status: 404,
    code: 'ASSET_NOT_FOUND',
  });
  expect(await usage()).toBe(0);
});

it.each([
  'before',
  'after',
  'public',
  'before-failed',
  'after-failed',
  'before-admission',
  'public-during-admission',
  'reimport',
])('removes a canvas video %s settlement and distinguishes public job reuse', async (phase) => {
  const f = await canvasFixture(true);
  const media = new MediaStore(f.pool);
  const { firstCanvasId: id } = await f.project();
  const assetId = await f.asset(f.ownerId, 'video/mp4');
  const { raw_key: key } = (
    await f.pool.query<{ raw_key: string }>('SELECT raw_key FROM mio_assets WHERE id=$1', [assetId])
  ).rows[0]!;
  const submit = async (requestId: string) =>
    (
      await media.create(
        f.ownerId,
        {
          requestId,
          operation: 'video.derivatives',
          inputs: [{ assetId }],
          parameters: { profile: 'canvas' },
        },
        [{ assetId, key, sizeBytes: 42, etag: 'canvas' }],
      )
    ).job;
  const publicJob = phase === 'public' ? await submit(randomUUID()) : undefined;
  const patch = (baseRevision: number) =>
    f.request('canvases/' + id, 'PATCH', {
      requestId: randomUUID(),
      baseRevision,
      document: document(baseRevision === 1 ? [] : [node('video', 'video', { assetId })]),
    });
  expect((await patch(0)).status).toBe(200);
  const intent = (
    await f.pool.query<{ request_id: string; job_id: string | null }>(
      'SELECT request_id,job_id FROM mio_canvas_derivatives WHERE asset_id=$1',
      [assetId],
    )
  ).rows[0]!;
  if (phase === 'before-admission' || phase === 'reimport' || phase === 'public-during-admission') {
    if (phase === 'reimport') {
      const history = await f.history({ producerKind: 'video', mediaType: 'video', assetId });
      await new PersonalLibraryStore(f.pool).save(f.ownerId, {
        requestId: randomUUID(),
        targetFolderId: null,
        sources: [{ kind: 'generation_history', historyId: history.historyId }],
      });
      await f.service.deleteHistory(f.actor, {
        requestId: randomUUID(),
        historyIds: [history.historyId],
      });
    }
    const claimed = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    const broker = vi.spyOn(ComputeBroker, 'connect').mockResolvedValue({
      onClose: () => {},
      consumeMedia: async () => {},
      publishMedia: async () => {},
      close: async () => {},
    } as unknown as ComputeBroker);
    const service = createMediaService(
      new MediaStore(new Pool({ connectionString: f.database.url })),
      {
        ...f.objects,
        async head() {
          claimed.resolve();
          await resume.promise;
          return { size: 42, etag: 'canvas' };
        },
        async readMedia() {
          throw new Error('unexpected worker read');
        },
      },
      { brokerURL: 'amqp://127.0.0.1/unused', brokerUser: 'fixture', expectedResultUser: 'worker' },
    );
    onTestFinished(async () => {
      await service.close();
      broker.mockRestore();
    });
    const scheduler = startCanvasDerivatives(f.store, service);
    if (phase === 'public-during-admission') {
      let reused;
      try {
        await claimed.promise;
        // The first worker is still inspecting the source when a second worker can reclaim it.
        reused = await submit(randomUUID());
        await f.pool.query(
          'UPDATE mio_canvas_derivatives SET next_attempt_at=now() WHERE asset_id=$1',
          [assetId],
        );
        const other = startCanvasDerivatives(f.store, service);
        try {
          await expect
            .poll(
              async () =>
                (
                  await f.pool.query(
                    'SELECT job_id FROM mio_canvas_derivatives WHERE asset_id=$1',
                    [assetId],
                  )
                ).rows[0].job_id,
            )
            .toBe(reused.id);
        } finally {
          await other.close();
        }
      } finally {
        resume.resolve();
        await scheduler.close();
      }
      expect(
        (await f.pool.query('SELECT id FROM mio_media_jobs WHERE owner_id=$1', [f.ownerId])).rows,
      ).toEqual([{ id: reused.id }]);
      expect((await f.pool.query('SELECT job_id FROM mio_media_outbox')).rows).toEqual([
        { job_id: reused.id },
      ]);
      expect(
        (
          await f.pool.query('SELECT automatic_derivative FROM mio_media_jobs WHERE id=$1', [
            reused.id,
          ])
        ).rows,
      ).toEqual([{ automatic_derivative: false }]);
      expect(
        (
          await f.pool.query(
            "SELECT holder_id FROM mio_asset_holders WHERE asset_id=$1 AND holder_type='media:input'",
            [assetId],
          )
        ).rows,
      ).toEqual([{ holder_id: reused.id }]);
      await media.accept({
        ...resultIdentity(reused),
        state: 'failed',
        errorCode: 'INPUT_INVALID',
      });
      expect((await patch(1)).status).toBe(200);
      expect(
        (
          await f.pool.query(
            "SELECT holder_id FROM mio_asset_holders WHERE asset_id=$1 AND holder_type='media:input'",
            [assetId],
          )
        ).rows,
      ).toEqual([]);
      return;
    }
    try {
      await claimed.promise;
      expect((await patch(1)).status).toBe(200);
    } finally {
      resume.resolve();
      await scheduler.close();
    }
    expect(
      (
        await f.pool.query(
          'SELECT job_id,error_code FROM mio_canvas_derivatives WHERE asset_id=$1',
          [assetId],
        )
      ).rows,
    ).toEqual([{ job_id: null, error_code: null }]);
    expect(
      (
        await f.pool.query('SELECT used_bytes FROM mio_storage_usage WHERE owner_id=$1', [
          f.ownerId,
        ])
      ).rows[0].used_bytes,
    ).toBe(phase === 'reimport' ? '42' : '0');
    if (phase === 'before-admission') {
      expect((await patch(2)).status).toBe(404);
      return;
    }
    expect((await patch(2)).status).toBe(200);
    await f.pool.query(
      'UPDATE mio_canvas_derivatives SET next_attempt_at=now() WHERE asset_id=$1',
      [assetId],
    );
    const restarted = startCanvasDerivatives(f.store, service);
    try {
      await expect
        .poll(
          async () =>
            (
              await f.pool.query(
                `SELECT j.automatic_derivative,j.id<>j.request_id AS independent
           FROM mio_canvas_derivatives d JOIN mio_media_jobs j ON j.id=d.job_id
          WHERE d.asset_id=$1 AND j.request_id=$2`,
                [assetId, intent.request_id],
              )
            ).rows,
        )
        .toEqual([{ automatic_derivative: true, independent: true }]);
    } finally {
      await restarted.close();
    }
    return;
  }
  const job = publicJob ?? (await submit(intent.request_id));
  expect(intent.job_id).toBe(publicJob?.id ?? null);
  expect(job.id).not.toBe(job.request_id);
  expect(
    (await f.pool.query('SELECT automatic_derivative FROM mio_media_jobs WHERE id=$1', [job.id]))
      .rows,
  ).toEqual([{ automatic_derivative: !publicJob }]);
  const usage = async () =>
    Number(
      (
        await f.pool.query('SELECT used_bytes FROM mio_storage_usage WHERE owner_id=$1', [
          f.ownerId,
        ])
      ).rows[0].used_bytes,
    );
  const before = phase.startsWith('before');
  if (before) expect((await patch(1)).status).toBe(200);
  expect(await usage()).toBe(42);
  if (phase.endsWith('failed'))
    await media.accept({ ...resultIdentity(job), state: 'failed', errorCode: 'INPUT_INVALID' });
  else {
    const { saved } = await finishPreview(media, f.ownerId, job, new Map());
    expect(saved.state).toBe('succeeded');
    expect(saved.outputs.map((o) => o.role)).toEqual([
      'poster',
      'preview',
      'hls',
      'hls',
      'segment',
    ]);
    expect(
      (
        await f.pool.query(
          "SELECT 1 FROM mio_asset_holders WHERE holder_type='media:result' AND holder_id=$1",
          [job.id],
        )
      ).rowCount,
    ).toBe(5);
  }
  if (!before) {
    expect(await usage()).toBe(42);
    expect((await patch(1)).status).toBe(200);
  }
  expect(await usage()).toBe(0);
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM mio_asset_holders WHERE holder_type='media:input' AND holder_id=$1",
        [job.id],
      )
    ).rowCount,
  ).toBe(0);
});
