import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { MEDIA_PROFILE, MEDIA_VERSION, mediaObjectPrefix } from '@mio/compute-contracts';
import type { MediaManifest } from '@mio/compute-contracts';
import { Pool } from 'pg';
import { expect, it, onTestFinished, vi } from 'vitest';
import { HttpError } from '@mio/foundation/errors';
import { lockAssetOwner } from '../../src/asset-library/references.ts';
import { createAudioStore } from '../../src/audio/jobs/store.ts';
import type { CanvasRecord } from '../../src/canvas/contracts.ts';
import type { CanvasOperation, ExecutionRow } from '../../src/canvas/execution-contracts.ts';
import type { ExecutionOutcome } from '../../src/canvas/execution-store.ts';
import { wakeCanvasExecutionsByDownstream } from '../../src/canvas/execution-store.ts';
import {
  startCanvasExecutions,
  startExecutionReconciler,
} from '../../src/canvas/execution-worker.ts';
import type { CanvasImages } from '../../src/canvas/execution-worker.ts';
import { MediaStore } from '../../src/compute/media/store.ts';
import { imageOutputKey } from '../../src/generations/image/contracts.ts';
import { GenerationStore } from '../../src/generations/image/store.ts';
import { generationSchemaSQL } from '../../src/generations/schema.ts';
import { transaction } from '../../src/generations/transaction.ts';
import { providerSchemaSQL } from '../../src/providers/schema.ts';
import { authDatabase } from '../support/auth-database.ts';
import { checkCanvasSchema, migrateCanvasSchema } from '../../src/canvas/schema.ts';
import { canvasFixture, document, node } from './fixture.ts';

const IMMEDIATE_WAKE_BUDGET_MS = 750;

it('requires the canvas error column at startup and restores it through migration', async () => {
  const f = await canvasFixture();
  await f.pool.query('ALTER TABLE mio_canvas_executions DROP COLUMN error_message');
  await expect(checkCanvasSchema(f.pool)).rejects.toThrow('error_message');
  await migrateCanvasSchema(f.database.url);
  await expect(checkCanvasSchema(f.pool)).resolves.toBe(true);
});

async function executionFixture(records: CanvasRecord[], compute = false) {
  const f = await canvasFixture(compute);
  const { firstCanvasId: canvasId } = await f.project();
  const path = 'canvases/' + canvasId;
  expect(
    (
      await f.request(path, 'PATCH', {
        baseRevision: 0,
        requestId: randomUUID(),
        document: document(records),
      })
    ).status,
  ).toBe(200);
  return {
    ...f,
    path,
    async enqueue(
      nodeId: string,
      operation: CanvasOperation,
      options: {
        downstreamId?: string | null;
        delayMs?: number;
        recoveryUntil?: Date;
        checkpoint?: ExecutionRow['recovery_checkpoint'];
      } = {},
    ) {
      const id = randomUUID();
      const downstreamId = options.downstreamId === undefined ? randomUUID() : options.downstreamId;
      await f.pool.query(
        `INSERT INTO mio_canvas_executions(
          id,owner_id,canvas_id,node_id,node_generation,expected_output_version,prepared,used_inputs,
          status,downstream_id,run_after,can_recover,recovery_until,recovery_checkpoint)
         VALUES($1,$2,$3,$4,0,0,$5::jsonb,'[]',
          CASE WHEN $6::uuid IS NULL THEN 'queued' ELSE 'running' END,
          $6,now()+$7*interval '1 millisecond',$8,$9,$10::jsonb)`,
        [
          id,
          f.ownerId,
          canvasId,
          nodeId,
          JSON.stringify({
            operation,
            modelRef: operation === 'image.generate' ? 'image-fixture' : undefined,
            sources: [],
            displayPrompt: null,
            selectedSlots: [],
          }),
          downstreamId,
          options.delayMs ?? 0,
          options.recoveryUntil !== undefined,
          options.recoveryUntil ?? null,
          options.checkpoint === undefined ? null : JSON.stringify(options.checkpoint),
        ],
      );
      return id;
    },
    async execution(id: string) {
      return (
        await f.pool.query<ExecutionRow & { deferred: boolean }>(
          'SELECT e.*, run_after>statement_timestamp() AS deferred FROM mio_canvas_executions e WHERE id=$1',
          [id],
        )
      ).rows[0]!;
    },
  };
}

