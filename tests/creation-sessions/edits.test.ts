import { withAudioWorkbench } from './audio-workbench.ts';
import { createCreationService } from '../../src/creation-sessions/service.ts';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { expect, it, onTestFinished, vi } from 'vitest';
import * as Generation from '../../src/generations/image/service.ts';
import { createPromptRuntime } from '../../src/prompts/runner.ts';
import type { PromptModelCaller } from '../../src/prompts/contracts.ts';
import {
  bindImageSceneFixture,
  findFixtureRoute,
  makeChatRouteFixture,
} from '../providers/fixtures/onelink-routes-fixture.ts';
import { creationFixture } from './fixture.ts';

function edit(source: object, operation: string, parameters: object, sessionId?: string) {
  return {
    requestId: randomUUID(),
    kind: 'media.edit',
    input: { source, operation, parameters },
    sessionId,
  };
}
async function accepted(response: Response) {
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(202);
  return payload;
}
async function rejected(response: Response, status: number, code: string) {
  const payload = await response.json();
  expect(response.status, JSON.stringify(payload)).toBe(status);
  expect(payload).toMatchObject({ error: { code } });
}
type Fixture = Awaited<ReturnType<typeof creationFixture>>;
async function historySource(f: Fixture) {
  const assetId = await f.reference();
  const { historyId } = await f.history({ assetId });
  return { assetId, historyId, type: 'generation_history' };
}
it('allocates one Shanghai edit session across concurrent history and personal file requests and respects deletion and limits', async () => {
  const f = await creationFixture();
  const source = await historySource(f);
  const saved = await f.store.personal.save(f.ownerId, {
    requestId: randomUUID(),
    targetFolderId: null,
    sources: [{ kind: 'generation_history', historyId: source.historyId }],
  });
  const item = {
    type: 'library_item',
    itemId: saved.items[0]!.libraryItemId,
    assetId: source.assetId,
  };
  const [{ date, title }] = (
    await f.pool.query(
      `SELECT d::text AS date, to_char(d,'二次编辑 · FMMM月FMDD日') AS title FROM (SELECT (clock_timestamp() AT TIME ZONE 'Asia/Shanghai')::date d) a`,
    )
  ).rows;
  await f.pool.query(
    `INSERT INTO mio_creation_sessions(id,owner_id,title,last_accepted_at)
    SELECT gen_random_uuid(),$1,$2,now() FROM generate_series(1,99)`,
    [f.ownerId, title],
  );
  const crop = edit(source, 'image.crop', { resultAssetId: await f.reference() });
  const flip = edit(item, 'image.flip', { resultAssetId: await f.reference() });
  const [a, b] = await Promise.all(
    [crop, flip].map((body) => f.call('/turns', body).then(accepted)),
  );
  expect(a.session).toMatchObject({ sessionType: 'daily_edit', businessDate: date, title });
  expect(b.session.id).toBe(a.session.id);
  expect([a.turn.sequence, b.turn.sequence].sort()).toEqual([1, 2]);
  const path = '/sessions/' + a.session.id;
  expect((await f.call(path, { title: '今天的作品' }, 'PATCH')).status).toBe(200);
  const renamed = await accepted(
    await f.call('/turns', edit(source, 'image.crop', { resultAssetId: await f.reference() })),
  );
  expect(renamed.session).toMatchObject({ id: a.session.id, title: '今天的作品' });
  expect(renamed.turn.sequence).toBe(3);
  const removed = await f.call('/turns/' + a.turn.id, {}, 'DELETE');
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({
    deleted: true,
    turnId: a.turn.id,
    session: renamed.session,
  });
  await rejected(await f.call('/turns', crop), 409, 'IDEMPOTENCY_CONFLICT');
  expect((await f.call(path, {}, 'DELETE')).status).toBe(200);
  await rejected(await f.call('/turns/by-request/' + crop.requestId), 409, 'SESSION_DELETED');
  await rejected(await f.call('/turns', crop), 409, 'SESSION_DELETED');
  const next = await accepted(
    await f.call('/turns', edit(item, 'image.flip', { resultAssetId: await f.reference() })),
  );
  expect(next.session.id).not.toBe(a.session.id);
  await f.pool.query('UPDATE mio_creation_sessions SET business_date=business_date-1 WHERE id=$1', [
    next.session.id,
  ]);
  const replay = await accepted(
    await f.call('/turns', {
      requestId: next.requestId,
      kind: 'media.edit',
      input: {
        operation: next.turn.input.operation,
        source: item,
        parameters: next.turn.input.parameters,
      },
    }),
  );
  expect(replay.session.id).toBe(next.session.id);
  expect(replay.session.businessDate).not.toBe(date);
  await rejected(
    await f.call('/turns', edit(source, 'image.crop', { resultAssetId: await f.reference() })),
    409,
    'SESSION_LIMIT_REACHED',
  );
  expect(f.transport).not.toHaveBeenCalled();
  expect(f.submitAudio).not.toHaveBeenCalled();
});

