import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Pool } from 'pg';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type {
  ComputeResultV1,
  MediaFile,
  MediaManifest,
  MediaRequest,
  MediaResult,
} from '@mio/compute-contracts';
import { mediaObjectPrefix } from '@mio/compute-contracts';
import { AssetStore } from '../../src/assets/store.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import type { StorageHolder } from '../../src/assets/storage.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { ComputeBroker } from '../../src/integrations/rabbitmq.ts';
import { ComputeStore } from '../../src/compute/transcode/store.ts';
import type { JobRow } from '../../src/compute/transcode/store.ts';
import { createComputeService } from '../../src/compute/transcode/service.ts';
import { createComputeHandler } from '../../src/compute/transcode/http.ts';
import { createMediaHandler } from '../../src/compute/media/http.ts';
import { listenLoopback } from '../support/http-server.ts';
import { lockComputeCapacity } from '../../src/compute/capacity.ts';
import { MediaStore } from '../../src/compute/media/store.ts';
import type { MediaJobRow } from '../../src/compute/media/model.ts';
import { createMediaService } from '../../src/compute/media/service.ts';
import { PersonalLibraryStore } from '../../src/personal-library/store.ts';
import { enqueueVideoDerivativeIntents } from '../../src/assets/media-ready.ts';
import {
  addAssetHolders,
  handoffAssetBootstrap,
  lockAssetOwner,
  replaceAssetHolders,
} from '../../src/asset-library/references.ts';
import { libraryFixture } from './fixture.ts';

const config = {
  brokerURL: 'amqp://fake:fake@127.0.0.1/unused',
  brokerUser: 'fake',
  expectedResultUser: 'worker',
};
afterEach(() => vi.restoreAllMocks());

/** Real services, stores and triggers; only the worker transport and COS are substituted. */
async function producers(derivatives = false) {
  const f = await libraryFixture(true);
  const transcodeReceiver = Promise.withResolvers<(result: ComputeResultV1) => Promise<void>>();
  const mediaReceiver = Promise.withResolvers<(result: MediaResult) => Promise<void>>();
  const publish = vi.fn(async () => {});
  vi.spyOn(ComputeBroker, 'connect').mockImplementation(
    async () =>
      ({
        onClose: () => {},
        consume: async (receive: (result: ComputeResultV1) => Promise<void>) => {
          transcodeReceiver.resolve(receive);
        },
        consumeMedia: async (receive: (result: MediaResult) => Promise<void>) => {
          mediaReceiver.resolve(receive);
        },
        publish,
        publishMedia: publish,
        close: async () => {},
      }) as unknown as ComputeBroker,
  );
  const bytes = new Map<string, Uint8Array>();
  const metadata = new Map<string, { size: number; etag: string; sha256: string }>();
  function put(key: string, value: string | Uint8Array) {
    const data = typeof value === 'string' ? Buffer.from(value) : value;
    const sha256 = createHash('sha256').update(data).digest('hex');
    const meta = { size: data.length, etag: 'etag-' + sha256, sha256 };
    bytes.set(key, data);
    metadata.set(key, meta);
    return { key, sizeBytes: data.length, etag: meta.etag, sha256 };
  }
  const head = vi.fn(async (key: string) => {
    const meta = metadata.get(key);
    if (!meta) throw new Error('FAKE_OBJECT_MISSING');
    return meta;
  });
  const objects: AssetObjectStore = {
    ...f.objects,
    head,
    readMedia: async (key, etag, size) => {
      const data = bytes.get(key)!;
      expect(metadata.get(key)?.etag).toBe(etag);
      expect(data.length).toBe(size);
      return data;
    },
  };
  const computePool = new Pool({ connectionString: f.database.url, max: 1 });
  const mediaPool = new Pool({ connectionString: f.database.url, max: 1 });
  const compute = new ComputeStore(computePool);
  const media = new MediaStore(mediaPool, undefined, derivatives);
  const transcodeService = createComputeService(compute, objects, config);
  const mediaService = createMediaService(media, objects, config);
  onTestFinished(async () => {
    await Promise.all([transcodeService.close(), mediaService.close()]);
  });
  const [receiveTranscode, receiveMedia] = await Promise.all([
    transcodeReceiver.promise,
    mediaReceiver.promise,
  ]);
  const assetId = await f.asset(f.ownerId, 'video/mp4');
  const key = (
    await f.pool.query<{ raw_key: string }>('SELECT raw_key FROM mio_assets WHERE id=$1', [assetId])
  ).rows[0]!.raw_key;
  put(key, Buffer.alloc(42));
  async function transcode() {
    const created = await transcodeService.create(f.actor, randomUUID(), assetId);
    return (await compute.owned(created.job.jobId, f.ownerId))!;
  }
  async function createMedia(request: MediaRequest) {
    const created = await mediaService.create(f.actor, request);
    return (await media.ownerView(created.job.jobId, f.ownerId))!;
  }
  const trim = () =>
    createMedia({
      requestId: randomUUID(),
      operation: 'video.trim',
      inputs: [{ assetId }],
      parameters: { startSeconds: 1, endSeconds: 2 },
    });
  function transcodeSuccess(job: JobRow): Extract<ComputeResultV1, { state: 'succeeded' }> {
    return {
      version: 1,
      type: 'transcode.result',
      messageId: randomUUID(),
      commandId: job.command_id,
      jobId: job.id,
      attemptId: job.attempt_id,
      attempt: job.attempt,
      state: 'succeeded',
      output: put(`mio/derived/${job.id}/${job.attempt_id}/result.mp4`, 'transcoded video'),
    };
  }
  function success(
    job: MediaJobRow,
    files: readonly Pick<MediaFile, 'name' | 'role' | 'contentType'>[],
    data: MediaManifest['data'] = {},
  ) {
    const prefix = mediaObjectPrefix(job.id, job.attempt_id);
    const manifest: MediaManifest = {
      version: 1,
      jobId: job.id,
      attemptId: job.attempt_id,
      profile: 'standard-media',
      operation: job.operation,
      files: files.map((file) => ({ ...file, ...put(prefix + file.name, file.name) })),
      data,
    };
    const result: Extract<MediaResult, { state: 'succeeded' }> = {
      version: 1,
      type: 'media.result',
      messageId: randomUUID(),
      commandId: job.command_id,
      jobId: job.id,
      attemptId: job.attempt_id,
      attempt: job.attempt,
      state: 'succeeded',
      manifest: put(prefix + 'manifest.json', JSON.stringify(manifest)),
    };
    return { result, manifest };
  }
  async function histories(jobId: string) {
    return (
      await f.pool.query(
        `SELECT *,completed_at::text AS completed_text FROM mio_asset_history
        WHERE business_task_id=$1 ORDER BY output_index`,
        [jobId],
      )
    ).rows;
  }
  return {
    ...f,
    compute,
    media,
    computePool,
    mediaPool,
    transcodeService,
    mediaService,
    receiveTranscode,
    receiveMedia,
    put,
    metadata,
    head,
    assetId,
    transcode,
    createMedia,
    trim,
    transcodeSuccess,
    success,
    histories,
  };
}