function running(row: ExecutionRow): ExecutionOutcome {
  return {
    status: 'running',
    downstreamId: row.downstream_id,
    outputs: [],
    errorCode: row.error_code,
    errorMessage: null,
    canRecover: row.can_recover,
    recoveryUntil: row.recovery_until && new Date(row.recovery_until.getTime()),
  };
}

it('defers the exact same running state while the owner lock is held and settles changed deadlines, checkpoints and partial outputs', async () => {
  const f = await executionFixture(
    ['same', 'deadline', 'checkpoint', 'partial', 'stale'].map((id) => node(id, 'image')),
  );
  const deadline = new Date(Date.now() + 60_000);
  const assetId = await f.asset();
  const unchanged = await f.enqueue('same', 'image.generate', { recoveryUntil: deadline });
  const before = await f.execution(unchanged);
  const lock = await f.pool.connect();
  const run = vi.fn(async (row: ExecutionRow) => {
    const outcome = running(row);
    if (row.node_id === 'deadline') return { ...outcome, recoveryUntil: deadline };
    if (row.node_id === 'partial') return { ...outcome, outputs: [{ index: 1, assetId }] };
    return outcome;
  });
  await lock.query('BEGIN');
  let worker: ReturnType<typeof startExecutionReconciler> | undefined;
  try {
    await lockAssetOwner(lock, f.ownerId);
    worker = startExecutionReconciler(f.store, ['image.generate'], run);
    await expect
      .poll(() => f.execution(unchanged), { interval: 5, timeout: 250 })
      .toMatchObject({
        status: 'running',
        updated_at: before.updated_at,
        lease_id: null,
        deferred: true,
      });
    expect(run).toHaveBeenCalledOnce();
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
    await worker?.close();
  }
  await f.pool.query(
    "UPDATE mio_canvas_executions SET run_after=now()+interval '1 day' WHERE id=$1",
    [unchanged],
  );
  const changedDeadline = await f.enqueue('deadline', 'image.generate', {
    recoveryUntil: new Date(deadline.getTime() + 1000),
  });
  const checkpointed = await f.enqueue('checkpoint', 'image.generate', {
    checkpoint: { sequence: 2, queryAttempt: 1 },
  });
  const partial = await f.enqueue('partial', 'image.generate');
  const stale = await f.enqueue('stale', 'image.generate');
  await f.pool.query("UPDATE mio_canvas_executions SET error_message='old failure' WHERE id=$1", [
    stale,
  ]);
  const checkpointBefore = await f.execution(checkpointed);
  const replacement = startExecutionReconciler(f.store, ['image.generate'], run);
  try {
    await expect
      .poll(() => f.execution(changedDeadline))
      .toMatchObject({
        recovery_until: deadline,
        lease_id: null,
      });
    await expect
      .poll(() => f.execution(checkpointed))
      .toMatchObject({
        recovery_checkpoint: null,
        lease_id: null,
        deferred: true,
      });
    expect((await f.execution(checkpointed)).updated_at).not.toEqual(checkpointBefore.updated_at);
    await expect
      .poll(
        async () =>
          (
            await f.pool.query(
              'SELECT asset_id,output_index FROM mio_canvas_results WHERE batch_id=$1',
              [partial],
            )
          ).rows,
      )
      .toEqual([{ asset_id: assetId, output_index: 1 }]);
    expect((await f.execution(partial)).status).toBe('running');
    await expect
      .poll(() => f.execution(stale))
      .toMatchObject({ status: 'running', error_message: null });
  } finally {
    await replacement.close();
  }
});