it('rejects a new edit from a stale tab as deleted only for the owner and matching card', async () => {
  const f = await creationFixture();
  const assetId = await f.reference();
  const crop = edit(await historySource(f), 'image.crop', { resultAssetId: assetId });
  const { session, turn } = await accepted(await f.call('/turns', crop));
  const card = { type: 'creation_turn', turnId: turn.id, cardIndex: 0, assetId };
  const result = { resultAssetId: await f.reference() };
  const next = edit(card, 'image.flip', result, session.id);
  expect((await f.call('/sessions/' + session.id, {}, 'DELETE')).status).toBe(200);
  await rejected(await f.call('/turns', next, 'POST', 'other'), 404, 'ASSET_NOT_FOUND');
  await rejected(
    await f.call('/turns', edit({ ...card, cardIndex: 1 }, 'image.flip', result, session.id)),
    404,
    'ASSET_NOT_FOUND',
  );
  await rejected(await f.call('/turns', next), 409, 'SESSION_DELETED');
  await rejected(await f.call('/turns/by-request/' + next.requestId), 404, 'TURN_NOT_FOUND');
});

it('chains crop and flip with one-time upload claims, authenticates actual cards and re-signs recycled results after restore', async () => {
  const f = await creationFixture();
  const source = await historySource(f);
  const resultAssetId = await f.uploadResult();
  const body = edit(source, 'image.crop', { resultAssetId });
  const [a, b] = await Promise.all(
    [body, body].map((value) => f.call('/turns', value).then(accepted)),
  );
  expect(a).toEqual(b);
  expect(
    (
      await f.pool.query(
        "SELECT 1 FROM mio_asset_holders WHERE asset_id=$1 AND holder_type='upload_lease'",
        [resultAssetId],
      )
    ).rowCount,
  ).toBe(0);
  expect(a.turn).toMatchObject({
    taskKind: 'local',
    taskId: null,
    state: 'completed',
    input: body.input,
    cards: [{ status: 'ready', recoverable: false, assetId: resultAssetId }],
  });
  await rejected(
    await f.call('/turns', { ...body, requestId: randomUUID() }),
    409,
    'UPLOAD_ORIGIN_REQUIRED',
  );
  await rejected(
    await f.call('/turns', { ...body, input: { ...body.input, operation: 'image.flip' } }),
    409,
    'IDEMPOTENCY_CONFLICT',
  );
  const card = { type: 'creation_turn', turnId: a.turn.id, cardIndex: 0, assetId: resultAssetId };
  const output = { resultAssetId: await f.reference() };
  for (const forged of [
    { ...card, cardIndex: 1 },
    { ...card, assetId: source.assetId },
    { ...card, turnId: randomUUID() },
  ]) {
    await rejected(
      await f.call('/turns', edit(forged, 'image.flip', output, a.session.id)),
      404,
      'ASSET_NOT_FOUND',
    );
  }
  const flip = edit(card, 'image.flip', output, a.session.id);
  await rejected(await f.call('/turns', flip, 'POST', 'other'), 404, 'ASSET_NOT_FOUND');
  const c = await accepted(await f.call('/turns', flip));
  expect(c.turn).toMatchObject({
    sequence: 2,
    sessionId: a.session.id,
    cards: [{ assetId: output.resultAssetId, status: 'ready' }],
  });
  const history = await f.pool.query(
    "SELECT business_task_id,display_prompt,context_type FROM mio_asset_history WHERE producer_kind='creation.local_edit' ORDER BY history_seq",
  );
  expect(history.rows).toEqual(
    [a, c].map(({ turn }) => ({
      business_task_id: turn.id,
      display_prompt: null,
      context_type: 'workbench',
    })),
  );
  const deleted = await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [a.turn.cards[0].historyId],
  });
  expect((await (await f.call('/turns/' + a.turn.id)).json()).cards[0].status).toBe('deleted');
  await rejected(
    await f.call('/turns', { ...flip, requestId: randomUUID() }),
    404,
    'ASSET_NOT_FOUND',
  );
  expect(
    (
      await f.libraryCall('/api/v1/recycle-bin/restores', {
        requestId: randomUUID(),
        batchIds: [deleted.items[0]!.recycleBatchId],
      })
    ).status,
  ).toBe(200);
  expect((await (await f.call('/turns/' + a.turn.id)).json()).cards[0]).toMatchObject({
    status: 'ready',
    assetId: resultAssetId,
    originalUrl: expect.any(String),
  });
  expect(f.transport).not.toHaveBeenCalled();
});
it('rejects spoofed and inactive sources and closed envelopes before execution', async () => {
  const f = await creationFixture();
  const source = await historySource(f);
  const output = { resultAssetId: await f.reference() };
  await rejected(
    await f.call(
      '/turns',
      edit(source, 'image.crop', { resultAssetId: await f.reference(Buffer.alloc(64)) }),
    ),
    400,
    'IMAGE_INPUT_INVALID',
  );
  const valid = edit(source, 'image.crop', output);
  await rejected(await f.call('/turns', valid, 'POST', 'other'), 404, 'ASSET_NOT_FOUND');
  await rejected(
    await f.call('/turns', edit({ ...source, assetId: await f.reference() }, 'image.crop', output)),
    404,
    'ASSET_NOT_FOUND',
  );
  await rejected(
    await f.call('/turns', edit(source, 'image.flip', { resultAssetId: await f.asset(f.otherId) })),
    404,
    'ASSET_NOT_FOUND',
  );
  await rejected(
    await f.call(
      '/turns',
      edit(source, 'image.flip', { resultAssetId: await f.asset(f.ownerId, 'image/jpeg') }),
    ),
    409,
    'ASSET_SOURCE_CHANGED',
  );
  for (const body of [
    { ...valid, sessionId: randomUUID() },
    edit({ ...source, itemId: randomUUID() }, 'image.crop', output),
    edit(
      { type: 'creation_turn', turnId: randomUUID(), assetId: source.assetId, cardIndex: 0 },
      'image.flip',
      output,
    ),
    edit(source, 'image.flip', { ...output, axis: 'h' }),
    edit(source, 'image.crop', { resultAssetId: source.assetId }),
    edit(source, 'image.inpaint', { maskAssetId: randomUUID(), prompt: ' ' }),
    edit(source, 'image.erase', { maskAssetId: randomUUID(), prompt: '禁止' }),
    edit(source, 'image.outpaint', { geometry: { top: 0, left: 0, right: 0, bottom: 0 } }),
    edit(source, 'image.upscale', { size: '1K' }),
    edit(source, 'video.frame_extract', { timestamp: -0.1 }),
    edit(source, 'video.frame_extract', { timestamps: [0] }),
    edit(source, 'video.upscale', { resolution: '720p' }),
    edit(source, 'video.trim', { startSeconds: 0, endSeconds: 600.1 }),
    edit(source, 'video.subtitle_remove', { region: { x: 0.1, y: 0, width: 1, height: 1 } }),
    edit(source, 'audio.speed', { speed: 1 }),
    edit(source, 'audio.speed', { speed: 1.5, preservePitch: false }),
    edit(source, 'audio.speed', { speed: 2.011 }),
    edit(source, 'audio.trim', { startSeconds: 0.01, endSeconds: 2 }),
  ])
    expect((await f.call('/turns', body)).status, JSON.stringify(body.input)).toBe(400);
  await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [source.historyId],
  });
  await rejected(await f.call('/turns', valid), 404, 'ASSET_NOT_FOUND');
  expect((await f.pool.query('SELECT id FROM mio_creation_sessions')).rows).toEqual([]);
  expect(f.transport).not.toHaveBeenCalled();
});

