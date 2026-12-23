import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  bindImageSceneFixture,
  findFixtureRoute,
  makeKlingExpandRoute,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { creationFixture } from './fixture.ts';

const history = '/api/v1/asset-history';
const bin = '/api/v1/recycle-bin';

it('projects a confirmed image rejection on every failed card without resubmission', async () => {
  const f = await creationFixture();
  f.transport.mockResolvedValueOnce(
    Response.json({ error: { message: '请减少参考图数量' } }, { status: 400 }),
  );
  const body = { requestId: randomUUID(), kind: 'image.generate', input: f.imageInput };
  const { turn } = await (await f.call('/turns', body)).json();
  const failed = await f.settled(turn.id, 'failed');
  expect(failed.cards[0]).toMatchObject({
    status: 'failed',
    errorCode: 'IMAGE_REJECTED',
    errorMessage: '请减少参考图数量',
  });
  expect(await (await f.call('/turns', body)).json()).toMatchObject({ turn: failed });
  expect(f.transport).toHaveBeenCalledTimes(1);
});

it('reads the image state and sparse histories on the same side of completion', async () => {
  const f = await creationFixture();
  const release = Promise.withResolvers<void>();
  f.transport.mockImplementationOnce(async () => {
    await release.promise;
    return Response.json({ data: [f.result, {}, f.result] });
  });
  const query = f.pool.query.bind(f.pool);
  const read = vi.spyOn(f.pool, 'query');
  try {
    const response = await f.call('/turns', {
      requestId: randomUUID(),
      kind: 'image.generate',
      input: { ...f.imageInput, parameters: { prompt: '三个槽位', n: 3 } },
    });
    expect(response.status).toBe(202);
    const { turn } = await response.json();
    // Hold the job read until commit. An independent history read can still see the old snapshot.
    read.mockImplementation(async (sql, values) => {
      if (typeof sql === 'string' && sql.includes('mio_image_jobs')) {
        release.resolve();
        await vi.waitFor(
          async () =>
            expect(await f.images.getImage(f.actor, turn.taskId)).toMatchObject({
              status: 'partial',
            }),
          { timeout: 6000 },
        );
      }
      return query(sql, values);
    });
    const current = await f.call('/turns/' + turn.id);
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({
      state: 'partial',
      cards: [
        { index: 0, status: 'ready', historyId: expect.any(String) },
        { index: 1, status: 'failed' },
        { index: 2, status: 'ready', historyId: expect.any(String) },
      ],
    });
    expect(f.transport).toHaveBeenCalledTimes(1);
  } finally {
    release.resolve();
    read.mockRestore();
  }
});

