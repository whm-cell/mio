import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { AssetLibraryStore } from '../../src/asset-library/store.ts';
import { createAssetLibraryService } from '../../src/asset-library/service.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { GenerationStore } from '../../src/generations/image/store.ts';
import { imageOutputKey } from '../../src/generations/image/contracts.ts';
import { createImageDecoder } from '../../src/generations/image/decode.ts';
import { materializeGeneration } from '../../src/generations/image/materialize.ts';
import { createVideoMaterializer } from '../../src/generations/video/media.ts';
import type { VideoCreateRequest } from '../../src/generations/video/contracts.ts';
import type { VideoMaterializedOutput } from '../../src/generations/video/execution.ts';
import type { AssetObjectStore } from '../../src/assets/contracts.ts';
import { generationFixture } from '../generations/fixture.ts';
import { libraryFixture } from './fixture.ts';

const historyQuery = { mediaType: null, cursor: null, limit: 20 } as const;

async function imageFixture() {
  const f = await generationFixture();
  onTestFinished(() => f.close());
  const library = createAssetLibraryService(
    new AssetLibraryStore(new Pool({ connectionString: f.database.url }), {
      materials: false,
      derivatives: false,
      automaticDerivatives: false,
    }),
    {
      ...f.objects,
      originalUrl: (key) => `https://cos.invalid/${key}`,
      downloadUrl: (key) => `https://cos.invalid/${key}?download=1`,
    },
    false,
  );
  onTestFinished(() => library.close());
  const next = async () => {
    const row = await f.store.claim();
    expect(row).toBeDefined();
    return row!;
  };
  async function checkpoint(row: Awaited<ReturnType<typeof next>>, count: number) {
    const saved = await f.files.receive(
      row.id,
      row.command.messageId,
      count,
      Array.from({ length: count }, () => ({ base64: f.bytes.toString('base64') })),
      'png',
    );
    expect(await f.store.checkpoint(row, saved.ref)).toBe(true);
    return saved.checkpoint;
  }
  return { ...f, library, next, checkpoint };
}

it('H02-H04: real image service registers each valid partial output after verified COS persistence', async () => {
  const f = await imageFixture();
  f.transport.mockResolvedValueOnce(
    Response.json({
      data: [
        { b64_json: f.bytes.toString('base64') },
        { b64_json: 'not an image' },
        { b64_json: f.bytes.toString('base64') },
      ],
    }),
  );
  const service = await f.start();
  const before = Date.now();
  const job = await service.createImage(f.actor, randomUUID(), f.modelRef, {
    prompt: '用户可见的猫咪提示词',
    n: 3,
  });
  await vi.waitFor(async () =>
    expect((await service.getImage(f.actor, job.jobId)).status).toBe('partial'),
  );
  const result = await service.getImage(f.actor, job.jobId);
  expect(result.outputs.map((output) => output.index)).toEqual([0, 2]);
  const histories = (
    await f.pool.query(
      `SELECT producer_kind,business_task_id,output_index,asset_id,display_prompt,completed_at,width,height
       FROM mio_asset_history ORDER BY output_index`,
    )
  ).rows;
  expect(histories).toHaveLength(2);
  for (const [position, history] of histories.entries()) {
    expect(history).toMatchObject({
      producer_kind: 'image',
      business_task_id: job.jobId,
      output_index: result.outputs[position]!.index,
      asset_id: result.outputs[position]!.assetId,
      display_prompt: '用户可见的猫咪提示词',
      width: 3,
      height: 2,
    });
    expect(history.completed_at.getTime()).toBeGreaterThanOrEqual(before);
    expect(history.completed_at.getTime()).toBeLessThanOrEqual(Date.now());
    expect(
      (
        await f.pool.query(
          'SELECT holder_type FROM mio_asset_holders WHERE asset_id=$1 ORDER BY holder_type',
          [history.asset_id],
        )
      ).rows,
    ).toEqual([{ holder_type: 'history' }]);
  }
  const page = await f.library.history(f.actor, historyQuery);
  expect(page.items).toHaveLength(2);
  expect(page.items.every((item) => item.available && item.preview?.originalUrl)).toBe(true);
  expect(f.transport).toHaveBeenCalledOnce();
});

