import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { decodeAudioCreate } from '../../src/audio/jobs/service.ts';
import { creationFixture } from './fixture.ts';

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
