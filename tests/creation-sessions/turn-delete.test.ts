import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { creationFixture } from './fixture.ts';

async function result(request: Promise<Response>, status = 200, code?: string) {
  const response = await request;
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(status);
  if (code) expect(body).toMatchObject({ error: { code } });
  return body;
}

it('deletes batch 6 of 10 without losing cursors, the derived batch, shared input or independent assets', async () => {
  const f = await creationFixture();
  const shared = await f.reference();
  const image = (sequence: number, sessionId?: string) => ({
    kind: 'image.generate',
    requestId: randomUUID(),
    sessionId,
    input: {
      ...f.imageInput,
      parameters: {
        prompt: '批次' + sequence,
        ...(sequence === 1 || sequence === 6 ? { imageAssetIds: [shared] } : {}),
      },
    },
  });
  const first = await result(f.call('/turns', image(1)), 202);
  const sessionId = first.session.id;
  const turns = [await f.settled(first.turn.id, 'completed')];
  const append = async (body: object) => {
    const { session, turn } = await result(f.call('/turns', body), 202);
    expect(turn.sequence).toBe(turns.length + 1);
    turns.push(await f.settled(turn.id, 'completed'));
    return session;
  };
  for (let sequence = 2; sequence <= 5; sequence++) await append(image(sequence, sessionId));
  const sixth = image(6, sessionId);
  await append(sixth);
  const target = turns[5];
  const card = target.cards[0];
  const flip = async () => ({
    kind: 'media.edit',
    requestId: randomUUID(),
    sessionId,
    input: {
      operation: 'image.flip',
      source: { type: 'creation_turn', turnId: target.id, cardIndex: 0, assetId: card.assetId },
      parameters: { resultAssetId: await f.uploadResult() },
    },
  });
  const seventh = await flip();
  await append(seventh);
  const derived = turns[6];
  for (const sequence of [8, 9]) await append(image(sequence, sessionId));
  const session = await append(image(10, sessionId));
  expect(session).toMatchObject({ title: '批次10', titleCustomized: false });
  expect(derived).toMatchObject({
    taskKind: 'local',
    input: { references: [{ assetId: card.assetId }] },
    cards: [{ status: 'ready' }],
  });
  const path = '/sessions/' + sessionId + '/turns';
  const page = (query = '') => result(f.call(path + query));
  const before = await page('?limit=4');
  const atTarget = await page('?limit=5');
  expect(atTarget.items[4]).toEqual(target);
  const resolve = (turnId: string, assetId: string) =>
    result(f.libraryCall('/api/v1/assets/resolve', { turnId, assetIds: [assetId] }));
  const saved = await result(
    f.call('/api/v1/personal-library/saves', {
      requestId: randomUUID(),
      sources: [{ kind: 'generation_history', historyId: card.historyId }],
    }),
  );
  await result(
    f.libraryCall('/api/v1/asset-history/deletions', {
      requestId: randomUUID(),
      historyIds: [turns[4].cards[0].historyId],
    }),
  );
  const independent = () =>
    Promise.all([
      result(f.libraryCall('/api/v1/asset-history?source=workbench')),
      result(f.call('/api/v1/personal-library/nodes')),
      result(f.libraryCall('/api/v1/recycle-bin')),
    ]);
  const snapshots = await independent();
  expect(snapshots[0].items).toContainEqual(
    expect.objectContaining({
      historyId: card.historyId,
      assetId: card.assetId,
    }),
  );
  expect(snapshots[1].items).toMatchObject(saved.items);
  expect(snapshots[2].items).toHaveLength(1);

  const remove = (id: string) => result(f.call('/turns/' + id, {}, 'DELETE'));
  expect(await remove(target.id)).toEqual({ deleted: true, turnId: target.id, session });
  expect(await independent()).toEqual(snapshots);
  expect(await resolve(target.id, shared)).toEqual({
    assets: [{ assetId: shared, available: false }],
    materials: [],
  });
  expect(await resolve(turns[0].id, shared)).toMatchObject({ assets: [{ available: true }] });
  expect(await resolve(derived.id, card.assetId)).toMatchObject({ assets: [{ available: true }] });
  expect(await result(f.call('/turns/' + derived.id))).toEqual(derived);
  expect((await result(f.call('/turns', seventh), 202)).turn).toEqual(derived);
  await result(f.call('/turns', await flip()), 404, 'ASSET_NOT_FOUND');
  await result(f.call('/turns/' + target.id), 404, 'TURN_NOT_FOUND');
  await result(f.call('/turns/by-request/' + sixth.requestId), 404, 'TURN_NOT_FOUND');
  await result(f.call('/turns', sixth), 409, 'IDEMPOTENCY_CONFLICT');
  expect(f.transport).toHaveBeenCalledTimes(9);
  expect(
    await result(f.call('/turns/active?watchTurnIds=' + target.id + ',' + derived.id)),
  ).toEqual({ items: [derived], nextCursor: null });
  const sequences = (p: { items: { sequence: number }[] }) => p.items.map((t) => t.sequence);
  expect(sequences(await page())).toEqual([10, 9, 8, 7, 5, 4, 3, 2, 1]);
  expect(sequences(await page('?limit=5'))).toEqual([10, 9, 8, 7, 5]);
  for (const { nextCursor } of [before, atTarget]) {
    const tail = await page('?cursor=' + nextCursor);
    expect(sequences(tail)).toEqual([5, 4, 3, 2, 1]);
    expect(tail.nextCursor).toBeNull();
  }

  // Deleting the latest prompt and then the last visible turn must keep the original summary.
  for (const turn of turns.toReversed()) {
    if (turn.id !== target.id)
      expect(await remove(turn.id)).toEqual({ deleted: true, turnId: turn.id, session });
  }
  expect(await page()).toEqual({ items: [], nextCursor: null });
  expect(await page('?cursor=' + before.nextCursor)).toEqual({ items: [], nextCursor: null });
  await result(
    f.call('/turns', {
      requestId: randomUUID(),
      kind: 'audio.generate',
      sessionId,
      input: { ...f.audioInput, voiceRef: randomUUID() },
    }),
    404,
    'VOICE_NOT_FOUND',
  );
  expect(await result(f.call('/sessions'))).toEqual({
    items: [session],
    total: 1,
    nextCursor: null,
  });
  const next = await result(f.call('/turns', image(11, sessionId)), 202);
  expect(next.turn).toMatchObject({ sessionId, sequence: 11 });
  await f.settled(next.turn.id, 'completed');
  expect(sequences(await page())).toEqual([11]);
  expect(
    (
      await f.pool.query(
        'SELECT sequence FROM mio_creation_turns WHERE deleted_at IS NOT NULL ORDER BY sequence',
      )
    ).rows,
  ).toEqual(turns.map(({ sequence }) => ({ sequence })));
}, 15000);