it('replays concurrent requests once and projects partial output indices, watch, recycle, restore and purge from history', async () => {
  const f = await creationFixture();
  f.transport.mockResolvedValueOnce(Response.json({ data: [f.result, {}, f.result, f.result] }));
  const parameters = { prompt: '四个槽位', n: 4 };
  const requestId = randomUUID();
  const body = { requestId, kind: 'image.generate', input: { ...f.imageInput, parameters } };
  const [a, b] = await Promise.all([f.call('/turns', body), f.call('/turns', body)]);
  expect([a.status, b.status]).toEqual([202, 202]);
  const { session, turn } = await a.json();
  expect(await b.json()).toMatchObject({
    requestId,
    session,
    turn: { id: turn.id, taskId: turn.taskId },
  });
  const conflict = await f.call('/turns', { ...body, input: f.imageInput });
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
  for (const [kind, input] of [
    [
      'image.generate',
      {
        sceneKey: 'image.outpaint',
        parameters: {
          prompt: 'outpaint',
          imageAssetId: randomUUID(),
          geometry: { left: 1, top: 0, right: 0, bottom: 0, other: true },
        },
      },
    ],
    ['audio.generate', { ...f.audioInput, parameters: { voiceModify: { extra: 1 } } }],
  ])
    expect((await f.call('/turns', { requestId, kind, input })).status).toBe(400);
  const changedKind = await f.call('/turns', {
    requestId,
    kind: 'audio.generate',
    input: f.audioInput,
  });
  expect(changedKind.status).toBe(409);
  expect(await changedKind.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
  expect(f.submitAudio).not.toHaveBeenCalled();
  const partial = await f.settled(turn.id, 'partial');
  expect(partial).toMatchObject({
    state: 'partial',
    sequence: 1,
    mediaType: 'image',
    sessionId: session.id,
    requestId,
    expectedCount: 4,
    input: body.input,
    cards: [
      {
        index: 0,
        status: 'ready',
        type: 'image',
        historyId: expect.any(String),
        previewUrl: expect.any(String),
      },
      { index: 1, status: 'failed', recoverable: false },
      { index: 2, status: 'ready' },
      { index: 3, status: 'ready' },
    ],
  });
  expect(partial.cards[1]).not.toHaveProperty('assetId');
  expect(new Set(partial.cards.map((c: { id: string }) => c.id)).size).toBe(4);
  const byRequest = await f.call('/turns/by-request/' + requestId);
  expect(byRequest.status).toBe(200);
  expect(await byRequest.json()).toEqual({ requestId, session, turn: partial });
  expect(await (await f.call('/turns/active')).json()).toEqual({ items: [], nextCursor: null });
  const watch = '/turns/active?watchTurnIds=' + turn.id;
  expect(await (await f.call(watch)).json()).toEqual({ items: [partial], nextCursor: null });
  const { items } = await (await f.libraryCall(history + '?source=workbench')).json();
  expect(items).toHaveLength(3);
  for (const item of items) {
    expect(partial.cards[item.outputIndex]).toMatchObject({
      historyId: item.historyId,
      assetId: item.assetId,
    });
    expect(item.taskId).toBe(turn.taskId);
  }

  const victim = partial.cards[2];
  const remove = async () => {
    const deleted = await f.libraryCall(history + '/deletions', {
      requestId: randomUUID(),
      historyIds: [victim.historyId],
    });
    expect(deleted.status).toBe(200);
    return (await deleted.json()).items[0].recycleBatchId;
  };
  const tombstone = {
    ...partial,
    cards: [
      partial.cards[0],
      partial.cards[1],
      { id: victim.id, type: 'image', index: 2, status: 'deleted' },
      partial.cards[3],
    ],
  };
  const batchId = await remove();
  expect(await (await f.call('/turns/' + turn.id)).json()).toEqual(tombstone);
  expect(
    (await f.libraryCall(bin + '/restores', { requestId: randomUUID(), batchIds: [batchId] }))
      .status,
  ).toBe(200);
  expect(await (await f.call('/turns/' + turn.id)).json()).toEqual(partial);
  expect(
    (await f.libraryCall(bin + '/purges', { requestId: randomUUID(), batchIds: [await remove()] }))
      .status,
  ).toBe(200);
  expect(await (await f.call(watch)).json()).toEqual({ items: [tombstone], nextCursor: null });
  expect(f.transport).toHaveBeenCalledTimes(1);
});

it('follows accepted image, video and audio prompts while retaining ordered references on replay', async () => {
  const f = await creationFixture();
  const assetId = await f.reference();
  const prompt = '从正面移到左侧，保持主体和环境一致，视角平移到人物侧后方，远景。';
  const input = {
    ...f.imageInput,
    parameters: { prompt, imageAssetIds: [assetId], n: 1 },
  };
  const response = await f.call('/turns', {
    requestId: randomUUID(),
    kind: 'image.generate',
    input,
  });
  expect(response.status).toBe(202);
  const { session, turn } = await response.json();
  expect(session.title).toBe(Array.from(prompt).slice(0, 30).join(''));
  expect(session.titleCustomized).toBe(false);
  expect(turn.input).toMatchObject({ ...input, references: [{ assetId, mediaType: 'image' }] });
  await f.settled(turn.id, 'completed');
  const append = (kind: string, input: object) =>
    f.call('/turns', { requestId: randomUUID(), sessionId: session.id, kind, input });
  const video = await append('video.generate', f.videoInput);
  expect(video.status).toBe(202);
  const audio = await append('audio.generate', f.audioInput);
  expect(audio.status).toBe(202);
  const { turn: videoTurn, session: videoSession } = await video.json();
  const { turn: audioTurn, session: audioSession } = await audio.json();
  expect(videoSession).toMatchObject({
    title: f.videoInput.parameters.prompt,
    titleCustomized: false,
  });
  expect(audioSession).toMatchObject({ title: f.audioInput.text, titleCustomized: false });
  const replay = await f.call('/turns', {
    requestId: turn.requestId,
    kind: 'image.generate',
    input,
  });
  expect(replay.status).toBe(202);
  expect(await replay.json()).toMatchObject({ session: audioSession, turn: { id: turn.id } });
  const output = await f.asset(f.ownerId, 'video/mp4');
  await f.pool.query("UPDATE mio_video_jobs SET state='completed' WHERE id=$1", [videoTurn.taskId]);
  await f.history({
    businessTaskId: videoTurn.taskId,
    mediaType: 'video',
    producerKind: 'video',
    outputIndex: 0,
    assetId: output,
    context: { contextType: 'workbench' },
  });
  const page = await (await f.call('/sessions/' + session.id + '/turns')).json();
  expect(page.items).toMatchObject([
    { id: audioTurn.id, sequence: 3, mediaType: 'audio', input: f.audioInput },
    {
      id: videoTurn.id,
      sequence: 2,
      mediaType: 'video',
      cards: [{ assetId: output, status: 'ready', videoUrl: expect.any(String) }],
    },
    {
      id: turn.id,
      sequence: 1,
      mediaType: 'image',
      input: { references: [{ assetId, thumbnailUrl: expect.any(String) }] },
    },
  ]);
  expect(await (await f.call('/sessions')).json()).toMatchObject({
    total: 1,
    items: [audioSession],
  });
  const image = await append('image.generate', f.imageInput);
  expect(image.status).toBe(202);
  expect(await image.json()).toMatchObject({
    session: { id: session.id, title: f.imageInput.parameters.prompt, titleCustomized: false },
    turn: { sequence: 4 },
  });
  const saved = await f.pool.query(
    'SELECT input_snapshot FROM mio_creation_turns WHERE session_id=$1',
    [session.id],
  );
  expect(JSON.stringify(saved.rows)).not.toMatch(/providerPrompt|https?:|creationTurnId/);
});

it('follows explicit edit prompts, ignores generated instructions and leaves daily titles intact', async () => {
  const f = await creationFixture();
  const create = await f.call('/turns', {
    requestId: randomUUID(),
    kind: 'image.generate',
    input: f.imageInput,
  });
  expect(create.status).toBe(202);
  const { session, turn } = await create.json();
  const { assetId, historyId } = (await f.settled(turn.id, 'completed')).cards[0];
  await bindImageSceneFixture(f.providerPool, f.provider, 'image.outpaint', [
    { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId: 'image-outpaint-fixture' },
  ]);
  const source = { type: 'creation_turn', turnId: turn.id, cardIndex: 0, assetId };
  const geometry = { left: 1, right: 0, top: 0, bottom: 0 };
  const edit = async (prompt: string, daily = false) => {
    const response = await f.call('/turns', {
      requestId: randomUUID(),
      sessionId: daily ? undefined : session.id,
      kind: 'media.edit',
      input: {
        operation: 'image.outpaint',
        source: daily ? { type: 'generation_history', historyId, assetId } : source,
        parameters: { geometry, prompt },
      },
    });
    expect(response.status).toBe(202);
    const receipt = await response.json();
    await f.settled(receipt.turn.id, 'completed');
    return receipt.session;
  };
  const title = '海风 ' + '🌊'.repeat(27);
  expect(await edit('  海风 \t\n' + '🌊'.repeat(30) + '远景')).toMatchObject({
    id: session.id,
    title,
    titleCustomized: false,
  });
  expect(await edit(' \t ')).toMatchObject({ id: session.id, title, titleCustomized: false });
  const daily = await edit('不改变每日标题', true);
  expect(daily).toMatchObject({
    sessionType: 'daily_edit',
    title: expect.stringMatching(/^二次编辑 · /),
    titleCustomized: false,
  });
  const audio = await f.call('/turns', {
    requestId: randomUUID(),
    sessionId: daily.id,
    kind: 'audio.generate',
    input: f.audioInput,
  });
  expect(audio.status).toBe(202);
  expect(await audio.json()).toMatchObject({
    session: { id: daily.id, title: daily.title, titleCustomized: false },
  });
});

it('holds each input on admission, batches signed thumbnails, and releases only the deleted session', async () => {
  const f = await creationFixture();
  const first = await f.reference();
  const second = await f.reference();
  const body = {
    requestId: randomUUID(),
    kind: 'image.generate',
    input: {
      ...f.imageInput,
      parameters: { prompt: '两张参考图', imageAssetIds: [first, second] },
    },
  };
  const response = await f.call('/turns', body);
  expect(response.status).toBe(202);
  const { session, turn } = await response.json();
  const path = '/sessions/' + session.id;
  const holders = async () =>
    (
      await f.pool.query(
        `SELECT asset_id,holder_id,holder_type FROM mio_asset_holders WHERE owner_id=$1
    AND holder_type IN ('asset','creation_turn_input') AND asset_id=ANY($2::uuid[])`,
        [f.ownerId, [first, second]],
      )
    ).rows;
  expect(await holders()).toEqual(
    expect.arrayContaining(
      [first, second].map((asset_id) => ({
        asset_id,
        holder_id: turn.id,
        holder_type: 'creation_turn_input',
      })),
    ),
  );
  expect(await holders()).toHaveLength(2);
  const initial = await f.settled(turn.id, 'completed');
  const personal = await f.store.personal.save(f.ownerId, {
    requestId: randomUUID(),
    targetFolderId: null,
    sources: [{ kind: 'generation_history', historyId: initial.cards[0].historyId }],
  });
  const next = await f.call('/turns', { ...body, requestId: randomUUID(), sessionId: session.id });
  expect(next.status).toBe(202);
  const { turn: nextTurn } = await next.json();
  await f.settled(nextTurn.id, 'completed');
  const previews = vi.spyOn(f.service, 'resolve');
  const derivatives = vi.spyOn(f.store, 'derivativePreviews');
  const page = await (await f.call(path + '/turns')).json();
  const references = [first, second].map((assetId) => ({
    assetId,
    thumbnailUrl: expect.stringContaining('thumb/' + assetId),
  }));
  expect(page).toMatchObject({
    items: [
      { sequence: 2, input: { references } },
      { sequence: 1, input: { references } },
    ],
  });
  expect(initial.input.references).toMatchObject(references);
  expect(derivatives).toHaveBeenCalledTimes(1);
  expect(derivatives).toHaveBeenCalledWith(f.ownerId, expect.arrayContaining([first, second]));
  expect(previews).toHaveBeenCalledTimes(1);
  expect(previews).toHaveBeenCalledWith(
    f.actor,
    expect.objectContaining({
      assetIds: expect.arrayContaining([first, second]),
      turnIds: expect.arrayContaining([turn.id, nextTurn.id]),
    }),
  );
  const snapshots = await f.pool.query('SELECT input_snapshot FROM mio_creation_turns');
  expect(JSON.stringify(snapshots.rows)).not.toMatch(/https?:|providerPrompt|raw_key|thumbnailUrl/);
  const resolve = () =>
    f
      .libraryCall('/api/v1/assets/resolve', { turnId: turn.id, assetIds: [first, second] })
      .then((r) => r.json());
  expect((await resolve()).assets).toMatchObject(references);
  const deleted = await f.call(path, {}, 'DELETE');
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toEqual({ id: session.id });
  expect(await holders()).toEqual([]);
  expect((await resolve()).assets).toEqual(
    [first, second].map((assetId) => ({ assetId, available: false })),
  );
  expect((await f.call(path, {}, 'DELETE')).status).toBe(404);
  expect((await f.call(path, { title: 'renamed' }, 'PATCH')).status).toBe(404);
  expect((await f.call('/turns/' + turn.id)).status).toBe(404);
  const removed = await f.call('/turns/by-request/' + body.requestId);
  expect(removed.status).toBe(409);
  expect(await removed.json()).toMatchObject({ error: { code: 'SESSION_DELETED' } });
  expect(await (await f.call('/sessions')).json()).toEqual({
    items: [],
    total: 0,
    nextCursor: null,
  });
  const append = await f.call('/turns', {
    ...body,
    requestId: randomUUID(),
    sessionId: session.id,
  });
  expect(append.status).toBe(409);
  expect(await append.json()).toMatchObject({ error: { code: 'SESSION_DELETED' } });
  expect(
    (await f.libraryCall(history + '?source=workbench').then((r) => r.json())).items,
  ).toHaveLength(2);
  expect((await f.pool.query('SELECT id,state FROM mio_personal_items')).rows).toEqual([
    { id: personal.items[0]!.libraryItemId, state: 'active' },
  ]);
});

it('keeps scene intent in camelCase and never resubmits an unknown upstream outcome', async () => {
  const f = await creationFixture();
  const assetId = await f.reference();
  const gpt = findFixtureRoute('gpt-image-2', 'image.generate');
  await bindImageSceneFixture(f.providerPool, f.provider, 'image.smart_upscale', [
    {
      ...gpt,
      rawModelId: 'gpt-image-2.6-flare',
      paramSpec: {
        ...gpt.paramSpec,
        allowedSizes: ['4K'],
        allowedAspectRatios: ['16:9'],
        resolutionSizeMap: { '4K': { '16:9': '3840x2160' } },
      },
    },
  ]);
  const input = {
    sceneKey: 'image.smart_upscale',
    parameters: { prompt: '提升细节', size: '4K', aspectRatio: '16:9', imageAssetIds: [assetId] },
  };
  const create = await f.call('/turns', { requestId: randomUUID(), kind: 'image.generate', input });
  expect(create.status).toBe(202);
  const { turn, session } = await create.json();
  expect(turn.input).toMatchObject(input);
  expect(JSON.stringify(turn.input)).not.toMatch(/aspect_ratio|modelRef|providerPrompt/);
  await f.settled(turn.id, 'completed');
  const sceneKey = 'image.outpaint';
  await bindImageSceneFixture(f.providerPool, f.provider, sceneKey, [
    makeKlingExpandRoute('creation-expand'),
  ]);
  f.transport.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const geometry = { left: 1, right: 0, top: 0, bottom: 2 };
  const outpaint = {
    kind: 'image.generate',
    sessionId: session.id,
    requestId: randomUUID(),
    input: { sceneKey, parameters: { prompt: '延伸背景', imageAssetIds: [assetId], geometry } },
  };
  const accepted = await f.call('/turns', outpaint);
  expect(accepted.status).toBe(202);
  const { turn: expanded, session: updated } = await accepted.json();
  expect(updated).toMatchObject({ id: session.id, title: '延伸背景', titleCustomized: false });
  expect(expanded.input).toMatchObject(outpaint.input);
  const unknown = await f.settled(expanded.id, 'unknown');
  expect(unknown.cards[0]).not.toHaveProperty('errorMessage');
  expect(unknown.cards).toMatchObject([
    { status: 'unknown', errorCode: 'IMAGE_SUBMISSION_UNKNOWN' },
  ]);
  expect(await (await f.call('/turns', outpaint)).json()).toMatchObject({ turn: unknown });
  expect(f.transport).toHaveBeenCalledTimes(2);
});

it('projects recoverability and failure codes from the actual video task without exposing checkpoints', async () => {
  const f = await creationFixture();
  const assetId = await f.reference();
  const parameters = { ...f.videoInput.parameters, mode: 'first_frame', firstFrame: { assetId } };
  const body = {
    kind: 'video.generate',
    requestId: randomUUID(),
    input: { ...f.videoInput, parameters },
  };
  const accepted = await f.call('/turns', body);
  expect(accepted.status).toBe(202);
  const { turn } = await accepted.json();
  expect(turn.input).toMatchObject({
    parameters,
    references: [
      {
        assetId,
        mediaType: 'image',
        role: 'first_frame',
        thumbnailUrl: expect.stringContaining('thumb/' + assetId),
      },
    ],
  });
  expect(
    (
      await f.pool.query(
        "SELECT asset_id FROM mio_asset_holders WHERE holder_type='creation_turn_input' AND holder_id=$1",
        [turn.id],
      )
    ).rows,
  ).toEqual([{ asset_id: assetId }]);
  await f.pool.query(
    "UPDATE mio_video_jobs SET state='materialization_failed',error_code='VIDEO_STORAGE_UNAVAILABLE' WHERE id=$1",
    [turn.taskId],
  );
  await f.pool.query("UPDATE mio_video_executions SET phase='done',checkpoint=$2 WHERE job_id=$1", [
    turn.taskId,
    { videos: [{ url: 'https://private.invalid/only-in-checkpoint' }] },
  ]);
  const job = await f.videos.get(f.actor, turn.taskId);
  expect(job.recovery.available).toBe(true);
  const watched = await (await f.call('/turns/active?watchTurnIds=' + turn.id)).json();
  expect(watched).toMatchObject({
    items: [
      {
        state: job.state,
        cards: [
          { status: job.state, errorCode: job.error!.code, recoverable: job.recovery.available },
        ],
      },
    ],
  });
  expect(JSON.stringify(watched)).not.toContain('private.invalid');
  await f.pool.query(
    "UPDATE mio_video_jobs SET state='rejected',error_code='VIDEO_ACCESS_REJECTED',error_message='无权使用当前模型' WHERE id=$1",
    [turn.taskId],
  );
  expect(await (await f.call('/turns/' + turn.id)).json()).toMatchObject({
    state: 'failed',
    cards: [
      { status: 'failed', errorCode: 'VIDEO_ACCESS_REJECTED', errorMessage: '无权使用当前模型' },
    ],
  });
});

it('keeps the admitted slot count when a video provider returns additional results', async () => {
  const f = await creationFixture();
  const created = await f.call('/turns', {
    kind: 'video.generate',
    requestId: randomUUID(),
    input: f.videoInput,
  });
  const { turn } = await created.json();
  const assetId = await f.asset(f.ownerId, 'video/mp4');
  await f.pool.query("UPDATE mio_video_jobs SET state='partial' WHERE id=$1", [turn.taskId]);
  await f.pool.query(
    `INSERT INTO mio_video_outputs(job_id,output_index,phase,error_code,asset_id)
    VALUES($1,0,'failed','VIDEO_RESULT_INVALID',NULL),($1,1,'registered',NULL,$2)`,
    [turn.taskId, assetId],
  );
  await f.history({
    businessTaskId: turn.taskId,
    mediaType: 'video',
    producerKind: 'video',
    outputIndex: 1,
    assetId,
    context: { contextType: 'workbench' },
  });
  expect(await (await f.call('/turns/' + turn.id)).json()).toMatchObject({
    expectedCount: 1,
    state: 'partial',
    cards: [{ index: 0, status: 'failed', errorCode: 'VIDEO_RESULT_INVALID' }],
  });
});

it.each(['image', 'video'] as const)(
  'checks only the selected %s job through every supported deletion state',
  async (kind) => {
    const f = await creationFixture();
    const terminal = ['completed', 'partial', 'failed', 'rejected', 'materialization_failed'];
    if (kind === 'video') terminal.push('cancelled');
    const table = kind === 'image' ? 'mio_image_jobs' : 'mio_video_jobs';
    for (const state of terminal) {
      const body = {
        kind: kind + '.generate',
        requestId: randomUUID(),
        input: kind === 'image' ? f.imageInput : f.videoInput,
      };
      const admitted = await f.call('/turns', body);
      expect(admitted.status).toBe(202);
      const { turn, session } = await admitted.json();
      // Wait for the fixture executor to finish before installing the persisted state under test.
      if (kind === 'image') await f.settled(turn.id, 'completed');
      const setState = (value: string) =>
        f.pool.query(`UPDATE ${table} SET state=$2 WHERE id=$1`, [turn.taskId, value]);
      const remove = () => f.call('/turns/' + turn.id, {}, 'DELETE');
      if (state === 'completed') {
        for (const pending of ['accepted', 'submitted', 'processing', 'materializing', 'unknown']) {
          await setState(pending);
          const blocked = await remove();
          expect(blocked.status, pending).toBe(409);
          expect(await blocked.json()).toMatchObject({ error: { code: 'TURN_ACTIVE' } });
        }
      }
      await setState(state);
      const removed = await remove();
      expect(removed.status, state).toBe(200);
      expect(await removed.json()).toEqual({ deleted: true, turnId: turn.id, session });
      expect(
        (await f.pool.query(`SELECT state FROM ${table} WHERE id=$1`, [turn.taskId])).rows,
      ).toEqual([{ state }]);
    }
  },
);
