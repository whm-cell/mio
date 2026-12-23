import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { AUDIO_LEASE_MS, SEGMENT_PUT_MS } from '../../src/audio/jobs/store.ts';
import { decodeAudioCreate } from '../../src/audio/jobs/service.ts';
import { creationFixture } from './fixture.ts';
import { withAudioWorkbench } from './audio-workbench.ts';
import { execFileSync } from 'node:child_process';
import { AssetStore } from '../../src/assets/store.ts';
import { createMediaAssetGc } from '../../src/assets/gc.ts';
import { AccountDomainStore } from '../../src/account-deletion/domain-store.ts';

it('removes rejected audio placeholders, including a new empty session, without touching earlier turns', async () => {
  const f = await creationFixture();
  const rejected = {
    kind: 'audio.generate',
    input: { ...f.audioInput, voiceRef: randomUUID() },
    requestId: randomUUID(),
  };
  const submit = vi.spyOn(f.audio, 'createJob');
  const first = await f.call('/turns', rejected);
  expect(first.status).toBe(404);
  expect(await first.json()).toMatchObject({ error: { code: 'VOICE_NOT_FOUND' } });
  expect(submit).toHaveBeenCalledTimes(1);
  expect((await f.pool.query('SELECT id FROM mio_creation_sessions')).rows).toEqual([]);
  expect((await f.pool.query('SELECT id FROM mio_creation_turns')).rows).toEqual([]);
  const created = await f.call('/turns', {
    kind: 'video.generate',
    requestId: randomUUID(),
    input: f.videoInput,
  });
  expect(created.status).toBe(202);
  const { session, turn } = await created.json();
  expect(session).toMatchObject({ title: f.videoInput.parameters.prompt, titleCustomized: false });
  const failed = await f.call('/turns', { ...rejected, sessionId: session.id });
  expect(failed.status).toBe(404);
  expect(await (await f.call('/sessions')).json()).toEqual({
    items: [session],
    nextCursor: null,
    total: 1,
  });
  expect(await (await f.call('/sessions/' + session.id + '/turns')).json()).toEqual({
    items: [turn],
    nextCursor: null,
  });
  expect(f.submitAudio).not.toHaveBeenCalled();
});

it('uses only the newest linked audio text in a batch and ignores late receipts after a newer turn or rename', async () => {
  const f = await creationFixture();
  const initial = await f.call('/turns', {
    requestId: randomUUID(),
    kind: 'image.generate',
    input: f.imageInput,
  });
  expect(initial.status).toBe(202);
  const { session, turn } = await initial.json();
  await f.settled(turn.id, 'completed');
  const path = '/sessions/' + session.id;
  const jobs = vi.spyOn(f.audio, 'workbenchJobs');
  const pending = async (text: string, before: object) => {
    // The provider accepts the job, but the first reconciliation cannot see its receipt yet.
    jobs.mockResolvedValueOnce([]);
    const requestId = randomUUID();
    const response = await f.call('/turns', {
      requestId,
      sessionId: session.id,
      kind: 'audio.generate',
      input: { ...f.audioInput, text },
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      session: before,
      turn: { taskId: null, state: 'unknown' },
    });
    return '/turns/by-request/' + requestId;
  };
  await pending('同批较早的配音', session);
  await pending('海风  吹过\n海岸', session);
  const page = await (await f.call(path + '/turns')).json();
  expect(page.items).toMatchObject([
    { sequence: 3, taskId: expect.any(String) },
    { sequence: 2, taskId: expect.any(String) },
    { sequence: 1, id: turn.id },
  ]);
  const [latest] = (await (await f.call('/sessions')).json()).items;
  expect(latest).toMatchObject({ title: '海风 吹过 海岸', titleCustomized: false });
  await vi.waitFor(
    async () => {
      for (const item of page.items.slice(0, 2))
        expect(await f.audio.get(f.actor, item.taskId)).toMatchObject({ status: 'ready' });
    },
    { timeout: 6000 },
  );

  const delayed = await pending('迟到的配音', latest);
  const requests = await f.transaction(async (gate) => {
    const { rows } = await gate.query(
      'SELECT pg_backend_pid() AS pid FROM mio_creation_sessions WHERE id=$1 FOR UPDATE',
      [session.id],
    );
    const video = f.call('/turns', {
      requestId: randomUUID(),
      sessionId: session.id,
      kind: 'video.generate',
      input: f.videoInput,
    });
    const writer = await f.waitForBlocked(rows[0].pid);
    // Start reconciliation before the newer video commits, but queue it behind the writer.
    const receipt = f.call(delayed);
    await f.waitForBlocked(writer);
    return [video, receipt] as const;
  });
  const [video, receipt] = await Promise.all(requests);
  expect(video.status).toBe(202);
  const { session: newer } = await video.json();
  expect(newer.title).toBe(f.videoInput.parameters.prompt);
  expect(await receipt.json()).toMatchObject({
    session: newer,
    turn: { sequence: 4, taskId: expect.any(String) },
  });

  const locked = await pending('改名前的占位', newer);
  const rename = await f.call(path, { title: '手动标题' }, 'PATCH');
  expect(rename.status).toBe(200);
  expect(await (await f.call(locked)).json()).toMatchObject({
    session: { title: '手动标题', titleCustomized: true },
    turn: { sequence: 6, taskId: expect.any(String) },
  });
});