it('serializes a double delete, returns the current renamed summary on retry and gives session deletion priority', async () => {
  const f = await creationFixture();
  const body = { requestId: randomUUID(), kind: 'image.generate', input: f.imageInput };
  const { session, turn } = await result(f.call('/turns', body), 202);
  await f.settled(turn.id, 'completed');
  const reads = vi.spyOn(f.audio, 'workbenchJobs');
  const path = '/turns/' + turn.id;
  const remove = (cookie = 'owner') => f.call(path, {}, 'DELETE', cookie);
  await result(remove('other'), 404, 'TURN_NOT_FOUND');
  const receipt = { deleted: true, turnId: turn.id, session };
  const both = await Promise.all([result(remove()), result(remove())]);
  expect(both).toEqual([receipt, receipt]);
  await result(remove('other'), 404, 'TURN_NOT_FOUND');
  const parent = '/sessions/' + session.id;
  const renamed = await result(f.call(parent, { title: '保留的空会话' }, 'PATCH'));
  expect(renamed).toEqual({ ...session, title: '保留的空会话', titleCustomized: true });
  expect(await result(remove())).toEqual({ ...receipt, session: renamed });
  expect(reads).not.toHaveBeenCalled();
  await result(f.call(parent, {}, 'DELETE'));
  await result(remove(), 409, 'SESSION_DELETED');
  await result(remove('other'), 404, 'TURN_NOT_FOUND');
  await result(f.call(path), 404, 'TURN_NOT_FOUND');
  await result(f.call('/turns/by-request/' + body.requestId), 409, 'SESSION_DELETED');
  await result(f.call('/turns', body), 409, 'SESSION_DELETED');
  expect(f.transport).toHaveBeenCalledTimes(1);
});

it('does not resurrect a deleted video when the public recovery endpoint makes the job active again', async () => {
  const f = await creationFixture();
  const body = { kind: 'video.generate', requestId: randomUUID(), input: f.videoInput };
  const { turn, session } = await result(f.call('/turns', body), 202);
  const path = '/turns/' + turn.id;
  await result(f.call(path, {}, 'DELETE'), 409, 'TURN_ACTIVE');
  await f.pool.query(
    "UPDATE mio_video_jobs SET state='materialization_failed',error_code='VIDEO_STORAGE_UNAVAILABLE' WHERE id=$1",
    [turn.taskId],
  );
  await f.pool.query("UPDATE mio_video_executions SET phase='done',checkpoint=$2 WHERE job_id=$1", [
    turn.taskId,
    { videos: [{ url: 'https://private.invalid/recover' }] },
  ]);
  const receipt = await result(f.call(path, {}, 'DELETE'));
  expect(receipt).toEqual({ deleted: true, turnId: turn.id, session });
  const job = await result(f.call('/api/v1/compute/videos/' + turn.taskId + '/recover', {}), 202);
  expect(job.state).toBe('materializing');
  expect(await result(f.call(path, {}, 'DELETE'))).toEqual(receipt);
  for (const query of ['', '?watchTurnIds=' + turn.id])
    expect(await result(f.call('/turns/active' + query))).toEqual({ items: [], nextCursor: null });
  await result(f.call(path), 404, 'TURN_NOT_FOUND');
  await result(f.call('/turns', body), 409, 'IDEMPOTENCY_CONFLICT');
  expect(await result(f.call('/sessions/' + session.id, {}, 'DELETE'))).toEqual({ id: session.id });
});

