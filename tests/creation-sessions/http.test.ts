import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { parseSubmission } from '../../src/creation-sessions/input.ts';
import {
  checkCreationSessionSchema,
  creationSessionSchemaSQL,
} from '../../src/creation-sessions/schema.ts';
import { creationFixture } from './fixture.ts';

async function rejected(response: Response, status: number, code?: string, message = code) {
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(payload).toEqual({
    error: {
      code: code === undefined ? expect.any(String) : code,
      message: message ?? expect.any(String),
      requestId: response.headers.get('x-request-id'),
    },
  });
}

it('preserves pre-migration titles and keeps new sessions automatic across repeated migrations', async () => {
  const f = await creationFixture();
  const id = randomUUID();
  await f.pool.query('ALTER TABLE mio_creation_sessions DROP COLUMN title_customized');
  await f.pool.query(
    `INSERT INTO mio_creation_sessions(id,owner_id,title,last_accepted_at) VALUES($1,$2,'旧标题',now())`,
    [id, f.ownerId],
  );
  await f.pool.query(creationSessionSchemaSQL);
  const append = (sessionId?: string) =>
    f.call('/turns', {
      sessionId,
      requestId: randomUUID(),
      kind: 'video.generate',
      input: f.videoInput,
    });
  const existing = await append(id);
  expect(existing.status).toBe(202);
  expect(await existing.json()).toMatchObject({
    session: { id, title: '旧标题', titleCustomized: true },
  });
  const created = await append();
  expect(created.status).toBe(202);
  const { session } = await created.json();
  expect(session.titleCustomized).toBe(false);
  await f.pool.query(creationSessionSchemaSQL);
  await checkCreationSessionSchema(f.pool);
  expect(await (await f.call('/sessions')).json()).toMatchObject({
    items: [session, { id, title: '旧标题', titleCustomized: true }],
  });
  const alter = 'ALTER TABLE mio_creation_sessions ALTER COLUMN title_customized ';
  await f.pool.query(alter + 'SET DEFAULT true');
  await expect(checkCreationSessionSchema(f.pool)).rejects.toThrow('CREATION_SESSION_SCHEMA');
  await f.pool.query(alter + 'SET DEFAULT false');
  await f.pool.query(alter + 'DROP NOT NULL');
  await expect(checkCreationSessionSchema(f.pool)).rejects.toThrow('CREATION_SESSION_SCHEMA');
  await f.pool.query(alter + 'TYPE text USING title_customized::text');
  await expect(checkCreationSessionSchema(f.pool)).rejects.toThrow('incompatible columns');
});

