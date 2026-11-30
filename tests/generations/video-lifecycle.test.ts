import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import { assetSchemaSQL } from '../../src/assets/schema.ts';
import { assetLibrarySchemaSQL } from '../../src/asset-library/schema.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { VideoGenerationStore } from '../../src/generations/video-store.ts';
import { createVideoRunner } from '../../src/generations/video-runner.ts';
import type { VideoExecutorProvider } from '../../src/generations/video-runner.ts';
import type {
  VideoMaterializedOutput,
  VideoMaterializer,
  VideoProtocol,
} from '../../src/generations/video-execution.ts';
import type { VideoCreateRequest } from '../../src/generations/video-contracts.ts';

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
  const store = new VideoGenerationStore(pool);
  const execution = store.executorStore();
  cleanups.push(() => execution.close());
  await execution.startExecutor(() => {});
  const actor = { userId: randomUUID(), sessionId: 'video-lifecycle' };
  const request: VideoCreateRequest = {
    requestId: randomUUID(),
    modelRef: 'onelink:model:' + randomUUID(),
    expectedCapabilitiesVersion: 'video-capability-test',
    parameters: { mode: 'text_to_video', prompt: 'a tiny movie', durationSeconds: 4 },
  };
  const job = await store.create(
    actor.userId,
    request,
    'stable-input-hash',
    { request, inputSnapshot: [] },
    {
      providerConfigId: randomUUID(),
      modelKey: randomUUID(),
      credentialVersion: 1,
      catalogVersion: 1,
      adaptationVersion: 1,
      driver: 'volcengine-ark-videos',
    },
    { providerConfigId: randomUUID(), credentialVersion: 1, credential: {} },
    {
      modelId: 'doubao-seedance-1.5-pro',
      route: {
        driver: 'volcengine-ark-videos',
        vendor: 'volcengine',
        submitPath: '/volc/api/v3/contents/generations/tasks',
        queryPathTemplate: '/volc/api/v3/contents/generations/tasks/{task_id}',
        paramSpec: { supportedModes: ['text_to_video'] },
        requestDefaults: {},
        outputSpec: {},
      },
    },
  );
  const protocol: VideoProtocol = {
    submit: vi
      .fn<VideoProtocol['submit']>()
      .mockResolvedValue({ state: 'submitted', upstreamTaskId: 'safe-task' }),
    query: vi.fn<VideoProtocol['query']>().mockResolvedValue({
      state: 'returned',
      videos: [{ url: 'https://media.fixture/video.mp4' }],
    }),
  };
  const provider = {
    snapshotVideo: vi.fn<VideoExecutorProvider['snapshotVideo']>().mockResolvedValue({
      capabilitiesVersion: request.expectedCapabilitiesVersion,
      credentialVersion: 1,
    } as Awaited<ReturnType<VideoExecutorProvider['snapshotVideo']>>),
    openImageSnapshot: vi.fn(() => 'frozen-test-key'),
    resolveImageTaskCredential: vi.fn(async () => 'current-test-key'),
    recordVerification: vi.fn(async () => {}),
  } satisfies VideoExecutorProvider;
  const output: VideoMaterializedOutput = {
    index: 0,
    assetId: randomUUID(),
    key: 'mio/derived/video/' + randomUUID() + '.mp4',
    etag: 'verified-etag',
    sha256: 'a'.repeat(64),
    sizeBytes: 400,
    contentType: 'video/mp4',
    width: 32,
    height: 32,
    durationMs: 4000,
    hasAudio: false,
  };
  const materialize = vi.fn<VideoMaterializer>().mockResolvedValue([output]);
  const run = createVideoRunner(
    execution,
    () => provider,
    materialize,
    new AbortController().signal,
    { protocol: () => protocol },
  );
  const next = async () => {
    await pool.query('UPDATE mio_video_executions SET next_query_at=now() WHERE job_id=$1', [
      job.jobId,
    ]);
    const row = await execution.claim();
    expect(row).toBeDefined();
    return row!;
  };
  return {
    database,
    pool,
    store,
    execution,
    actor,
    request,
    job,
    protocol,
    provider,
    output,
    materialize,
    run,
    next,
  };
}