it('reconciles interrupted provider admission by request, then shows media only after outbox delivery', async () => {
  const f = await creationFixture();
  expect((await f.pool.query("SELECT to_regclass('mio_audio_jobs') AS audio")).rows).toEqual([
    { audio: null },
  ]);
  expect(
    (await f.providerPool.query("SELECT to_regclass('mio_creation_turns') AS turns")).rows,
  ).toEqual([{ turns: null }]);
  const submit = vi.spyOn(f.audio, 'createJob');
  const requestId = randomUUID();
  const body = { kind: 'audio.generate', requestId, input: f.audioInput };
  await f.pool.query(`
    CREATE FUNCTION fail_audio_fill() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'response lost before audio link'; END $$;
    CREATE TRIGGER fail_audio_fill BEFORE UPDATE OF task_id ON mio_creation_turns
      FOR EACH ROW WHEN (OLD.task_id IS NULL) EXECUTE FUNCTION fail_audio_fill();`);
  const lost = await f.call('/turns', body);
  expect(lost.status).toBeGreaterThanOrEqual(500);
  const { rows } = await f.pool.query(
    'SELECT id,task_id,session_id,input_snapshot FROM mio_creation_turns WHERE request_id=$1',
    [requestId],
  );
  expect(rows).toHaveLength(1);
  const pending = rows[0];
  expect(pending.task_id).toBeNull();
  expect(pending.input_snapshot).toEqual({ ...f.audioInput, parameters: {} });
  const jobs = await f.providerPool.query(
    `SELECT id,input->>'source' AS source FROM mio_audio_jobs WHERE request_id=$1`,
    [requestId],
  );
  expect(jobs.rows).toEqual([{ id: expect.any(String), source: 'workbench' }]);
  const jobId = jobs.rows[0].id;
  await f.pool.query('DROP TRIGGER fail_audio_fill ON mio_creation_turns');
  await vi.waitFor(
    async () => expect(await f.audio.get(f.actor, jobId)).toMatchObject({ status: 'ready' }),
    { timeout: 6000 },
  );
  const lookup = '/turns/by-request/' + requestId;
  const found = await f.call(lookup);
  expect(found.status).toBe(200);
  const { session, turn } = await found.json();
  expect(session).toMatchObject({
    id: pending.session_id,
    title: f.audioInput.text,
    titleCustomized: false,
  });
  expect(turn).toMatchObject({
    id: pending.id,
    sequence: 1,
    mediaType: 'audio',
    taskId: jobId,
    state: 'materializing',
    input: { ...f.audioInput, parameters: { speed: 1, volume: 1, pitch: 0, format: 'wav' } },
    cards: [{ status: 'materializing', type: 'audio', index: 0, recoverable: false }],
  });
  expect(turn.cards[0]).not.toHaveProperty('assetId');
  expect(turn.cards[0]).not.toHaveProperty('audioUrl');
  expect(turn.cards[0]).not.toHaveProperty('historyId');
  const delivery = () =>
    f.providerPool.query(
      'SELECT delivered_at FROM mio_audio_asset_outbox WHERE owner_id=$1 AND event_id=$2',
      [f.ownerId, jobId],
    );
  expect((await delivery()).rows).toEqual([{ delivered_at: null }]);
  const removeTurn = await f.call('/turns/' + turn.id, {}, 'DELETE');
  expect(removeTurn.status).toBe(409);
  expect(await removeTurn.json()).toMatchObject({ error: { code: 'TURN_ACTIVE' } });
  expect(await (await f.call('/turns/active')).json()).toEqual({ items: [turn], nextCursor: null });
  const blocked = await f.call('/sessions/' + session.id, {}, 'DELETE');
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({ error: { code: 'SESSION_HAS_ACTIVE_TASKS' } });
  const linked = await f.pool.query(
    'SELECT task_id,input_snapshot FROM mio_creation_turns WHERE request_id=$1',
    [requestId],
  );
  expect(linked.rows).toMatchObject([
    { task_id: jobId, input_snapshot: { ...f.audioInput, parameters: turn.input.parameters } },
  ]);
  expect(JSON.stringify(linked.rows)).not.toMatch(/fixture-upstream|upstreamVoiceId|https?:/);
  await f.deliver();
  expect((await delivery()).rows).toEqual([{ delivered_at: expect.any(Date) }]);
  expect(await (await f.call('/turns/active')).json()).toEqual({ items: [], nextCursor: null });
  const watched = await (await f.call('/turns/active?watchTurnIds=' + turn.id)).json();
  expect(watched).toMatchObject({
    items: [
      {
        taskId: jobId,
        state: 'ready',
        cards: [
          {
            index: 0,
            status: 'ready',
            historyId: expect.any(String),
            assetId: expect.any(String),
            audioUrl: expect.any(String),
            durationSeconds: 1.5,
          },
        ],
      },
    ],
    nextCursor: null,
  });
  const replay = await f.call('/turns', body);
  expect(replay.status).toBe(202);
  expect(await replay.json()).toEqual({ requestId, session, turn: watched.items[0] });
  expect(await (await f.call(lookup)).json()).toEqual({
    requestId,
    session,
    turn: watched.items[0],
  });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(f.submitAudio).toHaveBeenCalledTimes(1);
});

it('reconciles a delivered audio job on delete without a preceding turn read or another submission', async () => {
  const f = await creationFixture();
  const create = f.audio.createJob;
  const admission = vi.spyOn(f.audio, 'createJob').mockImplementationOnce(async (...args) => {
    await create(...args);
    throw new Error('interrupted before linking the provider receipt');
  });
  const input = { ...f.audioInput, parameters: { speed: 1.2, pitch: 2 } };
  const requestId = randomUUID();
  const response = await f.call('/turns', { kind: 'audio.generate', requestId, input });
  expect(response.status).toBe(503);
  const read = async () =>
    (
      await f.pool.query(
        'SELECT session_id,task_id,input_snapshot FROM mio_creation_turns WHERE request_id=$1',
        [requestId],
      )
    ).rows[0];
  const pending = await read();
  expect(pending.task_id).toBeNull();
  expect(pending.input_snapshot).toEqual(input);
  const jobId = (
    await f.providerPool.query('SELECT id FROM mio_audio_jobs WHERE request_id=$1', [requestId])
  ).rows[0].id;
  await vi.waitFor(
    async () => expect(await f.audio.get(f.actor, jobId)).toMatchObject({ status: 'ready' }),
    { timeout: 6000 },
  );
  await f.deliver();
  const removed = await f.call('/sessions/' + pending.session_id, {}, 'DELETE');
  expect(removed.status).toBe(200);
  expect(await read()).toEqual({
    session_id: pending.session_id,
    task_id: jobId,
    input_snapshot: { ...input, parameters: { ...input.parameters, volume: 1, format: 'wav' } },
  });
  expect(admission).toHaveBeenCalledTimes(1);
  expect(f.submitAudio).toHaveBeenCalledTimes(1);
});