it('authenticates the owner, requires JSON and exact Origin, and rejects unknown fields before admission', async () => {
  const f = await creationFixture();
  const body = { kind: 'image.generate', requestId: randomUUID(), input: f.imageInput };
  const post = (headers: Record<string, string>) =>
    fetch(f.base + '/turns', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { cookie: 'owner', ...headers },
    });
  await rejected(await f.call('/sessions', undefined, 'GET', 'missing'), 401, 'UNAUTHORIZED');
  await rejected(await post({ 'content-type': 'application/json' }), 403, 'ORIGIN_REQUIRED');
  await rejected(
    await post({ origin: 'https://workbench.invalid.test', 'content-type': 'application/json' }),
    403,
    'ORIGIN_DENIED',
  );
  await rejected(await post({ origin: 'https://workbench.invalid' }), 415, 'JSON_REQUIRED');
  for (const input of [
    { ...body, extra: true },
    { ...body, kind: 'image.inpaint' },
    { ...body, input: { ...body.input, parameters: { prompt: 'test', maskMode: 'erase' } } },
    { ...body, input: { ...body.input, requestId: randomUUID() } },
    { ...body, input: { ...body.input, parameters: { prompt: 'test', aspect_ratio: '1:1' } } },
    { ...body, input: { ...body.input, parameters: { prompt: 'test', n: 0 } } },
    { ...body, input: { sceneKey: 'image.inpaint', parameters: body.input.parameters } },
    {
      ...body,
      kind: 'video.generate',
      input: {
        ...f.videoInput,
        parameters: { ...f.videoInput.parameters, providerPrompt: 'private' },
      },
    },
    { ...body, kind: 'audio.generate', input: { ...f.audioInput, parameters: { unknown: 1 } } },
  ])
    await rejected(await f.call('/turns', input), 400);
  const source = { type: 'generation_history', historyId: randomUUID(), assetId: randomUUID() };
  const maskAssetId = randomUUID();
  for (const parameters of [
    {},
    { maskAssetId: 'bad' },
    { maskAssetId, maskMode: 'erase' },
    { maskAssetId, prompt: '' },
    { maskAssetId, modelRef: body.input.modelRef },
  ]) {
    await rejected(
      await f.call('/turns', {
        requestId: randomUUID(),
        kind: 'media.edit',
        input: { source, operation: 'image.erase', parameters },
      }),
      400,
      'BODY_INVALID',
    );
  }
  await rejected(
    await f.call('/turns', {
      ...body,
      kind: 'video.generate',
      input: { ...f.videoInput, parameters: { ...f.videoInput.parameters, prompt: '   ' } },
    }),
    400,
    'VIDEO_INPUT_INVALID',
    '请填写视频提示词或连接包含文本的上游节点',
  );
  await rejected(
    await f.call('/turns', {
      ...body,
      kind: 'audio.generate',
      input: { ...f.audioInput, text: '' },
    }),
    400,
    'AUDIO_TEXT_INVALID',
    '请输入配音文案',
  );
  await rejected(await f.call('/turns', { ...body, sessionId: 'no' }), 400, 'BODY_INVALID');
  const id = randomUUID();
  const path = '/sessions/' + id;
  await rejected(await f.call(path, { title: '' }, 'PATCH'), 400);
  await rejected(await f.call(path, { title: 'x', updatedBy: 'x' }, 'PATCH'), 400);
  await rejected(await f.call(path, { title: 'x' }, 'DELETE'), 400);
  await rejected(await f.call(path, { title: 'x' }, 'PATCH'), 404, 'SESSION_NOT_FOUND');
  await rejected(await f.call(path, {}, 'DELETE'), 404, 'SESSION_NOT_FOUND');
  await rejected(await f.call('/turns', { ...body, sessionId: id }), 409, 'SESSION_DELETED');
  await rejected(await f.call('/turns/by-request/' + body.requestId), 404, 'TURN_NOT_FOUND');
  expect((await f.pool.query('SELECT id FROM mio_creation_sessions')).rows).toEqual([]);
  expect((await f.pool.query('SELECT id FROM mio_creation_turns')).rows).toEqual([]);
  expect(f.transport).not.toHaveBeenCalled();
});

it('allows only authenticated, same-origin empty JSON deletes at a v4 turn URL without query keys', async () => {
  const f = await creationFixture();
  const path = '/turns/' + randomUUID();
  const options = await f.call(path, undefined, 'OPTIONS');
  expect(options.headers.get('access-control-allow-methods')).toBe('GET, DELETE, OPTIONS');
  const disallowed = await f.call(path, {}, 'PATCH');
  expect(disallowed.headers.get('allow')).toBe('GET, DELETE, OPTIONS');
  await rejected(disallowed, 405, 'METHOD_NOT_ALLOWED');
  const remove = (headers: Record<string, string>) =>
    fetch(f.base + path, {
      method: 'DELETE',
      body: '{}',
      headers: { cookie: 'owner', ...headers },
    });
  await rejected(await remove({}), 403, 'ORIGIN_REQUIRED');
  await rejected(await remove({ origin: 'https://other.invalid' }), 403, 'ORIGIN_DENIED');
  await rejected(await remove({ origin: 'https://workbench.invalid' }), 415, 'JSON_REQUIRED');
  await rejected(await f.call(path, {}, 'DELETE', 'missing'), 401, 'UNAUTHORIZED');
  await rejected(
    await f.call('/turns/123e4567-e89b-12d3-a456-426614174000', {}, 'DELETE'),
    404,
    'NOT_FOUND',
  );
  await rejected(await f.call(path + '?force=true', {}, 'DELETE'), 400, 'QUERY_INVALID');
  for (const body of [undefined, [], { force: false }])
    await rejected(await f.call(path, body, 'DELETE'), 400, 'BODY_INVALID');
  await rejected(await f.call(path, {}, 'DELETE'), 404, 'TURN_NOT_FOUND');
});