it('settles a public worker HttpError without returning its internal exception text', async () => {
  const f = await executionFixture([node('image', 'image')]);
  const id = await f.enqueue('image', 'image.generate');
  const worker = startExecutionReconciler(f.store, ['image.generate'], async () => {
    throw new HttpError(409, 'IMAGE_REJECTED', 'internal only', { publicMessage: '请更换参考图' });
  });
  try {
    await expect
      .poll(() => f.execution(id))
      .toMatchObject({
        status: 'failed',
        error_code: 'IMAGE_REJECTED',
        error_message: '请更换参考图',
      });
    const response = await f.request(f.path + '/executions/' + id);
    expect(await response.json()).toMatchObject({
      errorCode: 'IMAGE_REJECTED',
      errorMessage: '请更换参考图',
    });
  } finally {
    await worker.close();
  }
});

it('reclaims immediately if a wake arrives while the previous lease is submitting its defer', async () => {
  const f = await executionFixture([node('image', 'image')]);
  const downstreamId = randomUUID();
  const id = await f.enqueue('image', 'image.generate', { downstreamId });
  const deferring = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let finished = false;
  const originalQuery = f.store.pool.query.bind(f.store.pool);
  const query = vi.spyOn(f.store.pool, 'query').mockImplementation((...args: unknown[]) => {
    const [sql, values] = args;
    if (typeof sql === 'string' && sql.includes("run_after=now()+$3*interval '1 second'")) {
      expect(values).toEqual([id, expect.any(String), 1]);
      deferring.resolve();
      return resume.promise.then(() => Reflect.apply(originalQuery, f.store.pool, args));
    }
    return Reflect.apply(originalQuery, f.store.pool, args);
  });
  const worker = startExecutionReconciler(f.store, ['image.generate'], async (row) =>
    finished ? { ...running(row), status: 'failed', errorCode: 'IMAGE_REJECTED' } : running(row),
  );
  try {
    await deferring.promise;
    expect((await f.execution(id)).lease_id).not.toBeNull();
    finished = true;
    const started = performance.now();
    await worker.wakeDownstream(downstreamId);
    resume.resolve();
    await expect
      .poll(() => f.execution(id), { interval: 5, timeout: IMMEDIATE_WAKE_BUDGET_MS })
      .toMatchObject({
        status: 'failed',
        lease_id: null,
        error_code: 'IMAGE_REJECTED',
      });
    expect(performance.now() - started).toBeLessThan(IMMEDIATE_WAKE_BUDGET_MS);
  } finally {
    resume.resolve();
    await worker.close();
    query.mockRestore();
  }
});

it('keeps two nodes in flight, serves concurrent HTTP reads and drains both leases on close', async () => {
  const nodes = Array.from({ length: 8 }, (_, index) => node('image' + index, 'image'));
  const f = await executionFixture(nodes);
  const ids = await Promise.all(nodes.map(({ id }) => f.enqueue(id, 'image.generate')));
  const gate = Promise.withResolvers<void>();
  const run = vi.fn(async (row: ExecutionRow, signal: AbortSignal) => {
    await gate.promise;
    signal.throwIfAborted();
    return running(row);
  });
  const worker = startExecutionReconciler(f.store, ['image.generate'], run);
  try {
    await expect.poll(() => run.mock.calls.length).toBe(2);
    const responses = await Promise.all(ids.map((id) => f.request(f.path + '/executions/' + id)));
    expect(responses.map(({ status }) => status)).toEqual(ids.map(() => 200));
    expect(run).toHaveBeenCalledTimes(2);
    let closed = false;
    const closing = worker.close().then(() => {
      closed = true;
    });
    await delay(10);
    expect(closed).toBe(false);
    gate.resolve();
    await closing;
    expect(run).toHaveBeenCalledTimes(2);
    expect(await Promise.all(ids.map(async (id) => (await f.execution(id)).lease_id))).toEqual(
      ids.map(() => null),
    );
    expect(f.store.pool.options.max).toBe(10);
    expect(f.store.pool.totalCount).toBe(f.store.pool.idleCount);
    expect(f.store.pool.waitingCount).toBe(0);
  } finally {
    gate.resolve();
    await worker.close();
  }
});