it('H03: image edits hide the prompt and retire task inputs while retaining independent originals and results', async () => {
  const f = await imageFixture();
  const source = await f.addImageSource();
  const service = await f.start();
  const job = await service.createImage(f.actor, randomUUID(), f.modelRef, {
    prompt: '不要把此编辑词或原图提示词写入历史',
    operation: 'edit',
    imageAssetId: source.assetId,
    maskAssetId: source.assetId,
  });
  await vi.waitFor(async () =>
    expect((await service.getImage(f.actor, job.jobId)).status).toBe('completed'),
  );
  const page = await f.library.history(f.actor, historyQuery);
  expect(page.items).toHaveLength(1);
  const history = page.items[0]!;
  expect(history.displayPrompt).toBeNull();
  expect(history.displayName).toMatch(/^图片编辑_\d{8}_1\.png$/);
  expect(
    (
      await f.pool.query(
        'SELECT holder_type,holder_id FROM mio_asset_holders WHERE asset_id=$1 ORDER BY holder_type,holder_id',
        [source.assetId],
      )
    ).rows,
  ).toEqual([{ holder_type: 'asset', holder_id: source.assetId }]);
  await f.library.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [history.historyId],
  });
  expect((await f.library.history(f.actor, historyQuery)).items).toEqual([]);
  expect((await service.getImage(f.actor, job.jobId)).assetIds).toEqual([history.assetId]);
  expect(
    (
      await f.pool.query(
        "SELECT holder_id FROM mio_asset_holders WHERE asset_id=$1 AND holder_type='image_output'",
        [history.assetId],
      )
    ).rows,
  ).toEqual([]);
});

it('H04-H05/H09: image recovery preserves first confirmation time and never revives purged output identity', async () => {
  const f = await imageFixture();
  const job = await f.admit(randomUUID(), '分批完成的用户提示词', { n: 2 });
  await f.pool.query("UPDATE mio_image_jobs SET created_at='2001-01-01' WHERE id=$1", [job.jobId]);
  const firstRow = await f.next();
  const checkpoint = await f.checkpoint(firstRow, 2);
  const put = f.objects.putImage!;
  let blocked = true;
  f.objects.putImage = vi.fn<typeof put>(async (...args) => {
    if (blocked && args[0].includes('/1-')) throw new Error('fixture second output offline');
    return put(...args);
  });
  const confirm = (row: typeof firstRow) =>
    materializeGeneration(
      row,
      checkpoint,
      f.store,
      f.files,
      f.objects,
      createImageDecoder(),
      new AbortController().signal,
    );
  await confirm(firstRow);
  const first = (await f.pool.query('SELECT id,asset_id,completed_at FROM mio_asset_history'))
    .rows[0]!;
  expect(first.completed_at.getUTCFullYear()).not.toBe(2001);
  expect(
    (await f.store.imageGet(f.actor.userId, job.jobId)).outputs.map((output) => output.index),
  ).toEqual([0]);
  await f.pool.query("UPDATE mio_asset_history SET state='purged',asset_id=NULL WHERE id=$1", [
    first.id,
  ]);
  await f.pool.query("DELETE FROM mio_asset_holders WHERE holder_type='history' AND holder_id=$1", [
    first.id,
  ]);
  const storage = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  await storage.reconcileOwner(f.actor.userId);
  expect(await storage.usage(f.actor.userId)).toMatchObject({
    usedBytes: f.bytes.length,
    objectCount: 1,
  });
  blocked = false;
  const resumed = await f.next();
  await confirm(resumed);
  const facts = (
    await f.pool.query(
      'SELECT id,state,asset_id,output_index,completed_at FROM mio_asset_history ORDER BY output_index',
    )
  ).rows;
  expect(facts).toHaveLength(2);
  expect(facts[0]).toMatchObject({
    id: first.id,
    state: 'purged',
    asset_id: null,
    output_index: 0,
    completed_at: first.completed_at,
  });
  expect(facts[1]).toMatchObject({ state: 'active', output_index: 1 });
  expect(facts[1].completed_at.getTime()).toBeGreaterThanOrEqual(first.completed_at.getTime());
  const result = await f.store.imageGet(f.actor.userId, job.jobId);
  expect(result.status).toBe('completed');
  expect(result.outputs[0]!.assetId).toBe(first.asset_id);
  expect(
    (await f.pool.query("SELECT asset_id FROM mio_asset_holders WHERE holder_type='image_output'"))
      .rows,
  ).toEqual([]);
  expect(await storage.usage(f.actor.userId)).toMatchObject({
    usedBytes: f.bytes.length,
    objectCount: 1,
  });
  const saved = await f.files.save(checkpoint);
  await f.pool.query(
    "UPDATE mio_image_executions SET claim_id=$2,phase='materializing' WHERE job_id=$1",
    [job.jobId, resumed.claim_id],
  );
  expect(
    await f.store.acceptOutputs(resumed, Object.values(checkpoint.outputs), 'completed', saved),
  ).toBe(true);
  expect(
    (
      await f.pool.query(
        'SELECT id,state,completed_at FROM mio_asset_history ORDER BY output_index',
      )
    ).rows,
  ).toEqual(facts.map(({ id, state, completed_at }) => ({ id, state, completed_at })));
  expect(
    (await f.library.history(f.actor, historyQuery)).items.map((item) => item.assetId),
  ).toEqual([result.outputs[1]!.assetId]);
});