it('locks a pending audio turn against deletion and resolves it through the session read path', async () => {
  const f = await creationFixture();
  const create = f.audio.createJob;
  const release = Promise.withResolvers<void>();
  const admission = vi.spyOn(f.audio, 'createJob').mockImplementationOnce(async (...args) => {
    await release.promise;
    return create(...args);
  });
  const body = { kind: 'audio.generate', requestId: randomUUID(), input: f.audioInput };
  const submitting = f.call('/turns', body);
  try {
    await vi.waitFor(() => expect(admission).toHaveBeenCalledTimes(1));
    const pending = await f.pool.query(
      'SELECT id,session_id,task_id FROM mio_creation_turns WHERE request_id=$1',
      [body.requestId],
    );
    expect(pending.rows).toEqual([
      { id: expect.any(String), session_id: expect.any(String), task_id: null },
    ]);
    const unresolved = {
      id: pending.rows[0].id,
      taskId: null,
      state: 'unknown',
      input: { ...f.audioInput, parameters: {} },
      cards: [{ status: 'unknown', recoverable: false }],
    };
    const duplicate = await f.call('/turns', body);
    expect(duplicate.status).toBe(202);
    expect(await duplicate.json()).toMatchObject({ turn: unresolved });
    expect(await (await f.call('/turns/active')).json()).toMatchObject({ items: [unresolved] });
    expect(admission).toHaveBeenCalledTimes(1);
    const reads = vi.spyOn(f.audio, 'workbenchJobs');
    const blocked = await f.call('/turns/' + unresolved.id, {}, 'DELETE');
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: 'TURN_ACTIVE' } });
    expect(reads.mock.calls).toEqual([[f.ownerId, [body.requestId]]]);
    const removed = await f.call('/sessions/' + pending.rows[0].session_id, {}, 'DELETE');
    expect(removed.status).toBe(409);
    expect(await removed.json()).toMatchObject({ error: { code: 'SESSION_HAS_ACTIVE_TASKS' } });
    expect((await f.providerPool.query('SELECT id FROM mio_audio_jobs')).rows).toHaveLength(0);
  } finally {
    release.resolve();
  }
  const response = await submitting;
  expect(response.status).toBe(202);
  const { turn, session } = await response.json();
  await f.pool.query("UPDATE mio_creation_turns SET task_id=NULL,input_snapshot='{}' WHERE id=$1", [
    turn.id,
  ]);
  const page = await (await f.call('/sessions/' + session.id + '/turns')).json();
  expect(page).toMatchObject({
    items: [{ id: turn.id, taskId: turn.taskId, input: f.audioInput }],
  });
  expect(admission).toHaveBeenCalledTimes(1);
  expect((await f.pool.query('SELECT task_id FROM mio_creation_turns')).rows).toEqual([
    { task_id: turn.taskId },
  ]);
});

it('cannot reconcile a pending turn against a direct workbench TTS request with the same id', async () => {
  const f = await creationFixture();
  const requestId = randomUUID();
  const direct = await f.audio.create(
    f.actor,
    { requestId, ...f.audioInput },
    { source: 'workbench' },
  );
  const waiting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const create = f.audio.createJob;
  vi.spyOn(f.audio, 'createJob').mockImplementationOnce(async (...args) => {
    waiting.resolve();
    await release.promise;
    return create(...args);
  });
  const input = { ...f.audioInput, text: '另一段配音' };
  const submission = f.call('/turns', { kind: 'audio.generate', requestId, input });
  try {
    await waiting.promise;
    const response = await f.call('/turns/by-request/' + requestId);
    expect(response.status).toBe(200);
    const receipt = await response.json();
    expect(receipt.turn).toMatchObject({
      taskId: null,
      state: 'unknown',
      input: { ...input, parameters: {} },
    });
    expect(JSON.stringify(receipt)).not.toContain(direct.job.jobId);
  } finally {
    release.resolve();
  }
  const refused = await submission;
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
  expect((await f.pool.query('SELECT id FROM mio_creation_sessions')).rows).toEqual([]);
  expect((await f.pool.query('SELECT id FROM mio_creation_turns')).rows).toEqual([]);
  expect((await f.providerPool.query('SELECT id FROM mio_audio_jobs')).rows).toEqual([
    { id: direct.job.jobId },
  ]);
});

it('reads provider state and blocks deletion even when the audio executor is disabled', async () => {
  const f = await creationFixture('read-only');
  const requestId = randomUUID(),
    turnId = randomUUID(),
    sessionId = randomUUID();
  const payload = decodeAudioCreate({ ...f.audioInput, requestId }, 'workbench');
  const { job } = await f.audio.createJob(
    f.actor,
    { ...payload, creationTurnId: turnId },
    'workbench',
  );
  await vi.waitFor(async () =>
    expect(await f.audio.get(f.actor, job.jobId)).toMatchObject({ status: 'ready' }),
  );
  await f.providerPool.query(
    "UPDATE mio_audio_jobs SET status='unknown',error_code='AUDIO_SUBMIT_UNKNOWN' WHERE id=$1",
    [job.jobId],
  );
  await f.pool.query(
    "INSERT INTO mio_creation_sessions(id,owner_id,title,last_accepted_at) VALUES($1,$2,'配音',now())",
    [sessionId, f.ownerId],
  );
  await f.pool.query(
    `INSERT INTO mio_creation_turns(id,session_id,sequence,owner_id,request_id,input_hash,media_type,task_kind,task_id,expected_count,input_snapshot)
    VALUES($1,$2,1,$3,$4,'existing','audio','audio',$5,1,$6)`,
    [turnId, sessionId, f.ownerId, requestId, job.jobId, f.audioInput],
  );
  expect(await (await f.call('/turns/active')).json()).toMatchObject({
    items: [{ id: turnId, state: 'unknown', cards: [{ errorCode: 'AUDIO_SUBMIT_UNKNOWN' }] }],
  });
  const remove = await f.call('/sessions/' + sessionId, {}, 'DELETE');
  expect(remove.status).toBe(409);
  expect(await remove.json()).toMatchObject({ error: { code: 'SESSION_HAS_ACTIVE_TASKS' } });
  expect(
    (
      await f.call('/turns', {
        requestId: randomUUID(),
        kind: 'audio.generate',
        input: f.audioInput,
      })
    ).status,
  ).toBe(503);
  await f.providerPool.query(
    "UPDATE mio_audio_jobs SET status='failed',error_code='AUDIO_UPSTREAM_REJECTED',error_message='请更换音色' WHERE id=$1",
    [job.jobId],
  );
  expect(await (await f.call('/turns/' + turnId)).json()).toMatchObject({
    state: 'failed',
    cards: [{ errorCode: 'AUDIO_UPSTREAM_REJECTED', errorMessage: '请更换音色' }],
  });
  expect(f.submitAudio).toHaveBeenCalledTimes(1);
});