it('backs off a failed claim and picks up an unnotified due execution on the timer', async () => {
  const f = await executionFixture([node('image', 'image')]);
  const id = await f.enqueue('image', 'image.generate', { delayMs: 40 });
  const query = vi.spyOn(f.store.pool, 'query').mockRejectedValueOnce(new Error('claim fixture'));
  const worker = startExecutionReconciler(f.store, ['image.generate'], async (row) => ({
    ...running(row),
    status: 'failed',
  }));
  try {
    await expect.poll(() => query.mock.calls.length, { interval: 5 }).toBe(1);
    for (let index = 0; index < 10; index++) worker.wake();
    await delay(50);
    expect(query).toHaveBeenCalledOnce();
    await expect
      .poll(() => f.execution(id), { timeout: 2500 })
      .toMatchObject({
        status: 'failed',
        lease_id: null,
      });
  } finally {
    await worker.close();
    query.mockRestore();
  }
});

it('leaves other operations and closed owners out of a downstream wake', async () => {
  const f = await executionFixture([node('image', 'image'), node('audio', 'audio')]);
  const downstreamId = randomUUID();
  const image = await f.enqueue('image', 'image.generate', { downstreamId, delayMs: 60000 });
  const audio = await f.enqueue('audio', 'audio.generate', { downstreamId, delayMs: 60000 });
  await expect(
    wakeCanvasExecutionsByDownstream(f.store, ['audio.generate'], downstreamId),
  ).resolves.toBe(true);
  expect((await f.execution(image)).deferred).toBe(true);
  expect((await f.execution(audio)).deferred).toBe(false);
  await f.pool.query('INSERT INTO mio_closed_accounts(user_id,finalized_at) VALUES($1,now())', [
    f.ownerId,
  ]);
  await expect(
    wakeCanvasExecutionsByDownstream(f.store, ['image.generate'], downstreamId),
  ).resolves.toBe(false);
  expect((await f.execution(image)).deferred).toBe(true);
});