it('serializes concurrent first turns at 100 sessions and preserves microsecond keyset order and total', async () => {
  const f = await creationFixture();
  await f.pool.query(
    `INSERT INTO mio_creation_sessions(id,owner_id,title,last_accepted_at)
     SELECT gen_random_uuid(),$1,'item '||n, TIMESTAMPTZ '2026-01-01' + (n/3)*interval '1 microsecond'
     FROM generate_series(1,99) AS n`,
    [f.ownerId],
  );
  const requests = [randomUUID(), randomUUID()].map((requestId) => ({
    kind: 'video.generate',
    requestId,
    input: f.videoInput,
  }));
  const results = await Promise.all(requests.map((body) => f.call('/turns', body)));
  expect(results.map((r) => r.status).sort()).toEqual([202, 409]);
  const success = results.findIndex((r) => r.status === 202);
  const { session, turn } = await results[success]!.json();
  await rejected(results[1 - success]!, 409, 'SESSION_LIMIT_REACHED');
  expect(await (await f.call('/turns', requests[success])).json()).toMatchObject({
    turn: { id: turn.id },
    session: { id: session.id },
  });
  expect((await f.pool.query('SELECT id FROM mio_video_jobs')).rows).toEqual([{ id: turn.taskId }]);
  const expected = (
    await f.pool.query<{ id: string }>(
      `SELECT id FROM mio_creation_sessions
    WHERE owner_id=$1 AND deleted_at IS NULL ORDER BY last_accepted_at DESC,id DESC`,
      [f.ownerId],
    )
  ).rows;
  expect(expected).toHaveLength(100);
  const first = await (await f.call('/sessions')).json();
  expect(first).toMatchObject({
    total: 100,
    items: expected.slice(0, 20),
    nextCursor: expect.any(String),
  });
  const second = await (await f.call('/sessions?cursor=' + first.nextCursor)).json();
  expect(second).toMatchObject({
    total: 100,
    items: expected.slice(20, 30),
    nextCursor: expect.any(String),
  });
  const last = await (await f.call('/sessions?limit=70&cursor=' + second.nextCursor)).json();
  expect(last).toMatchObject({ total: 100, items: expected.slice(30), nextCursor: null });
  for (const query of ['cursor=!', 'cursor=e30', 'limit=0', 'limit=1&limit=2', 'unused=true'])
    await rejected(await f.call('/sessions?' + query), 400, 'QUERY_INVALID');
  await rejected(
    await f.call('/sessions?cursor=' + first.nextCursor, undefined, 'GET', 'other'),
    400,
    'QUERY_INVALID',
  );
  expect(await (await f.call('/sessions', undefined, 'GET', 'other')).json()).toEqual({
    items: [],
    total: 0,
    nextCursor: null,
  });
});