describe('durable video execution', () => {
  it('binds each video input position and retains uncertain results while releasing definitive failures', async () => {
    const f = await fixture();
    await f.pool.query("UPDATE mio_video_executions SET phase='done' WHERE job_id=$1", [
      f.job.jobId,
    ]);
    const asset = randomUUID();
    await f.pool.query(
      "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at) VALUES($1,$2,'x.png','image/png',3,$3,$4,'ready',now())",
      [asset, f.actor.userId, `stage/${asset}`, `raw/${asset}`],
    );
    const create = async () => {
      const request = { ...f.request, requestId: randomUUID() };
      return f.store.create(
        f.actor.userId,
        request,
        randomUUID(),
        { request, inputSnapshot: [{ assetId: asset }, { assetId: asset }] },
        {},
        {},
        {},
      );
    };
    const unknown = await create();
    const references = async (id: string) =>
      (
        await f.pool.query(
          "SELECT position_key FROM mio_library_references WHERE consumer_kind='video-generation-task' AND resource_id=$1 ORDER BY position_key",
          [id],
        )
      ).rows;
    expect(await references(unknown.jobId)).toEqual([
      { position_key: 'input:0' },
      { position_key: 'input:1' },
    ]);
    const first = (await f.execution.claim())!;
    expect(first.id).toBe(unknown.jobId);
    await f.execution.terminal(first, 'unknown', 'VIDEO_SUBMISSION_UNKNOWN');
    expect(await references(unknown.jobId)).toHaveLength(2);
    const rejected = await create();
    const second = (await f.execution.claim())!;
    expect(second.id).toBe(rejected.jobId);
    await f.execution.terminal(second, 'rejected', 'VIDEO_INPUT_OR_CREDENTIAL_UNAVAILABLE');
    expect(await references(rejected.jobId)).toHaveLength(0);
    expect(await references(unknown.jobId)).toHaveLength(2);
    await f.pool.query("UPDATE mio_assets SET state='pending' WHERE id=$1", [asset]);
    await expect(create()).rejects.toMatchObject({ code: 'VIDEO_INPUT_INVALID' });
  });
  it('keeps each committed output when a later video fails and resumes without duplicating history', async () => {
    const f = await fixture();
    vi.mocked(f.protocol.query).mockResolvedValue({
      state: 'returned',
      videos: [
        { url: 'https://media.fixture/first.mp4' },
        { url: 'https://media.fixture/second.mp4' },
      ],
    });
    const second = {
      ...f.output,
      index: 1,
      assetId: randomUUID(),
      key: 'mio/derived/video/' + randomUUID() + '.mp4',
      sha256: 'b'.repeat(64),
    };
    f.materialize.mockImplementation(async (_row, _videos, _signal, onOutput) => {
      await onOutput!(f.output);
      throw new Error('second output unavailable');
    });
    await f.run(await f.next());
    await f.run(await f.next());
    const firstHistory = await f.pool.query(
      'SELECT id,asset_id,source_snapshot,completed_at,display_name FROM mio_library_history',
    );
    expect(firstHistory.rows).toHaveLength(1);
    expect(firstHistory.rows[0].source_snapshot).toEqual({ sourceName: '视频生成' });
    const firstIntegrity = await f.pool.query('SELECT * FROM mio_library_asset_integrity');
    expect(firstIntegrity.rows).toEqual([
      {
        asset_id: f.output.assetId,
        owner_id: f.actor.userId,
        object_key: f.output.key,
        content_type: f.output.contentType,
        size_bytes: String(f.output.sizeBytes),
        sha256: f.output.sha256,
        verified_at: expect.any(Date),
      },
    ]);
    await f.run(await f.next());
    await f.run(await f.next());
    await f.run(await f.next());
    const partial = await f.store.get(f.actor.userId, f.job.jobId);
    expect(partial.state).toBe('partial');
    expect(partial.outputs.map((item) => item.assetId)).toEqual([f.output.assetId]);
    expect(partial.recovery.available).toBe(true);
    let conflictRolledBack = false;
    f.materialize.mockImplementation(async (row, _videos, _signal, onOutput) => {
      await onOutput!(f.output);
      await f.pool.query('UPDATE mio_library_asset_integrity SET sha256=$2 WHERE asset_id=$1', [
        f.output.assetId,
        '0'.repeat(64),
      ]);
      try {
        await expect(f.execution.complete(row, [second, f.output])).rejects.toThrow(
          'LIBRARY_INTEGRITY_CONFLICT',
        );
        expect((await f.pool.query('SELECT asset_id FROM mio_video_outputs')).rows).toEqual([
          { asset_id: f.output.assetId },
        ]);
        expect(
          (await f.pool.query('SELECT id FROM mio_assets WHERE id=$1', [second.assetId])).rowCount,
        ).toBe(0);
        expect(
          (
            await f.pool.query('SELECT 1 FROM mio_library_asset_integrity WHERE asset_id=$1', [
              second.assetId,
            ])
          ).rowCount,
        ).toBe(0);
        expect(
          (
            await f.pool.query(
              'SELECT id,asset_id,source_snapshot,completed_at,display_name FROM mio_library_history',
            )
          ).rows,
        ).toEqual(firstHistory.rows);
        expect((await f.store.get(f.actor.userId, f.job.jobId)).state).toBe('materializing');
        conflictRolledBack = true;
      } finally {
        await f.pool.query('UPDATE mio_library_asset_integrity SET sha256=$2 WHERE asset_id=$1', [
          f.output.assetId,
          f.output.sha256,
        ]);
      }
      await onOutput!(second);
      return [f.output, second];
    });
    await f.store.recover(f.actor.userId, f.job.jobId);
    await f.run(await f.next());
    expect(conflictRolledBack).toBe(true);
    expect((await f.store.get(f.actor.userId, f.job.jobId)).state).toBe('completed');
    expect(
      (
        await f.pool.query('SELECT * FROM mio_library_asset_integrity WHERE asset_id=$1', [
          f.output.assetId,
        ])
      ).rows,
    ).toEqual(firstIntegrity.rows);
    expect(
      (
        await f.pool.query('SELECT * FROM mio_library_asset_integrity WHERE asset_id=$1', [
          second.assetId,
        ])
      ).rows,
    ).toEqual([
      {
        asset_id: second.assetId,
        owner_id: f.actor.userId,
        object_key: second.key,
        content_type: second.contentType,
        size_bytes: String(second.sizeBytes),
        sha256: second.sha256,
        verified_at: expect.any(Date),
      },
    ]);
    const histories = await f.pool.query(
      'SELECT id,asset_id,source_snapshot,completed_at,display_name FROM mio_library_history ORDER BY sequence',
    );
    expect(histories.rows).toHaveLength(2);
    expect(histories.rows[0]).toEqual(firstHistory.rows[0]);
    expect(histories.rows[1].asset_id).toBe(second.assetId);
    expect(f.protocol.submit).toHaveBeenCalledTimes(1);
  });
  it('recovers an owner result from the checkpoint without submitting another video', async () => {
    const f = await fixture();
    await f.run(await f.next());
    f.materialize.mockRejectedValueOnce(new Error('temporary storage error'));
    await f.run(await f.next());
    await f.pool.query(
      "UPDATE mio_video_executions SET checkpoint=jsonb_set(checkpoint,'{materializationAttempts}','3'::jsonb) WHERE job_id=$1",
      [f.job.jobId],
    );
    await f.run(await f.next());
    expect((await f.store.get(f.actor.userId, f.job.jobId)).state).toBe('materialization_failed');
    await expect(f.store.recover('another-owner', f.job.jobId)).rejects.toMatchObject({
      code: 'JOB_NOT_FOUND',
    });
    await Promise.all([
      f.store.recover(f.actor.userId, f.job.jobId),
      f.store.recover(f.actor.userId, f.job.jobId),
    ]);
    await f.run(await f.next());
    expect((await f.store.get(f.actor.userId, f.job.jobId)).state).toBe('completed');
    expect(f.protocol.submit).toHaveBeenCalledTimes(1);
    await f.store.recover(f.actor.userId, f.job.jobId);
  });
  it.each(['VIDEO_AUTH', 'VIDEO_RESPONSE_INVALID', 'VIDEO_QUERY_LIMIT', 'VIDEO_UPSTREAM_FAILED'])(
    'keeps ordinary input holds on uncertain query outcome %s',
    async (code) => {
      const f = await fixture();
      const input = randomUUID();
      await f.pool.query(
        "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at) VALUES($1,$2,'x.png','image/png',3,$3,$4,'ready',now())",
        [input, f.actor.userId, `stage/${input}`, `raw/${input}`],
      );
      await f.pool.query(
        "INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,$2,$3,'video-generation-task',$4,'input:0')",
        [randomUUID(), f.actor.userId, input, f.job.jobId],
      );
      await f.run(await f.next());
      vi.mocked(f.protocol.query).mockResolvedValueOnce({ state: 'failed', code });
      await f.run(await f.next());
      const result = await f.pool.query(
        "SELECT 1 FROM mio_library_references WHERE consumer_kind='video-generation-task' AND resource_id=$1",
        [f.job.jobId],
      );
      expect(result.rowCount).toBe(code === 'VIDEO_UPSTREAM_FAILED' ? 0 : 1);
    },
  );
  it('submits once, retains its upstream identity, and atomically registers the owner video asset', async () => {
    const f = await fixture();
    const input = randomUUID();
    await f.pool.query(
      "INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at) VALUES($1,$2,'x.png','image/png',3,$3,$4,'ready',now())",
      [input, f.actor.userId, `stage/${input}`, `raw/${input}`],
    );
    await f.pool.query(
      "INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key) VALUES($1,$2,$3,'video-generation-task',$4,'input:0')",
      [randomUUID(), f.actor.userId, input, f.job.jobId],
    );
    await f.run(await f.next());
    const submitted = await f.store.get(f.actor.userId, f.job.jobId);
    expect(submitted.state).toBe('submitted');
    expect(submitted.outputs).toEqual([]);
    await f.run(await f.next());
    const completed = await f.store.get(f.actor.userId, f.job.jobId);
    expect(completed.state).toBe('completed');
    expect(
      (
        await f.pool.query(
          "SELECT 1 FROM mio_library_references WHERE consumer_kind='video-generation-task' AND resource_id=$1",
          [f.job.jobId],
        )
      ).rowCount,
    ).toBe(0);
    expect(completed.outputs[0]).toMatchObject({
      assetId: f.output.assetId,
      status: 'registered',
      durationSeconds: 4,
    });
    expect(f.protocol.submit).toHaveBeenCalledTimes(1);
    expect(f.protocol.query).toHaveBeenCalledWith(
      'safe-task',
      'current-test-key',
      expect.any(AbortSignal),
    );
    expect(f.provider.recordVerification).toHaveBeenCalledTimes(1);
    const asset = (
      await f.pool.query(
        'SELECT owner_id,raw_key,content_type,asset_kind FROM mio_assets WHERE id=$1',
        [f.output.assetId],
      )
    ).rows[0];
    expect(asset).toEqual({
      owner_id: f.actor.userId,
      raw_key: f.output.key,
      content_type: 'video/mp4',
      asset_kind: 'derived',
    });
    expect((await f.pool.query('SELECT * FROM mio_library_asset_integrity')).rows).toEqual([
      {
        asset_id: f.output.assetId,
        owner_id: f.actor.userId,
        object_key: f.output.key,
        content_type: f.output.contentType,
        size_bytes: String(f.output.sizeBytes),
        sha256: f.output.sha256,
        verified_at: expect.any(Date),
      },
    ]);
    const history = await f.pool.query(
      `SELECT h.asset_id,h.display_name,h.completed_at FROM mio_library_history h
       JOIN mio_library_outputs o ON o.id=h.output_id WHERE o.business_task_id=$1`,
      [f.job.jobId],
    );
    expect(history.rows).toHaveLength(1);
    expect(history.rows[0].asset_id).toBe(f.output.assetId);
    expect(history.rows[0].display_name).toMatch(/^a ti_\d{8}_\d+\.mp4$/);
    expect(history.rows[0].completed_at).toBeInstanceOf(Date);
    await expect(f.store.get(randomUUID(), f.job.jobId)).rejects.toMatchObject({
      code: 'JOB_NOT_FOUND',
    });
    expect(await f.execution.claim()).toBeUndefined();
  });

  it('never resubmits a POST whose response is unknown, including after restart', async () => {
    const f = await fixture();
    vi.mocked(f.protocol.submit).mockRejectedValue(new Error('connection lost after POST'));
    await f.run(await f.next());
    expect((await f.store.get(f.actor.userId, f.job.jobId)).state).toBe('unknown');
    await f.execution.close();
    await f.execution.startExecutor(() => {});
    expect(await f.execution.claim()).toBeUndefined();
    expect(f.protocol.submit).toHaveBeenCalledTimes(1);
  });

  it('reconciles a process that died after committing submitting as unknown without POST', async () => {
    const f = await fixture();
    const row = await f.next();
    expect(await f.execution.submitting(row)).toBe(true);
    await f.execution.close();
    await f.execution.startExecutor(() => {});
    const resumed = await f.next();
    expect(resumed.phase).toBe('submitting');
    await f.run(resumed);
    expect((await f.store.get(f.actor.userId, f.job.jobId)).state).toBe('unknown');
    expect(f.protocol.submit).not.toHaveBeenCalled();
  });

  it('resumes the same upstream GET after a lost querying process and preserves its budget', async () => {
    const f = await fixture();
    await f.run(await f.next());
    const queried = await f.execution.beginQuery(await f.next());
    expect(queried?.query_attempt).toBe(1);
    await f.execution.close();
    await f.execution.startExecutor(() => {});
    const resumed = await f.next();
    expect(resumed.phase).toBe('waiting');
    expect(resumed.upstream_task_id).toBe('safe-task');
    expect(resumed.query_attempt).toBe(1);
    await f.run(resumed);
    expect((await f.store.get(f.actor.userId, f.job.jobId)).state).toBe('completed');
    expect(f.protocol.submit).toHaveBeenCalledTimes(1);
    const row = (
      await f.pool.query('SELECT query_attempt FROM mio_video_executions WHERE job_id=$1', [
        f.job.jobId,
      ])
    ).rows[0];
    expect(row.query_attempt).toBe(2);
  });

  it('does not issue a GET after the persisted deadline or count is exhausted', async () => {
    const f = await fixture();
    await f.run(await f.next());
    await f.pool.query(
      'UPDATE mio_video_executions SET query_attempt=async_max_queries WHERE job_id=$1',
      [f.job.jobId],
    );
    await f.run(await f.next());
    const result = await f.store.get(f.actor.userId, f.job.jobId);
    expect(result.state).toBe('failed');
    expect(result.error?.code).toBe('VIDEO_QUERY_LIMIT');
    expect(f.protocol.query).not.toHaveBeenCalled();
  });

  it('persists output locators before materialization, caps retries, and never repeats generation', async () => {
    const f = await fixture();
    f.materialize.mockRejectedValue(new Error('private media store offline'));
    await f.run(await f.next());
    await f.run(await f.next());
    for (let attempt = 0; attempt < 3; attempt++) await f.run(await f.next());
    const result = await f.store.get(f.actor.userId, f.job.jobId);
    expect(result.state).toBe('materialization_failed');
    expect(f.materialize).toHaveBeenCalledTimes(3);
    expect(f.protocol.submit).toHaveBeenCalledTimes(1);
    expect(f.protocol.query).toHaveBeenCalledTimes(1);
    expect((await f.pool.query('SELECT count(*) FROM mio_assets')).rows[0].count).toBe('0');
    const saved = (
      await f.pool.query('SELECT checkpoint FROM mio_video_executions WHERE job_id=$1', [
        f.job.jobId,
      ])
    ).rows[0].checkpoint;
    expect(saved.videos[0].url).toBe('https://media.fixture/video.mp4');
  });

  it('keeps an exclusive executor lease and leaves the shared database pool open when closed', async () => {
    const f = await fixture();
    const other = new VideoGenerationStore(f.pool).executorStore();
    await expect(other.startExecutor(() => {})).rejects.toThrow('VIDEO_EXECUTOR_ALREADY_RUNNING');
    await f.execution.close();
    await other.startExecutor(() => {});
    await other.close();
    expect((await f.pool.query('SELECT 1 AS alive')).rows[0].alive).toBe(1);
  });
});

// A durable intent is not permission to use a replaced key or disabled model.
it('rejects a ready intent when its current admission changes, without one POST', async () => {
  const f = await fixture();
  f.provider.snapshotVideo.mockRejectedValueOnce(new Error('MODEL_DISABLED'));
  await f.run(await f.next());
  expect(f.protocol.submit).not.toHaveBeenCalled();
  expect((await f.store.get(f.actor.userId, f.job.jobId)).state).toBe('rejected');
});
it('rejects a ready intent when its credential generation changes', async () => {
  const f = await fixture();
  f.provider.snapshotVideo.mockResolvedValueOnce({
    capabilitiesVersion: 'rotated',
    credentialVersion: 2,
  } as Awaited<ReturnType<VideoExecutorProvider['snapshotVideo']>>);
  await f.run(await f.next());
  expect(f.protocol.submit).not.toHaveBeenCalled();
  expect((await f.store.get(f.actor.userId, f.job.jobId)).state).toBe('rejected');
});