it('image COS mismatch and history write failure cannot leave an asset, result, or history behind', async () => {
  const f = await imageFixture();
  const job = await f.admit();
  const row = await f.next();
  const checkpoint = await f.checkpoint(row, 1);
  const key = imageOutputKey(row.id, 0, randomUUID(), 'png');
  checkpoint.outputs[0] = await f.objects.putImage!(
    key,
    f.bytes,
    'png',
    checkpoint.images[0]!.sha256,
    AbortSignal.timeout(1000),
  );
  checkpoint.attemptedKeys[0] = [key];
  await f.files.save(checkpoint);
  const head = f.objects.head;
  f.objects.head = async (...args) => ({ ...(await head(...args)), sha256: '0'.repeat(64) });
  const confirm = () =>
    materializeGeneration(
      row,
      checkpoint,
      f.store,
      f.files,
      f.objects,
      createImageDecoder(),
      new AbortController().signal,
    );
  await confirm();
  expect((await f.pool.query('SELECT id FROM mio_assets')).rows).toEqual([]);
  expect((await f.pool.query('SELECT id FROM mio_asset_history')).rows).toEqual([]);
  f.objects.head = head;
  const retry = await f.next();
  await f.pool.query(`CREATE FUNCTION reject_image_history() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture history write rejected'; END $$;
    CREATE TRIGGER reject_image_history BEFORE INSERT ON mio_asset_history
      FOR EACH ROW EXECUTE FUNCTION reject_image_history()`);
  await expect(
    materializeGeneration(
      retry,
      checkpoint,
      f.store,
      f.files,
      f.objects,
      createImageDecoder(),
      new AbortController().signal,
    ),
  ).rejects.toThrow('fixture history write rejected');
  expect((await f.pool.query('SELECT id FROM mio_assets')).rows).toEqual([]);
  expect((await f.pool.query('SELECT job_id FROM mio_image_outputs')).rows).toEqual([]);
  expect((await f.pool.query('SELECT id FROM mio_asset_history')).rows).toEqual([]);
  await f.pool.query('DROP TRIGGER reject_image_history ON mio_asset_history');
  await materializeGeneration(
    retry,
    checkpoint,
    f.store,
    f.files,
    f.objects,
    createImageDecoder(),
    new AbortController().signal,
  );
  expect((await f.store.imageGet(f.actor.userId, job.jobId)).status).toBe('completed');
  expect((await f.pool.query('SELECT id FROM mio_asset_history')).rows).toHaveLength(1);
});