it('paginates turns backwards, scopes lookups and watched turns, and renames without reordering', async () => {
  const f = await creationFixture();
  const body = { requestId: randomUUID(), kind: 'video.generate', input: f.videoInput };
  const post = await f.call('/turns', body);
  expect(post.status).toBe(202);
  expect(post.headers.get('cache-control')).toBe('no-store');
  const { session, turn } = await post.json();
  const path = '/sessions/' + session.id;
  expect(session).toMatchObject({
    title: f.videoInput.parameters.prompt,
    titleCustomized: false,
    createdAt: expect.any(String),
    lastAcceptedAt: expect.any(String),
  });
  expect(turn).toMatchObject({
    mediaType: 'video',
    sequence: 1,
    sessionId: session.id,
    requestId: body.requestId,
    state: 'accepted',
    expectedCount: 1,
    cards: [{ type: 'video', index: 0, status: 'accepted' }],
    input: { modelRef: f.videoInput.modelRef, parameters: f.videoInput.parameters },
  });
  await f.pool.query(
    `WITH jobs AS (
      INSERT INTO mio_video_jobs(id,owner_id,request_id,input_hash,command,state)
      SELECT gen_random_uuid(),owner_id,gen_random_uuid(),input_hash,command,'cancelled'
      FROM mio_video_jobs CROSS JOIN generate_series(1,11) WHERE id=$1
      RETURNING id,owner_id,request_id,input_hash),
     executions AS (
       INSERT INTO mio_video_executions(job_id,phase,snapshot) SELECT id,'done','{}' FROM jobs)
     INSERT INTO mio_creation_turns(id,session_id,owner_id,sequence,request_id,input_hash,
       media_type,task_kind,task_id,expected_count,input_snapshot)
      SELECT gen_random_uuid(),$2,j.owner_id,1+row_number() OVER (),j.request_id,j.input_hash,
       'video','video',j.id,1,t.input_snapshot FROM jobs j CROSS JOIN mio_creation_turns t WHERE t.id=$3`,
    [turn.taskId, session.id, turn.id],
  );
  const renamed = await f.call(path, { title: '已改名' }, 'PATCH');
  expect(renamed.status).toBe(200);
  expect(await renamed.json()).toEqual({ ...session, title: '已改名', titleCustomized: true });
  const first = await (await f.call(path + '/turns')).json();
  expect(first.items.map((t: { sequence: number }) => t.sequence)).toEqual([
    12, 11, 10, 9, 8, 7, 6, 5, 4, 3,
  ]);
  expect(first.items[0]).toMatchObject({ state: 'cancelled', cards: [{ status: 'cancelled' }] });
  const second = await (await f.call(path + '/turns?cursor=' + first.nextCursor)).json();
  expect(second).toMatchObject({ items: [{ sequence: 2 }, turn], nextCursor: null });
  await rejected(await f.call(path + '/turns?cursor=garbage'), 400, 'QUERY_INVALID');
  await rejected(
    await f.call('/turns/' + turn.id, undefined, 'GET', 'other'),
    404,
    'TURN_NOT_FOUND',
  );
  await rejected(
    await f.call('/turns/by-request/' + body.requestId, undefined, 'GET', 'other'),
    404,
    'TURN_NOT_FOUND',
  );
  await rejected(
    await f.call(path + '/turns', undefined, 'GET', 'other'),
    404,
    'SESSION_NOT_FOUND',
  );
  await rejected(
    await f.call(path, { title: 'wrong owner' }, 'PATCH', 'other'),
    404,
    'SESSION_NOT_FOUND',
  );
  await rejected(await f.call(path, {}, 'DELETE', 'other'), 404, 'SESSION_NOT_FOUND');
  const watched = '/turns/active?watchTurnIds=';
  for (const ids of [
    'bad',
    turn.id + ',',
    Array.from({ length: 51 }, () => randomUUID()).join(','),
  ])
    await rejected(await f.call(watched + ids), 400, 'QUERY_INVALID');
  expect(await (await f.call(watched + turn.id, undefined, 'GET', 'other')).json()).toEqual({
    items: [],
    nextCursor: null,
  });
  expect(await (await f.call(watched + turn.id)).json()).toMatchObject({
    items: [turn],
    nextCursor: null,
  });
  await rejected(await f.call(path, {}, 'DELETE'), 409, 'SESSION_HAS_ACTIVE_TASKS');
});

it('locks even a same-title rename and accepts another rename up to 80 Unicode code points', async () => {
  const f = await creationFixture();
  const image = await f.call('/turns', {
    kind: 'image.generate',
    requestId: randomUUID(),
    input: f.imageInput,
  });
  expect(image.status).toBe(202);
  const { session, turn } = await image.json();
  await f.settled(turn.id, 'completed');
  const patch = (title: string) => f.call('/sessions/' + session.id, { title }, 'PATCH');
  const renamed = await patch(session.title);
  expect(await renamed.json()).toEqual({ ...session, titleCustomized: true });
  const video = await f.call('/turns', {
    kind: 'video.generate',
    requestId: randomUUID(),
    sessionId: session.id,
    input: f.videoInput,
  });
  expect(video.status).toBe(202);
  const { session: appended } = await video.json();
  expect(appended).toMatchObject({ id: session.id, title: session.title, titleCustomized: true });
  const title = '🌊'.repeat(80);
  expect(await (await patch('  ' + title + ' ')).json()).toEqual({ ...appended, title });
  await rejected(await patch(' \t '), 400, 'BODY_INVALID');
  await rejected(await patch(title + '浪'), 400, 'BODY_INVALID');
  expect(await (await f.call('/sessions')).json()).toMatchObject({
    items: [{ ...appended, title }],
  });
});