const poster = { name: 'poster.jpg', role: 'poster', contentType: 'image/jpeg' } as const;
const primary = { name: 'result.mp4', role: 'primary', contentType: 'video/mp4' } as const;

it.each(['pending', 'deleting', 'deleted'] as const)(
  'returns 404 for GC-%s ready compute inputs and rolls back tasks, outboxes and input holds',
  async (state) => {
    const f = await producers();
    const key = (
      await f.pool.query<{ raw_key: string }>('SELECT raw_key FROM mio_assets WHERE id=$1', [
        f.assetId,
      ])
    ).rows[0]!.raw_key;
    await f.pool.query(
      'INSERT INTO mio_asset_gc_objects(object_key,owner_id,state) VALUES($1,$2,$3)',
      [key, f.ownerId, state],
    );
    const origin = 'https://app.invalid';
    const identity = async () => f.actor;
    const transcode = createComputeHandler(f.transcodeService, identity, [origin]);
    const media = createMediaHandler(f.mediaService, identity, [origin]);
    const server = createServer((request, response) => {
      void (request.url === '/api/v1/compute/jobs' ? transcode : media)(request, response);
    });
    const address = await listenLoopback(server);
    onTestFinished(
      () =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    );
    const before = (
      await f.pool.query(
        'SELECT holder_type,holder_id,asset_id FROM mio_asset_holders WHERE owner_id=$1 ORDER BY holder_type,holder_id,asset_id',
        [f.ownerId],
      )
    ).rows;
    for (const [path, body] of [
      ['/api/v1/compute/jobs', { requestId: randomUUID(), assetId: f.assetId }],
      [
        '/api/v1/compute/media',
        {
          requestId: randomUUID(),
          operation: 'video.trim',
          inputs: [{ assetId: f.assetId }],
          parameters: { startSeconds: 0, endSeconds: 1 },
        },
      ],
    ] as const) {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
    }
    expect(f.head).toHaveBeenCalledTimes(2);
    for (const table of [
      'mio_compute_jobs',
      'mio_compute_outbox',
      'mio_media_jobs',
      'mio_media_outbox',
    ])
      expect((await f.pool.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
    expect(
      (
        await f.pool.query(
          'SELECT holder_type,holder_id,asset_id FROM mio_asset_holders WHERE owner_id=$1 ORDER BY holder_type,holder_id,asset_id',
          [f.ownerId],
        )
      ).rows,
    ).toEqual(before);
  },
);

async function checkPurgeAndLegacyHolds(
  f: Awaited<ReturnType<typeof producers>>,
  activeHistoryIds: readonly string[],
  oldHolds: readonly StorageHolder[],
) {
  // Give the fixture source its own deletable history so no bootstrap masks the final tally.
  const source = await f.history({ producerKind: 'video', mediaType: 'video', assetId: f.assetId });
  await f.transaction((client) => handoffAssetBootstrap(client, f.ownerId, [f.assetId]));
  const storage = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const usage = () => storage.usage(f.ownerId);
  const { usedBytes, objectCount } = await usage();
  expect(objectCount).toBe(1 + oldHolds.flatMap((h) => h.assetIds).length);
  expect(usedBytes).toBeGreaterThan(42);
  await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [source.historyId, ...activeHistoryIds],
  });
  expect(await usage()).toMatchObject({ usedBytes, objectCount });
  expect(await f.service.recycle.empty(f.ownerId, randomUUID())).toEqual({
    purgedBatchCount: objectCount,
  });
  expect(await usage()).toMatchObject({ usedBytes: 0, objectCount: 0 });

  // Replay the pre-upgrade task holds on the now purged outputs.
  await f.transaction((client) => addAssetHolders(client, f.ownerId, oldHolds));
  expect(await usage()).toMatchObject({ usedBytes: usedBytes - 42, objectCount: objectCount - 1 });
  await storage.reconcileOwner(f.ownerId);
  expect(await usage()).toMatchObject({ usedBytes: 0, objectCount: 0 });
}