async function videoFixture() {
  const f = await libraryFixture();
  await f.pool.query(generationSchemaSQL);
  const generation = new GenerationStore(new Pool({ connectionString: f.database.url }));
  onTestFinished(() => generation.close());
  const store = generation.videoStore();
  const execution = store.executorStore();
  const directory = await mkdtemp(join(tmpdir(), 'mio-history-video-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const bytes = Buffer.from('fixture verified MP4 bytes');
  const stored = new Map<
    string,
    { size: number; etag: string; sha256: string; contentType: string }
  >();
  const objects: AssetObjectStore = {
    ...f.objects,
    head: vi.fn(async (key) => {
      const value = stored.get(key);
      if (!value) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return value;
    }),
    putVideo: vi.fn(async (key, input, size, sha256) => {
      const chunks: Buffer[] = [];
      for await (const chunk of input) chunks.push(Buffer.from(chunk));
      const actual = Buffer.concat(chunks);
      expect(actual).toEqual(bytes);
      expect(size).toBe(bytes.length);
      expect(sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
      const value = { size, sha256, etag: 'staging-etag', contentType: 'video/mp4' };
      stored.set(key, value);
      return { key, sizeBytes: size, sha256, etag: value.etag, contentType: value.contentType };
    }),
    copy: vi.fn(async (source, target) => {
      stored.set(target, { ...stored.get(source)!, etag: 'raw-etag' });
      return { etag: 'raw-etag' };
    }),
  };
  const materialize = await createVideoMaterializer(
    objects,
    directory,
    async () => ({
      container: 'mp4',
      videoCodec: 'h264',
      width: 640,
      height: 360,
      durationSeconds: 4.125,
      hasAudio: true,
      audioCodec: 'aac',
    }),
    async (_url, _signal, consume) => consume(new Response(bytes)),
  );
  async function create(
    inputIds: string[] = [],
    mode: 'text_to_video' | 'video_edit' = 'text_to_video',
  ) {
    const request: VideoCreateRequest = {
      requestId: randomUUID(),
      modelRef: 'onelink:model:' + randomUUID(),
      expectedCapabilitiesVersion: 'fixture-version',
      parameters: {
        mode,
        prompt: mode === 'video_edit' ? 'Remove the object' : '用户可见的视频提示词',
        durationSeconds: 4,
        ratio: '16:9',
        resolution: '720p',
        generateAudio: false,
        ...(mode === 'video_edit'
          ? { references: inputIds.map((assetId) => ({ assetId, mediaType: 'video' as const })) }
          : {}),
      },
    };
    return store.create(
      f.ownerId,
      request,
      request.requestId,
      {
        request,
        inputSnapshot: inputIds.map((assetId) => ({
          assetId,
          mediaType: mode === 'video_edit' ? 'video' : 'image',
        })),
      },
      {},
      {},
      { modelId: 'fixture-video-model', route: {} },
    );
  }
  async function next(jobId: string) {
    await f.pool.query('UPDATE mio_video_executions SET next_query_at=NULL WHERE job_id=$1', [
      jobId,
    ]);
    const row = await execution.claim();
    expect(row?.id).toBe(jobId);
    return row!;
  }
  async function prepare(jobId: string, count = 1) {
    const row = await next(jobId);
    const videos = Array.from({ length: count }, () => ({
      url: 'https://provider.invalid/fixture.mp4',
    }));
    expect(await execution.returned(row, videos)).toBe(true);
    return {
      ...row,
      phase: 'materializing' as const,
      checkpoint: { videos, materializationAttempts: 0 },
    };
  }
  return {
    ...f,
    generation,
    store,
    execution,
    objects,
    stored,
    materialize,
    create,
    next,
    prepare,
  };
}

it('H04-H05: real video materialization registers successful outputs independently and preserves purged replay identity', async () => {
  const f = await videoFixture();
  const input = await f.asset();
  const job = await f.create([input, input]);
  expect(
    (
      await f.pool.query(
        'SELECT holder_type,holder_id FROM mio_asset_holders WHERE asset_id=$1 ORDER BY holder_type,holder_id',
        [input],
      )
    ).rows,
  ).toEqual([
    { holder_type: 'asset', holder_id: input },
    { holder_type: 'video_input', holder_id: job.jobId },
  ]);
  await f.pool.query("UPDATE mio_video_jobs SET created_at='2001-01-01' WHERE id=$1", [job.jobId]);
  const row = await f.prepare(job.jobId, 2);
  const signal = new AbortController().signal;
  const output = await f.materialize(
    row,
    { url: 'https://provider.invalid/fixture.mp4' },
    0,
    signal,
  );
  expect(await f.execution.writeOutput(row, 0, output, signal)).toBe('registered');
  const history = (await f.pool.query('SELECT * FROM mio_asset_history')).rows[0]!;
  expect(history).toMatchObject({
    producer_kind: 'video',
    business_task_id: job.jobId,
    output_index: 0,
    asset_id: output.assetId,
    media_type: 'video',
    display_prompt: '用户可见的视频提示词',
    width: 640,
    height: 360,
    duration_seconds: 4.125,
  });
  expect(history.completed_at.getUTCFullYear()).not.toBe(2001);
  expect(await f.execution.writeOutput(row, 1, 'VIDEO_MEDIA_INVALID', signal)).toBe('failed');
  expect(await f.execution.terminal(row, 'partial', null, null, signal)).toBe(true);
  await new StorageAccounting(f.pool, () => defaultStoragePolicy).reconcileOwner(f.ownerId);
  expect(
    (
      await f.pool.query(
        "SELECT asset_id FROM mio_asset_holders WHERE holder_type='video_input' AND holder_id=$1",
        [job.jobId],
      )
    ).rows,
  ).toEqual([{ asset_id: input }]);
  expect((await f.service.history(f.actor, historyQuery)).items).toHaveLength(1);
  const deletion = await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [history.id],
  });
  expect((await f.store.get(f.ownerId, job.jobId)).outputs[0]?.assetId).toBe(output.assetId);
  await f.transaction(async (client) => {
    await client.query("UPDATE mio_asset_history SET state='purged',asset_id=NULL WHERE id=$1", [
      history.id,
    ]);
    await client.query(
      "DELETE FROM mio_asset_holders WHERE holder_type='recycle_batch' AND holder_id=$1",
      [deletion.items[0]!.recycleBatchId],
    );
    await client.query("UPDATE mio_recycle_batches SET state='purged' WHERE id=$1", [
      deletion.items[0]!.recycleBatchId,
    ]);
  });
  await f.pool.query(
    "UPDATE mio_video_executions SET claim_id=$2,phase='materializing' WHERE job_id=$1",
    [job.jobId, row.claim_id],
  );
  expect(await f.execution.writeOutput(row, 0, output, signal)).toBe('registered');
  expect((await f.pool.query('SELECT id,state,completed_at FROM mio_asset_history')).rows).toEqual([
    { id: history.id, state: 'purged', completed_at: history.completed_at },
  ]);
  expect(
    (
      await f.pool.query('SELECT holder_type,holder_id FROM mio_asset_holders WHERE asset_id=$1', [
        output.assetId,
      ])
    ).rows,
  ).toEqual([{ holder_type: 'video_output', holder_id: job.jobId }]);
  expect((await f.service.history(f.actor, historyQuery)).items).toEqual([]);
});

it('protects a materializing video and hands the completed output to history until final purge', async () => {
  const f = await videoFixture();
  const storage = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const { jobId } = await f.create();
  const row = await f.prepare(jobId);
  const signal = new AbortController().signal;
  const output = await f.materialize(
    row,
    { url: 'https://provider.invalid/fixture.mp4' },
    0,
    signal,
  );
  expect(await f.execution.writeOutput(row, 0, output, signal)).toBe('registered');
  const holders = async () =>
    (
      await f.pool.query(
        'SELECT holder_type FROM mio_asset_holders WHERE asset_id=$1 ORDER BY holder_type',
        [output.assetId],
      )
    ).rows;
  await storage.reconcileOwner(f.ownerId);
  expect(await holders()).toEqual([{ holder_type: 'history' }, { holder_type: 'video_output' }]);
  expect(await f.execution.terminal(row, 'completed', null, null)).toBe(true);
  expect(await holders()).toEqual([{ holder_type: 'history' }]);
  const { items } = await f.service.history(f.actor, historyQuery);
  const deleted = await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [items[0]!.historyId],
  });
  expect(await storage.usage(f.ownerId)).toMatchObject({
    usedBytes: output.sizeBytes,
    objectCount: 1,
  });
  await f.service.recycle.purge(f.ownerId, {
    requestId: randomUUID(),
    batchIds: [deleted.items[0]!.recycleBatchId],
  });
  expect(await storage.usage(f.ownerId)).toMatchObject({ usedBytes: 0, objectCount: 0 });
});