it('serializes a competing append and deletion, leaving no active job in a deleted session', async () => {
  const f = await creationFixture();
  const first = await f.call('/turns', {
    kind: 'image.generate',
    requestId: randomUUID(),
    input: f.imageInput,
  });
  expect(first.status).toBe(202);
  const { session, turn } = await first.json();
  await f.settled(turn.id, 'completed');
  const body = {
    kind: 'video.generate',
    requestId: randomUUID(),
    input: f.videoInput,
    sessionId: session.id,
  };
  const path = '/sessions/' + session.id;
  const [append, remove] = await Promise.all([f.call('/turns', body), f.call(path, {}, 'DELETE')]);
  const jobs = await f.pool.query('SELECT id FROM mio_video_jobs');
  if (append.status === 202) {
    await rejected(remove, 409, 'SESSION_HAS_ACTIVE_TASKS');
    const appended = await append.json();
    expect(appended.turn).toMatchObject({
      sessionId: session.id,
      sequence: 2,
      taskId: jobs.rows[0].id,
    });
    expect(await (await f.call('/turns/active')).json()).toMatchObject({ items: [appended.turn] });
  } else {
    expect(remove.status).toBe(200);
    await rejected(append, 409, 'SESSION_DELETED');
    expect(jobs.rows).toEqual([]);
    await rejected(await f.call(path + '/turns'), 404, 'SESSION_NOT_FOUND');
  }
});

it.each(['image.generate', 'video.generate'] as const)(
  'rejects a direct %s winner both inside the admission transaction and on early replay',
  async (kind) => {
    const f = await creationFixture();
    const requestId = randomUUID();
    const body = {
      kind,
      requestId,
      input: kind === 'image.generate' ? f.imageInput : f.videoInput,
    };
    const direct = parseSubmission(body);
    // The first lookup has missed. Admit the direct request before the session takes its write lock.
    if (direct.kind === 'image.generate') {
      const snapshot = f.provider.snapshotImage;
      vi.spyOn(f.provider, 'snapshotImage').mockImplementationOnce(async (...args) => {
        await f.images.createImage(f.actor, requestId, direct.target, direct.input, 'workbench');
        return snapshot(...args);
      });
    } else if (direct.kind === 'video.generate') {
      const snapshot = f.provider.videoAdmission;
      vi.spyOn(f.provider, 'videoAdmission').mockImplementationOnce(async (...args) => {
        await f.videos.create(f.actor, direct.input, undefined, {
          source: 'workbench',
          certifiedSlots: direct.certifiedSlots,
        });
        return snapshot(...args);
      });
    }
    await rejected(await f.call('/turns', body), 409, 'IDEMPOTENCY_CONFLICT');
    await rejected(await f.call('/turns', body), 409, 'IDEMPOTENCY_CONFLICT');
    await rejected(await f.call('/turns/by-request/' + requestId), 404, 'TURN_NOT_FOUND');
    expect(
      (
        await f.pool.query(
          `SELECT request_id FROM mio_image_jobs UNION ALL SELECT request_id FROM mio_video_jobs`,
        )
      ).rows,
    ).toEqual([{ request_id: requestId }]);
    expect(
      (
        await f.pool.query(
          'SELECT id FROM mio_creation_sessions UNION ALL SELECT id FROM mio_creation_turns',
        )
      ).rows,
    ).toEqual([]);
  },
);