it('hands the verified transcode output to history and releases storage on purge', async () => {
  const f = await producers();
  const job = await f.transcode();
  const result = f.transcodeSuccess(job);
  expect(
    (
      await f.pool.query(
        "SELECT asset_id FROM mio_asset_holders WHERE holder_id=$1 AND holder_type='compute:input'",
        [job.id],
      )
    ).rows,
  ).toEqual([{ asset_id: f.assetId }]);
  expect(await f.histories(job.id)).toEqual([]);
  const started = Date.now();
  await f.receiveTranscode(result);
  const confirmed = (await f.compute.owned(job.id, f.ownerId))!;
  const [history] = await f.histories(job.id);
  expect(history).toMatchObject({
    owner_id: f.ownerId,
    producer_kind: 'compute.transcode',
    business_task_id: job.id,
    output_index: 0,
    asset_id: confirmed.result_asset_id,
    media_type: 'video',
    state: 'active',
    display_prompt: null,
    transcript: null,
  });
  expect(history.display_name).toMatch(/^转码_\d{8}_1\.mp4$/);
  expect(history.completed_at.toISOString()).toBe(confirmed.updated_at.toISOString());
  expect(
    (
      await f.pool.query(
        `SELECT h.completed_at=j.updated_at AS exact FROM mio_asset_history h
          JOIN mio_compute_jobs j ON j.id::text=h.business_task_id WHERE j.id=$1`,
        [job.id],
      )
    ).rows[0].exact,
  ).toBe(true);
  expect(history.completed_at.getTime()).toBeGreaterThanOrEqual(started);
  expect(f.head).toHaveBeenCalledWith(result.output.key, expect.any(AbortSignal));
  expect(
    (await f.pool.query('SELECT state FROM mio_assets WHERE id=$1', [history.asset_id])).rows[0]
      .state,
  ).toBe('ready');
  const beforeReplay = history.completed_text;
  await f.receiveTranscode(result);
  await f.receiveTranscode({ ...result, messageId: randomUUID() });
  expect(await f.histories(job.id)).toEqual([history]);
  expect(
    (
      await f.pool.query(
        'SELECT holder_type,holder_id FROM mio_asset_holders WHERE holder_id=$1 OR asset_id=$2',
        [job.id, history.asset_id],
      )
    ).rows,
  ).toEqual([{ holder_type: 'history', holder_id: history.id }]);
  await checkPurgeAndLegacyHolds(
    f,
    [history.id],
    [{ type: 'compute:result', id: job.id, assetIds: [history.asset_id] }],
  );
  await f.receiveTranscode({ ...result, messageId: randomUUID() });
  const [tombstone] = await f.histories(job.id);
  expect(tombstone).toMatchObject({
    id: history.id,
    state: 'purged',
    asset_id: null,
    completed_text: beforeReplay,
  });
  expect((await f.compute.owned(job.id, f.ownerId))!.result_asset_id).toBe(history.asset_id);
});

it('does not publish transcode history on mismatched COS metadata or failed results; history failure rolls back confirmation', async () => {
  const f = await producers();
  const job = await f.transcode();
  const result = f.transcodeSuccess(job);
  f.metadata.get(result.output.key)!.sha256 = 'b'.repeat(64);
  await expect(f.receiveTranscode(result)).rejects.toThrow('RESULT_OBJECT_MISMATCH');
  expect(await f.histories(job.id)).toEqual([]);
  expect((await f.compute.owned(job.id, f.ownerId))!.result_asset_id).toBeNull();
  f.metadata.get(result.output.key)!.sha256 = result.output.sha256;
  await f.pool.query(
    'ALTER TABLE mio_asset_history ADD CONSTRAINT fail_history CHECK(false) NOT VALID',
  );
  try {
    await expect(f.receiveTranscode(result)).rejects.toThrow();
    expect((await f.compute.owned(job.id, f.ownerId))!.result_asset_id).toBeNull();
    expect(
      (await f.pool.query('SELECT id FROM mio_compute_inbox WHERE id=$1', [result.messageId])).rows,
    ).toEqual([]);
    expect(
      (await f.pool.query('SELECT id FROM mio_assets WHERE raw_key=$1', [result.output.key])).rows,
    ).toEqual([]);
  } finally {
    await f.pool.query('ALTER TABLE mio_asset_history DROP CONSTRAINT fail_history');
  }
  await f.receiveTranscode(result);
  expect(await f.histories(job.id)).toHaveLength(1);
  const failed = await f.transcode();
  const { output: _output, ...envelope } = f.transcodeSuccess(failed);
  void _output;
  await f.receiveTranscode({ ...envelope, state: 'failed', errorCode: 'INPUT_INVALID' });
  expect(await f.histories(failed.id)).toEqual([]);
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM mio_asset_holders WHERE holder_type='compute:input' AND holder_id=$1",
        [failed.id],
      )
    ).rowCount,
  ).toBe(0);
});

it('registers trim and multi-frame independent outputs in manifest order, excluding previews without renumbering', async () => {
  const f = await producers();
  const trimmed = await f.trim();
  const trimResult = f.success(trimmed, [primary]);
  await f.receiveMedia(trimResult.result);
  const [trimHistory] = await f.histories(trimmed.id);
  expect(trimHistory).toMatchObject({
    producer_kind: 'compute.media',
    output_index: 0,
    media_type: 'video',
    display_prompt: null,
  });
  expect(trimHistory.display_name).toMatch(/^剪辑_\d{8}_1\.mp4$/);
  const frames = await f.createMedia({
    requestId: randomUUID(),
    operation: 'frames.extract',
    inputs: [{ assetId: f.assetId }],
    parameters: { mode: 'timestamps', timestamps: [1, 2] },
  });
  const output = f.success(frames, [
    { name: 'preview.mp4', role: 'preview', contentType: 'video/mp4' },
    { name: 'frame-0.png', role: 'frame', contentType: 'image/png' },
    { name: 'poster.jpg', role: 'poster', contentType: 'image/jpeg' },
    { name: 'frame-1.jpg', role: 'frame', contentType: 'image/jpeg' },
  ]);
  await f.receiveMedia(output.result);
  const histories = await f.histories(frames.id);
  expect(histories.map((h) => h.output_index)).toEqual([1, 3]);
  expect(histories.map((h) => h.media_type)).toEqual(['image', 'image']);
  expect(histories.map((h) => h.display_prompt)).toEqual([null, null]);
  expect(histories.map((h) => h.display_name)).toEqual([
    expect.stringMatching(/^抽帧_\d{8}_2\.png$/),
    expect.stringMatching(/^抽帧_\d{8}_3\.jpg$/),
  ]);
  const completed = (await f.media.ownerView(frames.id, f.ownerId))!;
  expect(
    histories.every((h) => h.completed_at.toISOString() === completed.updated_at.toISOString()),
  ).toBe(true);
  await f.receiveMedia(output.result);
  await f.receiveMedia({ ...output.result, messageId: randomUUID() });
  expect(await f.histories(frames.id)).toEqual(histories);
  expect(
    (
      await f.pool.query(
        "SELECT asset_id FROM mio_asset_holders WHERE holder_type='asset' AND asset_id=ANY($1::uuid[])",
        [completed.outputs.map((o) => o.assetId)],
      )
    ).rows,
  ).toEqual([]);
  const resultHolds = async () =>
    (
      await f.pool.query(
        `SELECT f.role FROM mio_asset_holders h JOIN mio_media_files f ON f.asset_id=h.asset_id
         WHERE h.holder_type='media:result' AND h.holder_id=ANY($1::text[]) ORDER BY f.ordinal`,
        [[trimmed.id, frames.id]],
      )
    ).rows;
  const internal = [{ role: 'preview' }, { role: 'poster' }];
  expect(await resultHolds()).toEqual(internal);
  await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [histories[0]!.id],
  });
  await f.receiveMedia({ ...output.result, messageId: randomUUID() });
  expect((await f.histories(frames.id)).map((h) => h.state)).toEqual(['recycled', 'active']);
  expect((await f.media.ownerView(frames.id, f.ownerId))!.outputs).toHaveLength(4);
  await checkPurgeAndLegacyHolds(
    f,
    [trimHistory.id, histories[1]!.id],
    [
      { type: 'media:result', id: trimmed.id, assetIds: [trimHistory.asset_id] },
      { type: 'media:result', id: frames.id, assetIds: histories.map((h) => h.asset_id) },
    ],
  );
  expect(await resultHolds()).toEqual(internal);
});