it('links only the targeted delivered audio receipt and preserves its title across a late older receipt', async () => {
  const f = await creationFixture();
  const jobs = vi.spyOn(f.audio, 'workbenchJobs');
  const pending = async (text: string, sessionId?: string) => {
    // The first read races the provider commit. Both stores still perform real admissions.
    jobs.mockResolvedValueOnce([]);
    const requestId = randomUUID();
    const response = await f.call('/turns', {
      kind: 'audio.generate',
      requestId,
      sessionId,
      input: { ...f.audioInput, text },
    });
    expect(response.status).toBe(202);
    const { turn } = await response.json();
    expect(turn).toMatchObject({ requestId, taskId: null });
    await expect
      .poll(
        async () =>
          (
            await f.providerPool.query(
              "SELECT id FROM mio_audio_jobs WHERE request_id=$1 AND status='ready'",
              [requestId],
            )
          ).rowCount,
      )
      .toBe(1);
    await f.deliver();
    return turn;
  };
  const first = await pending('较早的配音');
  const second = await pending('较新的配音', first.sessionId);
  jobs.mockClear();
  const path = '/turns/' + second.id;
  expect((await f.call(path, {}, 'DELETE', 'other')).status).toBe(404);
  expect(jobs).not.toHaveBeenCalled();
  const response = await f.call(path, {}, 'DELETE');
  expect(response.status).toBe(200);
  const receipt = await response.json();
  expect(receipt).toMatchObject({
    deleted: true,
    turnId: second.id,
    session: { id: first.sessionId, title: '较新的配音' },
  });
  expect(jobs.mock.calls).toEqual([
    [f.ownerId, [second.requestId]],
    [f.ownerId, 'active'],
  ]);
  expect(
    (await f.pool.query('SELECT task_id FROM mio_creation_turns ORDER BY sequence')).rows,
  ).toEqual([{ task_id: null }, { task_id: expect.any(String) }]);
  jobs.mockClear();
  expect(await (await f.call(path, {}, 'DELETE')).json()).toEqual(receipt);
  expect(jobs).not.toHaveBeenCalled();
  const late = await f.call('/turns/by-request/' + first.requestId);
  expect(await late.json()).toMatchObject({ session: receipt.session, turn: { state: 'ready' } });
  expect(f.submitAudio).toHaveBeenCalledTimes(2);
});

it.each(['failed', 'cancelled'])(
  'rejects unsettled audio including materialization errors, then allows %s',
  async (terminal) => {
    const f = await creationFixture();
    const response = await f.call('/turns', {
      kind: 'audio.generate',
      requestId: randomUUID(),
      input: f.audioInput,
    });
    expect(response.status).toBe(202);
    const { turn, session } = await response.json();
    const remove = () => f.call('/turns/' + turn.id, {}, 'DELETE');
    await expect
      .poll(
        async () =>
          (
            await f.providerPool.query('SELECT status FROM mio_audio_jobs WHERE id=$1', [
              turn.taskId,
            ])
          ).rows[0].status,
      )
      .toBe('ready');
    for (const status of ['queued', 'submitted', 'unknown', 'materializing']) {
      await f.providerPool.query(
        `UPDATE mio_audio_jobs SET status=$2,
        lease_until=CASE WHEN $2 IN ('queued','submitted') THEN now()+interval '1 minute' END,
        error_code=CASE WHEN $2='materializing' THEN 'AUDIO_STORAGE_UNAVAILABLE' END WHERE id=$1`,
        [turn.taskId, status],
      );
      const blocked = await remove();
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({ error: { code: 'TURN_ACTIVE' } });
    }
    await f.providerPool.query('UPDATE mio_audio_jobs SET status=$2,error_code=NULL WHERE id=$1', [
      turn.taskId,
      terminal,
    ]);
    const deleted = await remove();
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true, turnId: turn.id, session });
  },
);

type Workbench = Awaited<ReturnType<typeof creationFixture>>;
const pair = [
  { text: '你好', emotion: 'happy' },
  { text: '再见', emotion: 'sad' },
];
const jobsPath = '/api/v1/audio/jobs';
function segmented(f: Workbench, segments: { text: string; emotion?: string }[] = pair) {
  const { modelRef, voiceRef } = f.audioInput;
  return {
    modelRef,
    voiceRef,
    mode: 'standard',
    segments,
    parameters: { pitch: 0, volume: 1, speed: 1, format: 'mp3' },
  };
}
async function waitAudio(f: Workbench, id: string, status: string) {
  const get = async () => (await f.call(jobsPath + '/' + id)).json();
  await expect.poll(get, { timeout: 12000 }).toMatchObject({ jobId: id, status });
  return get();
}

async function collectScratch(f: Workbench, jobId: string, expected: number) {
  const {
    rows: [{ segment_progress: progress, output_key: published }],
  } = await f.providerPool.query(
    'SELECT segment_progress,output_key FROM mio_audio_jobs WHERE id=$1',
    [jobId],
  );
  const scratch = progress.parts
    .map(({ key }: { key: string }) => key)
    .concat(progress.outputKey ? [progress.outputKey, progress.manifestKey] : []);
  expect(scratch).not.toContain(published);
  const gc = createMediaAssetGc(new AccountDomainStore(f.pool), f.objects, [], true);
  const registered = await f.pool.query(
    'SELECT object_key,state,next_attempt_at>clock_timestamp() AS protected FROM mio_asset_gc_objects WHERE object_key=ANY($1::text[])',
    [scratch],
  );
  expect(registered.rows).toHaveLength(expected);
  for (const row of registered.rows)
    expect(row).toMatchObject({ state: 'pending', protected: true });
  const before = scratch.filter((k: string) => f.content.has(k));
  await gc.collect(f.ownerId, new AbortController().signal);
  expect(scratch.filter((k: string) => f.content.has(k))).toEqual(before);
  await f.pool.query(
    'UPDATE mio_asset_gc_objects SET next_attempt_at=now() WHERE object_key=ANY($1::text[])',
    [scratch],
  );
  for (let i = 0; i < expected; i++) {
    const result = await gc.collect(f.ownerId, new AbortController().signal);
    if (result.done) break;
  }
  expect(scratch.some((k: string) => f.content.has(k))).toBe(false);
  expect(
    (
      await f.pool.query(
        "SELECT object_key FROM mio_asset_gc_objects WHERE state='deleted' AND object_key=ANY($1::text[])",
        [scratch],
      )
    ).rows,
  ).toHaveLength(expected);
  return published;
}