it('registers video_edit as an edit without a prompt and preserves ordinary video generation prompts', async () => {
  const f = await videoFixture();
  const source = await f.asset(f.ownerId, 'video/mp4');
  const signal = new AbortController().signal;
  const edit = await f.create([source], 'video_edit');
  const row = await f.prepare(edit.jobId);
  const output = await f.materialize(
    row,
    { url: 'https://provider.invalid/fixture.mp4' },
    0,
    signal,
  );
  expect(await f.execution.writeOutput(row, 0, output, signal)).toBe('registered');
  const history = (
    await f.pool.query('SELECT * FROM mio_asset_history WHERE business_task_id=$1', [edit.jobId])
  ).rows[0]!;
  expect(history).toMatchObject({
    display_prompt: null,
    source_snapshot: { name: '视频编辑', modelId: 'fixture-video-model' },
    asset_id: output.assetId,
  });
  expect(history.source_snapshot.parameters).toEqual({
    mode: 'video_edit',
    durationSeconds: 4,
    ratio: '16:9',
    resolution: '720p',
    generateAudio: false,
  });
  expect(history.display_name).toMatch(/^视频编辑_\d{8}_1\.mp4$/);
  expect(await f.execution.writeOutput(row, 0, output, signal)).toBe('registered');
  expect(
    (await f.pool.query('SELECT * FROM mio_asset_history WHERE business_task_id=$1', [edit.jobId]))
      .rows,
  ).toEqual([history]);

  expect(await f.execution.terminal(row, 'completed', null, null, signal)).toBe(true);
  expect(await f.execution.terminal(row, 'failed', 'VIDEO_MEDIA_INVALID', null, signal)).toBe(
    false,
  );
  expect(
    (await f.pool.query('SELECT holder_type FROM mio_asset_holders WHERE asset_id=$1', [source]))
      .rows,
  ).toEqual([{ holder_type: 'asset' }]);
  const generated = await f.create();
  const generationRow = await f.prepare(generated.jobId);
  const generatedOutput = await f.materialize(
    generationRow,
    { url: 'https://provider.invalid/fixture.mp4' },
    0,
    signal,
  );
  expect(await f.execution.writeOutput(generationRow, 0, generatedOutput, signal)).toBe(
    'registered',
  );
  const generatedHistory = (
    await f.pool.query('SELECT * FROM mio_asset_history WHERE business_task_id=$1', [
      generated.jobId,
    ])
  ).rows[0]!;
  expect(generatedHistory).toMatchObject({
    display_prompt: '用户可见的视频提示词',
    source_snapshot: { name: '视频生成', modelId: 'fixture-video-model' },
  });
  expect(generatedHistory.source_snapshot.parameters).toEqual({
    mode: 'text_to_video',
    durationSeconds: 4,
    ratio: '16:9',
    resolution: '720p',
    generateAudio: false,
  });
  expect(generatedHistory.display_name).toMatch(/^用户可见_\d{8}_2\.mp4$/);
});