it('charges only the selected last frame when a shot edit extracts both endpoints', async () => {
  const f = await producers();
  const requestId = randomUUID();
  const { job } = await f.mediaService.createForBusiness(
    f.actor,
    {
      requestId,
      operation: 'frames.extract',
      inputs: [{ assetId: f.assetId }],
      parameters: { mode: 'first_last', maxFrames: 2 },
    },
    {
      context: { projectId: randomUUID(), contextType: 'drama_shot', contextId: randomUUID() },
      output: { role: 'frame', name: 'frame-1.jpg' },
      sourceLabel: '镜头抽帧',
      sourceSnapshot: { shotNumber: 1 },
    },
  );
  const pending = (await f.media.ownerView(job.jobId, f.ownerId))!;
  const output = f.success(pending, [
    { name: 'frame-0.jpg', role: 'frame', contentType: 'image/jpeg' },
    { name: 'frame-1.jpg', role: 'frame', contentType: 'image/jpeg' },
  ]);
  await f.receiveMedia(output.result);
  const { outputs } = (await f.media.ownerView(job.jobId, f.ownerId))!;
  expect(outputs).toHaveLength(2);
  const histories = await f.histories(job.jobId);
  expect(histories).toMatchObject([{ asset_id: outputs[1]!.assetId, output_index: 1 }]);
  await checkPurgeAndLegacyHolds(
    f,
    [histories[0].id],
    [{ type: 'media:result', id: job.jobId, assetIds: [outputs[1]!.assetId] }],
  );
});

it('retains the unpublished upscale result for the video job without a second history', async () => {
  const f = await producers();
  const { job } = await f.mediaService.createForBusiness(
    f.actor,
    {
      requestId: randomUUID(),
      operation: 'video.trim',
      inputs: [{ assetId: f.assetId }],
      parameters: { startSeconds: 0, endSeconds: 2 },
    },
    { output: { role: 'primary' }, publish: false },
  );
  const pending = (await f.media.ownerView(job.jobId, f.ownerId))!;
  await f.receiveMedia(f.success(pending, [primary]).result);
  const processed = (await f.media.ownerView(job.jobId, f.ownerId))!;
  expect(processed.state).toBe('succeeded');
  expect(await f.histories(job.jobId)).toEqual([]);
  expect(
    (
      await f.pool.query(
        'SELECT holder_type,holder_id FROM mio_asset_holders WHERE holder_id=$1 OR asset_id=$2',
        [job.jobId, processed.outputs[0]!.assetId],
      )
    ).rows,
  ).toEqual([{ holder_type: 'media:result', holder_id: job.jobId }]);
});

it('keeps rejected media in reconciliation with no history and commits only a verified recovery', async () => {
  const f = await producers();
  const job = await f.trim();
  const inputs = async (id: string) =>
    (
      await f.pool.query(
        "SELECT asset_id FROM mio_asset_holders WHERE holder_type='media:input' AND holder_id=$1",
        [id],
      )
    ).rows;
  const output = f.success(job, [primary]);
  const file = output.manifest.files[0]!;
  f.metadata.get(file.key)!.size++;
  await f.receiveMedia(output.result);
  expect((await f.media.ownerView(job.id, f.ownerId))!.state).toBe('reconciling');
  expect(await inputs(job.id)).toEqual([{ asset_id: f.assetId }]);
  expect(await f.histories(job.id)).toEqual([]);
  expect(
    (await f.pool.query('SELECT asset_id FROM mio_media_files WHERE job_id=$1', [job.id])).rows,
  ).toEqual([]);
  f.metadata.get(file.key)!.size = file.sizeBytes;
  await f.receiveMedia(output.result);
  expect(await f.histories(job.id)).toHaveLength(1);
  expect((await f.media.ownerView(job.id, f.ownerId))!.state).toBe('succeeded');
  expect(await inputs(job.id)).toEqual([]);
  const cancelled = await f.trim();
  await f.mediaService.cancel(f.actor, cancelled.id);
  await f.receiveMedia(f.success(cancelled, [primary]).result);
  expect(await f.histories(cancelled.id)).toEqual([]);
  expect(await inputs(cancelled.id)).toEqual([]);
});