it('T06 T08 T11 T12 sends two ordered requests from a turn, reads back one complete MP3 and retires only private keys', async () => {
  await withAudioWorkbench(async (f, gateway, { login }) => {
    const models = await (await f.call('/api/v1/audio/models?operation=tts')).json();
    expect(
      models.items.find((model: { modelRef: string }) => model.modelRef === f.audioInput.modelRef),
    ).toMatchObject({
      parameters: { supportsSegmentedSynthesis: true, textMarkers: { segmentedEmotion: false } },
    });
    const input = segmented(f),
      body = { requestId: randomUUID(), kind: 'audio.generate', input };
    const response = await f.call('/turns', body);
    const data = await response.json();
    expect(response.status, JSON.stringify(data)).toBe(202);
    expect(data.turn.input).toEqual({ ...input, text: '你好再见' });
    const id = data.turn.taskId;
    const job = await waitAudio(f, id, 'ready');
    expect(job).toMatchObject({
      text: '你好再见',
      segments: pair,
      outputs: [{ format: 'mp3', index: 0 }],
    });
    expect(job.assetIds).toHaveLength(1);
    expect(JSON.stringify(job)).not.toMatch(/mio\/raw|segment_progress|fixture-upstream/);
    const other = await login.register();
    expect((await f.call(jobsPath + '/' + id, undefined, 'GET', other.cookie)).status).toBe(404);
    expect((await f.call(jobsPath + '/' + id + '/cancel', {}, 'POST', other.cookie)).status).toBe(
      404,
    );
    expect(gateway.mock.calls.map(([, req]) => JSON.parse(String(req?.body)))).toEqual(
      pair.map((part) =>
        expect.objectContaining({
          text: part.text,
          model: 'speech-2.8-turbo',
          voice_setting: {
            voice_id: 'fixture-upstream',
            emotion: part.emotion,
            speed: 1,
            pitch: 0,
            vol: 1,
          },
          audio_setting: expect.objectContaining({ format: 'mp3' }),
        }),
      ),
    );
    expect((await f.pool.query('SELECT * FROM mio_asset_history')).rows).toHaveLength(0);
    await f.deliver();
    await f.deliver();
    const history = (
      await f.pool.query(
        'SELECT display_prompt,transcript,output_index,source_snapshot FROM mio_asset_history',
      )
    ).rows;
    expect(history).toEqual([
      {
        display_prompt: '你好再见',
        transcript: '你好再见',
        output_index: 0,
        source_snapshot: {
          ...input,
          text: '你好再见',
          voiceSnapshot: { name: '测试音色', source: 'system' },
        },
      },
    ]);
    expect((await f.providerPool.query('SELECT asset_id FROM mio_audio_records')).rows).toEqual([
      { asset_id: job.assetIds[0] },
    ]);
    expect((await f.pool.query('SELECT id FROM mio_assets')).rows).toEqual([
      { id: job.assetIds[0] },
    ]);
    expect(
      (
        await f.providerPool.query(
          'SELECT id,lease_id,output_bytes,output_url,segment_progress FROM mio_audio_jobs',
        )
      ).rows,
    ).toMatchObject([
      {
        id,
        lease_id: null,
        output_bytes: null,
        output_url: null,
        segment_progress: { confirmed: 2, intent: null },
      },
    ]);
    expect((await f.pool.query('SELECT task_id FROM mio_creation_turns')).rows).toEqual([
      { task_id: id },
    ]);
    const record = await (await f.call('/api/v1/audio/records/' + job.recordId)).json();
    expect(record).toMatchObject({
      format: 'mp3',
      text: '你好再见',
      assetId: job.assetIds[0],
      jobId: id,
    });
    const published = await collectScratch(f, id, 4);
    const mp3 = f.content.get(published)!;
    const decoded = execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'mp3',
        '-i',
        'pipe:0',
        '-ac',
        '1',
        '-ar',
        '8000',
        '-f',
        's16le',
        'pipe:1',
      ],
      { input: mp3 },
    );
    expect(decoded.length / 16000).toBeCloseTo(2, 0);
    for (const [start, hz] of [
      [0.2, 440],
      [1.3, 880],
    ] as const) {
      let up = 0;
      for (let pos = start * 16000; pos < (start + 0.5) * 16000; pos += 2)
        if (decoded.readInt16LE(pos) <= 0 && decoded.readInt16LE(pos + 2) > 0) up++;
      expect(Math.abs(2 * up - hz)).toBeLessThan(8);
    }
    expect((await (await f.call('/turns/by-request/' + body.requestId)).json()).turn.input).toEqual(
      { ...input, text: '你好再见' },
    );
  });
}, 90_000);

it('soft-deletes a segmented turn only after delivery and keeps the audio and request identity', async () => {
  await withAudioWorkbench(async (f, gateway) => {
    const body = { requestId: randomUUID(), kind: 'audio.generate', input: segmented(f) };
    const created = await f.call('/turns', body);
    expect(created.status).toBe(202);
    const { session, turn } = await created.json();
    expect(session).toMatchObject({
      title: '你好再见',
      titleCustomized: false,
      lastAcceptedAt: expect.any(String),
    });
    expect(turn.input).toEqual({ ...body.input, text: session.title });
    const path = '/turns/' + turn.id;
    const job = await waitAudio(f, turn.taskId, 'ready');
    expect(gateway).toHaveBeenCalledTimes(2);
    const delivery = () =>
      f.providerPool.query(
        'SELECT delivered_at FROM mio_audio_asset_outbox WHERE owner_id=$1 AND event_id=$2',
        [f.ownerId, turn.taskId],
      );
    expect((await delivery()).rows).toEqual([{ delivered_at: null }]);
    const blocked = await f.call(path, {}, 'DELETE');
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: 'TURN_ACTIVE' } });

    await f.deliver();
    expect((await delivery()).rows).toEqual([{ delivered_at: expect.any(Date) }]);
    const watch = '/turns/active?watchTurnIds=' + turn.id;
    const visible = await f.call(watch);
    expect(visible.status).toBe(200);
    const { items } = await visible.json();
    expect(items).toMatchObject([
      {
        id: turn.id,
        state: 'ready',
        input: { segments: pair },
        cards: [{ assetId: job.assetIds[0], historyId: expect.any(String) }],
      },
    ]);

    const removed = await f.call(path, {}, 'DELETE');
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ deleted: true, turnId: turn.id, session });
    for (const url of ['/sessions/' + session.id + '/turns?limit=1', '/turns/active', watch]) {
      const page = await f.call(url);
      expect(page.status).toBe(200);
      expect(await page.json()).toEqual({ items: [], nextCursor: null });
    }
    for (const url of [path, '/turns/by-request/' + body.requestId]) {
      const missing = await f.call(url);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ error: { code: 'TURN_NOT_FOUND' } });
    }

    const history = await f.libraryCall('/api/v1/asset-history?source=workbench');
    expect(history.status).toBe(200);
    expect((await history.json()).items).toMatchObject([
      {
        historyId: items[0].cards[0].historyId,
        assetId: job.assetIds[0],
        sourceSnapshot: turn.input,
      },
    ]);
    const record = await f.call('/api/v1/audio/records/' + job.recordId);
    expect(record.status).toBe(200);
    expect(await record.json()).toMatchObject({
      jobId: turn.taskId,
      assetId: job.assetIds[0],
      format: 'mp3',
      text: '你好再见',
    });
    const replay = await f.call('/turns', body);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(gateway).toHaveBeenCalledTimes(2);
  });
}, 90_000);