async function claimedImage(pool: Pool, owner: string, store: GenerationStore) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,state)
       VALUES($1,$2,$3,'fixture','{"input":{"prompt":"fixture"}}','accepted')`,
    [id, owner, randomUUID()],
  );
  await pool.query("INSERT INTO mio_image_executions(job_id,phase) VALUES($1,'ready')", [id]);
  const claim = (await store.claim())!;
  expect(claim.id).toBe(id);
  return claim;
}

async function imageCompletion(pool: Pool, owner: string, store: GenerationStore) {
  const claim = await claimedImage(pool, owner, store);
  const { id } = claim;
  return {
    id,
    async read() {
      const view = await store.imageGet(owner, id);
      if (view.status === 'completed') return view.outputs;
    },
    finish: () =>
      store.acceptOutputs(
        claim,
        [
          {
            key: imageOutputKey(id, 0, randomUUID(), 'png'),
            etag: 'fixture',
            sha256: 'a'.repeat(64),
            sizeBytes: 10,
            contentType: 'image/png',
          },
        ],
        'completed',
        { file: 'fixture.json', sha256: 'b'.repeat(64), revision: 1 },
      ),
  } as const;
}

async function videoCompletion(pool: Pool, owner: string, store: GenerationStore, assetId: string) {
  const id = randomUUID();
  const claim = { id, claim_id: randomUUID() };
  await pool.query(
    `INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state)
       VALUES($1,$2,$3,'fixture','{}','processing')`,
    [id, owner, randomUUID()],
  );
  await pool.query(
    "INSERT INTO mio_video_executions(job_id,phase,claim_id,snapshot) VALUES($1,'querying',$2,'{}')",
    [id, claim.claim_id],
  );
  await pool.query(
    "INSERT INTO mio_video_outputs(job_id,output_index,asset_id,phase) VALUES($1,0,$2,'registered')",
    [id, assetId],
  );
  return {
    id,
    async read() {
      const result = await pool.query<{ assetId: string; index: number }>(
        `SELECT o.asset_id AS "assetId",o.output_index AS index
         FROM mio_video_jobs j JOIN mio_video_outputs o ON o.job_id=j.id
         WHERE j.id=$1 AND j.state='completed'`,
        [id],
      );
      if (result.rows.length) return result.rows;
    },
    finish: () => store.videoStore().executorStore().terminal(claim, 'completed', null, null),
  } as const;
}

async function audioCompletion(
  pool: Pool,
  owner: string,
  audio: ReturnType<typeof createAudioStore>,
  assetId: string,
) {
  const id = randomUUID();
  const sha256 = 'a'.repeat(64);
  await pool.query(
    `INSERT INTO mio_audio_jobs(id,owner_id,request_id,digest,kind,status,input,admission,output_asset_id,
       output_key,output_bytes,output_etag,output_sha256)
       VALUES($1,$2,$3,'fixture','tts','materializing','{"text":"fixture","modelRef":"audio-fixture"}',
       '{}',$4,'fixture',$5,'fixture',$6)`,
    [id, owner, randomUUID(), assetId, Buffer.from('output'), sha256],
  );
  const claim = (await audio.claim())!;
  expect(claim.id).toBe(id);
  return {
    id,
    async read() {
      const view = await audio.owned(owner, id);
      if (view.status === 'ready')
        return [{ index: 0, assetId: view.output_asset_id, transcript: view.input.text }];
    },
    finish: () =>
      audio.publish(claim, {
        durationMs: 1000,
        format: 'wav',
        mimeType: 'audio/wav',
        codec: 'pcm_s16le',
        sampleRate: 32000,
        channels: 1,
        sizeBytes: 6,
        sha256,
      }),
  } as const;
}

async function trimCompletion(pool: Pool, owner: string, media: MediaStore) {
  const id = randomUUID();
  const commandId = randomUUID();
  const attemptId = randomUUID();
  await pool.query(
    `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,profile,
       state,attempt,attempt_id,command_id)
       VALUES($1,$2,$3,'fixture','video.trim','{}','[]',$4,'running',1,$5,$6)`,
    [id, owner, randomUUID(), MEDIA_PROFILE, attemptId, commandId],
  );
  const manifest: MediaManifest = {
    version: MEDIA_VERSION,
    jobId: id,
    attemptId,
    profile: MEDIA_PROFILE,
    operation: 'video.trim',
    data: {},
    files: [
      {
        key: mediaObjectPrefix(id, attemptId) + 'trim.mp4',
        name: 'trim.mp4',
        role: 'primary',
        etag: 'fixture',
        sha256: 'a'.repeat(64),
        sizeBytes: 10,
        contentType: 'video/mp4',
      },
    ],
  };
  return {
    id,
    async read() {
      const view = (await media.ownerView(id, owner))!;
      if (view.state === 'succeeded')
        return view.outputs.map(({ assetId }, index) => ({ index, assetId }));
    },
    finish: () =>
      media.accept(
        {
          version: MEDIA_VERSION,
          type: 'media.result',
          messageId: randomUUID(),
          commandId,
          jobId: id,
          attemptId,
          attempt: 1,
          state: 'succeeded',
          manifest: {
            key: mediaObjectPrefix(id, attemptId) + 'manifest.json',
            sizeBytes: 10,
            etag: 'fixture',
            sha256: 'b'.repeat(64),
          },
        },
        manifest,
      ),
  } as const;
}

it('settles four native commits within the immediate wake budget before the one-second defer expires, including an active stale image lease', async () => {
  const f = await executionFixture(
    [node('image', 'image'), node('video', 'video'), node('audio', 'audio'), node('trim', 'video')],
    true,
  );
  const audioDb = await authDatabase();
  const audioPool = new Pool({ connectionString: audioDb.url });
  onTestFinished(async () => {
    await audioPool.end();
    await audioDb.close();
  });
  await audioPool.query(providerSchemaSQL);
  await f.pool.query(generationSchemaSQL);
  const notify = async (id: string) => worker.wakeDownstream(id);
  const generations = new GenerationStore(f.pool, undefined, { image: notify, video: notify });
  const media = new MediaStore(f.pool, notify);
  const audio = createAudioStore(
    audioPool.query.bind(audioPool),
    (action) => transaction(audioPool, (client) => action(client.query.bind(client))),
    false,
    notify,
  );
  const cases = [
    ['image', 'image.generate', await imageCompletion(f.pool, f.ownerId, generations)],
    [
      'video',
      'video.generate',
      await videoCompletion(f.pool, f.ownerId, generations, await f.asset(f.ownerId, 'video/mp4')),
    ],
    [
      'audio',
      'audio.generate',
      await audioCompletion(audioPool, f.ownerId, audio, await f.asset(f.ownerId, 'audio/wav')),
    ],
    ['trim', 'video.trim', await trimCompletion(f.pool, f.ownerId, media)],
  ] as const;
  const byId = new Map<string, (typeof cases)[number][2]>(
    cases.map(([, , completion]) => [completion.id, completion]),
  );
  const staleRead = Promise.withResolvers<void>();
  const releaseStale = Promise.withResolvers<void>();
  const canvasJobs = await Promise.all(
    cases.map(([nodeId, op, completion]) =>
      f.enqueue(nodeId, op, {
        downstreamId: completion.id,
        delayMs: nodeId === 'image' ? 0 : 60000,
      }),
    ),
  );
  const worker = startExecutionReconciler(
    f.store,
    cases.map(([, operation]) => operation),
    async (row) => {
      const completion = byId.get(row.downstream_id!)!;
      const outputs = await completion.read();
      if (outputs) return { ...running(row), status: 'succeeded', outputs };
      if (row.node_id === 'image') {
        staleRead.resolve();
        await releaseStale.promise;
      }
      return running(row);
    },
  );
  try {
    await staleRead.promise;
    for (const [index, [nodeId, , completion]] of cases.entries()) {
      const id = canvasJobs[index]!;
      await f.pool.query(
        "UPDATE mio_canvas_executions SET run_after=now()+interval '1 second' WHERE id=$1",
        [id],
      );
      const before = await f.execution(id);
      expect(before).toMatchObject({ status: 'running', deferred: true });
      if (nodeId === 'image') expect(before.lease_id).not.toBeNull();
      else expect(before.lease_id).toBeNull();
      const started = performance.now();
      await completion.finish();
      if (nodeId === 'image') releaseStale.resolve();
      await expect
        .poll(() => f.execution(id), { interval: 5, timeout: IMMEDIATE_WAKE_BUDGET_MS })
        .toMatchObject({ status: 'succeeded', lease_id: null });
      expect(performance.now() - started, nodeId).toBeLessThan(IMMEDIATE_WAKE_BUDGET_MS);
      expect(
        (await f.pool.query('SELECT asset_id FROM mio_canvas_results WHERE batch_id=$1', [id]))
          .rows,
      ).toEqual([{ asset_id: (await completion.read())![0]!.assetId }]);
    }
  } finally {
    releaseStale.resolve();
    await worker.close();
  }
});

it('settles a native completion that races the first downstream binding commit without submitting twice', async () => {
  const f = await executionFixture([node('image', 'image')]);
  const id = await f.enqueue('image', 'image.generate', { downstreamId: null });
  await f.pool.query(generationSchemaSQL);
  let worker: ReturnType<typeof startCanvasExecutions> | undefined;
  const notified = Promise.withResolvers<void>();
  const generations = new GenerationStore(f.pool, undefined, {
    image: async (jobId) => {
      if (!worker) throw new Error('canvas worker is not running');
      const waking = worker.wakeDownstream(jobId);
      notified.resolve(waking);
      return waking;
    },
    video: async () => {},
  });
  const claim = await claimedImage(f.pool, f.ownerId, generations);
  const createImage = vi.fn<CanvasImages['createImage']>(async (actor, requestId) => {
    expect(requestId).toBe(id);
    return generations.imageGet(actor.userId, claim.id);
  });
  const advisoryKey = 618287;
  await f.pool.query(`
    CREATE FUNCTION block_first_canvas_binding() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtext(current_schema()),${advisoryKey});
      RETURN NEW;
    END $$;
    CREATE TRIGGER block_first_canvas_binding AFTER UPDATE OF downstream_id ON mio_canvas_executions
      FOR EACH ROW WHEN (OLD.downstream_id IS NULL AND NEW.downstream_id IS NOT NULL)
      EXECUTE FUNCTION block_first_canvas_binding()`);
  const blocker = await f.pool.connect();
  const bindingLock = 'hashtext(current_schema()),$1';
  try {
    await blocker.query(`SELECT pg_advisory_lock(${bindingLock})`, [advisoryKey]);
    const { pid } = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
      .rows[0]!;
    worker = startCanvasExecutions(f.store, {
      createImage,
      createBusinessImage: vi.fn(),
      getImage: (actor, jobId) => generations.imageGet(actor.userId, jobId),
      recoverImage: vi.fn(),
    });
    await expect
      .poll(
        async () =>
          (
            await f.pool.query<{ waiting: boolean }>(
              `SELECT EXISTS(SELECT 1 FROM pg_locks
         WHERE locktype='advisory' AND NOT granted AND $1=ANY(pg_blocking_pids(pid))) AS waiting`,
              [pid],
            )
          ).rows[0]!.waiting,
        { interval: 5 },
      )
      .toBe(true);
    expect(await f.execution(id)).toMatchObject({
      status: 'queued',
      downstream_id: null,
      lease_id: expect.any(String),
    });
    await generations.terminal(claim, 'failed', 'IMAGE_QUERY_FAILED', '参考图不合规');
    const wakeDeadline = new AbortController();
    try {
      expect(
        await Promise.race([
          notified.promise,
          delay(250, 'canvas wake still pending', { signal: wakeDeadline.signal }),
        ]),
      ).toBeUndefined();
    } finally {
      wakeDeadline.abort();
    }
    // Read the committed view in the same statement that releases the blocked writer.
    const { rows } = await blocker.query(
      `SELECT downstream_id, pg_advisory_unlock(${bindingLock}) AS unlocked
       FROM mio_canvas_executions WHERE id=$2`,
      [advisoryKey, id],
    );
    expect(rows).toEqual([{ downstream_id: null, unlocked: true }]);
    const started = performance.now();
    await expect
      .poll(() => f.execution(id), { interval: 5, timeout: IMMEDIATE_WAKE_BUDGET_MS })
      .toMatchObject({
        status: 'failed',
        downstream_id: claim.id,
        lease_id: null,
        error_code: 'IMAGE_QUERY_FAILED',
        error_message: '参考图不合规',
      });
    expect(performance.now() - started).toBeLessThan(IMMEDIATE_WAKE_BUDGET_MS);
    expect(createImage).toHaveBeenCalledOnce();
  } finally {
    blocker.release(true);
    await worker?.close();
  }
});

it('keeps the one-second defer on initial binding when no native wake arrived', async () => {
  const f = await executionFixture([node('image', 'image')]);
  const id = await f.enqueue('image', 'image.generate', { downstreamId: null });
  const downstreamId = randomUUID();
  const run = vi.fn(async (row: ExecutionRow) => ({ ...running(row), downstreamId }));
  const worker = startExecutionReconciler(f.store, ['image.generate'], run);
  try {
    await expect
      .poll(() => f.execution(id), { interval: 5 })
      .toMatchObject({
        status: 'running',
        downstream_id: downstreamId,
        lease_id: null,
        deferred: true,
      });
    expect(run).toHaveBeenCalledOnce();
  } finally {
    await worker.close();
  }
});