it('rolls back all media output publication if history registration fails and never revives purged outputs', async () => {
  const f = await producers();
  const job = await f.trim();
  const output = f.success(job, [primary]);
  await f.pool.query(
    'ALTER TABLE mio_asset_history ADD CONSTRAINT fail_history CHECK(false) NOT VALID',
  );
  try {
    await expect(f.receiveMedia(output.result)).rejects.toThrow();
    expect((await f.media.ownerView(job.id, f.ownerId))!.state).not.toBe('succeeded');
    expect(
      (await f.pool.query('SELECT asset_id FROM mio_media_files WHERE job_id=$1', [job.id])).rows,
    ).toEqual([]);
    expect(
      (await f.pool.query('SELECT id FROM mio_media_inbox WHERE id=$1', [output.result.messageId]))
        .rows,
    ).toEqual([]);
  } finally {
    await f.pool.query('ALTER TABLE mio_asset_history DROP CONSTRAINT fail_history');
  }
  await f.receiveMedia(output.result);
  const [history] = await f.histories(job.id);
  await f.transaction(async (client) => {
    await lockAssetOwner(client, f.ownerId);
    await client.query("UPDATE mio_asset_history SET state='purged',asset_id=NULL WHERE id=$1", [
      history.id,
    ]);
    await client.query(
      "DELETE FROM mio_asset_holders WHERE holder_type='history' AND holder_id=$1",
      [history.id],
    );
  });
  await f.receiveMedia({ ...output.result, messageId: randomUUID() });
  expect(await f.histories(job.id)).toEqual([{ ...history, state: 'purged', asset_id: null }]);
  expect((await f.media.ownerView(job.id, f.ownerId))!.outputs[0]!.assetId).toBe(history.asset_id);
});

it('registers exported, composed, split and audio results but not subsidiary data files', async () => {
  const f = await producers();
  const cases: {
    request: MediaRequest;
    files: readonly Pick<MediaFile, 'name' | 'role' | 'contentType'>[];
    types: string[];
  }[] = [
    {
      request: {
        requestId: randomUUID(),
        operation: 'media.export',
        inputs: [{ assetId: f.assetId }],
        parameters: { format: 'gif' },
      },
      files: [
        { name: 'palette.png', role: 'data', contentType: 'image/png' },
        { name: 'export.gif', role: 'primary', contentType: 'image/gif' },
      ],
      types: ['image'],
    },
    {
      request: {
        requestId: randomUUID(),
        operation: 'composition.render',
        inputs: [{ assetId: f.assetId }],
        parameters: {
          resolution: '720p',
          durationSeconds: 1,
          tracks: [{ kind: 'video', index: 0 }],
          items: [{ kind: 'video', track: 0, inputIndex: 0, startSeconds: 0, durationSeconds: 1 }],
        },
      },
      files: [primary],
      types: ['video'],
    },
    {
      request: {
        requestId: randomUUID(),
        operation: 'video.split',
        inputs: [{ assetId: f.assetId }],
        parameters: { boundaries: [1] },
      },
      files: [
        { name: 'segment-0.mp4', role: 'segment', contentType: 'video/mp4' },
        { name: 'segment-1.mp4', role: 'segment', contentType: 'video/mp4' },
      ],
      types: ['video', 'video'],
    },
    {
      request: {
        requestId: randomUUID(),
        operation: 'audio.extract',
        inputs: [{ assetId: f.assetId }],
        parameters: { profile: 'original', format: 'mp3' },
      },
      files: [{ name: 'audio.mp3', role: 'audio', contentType: 'audio/mpeg' }],
      types: ['audio'],
    },
    {
      request: {
        requestId: randomUUID(),
        operation: 'video.reference_prepare',
        inputs: [{ assetId: f.assetId }],
        parameters: {},
      },
      files: [primary],
      types: ['video'],
    },
  ];
  for (const entry of cases) {
    const job = await f.createMedia(entry.request);
    const output = f.success(job, entry.files);
    await f.receiveMedia(output.result);
    const histories = await f.histories(job.id);
    expect(histories.map((h) => h.media_type)).toEqual(entry.types);
    expect(histories.every((h) => h.display_prompt === null && h.completed_at !== null)).toBe(true);
    if (entry.request.operation === 'media.export') expect(histories[0]!.output_index).toBe(1);
    if (entry.request.operation === 'video.split')
      expect(
        (
          await f.pool.query(
            `SELECT storage_class FROM mio_assets a JOIN mio_media_files f ON f.asset_id=a.id WHERE f.job_id=$1`,
            [job.id],
          )
        ).rows,
      ).toEqual([{ storage_class: 'content' }, { storage_class: 'content' }]);
  }
});