it('T06 T07 T08 keeps segment identity for concurrent direct jobs, merges only adjacent equal runs and preserves punctuation', async () => {
  await withAudioWorkbench(async (f, gateway) => {
    const input = segmented(f),
      requestId = randomUUID();
    const body = { requestId, ...input };
    const responses = await Promise.all([f.call(jobsPath, body), f.call(jobsPath, body)]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 202]);
    const [a, b] = await Promise.all(responses.map((r) => r.json()));
    expect(a.jobId).toEqual(b.jobId);
    await waitAudio(f, a.jobId, 'ready');
    const requests = () => gateway.mock.calls.map(([, r]) => JSON.parse(String(r?.body)));
    expect(
      requests().map((r) => [r.text, r.voice_setting.emotion, r.voice_setting.voice_id]),
    ).toEqual([
      ['你好', 'happy', 'fixture-upstream'],
      ['再见', 'sad', 'fixture-upstream'],
    ]);
    const { segments, ...ordinary } = body;
    for (const change of [
      { ...ordinary, text: '你好再见' },
      { ...body, segments: segments.toReversed() },
      {
        ...body,
        segments: [{ text: '你', emotion: 'happy' }, { text: '好', emotion: 'happy' }, pair[1]],
      },
      { ...body, segments: [{ text: '你好', emotion: 'sad' }, pair[1]] },
      { ...body, parameters: { ...body.parameters, pitch: 1 } },
    ]) {
      const resp = await f.call(jobsPath, change);
      expect(resp.status).toBe(409);
      expect(await resp.json()).toMatchObject({ error: { code: 'REQUEST_CONFLICT' } });
    }
    expect(gateway).toHaveBeenCalledTimes(2);
    const mixed = [
      { text: '甲<#0.25#>乙(laughs)  ', emotion: 'happy' },
      { text: '甲\n', emotion: 'happy' },
      { text: '甲\n' },
      { text: '😺 再见', emotion: 'sad' },
      { text: '明天见', emotion: 'happy' },
    ];
    const res = await f.call(jobsPath, { requestId: randomUUID(), ...segmented(f, mixed) });
    expect(res.status).toBe(202);
    const mixedJob = await waitAudio(f, (await res.json()).jobId, 'ready');
    expect(mixedJob.segments).toEqual(mixed);
    expect(mixedJob.text).toBe(mixed.map((p) => p.text).join(''));
    expect(
      requests()
        .slice(2)
        .map((r) => r.text),
    ).toEqual(['甲<#0.25#>乙(laughs)  甲\n', '甲\n', '😺 再见', '明天见']);
    expect(requests()[3].voice_setting).not.toHaveProperty('emotion');
    const one = await f.call(jobsPath, {
      requestId: randomUUID(),
      ...segmented(f, [
        { text: '你好', emotion: 'happy' },
        { text: '你好', emotion: 'happy' },
      ]),
    });
    const oneId = (await one.json()).jobId;
    await waitAudio(f, oneId, 'ready');
    await collectScratch(f, oneId, 1);
    expect(gateway).toHaveBeenCalledTimes(7);
    expect(requests()[6]).toMatchObject({ text: '你好你好', voice_setting: { emotion: 'happy' } });
  });
}, 90_000);

it('T08 T12 reconciles a lost cross-pool link and recovers a complete checkpoint without another paid request', async () => {
  await withAudioWorkbench(async (f, gateway) => {
    const input = segmented(f),
      body = { kind: 'audio.generate', input, requestId: randomUUID() };
    await f.pool.query(`CREATE FUNCTION cut_link() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'link unavailable'; END $$;
       CREATE TRIGGER cut_link BEFORE UPDATE OF task_id ON mio_creation_turns FOR EACH ROW
       WHEN (OLD.task_id IS NULL) EXECUTE FUNCTION cut_link();`);
    const put = f.objects.putAudio!;
    f.objects.putAudio = async (...args) => {
      const { rows } = await f.providerPool.query(
        'SELECT id FROM mio_audio_jobs WHERE output_key=$1',
        [args[0]],
      );
      if (rows.length) throw new Error('final COS PUT unavailable');
      return put(...args);
    };
    expect((await f.call('/turns', body)).status).toBeGreaterThanOrEqual(500);
    const {
      rows: [{ id }],
    } = await f.providerPool.query('SELECT id FROM mio_audio_jobs WHERE request_id=$1', [
      body.requestId,
    ]);
    expect(
      (await f.pool.query('SELECT task_id,input_snapshot FROM mio_creation_turns')).rows,
    ).toEqual([{ task_id: null, input_snapshot: { ...input, text: '你好再见' } }]);
    await f.pool.query('DROP TRIGGER cut_link ON mio_creation_turns');
    await expect
      .poll(async () => (await f.call(jobsPath + '/' + id)).json(), { timeout: 12000 })
      .toMatchObject({ status: 'materializing', recoverable: true });
    expect(
      (
        await f.providerPool.query(
          'SELECT output_bytes IS NOT NULL AS saved FROM mio_audio_jobs WHERE id=$1',
          [id],
        )
      ).rows,
    ).toEqual([{ saved: true }]);
    expect((await f.call('/turns/by-request/' + body.requestId)).status).toBe(200);
    const replay = await f.call('/turns', body);
    expect((await replay.json()).turn).toMatchObject({
      taskId: id,
      input: { ...input, text: '你好再见' },
    });
    for (const segments of [
      [{ text: '你', emotion: 'happy' }, { text: '好', emotion: 'happy' }, pair[1]],
      pair.toReversed(),
      [{ text: '你好', emotion: 'sad' }, pair[1]],
    ]) {
      const conflict = await f.call('/turns', { ...body, input: { ...input, segments } });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
    }
    f.objects.putAudio = put;
    await collectScratch(f, id, 4);
    expect((await f.call(jobsPath + '/' + id + '/recover', {})).status).toBe(200);
    await waitAudio(f, id, 'ready');
    await f.deliver();
    await f.deliver();
    expect((await f.pool.query('SELECT task_id FROM mio_creation_turns')).rows).toEqual([
      { task_id: id },
    ]);
    expect((await f.pool.query('SELECT asset_id FROM mio_asset_history')).rows).toHaveLength(1);
    expect(gateway).toHaveBeenCalledTimes(2);
  });
}, 90_000);