it('serializes a deletion with an append and rename while a sibling job is active', async () => {
  const f = await creationFixture();
  const video = (sessionId?: string) =>
    result(
      f.call('/turns', {
        kind: 'video.generate',
        requestId: randomUUID(),
        sessionId,
        input: f.videoInput,
      }),
      202,
    );
  const { session, turn } = await video();
  await f.pool.query("UPDATE mio_video_jobs SET state='cancelled' WHERE id=$1", [turn.taskId]);
  const sibling = await video(session.id);
  const parent = '/sessions/' + session.id;
  const [deleted, append, rename] = await Promise.all([
    result(f.call('/turns/' + turn.id, {}, 'DELETE')),
    video(session.id),
    result(f.call(parent, { title: '手动标题' }, 'PATCH')),
  ]);
  expect(append.turn.sequence).toBe(3);
  const appended = { ...sibling.session, lastAcceptedAt: append.session.lastAcceptedAt };
  const manual = { ...sibling.session, title: '手动标题', titleCustomized: true };
  const final = { ...appended, title: '手动标题', titleCustomized: true };
  expect([manual, final]).toContainEqual(rename);
  expect(deleted).toMatchObject({ deleted: true, turnId: turn.id });
  expect([sibling.session, manual, appended, final]).toContainEqual(deleted.session);
  expect(await result(f.call('/sessions'))).toMatchObject({ items: [final] });
  expect(await result(f.call(parent + '/turns'))).toEqual({
    items: [append.turn, sibling.turn],
    nextCursor: null,
  });
  await result(f.call(parent, {}, 'DELETE'), 409, 'SESSION_HAS_ACTIVE_TASKS');
});

it('rechecks an authorized edit behind a delete holding the first place in the session lock queue', async () => {
  const f = await creationFixture();
  const { turn, session } = await result(
    f.call('/turns', {
      kind: 'image.generate',
      requestId: randomUUID(),
      input: f.imageInput,
    }),
    202,
  );
  const source = (await f.settled(turn.id, 'completed')).cards[0];
  const edit = {
    kind: 'media.edit',
    requestId: randomUUID(),
    sessionId: session.id,
    input: {
      operation: 'image.crop',
      source: { type: 'creation_turn', turnId: turn.id, cardIndex: 0, assetId: source.assetId },
      parameters: { resultAssetId: await f.uploadResult() },
    },
  };
  const [remove, crop] = await f.transaction(async (gate) => {
    const { rows } = await gate.query(
      'SELECT pg_backend_pid() AS pid FROM mio_creation_sessions WHERE id=$1 FOR UPDATE',
      [session.id],
    );
    const deletion = f.call('/turns/' + turn.id, {}, 'DELETE');
    const writer = await f.waitForBlocked(rows[0].pid);
    // While waiting for the parent, the deleter must not hold the turn lock.
    await gate.query('SELECT id FROM mio_creation_turns WHERE id=$1 FOR UPDATE NOWAIT', [turn.id]);
    const competing = f.call('/turns', edit);
    await f.waitForBlocked(writer);
    return [deletion, competing] as const;
  });
  expect(await result(remove)).toEqual({ deleted: true, turnId: turn.id, session });
  await result(crop, 404, 'ASSET_NOT_FOUND');
  await result(f.call('/turns/by-request/' + edit.requestId), 404, 'TURN_NOT_FOUND');
  await result(f.call('/sessions/' + session.id, {}, 'DELETE'));
  await result(f.call('/turns', edit), 409, 'SESSION_DELETED');
});