it.each([
  ['composition.render', true],
  ['composition.render', false],
  ['video.mix', true],
  ['video.mix', false],
] as const)(
  'publishes only the primary history and schedules missing previews for %s with poster=%s',
  async (operation, companion) => {
    const f = await producers(true);
    const request = { requestId: randomUUID(), inputs: [{ assetId: f.assetId }] };
    const job = await f.createMedia(
      operation === 'video.mix'
        ? {
            ...request,
            operation,
            parameters: {
              seed: 1,
              clips: [{ inputIndex: 0, startSeconds: 0, durationSeconds: 1 }],
            },
          }
        : {
            ...request,
            operation,
            parameters: {
              resolution: '720p',
              durationSeconds: 1,
              tracks: [{ kind: 'video', index: 0 }],
              items: [
                { kind: 'video', track: 0, inputIndex: 0, startSeconds: 0, durationSeconds: 1 },
              ],
            },
          },
    );
    const output = f.success(job, [
      { ...primary, name: operation === 'video.mix' ? 'mix.mp4' : 'composition.mp4' },
      ...(companion ? [poster] : []),
    ]);
    await f.receiveMedia(output.result);
    const history = await f.histories(job.id);
    expect(history).toHaveLength(1);
    const assetId = history[0]!.asset_id as string;
    const intents = await f.pool.query(
      'SELECT profile FROM mio_asset_derivative_intents WHERE asset_id=$1 ORDER BY profile',
      [assetId],
    );
    expect(intents.rows).toEqual(
      companion ? [{ profile: 'ordinary' }] : [{ profile: 'ordinary' }, { profile: 'poster' }],
    );
    const resolve = async () =>
      (await (await f.call('/api/v1/assets/resolve', { assetIds: [assetId] })).json()).assets[0];
    if (!companion) {
      expect((await resolve()).posterUrl).toBeNull();
      return;
    }
    const key = output.manifest.files[1]!.key;
    expect(
      (await f.pool.query('SELECT storage_class FROM mio_assets WHERE raw_key=$1', [key])).rows,
    ).toEqual([{ storage_class: 'internal' }]);
    expect(await resolve()).toMatchObject({
      posterUrl: expect.stringContaining(key),
      previewVideoUrl: null,
    });
    expect(
      (await f.service.history(f.actor, { limit: 10, mediaType: null, cursor: null })).items[0]
        ?.preview?.posterUrl,
    ).toContain(key);
    expect((await f.store.derivativePreviews(f.otherId, [assetId])).size).toBe(0);

    const assets = new AssetStore(f.pool, true);
    const intent = (await assets.claimDerivative())!;
    expect(intent).toMatchObject({ asset_id: assetId, profile: 'ordinary' });
    const ordinary = await f.createMedia({
      requestId: intent.request_id,
      operation: 'video.derivatives',
      inputs: [{ assetId }],
      parameters: { profile: 'ordinary' },
    });
    const derived = f.success(ordinary, [
      poster,
      { name: 'preview.mp4', role: 'preview', contentType: 'video/mp4' },
    ]);
    await assets.linkDerivative(intent, ordinary.id);
    await f.receiveMedia(derived.result);
    const previews = (await f.store.derivativePreviews(f.ownerId, [assetId])).get(assetId)!;
    expect(previews.filter((item) => item.role === 'poster')).toHaveLength(1);
    expect(await resolve()).toMatchObject({
      posterUrl: expect.stringContaining(key),
      previewVideoUrl: expect.stringContaining('preview.mp4'),
    });
    for (const state of ['pending', 'deleting', 'deleted']) {
      await f.pool.query(
        'INSERT INTO mio_asset_gc_objects(object_key,owner_id,state) VALUES($1,$2,$3) ON CONFLICT(object_key) DO UPDATE SET state=excluded.state',
        [key, f.ownerId, state],
      );
      expect((await resolve()).posterUrl).toContain(derived.manifest.files[0]!.key);
    }
  },
);

it.each([false, true])(
  'keeps both intents for a segment and poster with extra primary=%s',
  async (extraPrimary) => {
    const f = await producers(true);
    const job = await f.createMedia({
      requestId: randomUUID(),
      operation: 'video.split',
      inputs: [{ assetId: f.assetId }],
      parameters: { boundaries: [1] },
    });
    const output = f.success(job, [
      { name: 'segment-0.mp4', role: 'segment', contentType: 'video/mp4' },
      ...(extraPrimary ? [primary] : []),
      { name: 'poster.jpg', role: 'poster', contentType: 'image/jpeg' },
    ]);
    await f.receiveMedia(output.result);
    const intents = await f.pool.query(
      `SELECT f.name, array_agg(i.profile ORDER BY i.profile) AS profiles
       FROM mio_media_files f JOIN mio_asset_derivative_intents i ON i.asset_id=f.asset_id
       WHERE f.job_id=$1 GROUP BY f.name ORDER BY f.name`,
      [job.id],
    );
    const names = extraPrimary ? [primary.name, 'segment-0.mp4'] : ['segment-0.mp4'];
    expect(intents.rows).toEqual(names.map((name) => ({ name, profiles: ['ordinary', 'poster'] })));
  },
);

it('never adds history for ordinary/canvas derivatives, probes, scene detection, waveform or unchanged reference inputs', async () => {
  const f = await producers();
  const requests: MediaRequest[] = [
    {
      requestId: randomUUID(),
      operation: 'video.derivatives',
      inputs: [{ assetId: f.assetId }],
      parameters: { profile: 'ordinary' },
    },
    {
      requestId: randomUUID(),
      operation: 'video.derivatives',
      inputs: [{ assetId: f.assetId }],
      parameters: { profile: 'canvas' },
    },
    {
      requestId: randomUUID(),
      operation: 'media.probe',
      inputs: [{ assetId: f.assetId }],
      parameters: {},
    },
    {
      requestId: randomUUID(),
      operation: 'scenes.detect',
      inputs: [{ assetId: f.assetId }],
      parameters: {},
    },
    {
      requestId: randomUUID(),
      operation: 'audio.waveform',
      inputs: [{ assetId: f.assetId }],
      parameters: {},
    },
    {
      requestId: randomUUID(),
      operation: 'video.reference_prepare',
      inputs: [{ assetId: f.assetId }],
      parameters: {},
    },
  ];
  for (const request of requests) {
    const job = await f.createMedia(request);
    const files: Pick<MediaFile, 'name' | 'role' | 'contentType'>[] =
      request.operation === 'video.derivatives'
        ? [
            { name: 'preview.mp4', role: 'preview', contentType: 'video/mp4' },
            { name: 'poster.jpg', role: 'poster', contentType: 'image/jpeg' },
            { name: 'master.m3u8', role: 'hls', contentType: 'application/vnd.apple.mpegurl' },
            { name: 'segment.ts', role: 'segment', contentType: 'video/mp2t' },
            { name: 'canvas-audio.mp3', role: 'audio', contentType: 'audio/mpeg' },
          ]
        : request.operation === 'audio.waveform'
          ? [{ name: 'waveform.json', role: 'data', contentType: 'application/json' }]
          : [];
    await f.receiveMedia(f.success(job, files).result);
    expect(await f.histories(job.id)).toEqual([]);
    expect((await f.media.ownerView(job.id, f.ownerId))!.state).toBe('succeeded');
  }
  expect((await f.pool.query('SELECT id FROM mio_asset_history')).rows).toEqual([]);
});