it('keeps 34 ordered segments readable past the original GC deadline and renews once before composition', async () => {
  await withAudioWorkbench(async (f, gateway) => {
    const segments = Array.from({ length: 34 }, (_, i) => ({
      text: '句' + i,
      emotion: i % 2 ? 'sad' : 'happy',
    }));
    const gc = createMediaAssetGc(new AccountDomainStore(f.pool), f.objects, [], true);
    const renew = vi.spyOn(AssetStore.prototype, 'extendTemporaryObjects');
    const send = gateway.getMockImplementation()!;
    // A fractional origin exposes rounding across the second 15-minute boundary.
    const start = 1_000.2;
    const clock = vi.spyOn(performance, 'now').mockReturnValue(start);
    let elapsed = 0;
    gateway.mockImplementation(async (...args) => {
      const n = gateway.mock.calls.length;
      if (n > 1) {
        // 15 min at #11, 30 at #21, 44 at #33 and 45.5 at #34.
        const step = n <= 21 || n === 34 ? 90_000 : 70_000;
        elapsed += step;
        clock.mockReturnValue(start + elapsed);
        await f.pool.query(
          "UPDATE mio_asset_gc_objects SET next_attempt_at=next_attempt_at-$2::int*interval '1 millisecond' WHERE owner_id=$1 AND state='pending'",
          [f.ownerId, step],
        );
        await f.providerPool.query(
          "UPDATE mio_audio_jobs SET lease_until=lease_until-$2::int*interval '1 millisecond' WHERE owner_id=$1 AND status='submitted'",
          [f.ownerId, step],
        );
        if (n === 34) await gc.collect(f.ownerId, AbortSignal.timeout(5000));
      }
      return send(...args);
    });
    try {
      const body = {
        requestId: randomUUID(),
        kind: 'audio.generate',
        input: segmented(f, segments),
      };
      const response = await f.call('/turns', body);
      expect(response.status).toBe(202);
      const { turn } = await response.json();
      const job = await waitAudio(f, turn.taskId, 'ready');
      expect(job.segments).toEqual(segments);
      expect(job.outputs).toHaveLength(1);
      expect(
        gateway.mock.calls.map(([, request]) => JSON.parse(String(request?.body)).text),
      ).toEqual(segments.map((segment) => segment.text));
      expect(renew.mock.calls.map(([owner, keys, ms]) => [owner, keys.length, ms])).toEqual([
        [f.ownerId, 11, AUDIO_LEASE_MS],
        [f.ownerId, 21, AUDIO_LEASE_MS],
        [f.ownerId, 34, AUDIO_LEASE_MS],
      ]);
      expect(
        (await (await f.call('/turns/by-request/' + body.requestId)).json()).turn.input.segments,
      ).toEqual(segments);
      await collectScratch(f, turn.taskId, 36);
    } finally {
      clock.mockRestore();
      renew.mockRestore();
    }
  });
}, 90_000);

it.each(['deleting', 'pending after lost HEAD'])(
  'stops before the next paid intent after GC claims a source (%s)',
  async (state) => {
    await withAudioWorkbench(async (f, gateway) => {
      const gc = createMediaAssetGc(new AccountDomainStore(f.pool), f.objects, [], true);
      // At this origin the floating-point difference would be just over 900000.
      const start = 1_000.1;
      const clock = vi.spyOn(performance, 'now').mockReturnValue(start);
      const put = f.objects.putAudio!;
      const remove = f.objects.delete;
      const deleting = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let collecting: ReturnType<typeof gc.collect> | undefined;
      if (state === 'deleting') {
        f.objects.delete = async (...args) => {
          deleting.resolve();
          await resume.promise;
          return remove(...args);
        };
      } else {
        vi.spyOn(f.objects, 'head').mockRejectedValueOnce(new Error('lost HEAD after delete'));
      }
      vi.spyOn(f.objects, 'putAudio').mockImplementationOnce(async (...args) => {
        const receipt = await put(...args);
        await f.pool.query(
          'UPDATE mio_asset_gc_objects SET next_attempt_at=now() WHERE object_key=$1',
          [receipt.key],
        );
        const collection = gc.collect(f.ownerId, AbortSignal.timeout(15_000));
        if (state === 'deleting') {
          collecting = collection;
          await Promise.race([deleting.promise, collecting]);
        } else {
          await expect(collection).rejects.toThrow('lost HEAD after delete');
        }
        clock.mockReturnValue(start + AUDIO_LEASE_MS / 2);
        return receipt;
      });
      try {
        const response = await f.call(jobsPath, { requestId: randomUUID(), ...segmented(f) });
        expect(response.status).toBe(202);
        const { jobId } = await response.json();
        const failed = await waitAudio(f, jobId, 'failed');
        expect(failed).toMatchObject({ recoverable: false, assetIds: [], recordId: null });
        expect(gateway).toHaveBeenCalledOnce();
        expect(
          (
            await f.providerPool.query('SELECT segment_progress FROM mio_audio_jobs WHERE id=$1', [
              jobId,
            ])
          ).rows[0].segment_progress,
        ).toMatchObject({ confirmed: 1, intent: null });
        expect(
          (
            await f.pool.query(
              'SELECT state,attempts FROM mio_asset_gc_objects WHERE owner_id=$1',
              [f.ownerId],
            )
          ).rows,
        ).toEqual([
          state === 'deleting'
            ? { state: 'deleting', attempts: 0 }
            : { state: 'pending', attempts: 1 },
        ]);
      } finally {
        clock.mockRestore();
        resume.resolve();
        await collecting;
      }
    });
  },
  90_000,
);

it('stops waiting for a stalled part or manifest at its private PUT deadline', async () => {
  await withAudioWorkbench(async (f, gateway) => {
    for (const method of ['putAudio', 'putAudioManifest'] as const) {
      const before = gateway.mock.calls.length;
      const late = Promise.withResolvers<void>();
      const deadline = new AbortController();
      const timeout = AbortSignal.timeout;
      const timers = vi
        .spyOn(AbortSignal, 'timeout')
        .mockImplementation((ms) => (ms === SEGMENT_PUT_MS ? deadline.signal : timeout(ms)));
      const write = vi.spyOn(f.objects, method).mockImplementationOnce(async () => {
        deadline.abort(new DOMException('deadline', 'TimeoutError'));
        await late.promise;
        throw new Error('late SDK failure');
      });
      try {
        const response = await f.call(jobsPath, { requestId: randomUUID(), ...segmented(f) });
        expect(response.status).toBe(202);
        const { jobId } = await response.json();
        const failed = await waitAudio(f, jobId, 'failed');
        expect(failed).toMatchObject({ recoverable: false, assetIds: [], recordId: null });
        expect(write).toHaveBeenCalledOnce();
        expect(gateway).toHaveBeenCalledTimes(before + (method === 'putAudio' ? 1 : 2));
      } finally {
        timers.mockRestore();
        write.mockRestore();
        late.resolve();
      }
    }
  });
}, 90_000);