it('video confirmation rolls back with history and rejects unverified COS; failure and cancellation create no history', async () => {
  const f = await videoFixture();
  const job = await f.create();
  const row = await f.prepare(job.jobId);
  const signal = new AbortController().signal;
  const head = f.objects.head;
  f.objects.head = async (...args) => ({ ...(await head(...args)), sha256: '0'.repeat(64) });
  await expect(
    f.materialize(row, { url: 'https://provider.invalid/fixture.mp4' }, 0, signal),
  ).rejects.toThrow('VIDEO_OBJECT_MISMATCH');
  expect((await f.pool.query('SELECT id FROM mio_assets')).rows).toEqual([]);
  expect((await f.pool.query('SELECT id FROM mio_asset_history')).rows).toEqual([]);
  f.objects.head = head;
  const output: VideoMaterializedOutput = await f.materialize(
    row,
    { url: 'https://provider.invalid/fixture.mp4' },
    0,
    signal,
  );
  await f.pool.query(`CREATE FUNCTION reject_video_history() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture history write rejected'; END $$;
    CREATE TRIGGER reject_video_history BEFORE INSERT ON mio_asset_history
      FOR EACH ROW EXECUTE FUNCTION reject_video_history()`);
  await expect(f.execution.writeOutput(row, 0, output, signal)).rejects.toThrow(
    'fixture history write rejected',
  );
  expect((await f.pool.query('SELECT id FROM mio_assets')).rows).toEqual([]);
  expect((await f.pool.query('SELECT job_id FROM mio_video_outputs')).rows).toEqual([]);
  expect((await f.pool.query('SELECT id FROM mio_asset_history')).rows).toEqual([]);
  await f.pool.query('DROP TRIGGER reject_video_history ON mio_asset_history');
  await f.execution.writeOutput(row, 0, 'VIDEO_MEDIA_INVALID', signal);
  await f.execution.terminal(row, 'failed', 'VIDEO_MEDIA_INVALID', null, signal);
  const cancelled = await f.create();
  await f.execution.terminal(await f.next(cancelled.jobId), 'cancelled', null, null, signal);
  expect((await f.pool.query('SELECT id FROM mio_asset_history')).rows).toEqual([]);
  expect((await f.pool.query('SELECT id FROM mio_assets')).rows).toEqual([]);
});