it('keeps all AI image edits on the original normal session with public prompts, source and mask thumbnails', async () => {
  const eraseInstruction = '移除画面右侧的人，保留左侧一人。';
  const paintInstruction = '重绘画面顶部的天空，保留前景。';
  const vision = vi.fn<PromptModelCaller>(async ({ input, observe }) => {
    const instruction = input.prompt.includes('重绘天空') ? paintInstruction : eraseInstruction;
    const observation = { status: 200, finish: 'stop' };
    await observe(observation);
    return {
      status: 'succeeded',
      text: JSON.stringify({ ambiguous: false, edit_instruction: instruction }),
      observation,
    };
  });
  const prompts = createPromptRuntime({ callModel: vision, recordVerification: async () => {} });
  onTestFinished(() => prompts.close());
  const create = Generation.createGenerationService;
  const inject = vi
    .spyOn(Generation, 'createGenerationService')
    .mockImplementationOnce((store, objects, config, provider, transports) =>
      create(store, objects, config, provider, { ...transports, prompts }),
    );
  onTestFinished(() => inject.mockRestore());
  const f = await creationFixture();
  const created = await accepted(
    await f.call('/turns', {
      kind: 'image.generate',
      input: f.imageInput,
      requestId: randomUUID(),
    }),
  );
  const { session, turn } = created;
  expect(session).toMatchObject({ sessionType: 'normal', businessDate: null });
  const { assetId } = (await f.settled(turn.id, 'completed')).cards[0];
  const source = { type: 'creation_turn', turnId: turn.id, assetId, cardIndex: 0 };
  const route = findFixtureRoute('gpt-image-2', 'image.generate');
  for (const key of ['image.inpaint', 'image.outpaint', 'image.smart_upscale']) {
    await bindImageSceneFixture(f.providerPool, f.provider, key, [
      { ...route, rawModelId: key.replaceAll('.', '-') + '-fixture' },
    ]);
  }
  const maskAssetId = await f.reference(
    await sharp({ create: { width: 16, height: 9, channels: 4, background: '#00000000' } })
      .png()
      .toBuffer(),
  );
  const geometry = { left: 1, right: 0, top: 0, bottom: 0 };
  const erase = edit(source, 'image.erase', { maskAssetId }, session.id);
  const repaint = edit(source, 'image.inpaint', { maskAssetId, prompt: '重绘天空' }, session.id);
  const denied = await f.call('/turns', repaint);
  expect(denied.status).toBe(409);
  expect(await denied.json()).toMatchObject({
    error: { code: 'SCENE_NOT_ENABLED', message: expect.stringContaining('视觉理解') },
  });
  const unavailable = await f.call('/turns', erase);
  expect(unavailable.status).toBe(409);
  expect(await unavailable.json()).toMatchObject({
    error: { code: 'SCENE_NOT_ENABLED', message: expect.stringContaining('视觉理解') },
  });
  expect(
    (await f.pool.query('SELECT id FROM mio_image_jobs WHERE request_id=$1', [erase.requestId]))
      .rows,
  ).toEqual([]);
  expect(
    (await f.pool.query('SELECT id FROM mio_creation_turns WHERE request_id=$1', [erase.requestId]))
      .rows,
  ).toEqual([]);
  expect(vision).not.toHaveBeenCalled();
  expect(f.transport).toHaveBeenCalledTimes(1);
  await bindImageSceneFixture(f.providerPool, f.provider, 'chat.vision_understand', [
    {
      ...makeChatRouteFixture('creation-vision', 'openai'),
      capabilityMetadata: {
        inputModalities: ['text', 'image'],
        allowedInputImageTypes: ['image/jpeg'],
        maxOutputTokens: 1024,
      },
    },
  ]);
  const edits = [
    ...['2K', '3K', '4K'].map((size) => edit(source, 'image.upscale', { size }, session.id)),
    edit(source, 'image.outpaint', { geometry }, session.id),
    repaint,
    erase,
  ];
  for (const body of edits) {
    const result = await accepted(await f.call('/turns', body));
    expect(result.turn).toMatchObject({
      mediaType: 'image',
      taskKind: 'image',
      sessionId: session.id,
      input: body.input,
    });
    if (body.input.operation === 'image.outpaint')
      expect(result.turn.input.parameters.prompt).toBe('');
    if ('maskAssetId' in body.input.parameters)
      expect(result.turn.input.references).toMatchObject([
        { assetId },
        { assetId: maskAssetId, role: 'mask', thumbnailUrl: expect.any(String) },
      ]);
    const done = await f.settled(result.turn.id, 'completed');
    expect(done.cards[0].status).toBe('ready');
    expect(
      (
        await f.pool.query(
          'SELECT context_type,display_prompt FROM mio_asset_history WHERE id=$1',
          [done.cards[0].historyId],
        )
      ).rows,
    ).toEqual([{ context_type: 'workbench', display_prompt: null }]);
    expect(JSON.stringify(done.input)).not.toMatch(/modelRef|自然消除|自然延展|增强清晰度/);
    if (body.input.operation === 'image.erase' || body.input.operation === 'image.inpaint') {
      const erased = body.input.operation === 'image.erase';
      const instruction = erased ? eraseInstruction : paintInstruction;
      expect(done.input.parameters).toEqual(
        erased ? { maskAssetId } : { maskAssetId, prompt: '重绘天空' },
      );
      expect(JSON.stringify(done)).not.toContain(instruction);
      expect(vision).toHaveBeenCalledTimes(erased ? 2 : 1);
      const visual = vision.mock.calls.at(-1)![0].input;
      expect(visual.images).toHaveLength(2);
      if (!erased) expect(visual.prompt).toContain('重绘天空');
      const snapshot = (
        await f.pool.query('SELECT source_snapshot FROM mio_asset_history WHERE id=$1', [
          done.cards[0].historyId,
        ])
      ).rows[0].source_snapshot;
      expect(snapshot.parameters.prompt).toBe(erased ? '' : '重绘天空');
      expect(JSON.stringify(snapshot)).not.toContain(instruction);
      const form = f.transport.mock.calls.at(-1)![1]!.body as FormData;
      expect(form.get('prompt')).toBe(instruction);
      expect(form.get('n')).toBe(erased ? '1' : null);
      expect(form.has('mask')).toBe(false);
      expect(form.has('size')).toBe(false);
      expect(form.has('input_fidelity')).toBe(false);
      const { rows } = await f.pool.query('SELECT command FROM mio_image_jobs WHERE id=$1', [
        done.taskId,
      ]);
      expect(rows[0].command.sceneRouting).toMatchObject({
        sceneKey: 'image.inpaint',
        maskMode: erased ? 'erase' : 'inpaint',
        mask: { assetId: maskAssetId },
        ...(erased ? { editPrompt: '' } : {}),
        resolvedErasePrompt: instruction,
      });
      expect(rows[0].command.input).not.toHaveProperty('maskMode');
      expect(rows[0].command.input).not.toHaveProperty('mask');
    } else expect(vision).not.toHaveBeenCalled();
  }
  expect((await (await f.call('/sessions')).json()).total).toBe(1);
}, 15000);