it('sorts history by successful output confirmation rather than admission and preserves exact timestamps on replay', async () => {
  const f = await producers();
  const first = await f.transcode();
  const second = await f.transcode();
  await f.transaction(async (client) => {
    await lockComputeCapacity(client);
    await client.query(
      `UPDATE mio_compute_jobs SET created_at='2026-01-01T00:00:00Z',updated_at='2026-01-01T00:00:00Z'
        WHERE id=ANY($1::uuid[])`,
      [[first.id, second.id]],
    );
  });
  const secondResult = f.transcodeSuccess(second);
  await f.receiveTranscode(secondResult);
  const firstResult = f.transcodeSuccess(first);
  await f.receiveTranscode(firstResult);
  const [firstHistory] = await f.histories(first.id);
  const [secondHistory] = await f.histories(second.id);
  expect(
    (await f.service.history(f.actor, { mediaType: null, limit: 100, cursor: null })).items.map(
      (item) => item.historyId,
    ),
  ).toEqual([firstHistory.id, secondHistory.id]);
  expect(firstHistory.completed_at.getTime()).toBeGreaterThanOrEqual(
    secondHistory.completed_at.getTime(),
  );
  await f.receiveTranscode({ ...firstResult, messageId: randomUUID() });
  expect((await f.histories(first.id))[0].completed_text).toBe(firstHistory.completed_text);
});

it.each([
  ['transcode', 'input'],
  ['transcode', 'result'],
  ['media', 'input'],
  ['media', 'result'],
] as const)('locks storage usage before %s %s asset access', async (kind, phase) => {
  const f = await libraryFixture(true);
  const url = new URL(f.database.url);
  const applicationName = f.database.applicationName + '_producer';
  url.searchParams.set('application_name', applicationName);
  const pool = new Pool({ connectionString: url.toString(), max: 1 });
  onTestFinished(() => pool.end());
  const transcode = new ComputeStore(pool);
  const media = new MediaStore(pool);
  const assetId = await f.asset(f.ownerId, 'video/mp4');
  const key = (
    await f.pool.query<{ raw_key: string }>('SELECT raw_key FROM mio_assets WHERE id=$1', [assetId])
  ).rows[0]!.raw_key;
  const create = async () => {
    if (kind === 'transcode')
      return (await transcode.create(f.ownerId, randomUUID(), assetId, key, 42, 'source')).job;
    return (
      await media.create(
        f.ownerId,
        {
          requestId: randomUUID(),
          operation: 'video.trim',
          inputs: [{ assetId }],
          parameters: { startSeconds: 0, endSeconds: 1 },
        },
        [{ assetId, key, sizeBytes: 42, etag: 'source' }],
      )
    ).job;
  };
  const job = phase === 'result' ? await create() : undefined;
  const client = await pool.connect();
  const query = client.query.bind(client);
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let armed = true;
  const prefix =
    phase === 'input'
      ? kind === 'transcode'
        ? 'SELECT raw_key,size_bytes'
        : 'SELECT id,raw_key,size_bytes'
      : 'INSERT INTO mio_assets';
  const spy = vi.spyOn(client, 'query').mockImplementation(((...args: unknown[]) => {
    const sql = args[0];
    const text = typeof sql === 'string' ? sql.trimStart() : '';
    if (armed && text.startsWith(prefix)) {
      armed = false;
      reached.resolve();
      return resume.promise.then(() => Reflect.apply(query, client, args));
    }
    return Reflect.apply(query, client, args);
  }) as typeof client.query);
  client.release();
  const identity = {
    version: 1 as const,
    messageId: randomUUID(),
    jobId: job?.id ?? '',
    commandId: job?.command_id ?? '',
    attemptId: job?.attempt_id ?? '',
    attempt: 1 as const,
  };
  const work =
    phase === 'input'
      ? create()
      : kind === 'transcode'
        ? transcode.accept({
            ...identity,
            type: 'transcode.result',
            state: 'succeeded',
            output: {
              key: `mio/derived/${job!.id}/${job!.attempt_id}/result.mp4`,
              sizeBytes: 7,
              etag: 'verified',
              sha256: 'a'.repeat(64),
            },
          })
        : media.accept(
            {
              ...identity,
              type: 'media.result',
              state: 'succeeded',
              manifest: {
                key: mediaObjectPrefix(job!.id, job!.attempt_id) + 'manifest.json',
                sizeBytes: 3,
                etag: 'verified',
                sha256: 'a'.repeat(64),
              },
            },
            {
              version: 1,
              jobId: job!.id,
              attemptId: job!.attempt_id,
              profile: 'standard-media',
              operation: 'video.trim',
              data: {},
              files: [
                {
                  ...primary,
                  key: mediaObjectPrefix(job!.id, job!.attempt_id) + primary.name,
                  sizeBytes: 7,
                  etag: 'verified',
                  sha256: 'b'.repeat(64),
                },
              ],
            },
          );
  const observed = work.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
  const accounting = await f.pool.connect();
  try {
    await reached.promise;
    await accounting.query('BEGIN');
    await accounting.query("SET LOCAL lock_timeout='250ms'");
    await expect(
      accounting.query('SELECT owner_id FROM mio_storage_usage WHERE owner_id=$1 FOR UPDATE', [
        f.ownerId,
      ]),
    ).rejects.toMatchObject({ code: '55P03' });
    await accounting.query('ROLLBACK');
    const assetsHeld = (
      await f.pool.query(
        `SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
        WHERE a.application_name=$1 AND l.relation='mio_assets'::regclass`,
        [applicationName],
      )
    ).rows;
    expect(assetsHeld).toEqual([]);
  } finally {
    resume.resolve();
    await accounting.query('ROLLBACK');
    accounting.release();
    spy.mockRestore();
  }
  expect(await observed).toMatchObject({ ok: true });
});