it.each(['turn', 'session'])(
  'serializes concurrent parent and child deletes with %s first',
  async (first) => {
    const f = await creationFixture();
    const { turn, session } = await result(
      f.call('/turns', {
        kind: 'image.generate',
        requestId: randomUUID(),
        input: f.imageInput,
      }),
      202,
    );
    await f.settled(turn.id, 'completed');
    const parent = '/sessions/' + session.id;
    const child = '/turns/' + turn.id;
    const [a, b] = await f.transaction(async (gate) => {
      const { rows } = await gate.query(
        'SELECT pg_backend_pid() AS pid FROM mio_creation_sessions WHERE id=$1 FOR UPDATE',
        [session.id],
      );
      const leading = f.call(first === 'turn' ? child : parent, {}, 'DELETE');
      const writer = await f.waitForBlocked(rows[0].pid);
      const trailing = f.call(first === 'turn' ? parent : child, {}, 'DELETE');
      await f.waitForBlocked(writer);
      return [leading, trailing] as const;
    });
    if (first === 'turn')
      expect(await result(a)).toEqual({ deleted: true, turnId: turn.id, session });
    else await result(b, 409, 'SESSION_DELETED');
    expect(await result(first === 'turn' ? b : a)).toEqual({ id: session.id });
    await result(f.call(child, {}, 'DELETE'), 409, 'SESSION_DELETED');
    await result(f.call(child), 404, 'TURN_NOT_FOUND');
  },
);

it.each(['before', 'after'])(
  'rejects a submit replay if the turn is deleted %s signing its media',
  async (timing) => {
    const f = await creationFixture();
    const body = { kind: 'image.generate', requestId: randomUUID(), input: f.imageInput };
    const { turn } = await result(f.call('/turns', body), 202);
    await f.settled(turn.id, 'completed');
    const resolve = f.service.resolve;
    const remove = () => result(f.call('/turns/' + turn.id, {}, 'DELETE'));
    vi.spyOn(f.service, 'resolve').mockImplementationOnce(async (...args) => {
      if (timing === 'before') await remove();
      const assets = await resolve(...args);
      if (timing === 'after') await remove();
      return assets;
    });
    await result(f.call('/turns', body), 409, 'IDEMPOTENCY_CONFLICT');
    await result(f.call('/turns/' + turn.id), 404, 'TURN_NOT_FOUND');
    expect(f.transport).toHaveBeenCalledTimes(1);
  },
);

it('reports a turn deleted during a detail read without masking an unrelated signing failure', async () => {
  const f = await creationFixture();
  const { turn } = await result(
    f.call('/turns', { kind: 'image.generate', requestId: randomUUID(), input: f.imageInput }),
    202,
  );
  await f.settled(turn.id, 'completed');
  const path = '/turns/' + turn.id;
  vi.spyOn(f.store, 'resolve').mockResolvedValueOnce([]);
  await result(f.call(path), 503, 'ASSET_UNAVAILABLE');
  const resolve = f.service.resolve;
  vi.spyOn(f.service, 'resolve').mockImplementationOnce(async (...args) => {
    await result(f.call(path, {}, 'DELETE'));
    return resolve(...args);
  });
  await result(f.call(path), 404, 'TURN_NOT_FOUND');
});

it.each([
  ['list', 'facts'],
  ['list', 'signing'],
  ['watch', 'facts'],
  ['watch', 'signing'],
])('keeps the remaining %s items when a turn is deleted before %s', async (view, timing) => {
  const f = await creationFixture();
  const append = async (sessionId?: string) => {
    const { turn } = await result(
      f.call('/turns', {
        kind: 'image.generate',
        requestId: randomUUID(),
        input: f.imageInput,
        sessionId,
      }),
      202,
    );
    return f.settled(turn.id, 'completed');
  };
  const oldest = await append();
  const victim = await append(oldest.sessionId);
  const latest = await append(oldest.sessionId);
  const page = '/sessions/' + oldest.sessionId + '/turns';
  const path =
    view === 'list'
      ? page + '?limit=2'
      : '/turns/active?watchTurnIds=' + victim.id + ',' + latest.id;
  const { nextCursor } = await result(f.call(path));
  const remove = () => result(f.call('/turns/' + victim.id, {}, 'DELETE'));
  const query = f.pool.query.bind(f.pool);
  const read = vi.spyOn(f.pool, 'query');
  try {
    if (timing === 'facts') {
      read.mockImplementation(async (sql, values) => {
        if (typeof sql === 'string' && sql.includes('t.id AS turn_id')) {
          read.mockRestore();
          await remove();
        }
        return query(sql, values);
      });
    } else {
      const resolve = f.service.resolve;
      vi.spyOn(f.service, 'resolve').mockImplementationOnce(async (...args) => {
        await remove();
        return resolve(...args);
      });
    }
    expect(await result(f.call(path))).toEqual({ items: [latest], nextCursor });
  } finally {
    read.mockRestore();
  }
  if (view === 'list')
    expect(await result(f.call(page + '?cursor=' + nextCursor))).toEqual({
      items: [oldest],
      nextCursor: null,
    });
  vi.spyOn(f.store, 'resolve').mockResolvedValueOnce([]);
  await result(f.call(path), 503, 'ASSET_UNAVAILABLE');
});