it('uses durable media jobs for frame, trim and speed, maps all in-flight states and rolls back both records on rejection', async () => {
  const f = await creationFixture('compute');
  const makeSource = async (mediaType: 'video' | 'audio') => {
    const assetId = await f.reference(
      Buffer.from('fixture'),
      mediaType === 'video' ? 'video/mp4' : 'audio/mpeg',
    );
    const { historyId } = await f.history({ mediaType, assetId, producerKind: mediaType });
    return { type: 'generation_history', historyId, assetId };
  };
  const video = await makeSource('video'),
    audio = await makeSource('audio');
  const body = edit(video, 'video.frame_extract', { timestamp: 0 });
  const { session, turn } = await accepted(await f.call('/turns', body));
  expect(turn).toMatchObject({
    taskKind: 'compute.media',
    mediaType: 'image',
    input: body.input,
    cards: [{ recoverable: false }],
  });
  const path = '/sessions/' + session.id;
  await vi.waitFor(async () =>
    expect(
      (await f.pool.query('SELECT state FROM mio_media_jobs WHERE id=$1', [turn.taskId])).rows[0]
        .state,
    ).toBe('queued'),
  );
  const offline = await createCreationService(
    f.pool,
    f.images,
    f.videos,
    f.audio,
    f.service,
    f.objects,
  );
  await expect(offline.remove(f.ownerId, session.id)).rejects.toMatchObject({
    code: 'SESSION_HAS_ACTIVE_TASKS',
  });
  for (const [state, view] of Object.entries({
    accepted: 'accepted',
    queued: 'queued',
    running: 'processing',
    cancel_requested: 'processing',
    reconciling: 'unknown',
    failed: 'failed',
    cancelled: 'cancelled',
  })) {
    await f.pool.query('UPDATE mio_media_jobs SET state=$2 WHERE id=$1', [turn.taskId, state]);
    const current = await (await f.call('/turns/' + turn.id)).json();
    expect(current).toMatchObject({ state: view, cards: [{ recoverable: false, status: view }] });
    const active = (await (await f.call('/turns/active')).json()).items;
    if (state === 'failed' || state === 'cancelled') expect(active).toHaveLength(0);
    else {
      expect(active).toMatchObject([{ id: turn.id }]);
      await rejected(await f.call('/turns/' + turn.id, {}, 'DELETE'), 409, 'TURN_ACTIVE');
      await rejected(await f.call(path, {}, 'DELETE'), 409, 'SESSION_HAS_ACTIVE_TASKS');
    }
  }
  await f.pool.query("UPDATE mio_media_jobs SET state='succeeded' WHERE id=$1", [turn.taskId]);
  const jpeg = await sharp({ create: { width: 16, height: 9, channels: 3, background: '#5599bb' } })
    .jpeg()
    .toBuffer();
  const frameKey = `mio/media/${turn.taskId}/${randomUUID()}/frame-0.jpg`;
  const frame = await f.history({
    assetId: await f.reference(jpeg, 'image/jpeg', frameKey),
    producerKind: 'compute.media',
    businessTaskId: turn.taskId,
    context: { contextType: 'workbench' },
    outputKind: 'edit',
  });
  const replay = await accepted(await f.call('/turns', body));
  expect(replay.turn).toMatchObject({
    state: 'completed',
    cards: [
      {
        recoverable: false,
        status: 'ready',
        historyId: frame.historyId,
        assetId: frame.input.assetId,
      },
    ],
  });
  await expect(offline.get(f.actor, turn.id)).resolves.toMatchObject({ state: 'completed' });
  await bindImageSceneFixture(f.providerPool, f.provider, 'image.smart_upscale', [
    { ...findFixtureRoute('gpt-image-2', 'image.generate'), rawModelId: 'edit-frame-fixture' },
  ]);
  const enlarged = await accepted(
    await f.call(
      '/turns',
      edit(
        { type: 'creation_turn', turnId: turn.id, cardIndex: 0, assetId: frame.input.assetId },
        'image.upscale',
        { size: '2K' },
        session.id,
      ),
    ),
  );
  expect((await f.settled(enlarged.turn.id, 'completed')).cards[0].status).toBe('ready');
  const removed = await f.call('/turns/' + turn.id, {}, 'DELETE');
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual({
    deleted: true,
    turnId: turn.id,
    session: enlarged.session,
  });
  await rejected(await f.call('/turns', body), 409, 'IDEMPOTENCY_CONFLICT');
  await f.pool.query('UPDATE mio_asset_history SET duration_seconds=601 WHERE id=$1', [
    audio.historyId,
  ]);
  await rejected(
    await f.call('/turns', edit(audio, 'audio.speed', { speed: 1.5 })),
    400,
    'MEDIA_INPUT_INVALID',
  );
  await f.pool.query('UPDATE mio_asset_history SET duration_seconds=5 WHERE id=ANY($1::uuid[])', [
    [video.historyId, audio.historyId],
  ]);
  await rejected(
    await f.call('/turns', edit(video, 'video.frame_extract', { timestamp: 5 })),
    400,
    'MEDIA_INPUT_INVALID',
  );
  const fault = edit(audio, 'audio.speed', { speed: 1.5 });
  await f.pool.query(`CREATE FUNCTION reject_media() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'failed to persist job'; END $$;
    CREATE TRIGGER reject_media BEFORE INSERT ON mio_media_jobs FOR EACH ROW EXECUTE FUNCTION reject_media();`);
  expect((await f.call('/turns', fault)).status).toBeGreaterThanOrEqual(500);
  expect(
    (
      await f.pool.query(
        'SELECT id FROM mio_creation_turns WHERE request_id=$1 UNION ALL SELECT id FROM mio_media_jobs WHERE request_id=$1',
        [fault.requestId],
      )
    ).rows,
  ).toEqual([]);
  await f.pool.query('DROP TRIGGER reject_media ON mio_media_jobs');
  for (const [req, state] of [
    [fault, 'failed'],
    [edit(video, 'video.trim', { startSeconds: 0, endSeconds: 3 }), 'cancelled'],
    [edit(audio, 'audio.trim', { startSeconds: 1.1, endSeconds: 2.3 }), undefined],
  ] as const) {
    const submitted = await accepted(await f.call('/turns', req));
    expect(submitted.turn).toMatchObject({
      sessionId: session.id,
      taskKind: 'compute.media',
      mediaType: req.input.operation.split('.')[0],
      input: req.input,
    });
    if (state) {
      await f.pool.query('UPDATE mio_media_jobs SET state=$2 WHERE id=$1', [
        submitted.turn.taskId,
        state,
      ]);
      expect((await f.call('/turns/' + submitted.turn.id, {}, 'DELETE')).status).toBe(200);
    }
  }
  expect((await f.pool.query('SELECT id FROM mio_media_jobs')).rows).toHaveLength(4);
  expect(f.submitAudio).not.toHaveBeenCalled();
});