it.each([true, false])(
  'settles only automatic poster and preview inputs (personal purge first: %s)',
  async (purgeFirst) => {
    const f = await producers(true);
    const owner = f.ownerId;
    const assets = new AssetStore(f.pool, true);
    const personal = new PersonalLibraryStore(f.pool);
    const history = await f.history({
      producerKind: 'video',
      mediaType: 'video',
      assetId: f.assetId,
    });
    const item = (
      await personal.save(owner, {
        requestId: randomUUID(),
        targetFolderId: null,
        sources: [{ kind: 'generation_history', historyId: history.historyId }],
      })
    ).items[0]!;
    await f.transaction(async (client) => {
      await handoffAssetBootstrap(client, owner, [f.assetId]);
      await enqueueVideoDerivativeIntents(client, owner, [f.assetId], true);
    });
    const usage = async () =>
      (
        await f.pool.query(
          'SELECT used_bytes,object_count FROM mio_storage_usage WHERE owner_id=$1',
          [owner],
        )
      ).rows[0];
    const one = { used_bytes: '42', object_count: '1' };
    const purge = async () => {
      const removed = await personal.operate(owner, 'deletions', {
        requestId: randomUUID(),
        targetFolderId: null,
        items: [{ kind: 'item', libraryItemId: item.libraryItemId, baseRevision: item.revision }],
      });
      const deleted = await f.service.deleteHistory(f.actor, {
        requestId: randomUUID(),
        historyIds: [history.historyId],
      });
      const response = await f.call('/api/v1/recycle-bin/purges', {
        requestId: randomUUID(),
        batchIds: [...removed.recycleBatchIds, deleted.items[0]!.recycleBatchId],
      });
      expect(await response.json()).toEqual({ purgedBatchCount: 2 });
    };
    const jobs = [];
    for (const profile of ['poster', 'ordinary'] as const) {
      const intent = (await assets.claimDerivative())!;
      expect(intent.profile).toBe(profile);
      const job = await f.createMedia({
        requestId: intent.request_id,
        operation: 'video.derivatives',
        inputs: [{ assetId: f.assetId }],
        parameters: { profile },
      });
      if (profile === 'poster') await assets.linkDerivative(intent, job.id);
      jobs.push({ intent, job });
    }
    if (purgeFirst) await purge();
    for (const { intent, job } of jobs) {
      const outputs =
        intent.profile === 'poster'
          ? [poster]
          : ([
              poster,
              { name: 'preview.mp4', role: 'preview', contentType: 'video/mp4' },
              { name: 'master.m3u8', role: 'hls', contentType: 'application/vnd.apple.mpegurl' },
              {
                name: 'sub-ordinary.m3u8',
                role: 'hls',
                contentType: 'application/vnd.apple.mpegurl',
              },
              { name: 'sub-ordinary0.ts', role: 'segment', contentType: 'video/mp2t' },
            ] as const);
      const output = f.success(job, outputs, {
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
      });
      expect(await usage()).toEqual(one);
      if (intent.profile === 'ordinary') {
        const file = output.manifest.files[0]!;
        f.metadata.get(file.key)!.size++;
        await f.receiveMedia(output.result);
        expect((await f.media.ownerView(job.id, owner))!.state).toBe('reconciling');
        expect(await usage()).toEqual(one);
        f.metadata.get(file.key)!.size = file.sizeBytes;
      }
      await f.receiveMedia(output.result);
      expect((await f.media.ownerView(job.id, owner))!.state).toBe('succeeded');
      const holders = async () =>
        (
          await f.pool.query(
            'SELECT holder_type FROM mio_asset_holders WHERE owner_id=$1 AND holder_id=$2',
            [owner, job.id],
          )
        ).rows;
      expect(await holders()).toEqual(outputs.map(() => ({ holder_type: 'media:result' })));
      if (intent.profile === 'ordinary') {
        // Replay the persisted pre-upgrade state: settlement committed, admission link outstanding.
        await f.transaction((client) =>
          replaceAssetHolders(client, owner, [
            { type: 'media:input', id: job.id, assetIds: [f.assetId] },
          ]),
        );
        expect(await usage()).toEqual(one);
      }
      // Outbox and inbox processing lock this job before the owner fence. A linker must
      // be able to settle the input without waiting on that job while it owns the fence.
      await f.transaction(async (client) => {
        await client.query('SELECT id FROM mio_media_jobs WHERE id=$1 FOR UPDATE', [job.id]);
        await assets.linkDerivative(intent, job.id);
      });
      await f.receiveMedia(output.result);
      expect((await f.media.ownerView(job.id, owner))!.outputs).toMatchObject(outputs);
      expect(await holders()).toEqual(outputs.map(() => ({ holder_type: 'media:result' })));
    }
    if (!purgeFirst) {
      expect(await usage()).toEqual(one);
      await purge();
    }
    expect(await usage()).toEqual({ used_bytes: '0', object_count: '0' });
    expect((await assets.derivativeView(f.assetId, owner)).profiles).toHaveLength(2);
  },
);

it('does not recharge a purged video if automatic admission is still inspecting its object', async () => {
  const f = await producers(true);
  const owner = f.ownerId;
  const history = await f.history({
    producerKind: 'video',
    mediaType: 'video',
    assetId: f.assetId,
  });
  await f.transaction(async (client) => {
    await handoffAssetBootstrap(client, owner, [f.assetId]);
    await enqueueVideoDerivativeIntents(client, owner, [f.assetId], true);
  });
  const intent = (await new AssetStore(f.pool, true).claimDerivative())!;
  const started = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const head = f.head.getMockImplementation()!;
  f.head.mockImplementationOnce(async (key) => {
    started.resolve();
    await resume.promise;
    return head(key);
  });
  const admitting = f.createMedia({
    requestId: intent.request_id,
    operation: 'video.derivatives',
    inputs: [{ assetId: f.assetId }],
    parameters: { profile: intent.profile },
  });
  try {
    await started.promise;
    const removed = await f.service.deleteHistory(f.actor, {
      requestId: randomUUID(),
      historyIds: [history.historyId],
    });
    expect(
      await (
        await f.call('/api/v1/recycle-bin/purges', {
          requestId: randomUUID(),
          batchIds: [removed.items[0]!.recycleBatchId],
        })
      ).json(),
    ).toEqual({ purgedBatchCount: 1 });
  } finally {
    resume.resolve();
  }
  await expect(admitting).rejects.toMatchObject({ status: 404, code: 'ASSET_NOT_FOUND' });
  expect(
    (
      await f.pool.query(
        'SELECT used_bytes,object_count FROM mio_storage_usage WHERE owner_id=$1',
        [owner],
      )
    ).rows[0],
  ).toEqual({ used_bytes: '0', object_count: '0' });
  expect((await f.pool.query('SELECT 1 FROM mio_media_jobs')).rowCount).toBe(0);
});