it('generation input pins reject foreign or GC-claimed assets without admitting a task', async () => {
  const f = await videoFixture();
  const foreign = await f.asset(f.otherId);
  await expect(f.create([foreign])).rejects.toMatchObject({ status: 404, code: 'ASSET_NOT_FOUND' });
  const claimed = await f.asset();
  await f.pool.query(
    `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state)
    SELECT raw_key,owner_id,'pending' FROM mio_assets WHERE id=$1`,
    [claimed],
  );
  await expect(f.create([claimed])).rejects.toMatchObject({ status: 404, code: 'ASSET_NOT_FOUND' });
  expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rows).toEqual([]);
  expect(
    (await f.pool.query("SELECT asset_id FROM mio_asset_holders WHERE holder_type='video_input'"))
      .rows,
  ).toEqual([]);
  expect((await f.pool.query('SELECT id FROM mio_asset_history')).rows).toEqual([]);
});

it('retains an image input through materialization recovery and drops it on final failure', async () => {
  const f = await imageFixture();
  const source = await f.addImageSource();
  const job = await f.admit(randomUUID(), 'edit', {
    operation: 'edit',
    imageAssetId: source.assetId,
  });
  const input = async () =>
    (
      await f.pool.query(
        "SELECT asset_id FROM mio_asset_holders WHERE holder_type='image_input' AND holder_id=$1",
        [job.jobId],
      )
    ).rows;
  const row = await f.next();
  await f.checkpoint(row, 1);
  await f.store.terminal(row, 'materialization_failed', 'IMAGE_STORAGE_UNAVAILABLE', null);
  expect((await f.store.imageGet(f.actor.userId, job.jobId)).recoverable).toBe(true);
  expect(await input()).toEqual([{ asset_id: source.assetId }]);
  await f.store.imageRecover(f.actor.userId, job.jobId);
  await f.store.terminal(row, 'failed', 'IMAGE_OUTPUT_INVALID', null);
  expect(await input()).toHaveLength(1);
  const retry = await f.next();
  await f.store.terminal(retry, 'failed', 'IMAGE_OUTPUT_INVALID', null);
  expect(await input()).toEqual([]);
});

it('retains late video submission inputs through the receipt window, then reconciles only the expired job', async () => {
  const f = await videoFixture();
  const source = await f.asset();
  const accounting = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const active = await f.create([source]);
  const row = await f.next(active.jobId);
  expect(await f.execution.submitting(row)).toBe(true);
  await accounting.replaceHolder(f.ownerId, {
    type: 'video_output',
    id: active.jobId,
    assetIds: [await f.asset(f.ownerId, 'video/mp4')],
  });
  expect(await f.execution.terminal(row, 'unknown', 'VIDEO_SUBMISSION_UNKNOWN', null)).toBe(true);
  const outputs = async () =>
    (
      await f.pool.query(
        "SELECT awaiting_recovery FROM mio_asset_holders WHERE holder_type='video_output' AND holder_id=$1",
        [active.jobId],
      )
    ).rows;
  const other = await f.create([source]);
  const inputs = async () =>
    (
      await f.pool.query(
        "SELECT holder_id FROM mio_asset_holders WHERE holder_type='video_input' AND asset_id=$1",
        [source],
      )
    ).rows
      .map((r) => r.holder_id)
      .sort();
  await accounting.reconcileOwner(f.ownerId);
  expect(await inputs()).toEqual([active.jobId, other.jobId].sort());
  expect(await outputs()).toEqual([{ awaiting_recovery: true }]);
  await f.pool.query(
    'UPDATE mio_video_executions SET async_deadline=statement_timestamp() WHERE job_id=$1',
    [active.jobId],
  );
  await accounting.reconcileOwner(f.ownerId);
  expect(await inputs()).toEqual([other.jobId]);
  expect(await outputs()).toEqual([]);
  expect(await f.execution.terminal(await f.next(other.jobId), 'cancelled', null, null)).toBe(true);
  expect(await inputs()).toEqual([]);
  expect(
    (await f.pool.query('SELECT holder_type FROM mio_asset_holders WHERE asset_id=$1', [source]))
      .rows,
  ).toEqual([{ holder_type: 'asset' }]);
});