it('preserves supported whole-text dubbing parameters through the public creation turn and rejects segmented markers', async () => {
  const f = await creationFixture('mp3');
  const input = {
    ...f.audioInput,
    text: '你(hissing)好。',
    parameters: {
      format: 'mp3',
      emotion: 'calm',
      voiceModify: { soundEffects: 'spacious_echo', intensity: 1, pitch: 0, timbre: 0 },
    },
  };
  const request = { requestId: randomUUID(), kind: 'audio.generate', input };
  await rejected(
    await f.call('/turns', { ...request, input: { ...input, text: '{happy}你好{/happy}' } }),
    400,
    'AUDIO_TEXT_MARKER_INVALID',
  );
  const { turn } = await accepted(await f.call('/turns', request));
  expect(turn).toMatchObject({ taskKind: 'audio', input });
  expect(
    (await (await f.call('/turns/by-request/' + request.requestId)).json()).turn.input,
  ).toMatchObject(input);
});

it('T07 refuses malformed segments before fees on either public endpoint and removes provisional turns', async () => {
  await withAudioWorkbench(async (f, gateway) => {
    const { voiceRef, modelRef } = f.audioInput;
    const input = {
      voiceRef,
      modelRef,
      mode: 'standard',
      parameters: { format: 'mp3' },
      segments: [{ text: '你', emotion: 'happy' }],
    };
    const cases: [object, string][] = [
      [{ segments: [] }, 'BODY_INVALID'],
      [{ modelRef: 'bad\0' }, 'BODY_INVALID'],
      [{ parameters: { format: 'mp3\0' } }, 'AUDIO_FORMAT_INVALID'],
      [{ parameters: { voiceModify: { soundEffects: 'bad\ud800' } } }, 'AUDIO_PARAMETERS_INVALID'],
      [{ parameters: { pitch: { bad: '\0' } } }, 'AUDIO_PARAMETERS_INVALID'],
      [{ segments: [{ text: '\ud83d' }, { text: '\ude00' }] }, 'AUDIO_TEXT_INVALID'],
      [{ segments: null }, 'BODY_INVALID'],
      [{ text: '你' }, 'BODY_INVALID'],
      [{ source: 'workbench' }, 'BODY_INVALID'],
      [{ segments: [{ text: '你', voiceRef }] }, 'BODY_INVALID'],
      [{ parameters: { format: 'mp3', unknown: true } }, 'BODY_INVALID'],
      [{ parameters: { format: 'mp3', emotion: 'sad' } }, 'AUDIO_PARAMETERS_INVALID'],
      [{ parameters: { format: 'wav' } }, 'AUDIO_FORMAT_INVALID'],
      [{ parameters: { format: 'mp3', pitch: 1.5 } }, 'AUDIO_PARAMETERS_INVALID'],
      [{ segments: [{ text: '你', emotion: 'other' }] }, 'AUDIO_PARAMETERS_INVALID'],
      [{ segments: [{ text: '你', emotion: null }] }, 'AUDIO_PARAMETERS_INVALID'],
      [{ segments: [{ text: '你', emotion: 'happy\u0000' }] }, 'AUDIO_PARAMETERS_INVALID'],
      [{ segments: [{ text: '你', emotion: '\ud800' }] }, 'AUDIO_PARAMETERS_INVALID'],
      [
        {
          segments: [
            { text: '你好<#0.20#>', emotion: 'happy' },
            { text: '再见', emotion: 'sad' },
          ],
        },
        'AUDIO_TEXT_MARKER_INVALID',
      ],
      [{ segments: [{ text: 'a' }, { text: '  \n' }, { text: 'b' }] }, 'AUDIO_TEXT_INVALID'],
      [
        { segments: [{ text: 'a'.repeat(5000) }, { text: '🍎'.repeat(5001) }] },
        'AUDIO_TEXT_INVALID',
      ],
      [
        {
          segments: ['happy', 'sad', 'happy', 'unsupported'].map((emotion) => ({
            emotion,
            text: '好',
          })),
        },
        'AUDIO_PARAMETERS_INVALID',
      ],
      ...[
        ['甲(lau', 'ghs)乙'],
        ['甲<#', '0.5#>乙'],
        ['甲{happy', '}乙'],
        ['甲(humming)', '乙'],
        ['甲<#0#>', '乙'],
      ].map(
        (parts) =>
          [
            { segments: parts.map((text) => ({ text, emotion: 'sad' })) },
            'AUDIO_TEXT_MARKER_INVALID',
          ] as [object, string],
      ),
    ];
    for (const [change, code] of cases) {
      const body = { ...input, ...change };
      await rejected(
        await f.call('/turns', { requestId: randomUUID(), kind: 'audio.generate', input: body }),
        400,
        code,
      );
      await rejected(
        await f.call('/api/v1/audio/jobs', { requestId: randomUUID(), ...body }),
        400,
        code,
      );
    }
    expect(gateway).not.toHaveBeenCalled();
    expect((await f.pool.query('SELECT id FROM mio_creation_turns')).rows).toEqual([]);
    expect((await f.pool.query('SELECT id FROM mio_creation_sessions')).rows).toEqual([]);
    expect((await f.providerPool.query('SELECT id FROM mio_audio_jobs')).rows).toEqual([]);
  });
}, 90_000);