it('distinguishes deletion between commit and submit lookup from a missing or conflicting request', async () => {
  const f = await creationFixture();
  const body = { kind: 'image.generate', requestId: randomUUID(), input: f.imageInput };
  const create = f.images.createImage;
  vi.spyOn(f.images, 'createImage').mockImplementationOnce(async (...args) => {
    const job = await create(...args);
    const { rows } = await f.pool.query(
      'SELECT id,session_id FROM mio_creation_turns WHERE request_id=$1',
      [body.requestId],
    );
    await f.settled(rows[0].id, 'completed');
    const removed = await f.call('/sessions/' + rows[0].session_id, {}, 'DELETE');
    expect(removed.status).toBe(200);
    return job;
  });
  await rejected(await f.call('/turns', body), 409, 'SESSION_DELETED');
  await rejected(
    await f.call('/turns', {
      ...body,
      input: { ...f.imageInput, parameters: { prompt: '另一张图' } },
    }),
    409,
    'SESSION_DELETED',
  );
  await rejected(await f.call('/turns/by-request/' + body.requestId), 409, 'SESSION_DELETED');
  expect(f.transport).toHaveBeenCalledTimes(1);
});

it.each(['before', 'after'] as const)(
  'reports deletion %s asset resolution during a committed turn replay',
  async (timing) => {
    const f = await creationFixture();
    const body = { kind: 'image.generate', requestId: randomUUID(), input: f.imageInput };
    const { turn, session } = await (await f.call('/turns', body)).json();
    await f.settled(turn.id, 'completed');
    const remove = () => f.call('/sessions/' + session.id, {}, 'DELETE');
    const resolve = f.service.resolve;
    vi.spyOn(f.service, 'resolve').mockImplementationOnce(async (...args) => {
      if (timing === 'before') expect((await remove()).status).toBe(200);
      const assets = await resolve(...args);
      if (timing === 'after') expect((await remove()).status).toBe(200);
      return assets;
    });
    await rejected(await f.call('/turns', body), 409, 'SESSION_DELETED');
    await rejected(await f.call('/turns/' + turn.id), 404, 'TURN_NOT_FOUND');
    expect(f.transport).toHaveBeenCalledTimes(1);
  },
);

it('preserves a real asset failure on replay while the session is still visible', async () => {
  const f = await creationFixture();
  const body = { kind: 'image.generate', requestId: randomUUID(), input: f.imageInput };
  const { turn } = await (await f.call('/turns', body)).json();
  await f.settled(turn.id, 'completed');
  vi.spyOn(f.store, 'resolve').mockResolvedValueOnce([]);
  await rejected(await f.call('/turns', body), 503, 'ASSET_UNAVAILABLE');
  expect((await f.call('/turns', body)).status).toBe(202);
  expect(f.transport).toHaveBeenCalledTimes(1);
});

it('rolls back image or video admission if the turn write fails after inserting its job', async () => {
  const f = await creationFixture();
  const assetId = await f.reference();
  await f.pool.query(`CREATE FUNCTION reject_turn() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'turn insert interrupted'; END $$;
    CREATE TRIGGER reject_turn BEFORE INSERT ON mio_creation_turns FOR EACH ROW EXECUTE FUNCTION reject_turn();`);
  const inputs = [
    {
      kind: 'image.generate',
      input: { ...f.imageInput, parameters: { prompt: 'reference', imageAssetIds: [assetId] } },
    },
    { kind: 'video.generate', input: f.videoInput },
  ];
  for (const request of inputs) {
    const failed = await f.call('/turns', { ...request, requestId: randomUUID() });
    expect(failed.status).toBeGreaterThanOrEqual(500);
  }
  expect(
    (
      await f.pool.query(`SELECT id FROM mio_creation_sessions
    UNION ALL SELECT id FROM mio_creation_turns UNION ALL SELECT id FROM mio_image_jobs
    UNION ALL SELECT id FROM mio_video_jobs`)
    ).rows,
  ).toEqual([]);
  expect(
    (await f.pool.query('SELECT holder_type FROM mio_asset_holders WHERE asset_id=$1', [assetId]))
      .rows,
  ).toEqual([{ holder_type: 'asset' }]);
  expect(f.transport).not.toHaveBeenCalled();
});