it.each([false, true])('expires image recovery holds (legacy %s)', async (legacy) => {
  const f = await imageFixture();
  const source = await f.addImageSource();
  const owner = f.actor.userId;
  const job = await f.admit(
    randomUUID(),
    'edit',
    { async: true, imageAssetIds: [source.assetId] },
    true,
  );
  const accounting = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const first = await f.next();
  await f.store.submitting(first);
  await f.store.submitted(first, 'known-upstream');
  await f.pool.query('UPDATE mio_image_jobs SET next_query_at=now() WHERE id=$1', [job.jobId]);
  const row = await f.next();
  const output = await f.objects.putImage!(
    imageOutputKey(job.jobId, 0, randomUUID(), 'png'),
    f.bytes,
    'png',
    createHash('sha256').update(f.bytes).digest('hex'),
    AbortSignal.timeout(1000),
  );
  const outputs = async () =>
    (
      await f.pool.query(
        "SELECT awaiting_recovery FROM mio_asset_holders WHERE holder_type='image_output' AND holder_id=$1",
        [job.jobId],
      )
    ).rows;
  if (legacy) {
    await f.store.acceptQueryOutputs(row, [output], { state: 'processing' });
    await accounting.reconcileOwner(owner);
    expect(await outputs()).toEqual([{ awaiting_recovery: null }]);
    await f.pool.query('UPDATE mio_image_jobs SET next_query_at=now() WHERE id=$1', [job.jobId]);
    await f.store.terminal(await f.next(), 'unknown', 'IMAGE_QUERY_FAILED', null);
  } else {
    await f.store.acceptQueryOutputs(row, [output], {
      state: 'unknown',
      code: 'IMAGE_QUERY_UNKNOWN',
    });
  }
  expect(await outputs()).toEqual([{ awaiting_recovery: true }]);
  const held = async () =>
    (
      await f.pool.query(
        "SELECT asset_id FROM mio_asset_holders WHERE holder_type='image_input' AND holder_id=$1",
        [job.jobId],
      )
    ).rows;
  expect((await f.store.imageGet(owner, job.jobId)).recoverable).toBe(true);
  expect(
    (
      await f.pool.query(
        "SELECT awaiting_recovery FROM mio_asset_holders WHERE holder_id=$1 AND holder_type='image_input'",
        [job.jobId],
      )
    ).rows,
  ).toEqual([{ awaiting_recovery: true }]);
  if (legacy) {
    await f.pool.query(
      "UPDATE mio_asset_holders SET awaiting_recovery=NULL WHERE holder_id=$1 AND holder_type='image_input'",
      [job.jobId],
    );
    await f.pool.query(
      "UPDATE mio_image_jobs SET state='failed',query_attempt=async_max_queries WHERE id=$1",
      [job.jobId],
    );
  }
  await accounting.reconcileOwner(owner);
  expect(await held()).toEqual([{ asset_id: source.assetId }]);
  expect(await outputs()).toEqual(legacy ? [] : [{ awaiting_recovery: true }]);
  await f.pool.query('UPDATE mio_image_jobs SET async_deadline=statement_timestamp() WHERE id=$1', [
    job.jobId,
  ]);
  await accounting.reconcileOwner(owner);
  expect(await held()).toEqual(legacy ? [{ asset_id: source.assetId }] : []);
  expect(await outputs()).toEqual([]);
  await expect(f.store.imageRecover(owner, job.jobId)).rejects.toMatchObject({
    code: 'RESULT_CONFLICT',
  });
});