it('starts the 30-minute materialization timeout only after synthesis, and stops on lease loss', async () => {
  await withAudioWorkbench(async (f, gateway) => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const leaseTimers = () => timeout.mock.calls.filter(([ms]) => ms === AUDIO_LEASE_MS).length;
    const put = f.objects.putAudio!;
    const timersAtPut: number[] = [];
    f.objects.putAudio = async (...args) => {
      timersAtPut.push(leaseTimers());
      return put(...args);
    };
    try {
      const ready = await f.call(jobsPath, { requestId: randomUUID(), ...segmented(f) });
      await waitAudio(f, (await ready.json()).jobId, 'ready');
      // Two sources and the worker output precede publication of the final asset.
      expect(timersAtPut).toEqual([0, 0, 0, 1]);
    } finally {
      timeout.mockRestore();
    }
    f.objects.putAudio = async (...args) => {
      const receipt = await put(...args);
      await f.providerPool.query(
        "UPDATE mio_audio_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE owner_id=$1 AND status='submitted'",
        [f.ownerId],
      );
      return receipt;
    };
    const lost = await f.call(jobsPath, { requestId: randomUUID(), ...segmented(f) });
    const jobId = (await lost.json()).jobId;
    const failed = await waitAudio(f, jobId, 'failed');
    expect(failed).toMatchObject({ recoverable: false, assetIds: [], recordId: null });
    expect(gateway).toHaveBeenCalledTimes(3);
    await collectScratch(f, jobId, 1);
  });
}, 90_000);

it('T09 T10 T13 cancels between writes, distinguishes lost replies from local failures and keeps the paid boundary', async () => {
  await withAudioWorkbench(async (f, gateway) => {
    const respond = gateway.getMockImplementation()!,
      put = f.objects.putAudio!;
    const create = async () => {
      const response = await f.call(jobsPath, { requestId: randomUUID(), ...segmented(f) });
      expect(response.status).toBe(202);
      return (await response.json()).jobId as string;
    };
    // The first part is confirmed but the exact-key PUT has not yet returned.
    const written = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>();
    f.objects.putAudio = async (...args) => {
      const result = await put(...args);
      written.resolve();
      await resume.promise;
      return result;
    };
    const cancelled = await create();
    try {
      await written.promise;
      expect((await f.call(jobsPath + '/' + cancelled + '/cancel', {})).status).toBe(200);
    } finally {
      resume.resolve();
    }
    await waitAudio(f, cancelled, 'cancelled');
    expect(gateway).toHaveBeenCalledTimes(1);
    await collectScratch(f, cancelled, 1);
    f.objects.putAudio = put;

    for (const fault of ['rejected', 'timeout', 'lost', 'invalid part'] as const) {
      const before = gateway.mock.calls.length;
      gateway.mockImplementationOnce(respond).mockImplementationOnce(async () => {
        if (fault === 'rejected')
          return Response.json(
            { base_resp: { status_code: 1001, status_msg: 'invalid speech' } },
            { status: 400 },
          );
        if (fault === 'timeout') throw new DOMException('request timeout', 'TimeoutError');
        if (fault === 'lost')
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error('response connection lost'));
              },
            }),
          );
        return Response.json({
          base_resp: { status_code: 0 },
          data: { audio: Buffer.from('not MP3').toString('hex') },
        });
      });
      const id = await create();
      const uncertain = fault === 'timeout' || fault === 'lost';
      const result = await waitAudio(f, id, uncertain ? 'unknown' : 'failed');
      expect(result).toMatchObject({ assetIds: [], recordId: null, recoverable: false });
      if (uncertain) {
        expect(result.errorCode).toBe('AUDIO_SUBMIT_UNKNOWN');
        expect((await f.call(jobsPath + '/' + id + '/recover', {})).status).toBe(409);
      } else {
        expect(result.errorCode).toBe(
          fault === 'rejected' ? 'AUDIO_UPSTREAM_REJECTED' : 'AUDIO_INPUT_INVALID',
        );
        expect((await (await f.call(jobsPath + '/' + id + '/recover', {})).json()).status).toBe(
          'failed',
        );
      }
      expect(gateway.mock.calls).toHaveLength(before + 2);
      await collectScratch(f, id, fault === 'invalid part' ? 4 : 1);
    }
    expect(gateway).toHaveBeenCalledTimes(9);
    const mp2 = execFileSync(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=32000',
        '-t',
        '3',
        '-c:a',
        'mp2',
        '-f',
        'mp2',
        'pipe:1',
      ],
      { timeout: 10_000 },
    );
    for (const [segments, audio, errorCode] of [
      [[{ text: '你好' }], mp2.toString('hex'), 'AUDIO_OUTPUT_INVALID'],
      [
        [
          { text: '你好', emotion: 'happy' },
          { text: '再见', emotion: 'happy' },
        ],
        '616263',
        'AUDIO_INPUT_INVALID',
      ],
    ] satisfies [{ text: string; emotion?: string }[], string, string][]) {
      gateway.mockImplementationOnce(async () =>
        Response.json({ base_resp: { status_code: 0 }, data: { audio } }),
      );
      const response = await f.call(jobsPath, {
        requestId: randomUUID(),
        ...segmented(f, segments),
      });
      expect(response.status).toBe(202);
      const { jobId } = await response.json();
      expect(await waitAudio(f, jobId, 'failed')).toMatchObject({
        errorCode,
        recoverable: false,
        assetIds: [],
        recordId: null,
      });
      await collectScratch(f, jobId, 1);
    }
    await f.deliver();
    expect((await f.pool.query('SELECT asset_id FROM mio_asset_history')).rows).toEqual([]);
    expect((await f.pool.query('SELECT id FROM mio_assets')).rows).toEqual([]);
    expect((await f.providerPool.query('SELECT id FROM mio_audio_records')).rows).toEqual([]);
    expect(
      (
        await f.providerPool.query(
          'SELECT id FROM mio_audio_jobs WHERE output_bytes IS NOT NULL OR output_url IS NOT NULL OR lease_id IS NOT NULL',
        )
      ).rows,
    ).toEqual([]);
    expect(gateway).toHaveBeenCalledTimes(11);

    // Shutdown interrupts a private write after confirmation, with no second intent.
    const storing = Promise.withResolvers<void>();
    f.objects.putAudio = async (...args) => {
      const signal = args[4];
      storing.resolve();
      signal.throwIfAborted();
      return new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    };
    const interrupted = await create();
    await storing.promise;
    await f.audio.close();
    const { rows } = await f.providerPool.query(
      'SELECT status,error_code,lease_id,segment_progress FROM mio_audio_jobs WHERE id=$1',
      [interrupted],
    );
    expect(rows).toMatchObject([
      {
        status: 'failed',
        error_code: 'AUDIO_PROCESSING_UNAVAILABLE',
        lease_id: null,
        segment_progress: { confirmed: 1, intent: null },
      },
    ]);
    expect(gateway).toHaveBeenCalledTimes(12);
    await collectScratch(f, interrupted, 1);
  });
}, 90_000);
