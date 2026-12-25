import { randomUUID } from 'node:crypto';
import { sha256Utf8 } from '@mio/foundation/hash';
import { expect, it, vi } from 'vitest';
import { lockAssetOwner } from '../../src/asset-library/references.ts';
import { checkCanvasSchema, migrateCanvasSchema } from '../../src/canvas/schema.ts';
import { startCanvasTextExecutions } from '../../src/canvas/text-worker.ts';
import type { PromptRuntime } from '../../src/prompts/runner.ts';
import { libraryFixture } from '../asset-library/fixture.ts';
import { snapshot } from '../prompts/fixture.ts';
import { canvasFixture, document, node, serveCanvas } from './fixture.ts';

async function lost(response: Response) {
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe('CANVAS_EDIT_LOST');
}

it('upgrades old rows without backfilling a lease and checks the nullable column types', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  await f.pool.query('ALTER TABLE mio_canvases DROP COLUMN edit_token, DROP COLUMN edit_until');
  await expect(checkCanvasSchema(f.pool)).rejects.toMatchObject({ code: '42703' });
  await migrateCanvasSchema(f.database.url);
  expect(await checkCanvasSchema(f.pool)).toBe(true);
  const { rows } = await f.pool.query(
    'SELECT edit_token, edit_until FROM mio_canvases WHERE id=$1',
    [firstCanvasId],
  );
  expect(rows).toEqual([{ edit_token: null, edit_until: null }]);
  await f.transaction(async (client) => {
    await client.query('ALTER TABLE mio_canvases ALTER COLUMN edit_token TYPE varchar');
    await expect(checkCanvasSchema(client)).rejects.toThrow('CANVAS_SCHEMA');
    await client.query('ALTER TABLE mio_canvases ALTER COLUMN edit_token TYPE text');
  });
});

it('admits one holder, checks takeover against the current holder, and keeps activity and replay history unchanged', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const lease = async (action: string, token: string, expectedHolderId?: string) => {
    const response = await f.rawRequest(path + '/edit-lease', 'POST', {
      action,
      token,
      expectedHolderId,
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const read = async () => ({
    canvas: await (await f.rawRequest(path)).json(),
    projects: await (await f.rawRequest('canvas-projects')).json(),
    requests: (await f.pool.query('SELECT * FROM mio_canvas_requests')).rows,
  });
  const state = async () =>
    (
      await f.pool.query(
        'SELECT edit_token, EXTRACT(epoch FROM edit_until-clock_timestamp())::float AS remaining FROM mio_canvases WHERE id=$1',
        [firstCanvasId],
      )
    ).rows[0];
  const before = await read();
  const tokens = [randomUUID(), randomUUID()];
  const results = await Promise.all(tokens.map((token) => lease('acquire', token)));
  expect(results.filter((result) => result.granted)).toEqual([{ granted: true }]);
  const holder = tokens[results.findIndex((result) => result.granted)]!;
  const denied = { granted: false, holderId: sha256Utf8(holder) };
  expect(results.find((result) => !result.granted)).toEqual(denied);
  expect(await lease('acquire', holder)).toEqual(denied);
  const initial = await state();
  expect(initial.edit_token).toBe(holder);
  expect(initial.remaining).toBeGreaterThan(50);
  expect(initial.remaining).toBeLessThanOrEqual(60);
  expect(await read()).toEqual(before);

  await f.pool.query(
    "UPDATE mio_canvases SET edit_until=clock_timestamp()+interval '10 seconds' WHERE id=$1",
    [firstCanvasId],
  );
  expect(await lease('renew', holder)).toEqual({ granted: true });
  expect((await state()).remaining).toBeGreaterThan(50);
  const contenders = [randomUUID(), randomUUID()];
  const takeovers = await Promise.all(
    contenders.map((token) => lease('takeover', token, denied.holderId)),
  );
  expect(takeovers.filter((result) => result.granted)).toEqual([{ granted: true }]);
  const next = contenders[takeovers.findIndex((result) => result.granted)]!;
  expect(takeovers.find((result) => !result.granted)).toEqual({
    granted: false,
    holderId: sha256Utf8(next),
  });
  expect(await lease('takeover', holder, denied.holderId)).toEqual({
    granted: false,
    holderId: sha256Utf8(next),
  });
  const leaseColumns = async () =>
    (
      await f.pool.query('SELECT edit_token, edit_until::text FROM mio_canvases WHERE id=$1', [
        firstCanvasId,
      ])
    ).rows;
  const switched = await leaseColumns();
  expect(switched).toMatchObject([{ edit_token: next }]);
  for (const action of ['renew', 'release']) {
    expect(await lease(action, holder)).toEqual({ granted: false });
    expect(await leaseColumns()).toEqual(switched);
  }
  expect(await lease('takeover', holder)).toEqual({ granted: true });
  expect(await lease('release', holder)).toEqual({ granted: false });
  expect(await state()).toEqual({ edit_token: null, remaining: null });
  expect(await lease('takeover', next, denied.holderId)).toEqual({ granted: true });
  await f.pool.query(
    "UPDATE mio_canvases SET edit_until=clock_timestamp()-interval '1 second' WHERE id=$1",
    [firstCanvasId],
  );
  const expired = await leaseColumns();
  for (const action of ['renew', 'release']) {
    expect(await lease(action, next)).toEqual({ granted: false });
    expect(await leaseColumns()).toEqual(expired);
  }
  expect(await lease('acquire', holder)).toEqual({ granted: true });
  expect(await read()).toEqual(before);
});

it('closes the lease request body, limits CORS to canvas, and rejects foreign and archived targets', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const lease = path + '/edit-lease';
  const input = { action: 'acquire', token: randomUUID() };
  for (const body of [
    { action: 'acquire' },
    { token: input.token },
    { ...input, action: 'swap' },
    { ...input, requestId: randomUUID() },
    { ...input, token: '12345678-1234-1234-8234-123456789012' },
    { ...input, token: sha256Utf8(input.token) },
    { ...input, expectedHolderId: 'bad' },
    { ...input, action: 'takeover', expectedHolderId: '  ' },
    { ...input, action: 'takeover', expectedHolderId: 12 },
  ]) {
    const invalid = await f.rawRequest(lease, 'POST', body);
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error.code).toBe('BODY_INVALID');
  }
  expect((await f.rawRequest(lease, 'POST', input, { cookie: '' })).status).toBe(401);
  expect((await f.rawRequest(lease, 'POST', input, { cookie: 'bob' })).status).toBe(404);
  expect(
    (await f.rawRequest(lease, 'POST', input, { requestOrigin: 'https://other.invalid' })).status,
  ).toBe(403);
  for (const url of [lease, path, 'assets/resolve']) {
    const response = await f.rawRequest(url, 'OPTIONS', undefined, { cookie: '' });
    expect(response.status).toBe(204);
    expect(
      response.headers.get('access-control-allow-headers')?.toLowerCase().split(/,\s*/),
    ).toEqual(url === 'assets/resolve' ? ['content-type'] : ['content-type', 'x-canvas-editor']);
  }
  const created = await f.rawRequest('canvases', 'POST', {
    projectId,
    requestId: randomUUID(),
    title: '第二张',
  });
  const other = 'canvases/' + (await created.json()).canvasId;
  for (const [archive, canvas, code] of [
    [path, path, 'CANVAS_ARCHIVED'],
    ['canvas-projects/' + projectId, other, 'PROJECT_ARCHIVED'],
  ] as const) {
    expect((await f.rawRequest(archive, 'DELETE', { requestId: randomUUID() })).status).toBe(200);
    const archived = await f.rawRequest(canvas + '/edit-lease', 'POST', input);
    expect(archived.status).toBe(409);
    expect((await archived.json()).error.code).toBe(code);
  }
});

it('checks ownership and editor before replay on document, result, selection, cancel and recover writes', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const patch = {
    requestId: randomUUID(),
    baseRevision: 0,
    title: '与文档同存',
    document: document([node('n', 'text')]),
  };
  const editor = randomUUID();
  await lost(await f.rawRequest(path, 'PATCH', patch));
  await lost(await f.rawRequest(path, 'PATCH', patch, { editor }));
  const acquired = await f.rawRequest(path + '/edit-lease', 'POST', {
    action: 'acquire',
    token: editor,
  });
  expect(await acquired.json()).toEqual({ granted: true });
  const saved = await (await f.rawRequest(path, 'PATCH', patch, { editor })).json();
  expect(saved).toMatchObject({ revision: 1 });
  const results = path + '/nodes/n/results';
  const append = { requestId: randomUUID(), expectedOutputVersion: 0, text: '第一条' };
  const first = await (await f.rawRequest(results, 'POST', append, { editor })).json();
  expect(first).toMatchObject({ outputVersion: 1 });
  const second = await f.rawRequest(
    results,
    'POST',
    { requestId: randomUUID(), expectedOutputVersion: 1, text: '第二条' },
    { editor },
  );
  expect(second.status).toBe(201);
  const selection = path + '/nodes/n/current-result';
  const choose = {
    requestId: randomUUID(),
    expectedOutputVersion: 2,
    resultId: first.currentResultId,
  };
  const selected = await (await f.rawRequest(selection, 'PUT', choose, { editor })).json();
  expect(selected).toMatchObject({ outputVersion: 3, currentResultId: first.currentResultId });

  const next = randomUUID();
  expect(
    await (
      await f.rawRequest(path + '/edit-lease', 'POST', { action: 'takeover', token: next })
    ).json(),
  ).toEqual({ granted: true });
  const execution = path + '/executions/' + randomUUID();
  for (const [url, method, body] of [
    [path, 'PATCH', patch],
    [results, 'POST', append],
    [selection, 'PUT', choose],
    [execution + '/cancel', 'POST', { requestId: randomUUID() }],
    [execution + '/recover', 'POST', { requestId: randomUUID() }],
  ] as const) {
    for (const options of [{}, { editor }, { editor: sha256Utf8(next) }])
      await lost(await f.rawRequest(url, method, body, options));
    expect((await f.rawRequest(url, method, body, { cookie: 'bob', editor: next })).status).toBe(
      404,
    );
  }
  expect(await (await f.rawRequest(path, 'PATCH', patch, { editor: next })).json()).toEqual(saved);
  expect(await (await f.rawRequest(results, 'POST', append, { editor: next })).json()).toEqual(
    first,
  );
  expect(await (await f.rawRequest(selection, 'PUT', choose, { editor: next })).json()).toEqual(
    selected,
  );
  expect(
    (
      await (
        await f.rawRequest(path, 'PATCH', { ...patch, requestId: randomUUID() }, { editor: next })
      ).json()
    ).error.code,
  ).toBe('REVISION_CONFLICT');
  expect(
    (await f.rawRequest(selection, 'PUT', { ...choose, requestId: randomUUID() }, { editor: next }))
      .status,
  ).toBe(409);
});

it('takes a shared project lock before waiting for the canvas and evaluates expiry after the row lock', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const editor = randomUUID();
  const lease = (action: string) =>
    f.rawRequest(path + '/edit-lease', 'POST', { action, token: editor });
  expect(await (await lease('acquire')).json()).toEqual({ granted: true });
  const expireWhileWaiting = async (operation: () => Promise<Response>, checkProject: boolean) => {
    const { pending } = await f.transaction(async (client) => {
      const { rows } = await client.query(
        'SELECT pg_backend_pid() AS pid FROM mio_canvases WHERE id=$1 FOR UPDATE',
        [firstCanvasId],
      );
      const pending = operation();
      await f.waitForBlocked(rows[0].pid);
      if (checkProject) {
        const sql = 'SELECT id FROM mio_canvas_projects WHERE id=$1 FOR ';
        expect((await f.pool.query(sql + 'SHARE NOWAIT', [projectId])).rowCount).toBe(1);
        await expect(f.pool.query(sql + 'NO KEY UPDATE NOWAIT', [projectId])).rejects.toMatchObject(
          { code: '55P03' },
        );
      }
      // This timestamp is after the waiter's transaction start and before its row lock.
      await client.query('UPDATE mio_canvases SET edit_until=clock_timestamp() WHERE id=$1', [
        firstCanvasId,
      ]);
      return { pending };
    });
    return pending;
  };
  const renewal = await expireWhileWaiting(() => lease('renew'), true);
  expect(renewal.status).toBe(200);
  expect(await renewal.json()).toEqual({ granted: false });
  const takeover = await f.rawRequest(path + '/edit-lease', 'POST', {
    action: 'takeover',
    token: editor,
    expectedHolderId: 'stale',
  });
  expect(await takeover.json()).toEqual({ granted: true });
  await lost(
    await expireWhileWaiting(
      () =>
        f.rawRequest(
          path,
          'PATCH',
          { requestId: randomUUID(), baseRevision: 0, document: document() },
          { editor },
        ),
      false,
    ),
  );
  expect((await (await f.rawRequest(path)).json()).revision).toBe(0);
});

it('prechecks before model lookup and replay, rechecks admission after the owner lock, and settles accepted work after takeover', async () => {
  const f = await libraryFixture();
  const binding = snapshot('openai-chat', { contextWindow: 4096 });
  const selectChat = vi.fn(async () => binding);
  const executeTextPrompt = vi.fn<PromptRuntime['executeTextPrompt']>(async (request) => {
    const observation = { finish: 'stop', status: 200, purpose: 'prompt-text' as const };
    await request.observe(observation);
    return { status: 'succeeded', value: '已完成', observations: [observation] };
  });
  const ports = {
    provider: { selectChat, resolveChat: async () => binding },
    runtime: { executeTextPrompt },
  };
  const api = await serveCanvas(
    f.database.url,
    f.actor,
    f.otherId,
    false,
    f,
    undefined,
    undefined,
    { ports, start: false },
  );
  const { firstCanvasId } = await api.project();
  const path = 'canvases/' + firstCanvasId;
  const save = await api.request(path, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 0,
    document: document([node('n', 'text')]),
  });
  expect(save.status).toBe(200);
  const input = {
    requestId: randomUUID(),
    operation: 'text.generate',
    nodeId: 'n',
    baseRevision: 1,
    expectedOutputVersion: 0,
    parameters: { prompt: '文本' },
  };
  const start = (editor: string) => api.rawRequest(path + '/executions', 'POST', input, { editor });
  const next = randomUUID();
  await lost(await start(next));
  await lost(await api.rawRequest(path + '/executions', 'POST', input));
  expect(selectChat).not.toHaveBeenCalled();
  const { pending, takeover } = await f.transaction(async (client) => {
    await lockAssetOwner(client, f.ownerId);
    const { rows } = await client.query('SELECT pg_backend_pid() AS pid');
    const pending = start(api.editor);
    await f.waitForBlocked(rows[0].pid);
    expect(selectChat).toHaveBeenCalledOnce();
    const takeover = api.rawRequest(path + '/edit-lease', 'POST', {
      action: 'takeover',
      token: next,
    });
    // The editor switch must commit while the account accounting row is still locked.
    await expect
      .poll(
        async () =>
          (await f.pool.query('SELECT edit_token FROM mio_canvases WHERE id=$1', [firstCanvasId]))
            .rows[0].edit_token,
      )
      .toBe(next);
    return { pending, takeover };
  });
  expect(await (await takeover).json()).toEqual({ granted: true });
  await lost(await pending);
  expect((await f.pool.query('SELECT id FROM mio_canvas_executions')).rowCount).toBe(0);
  expect(
    (await f.pool.query('SELECT 1 FROM mio_canvas_requests WHERE request_id=$1', [input.requestId]))
      .rowCount,
  ).toBe(0);

  const response = await start(next);
  expect(response.status).toBe(202);
  const accepted = await response.json();
  expect(
    await (
      await api.rawRequest(path + '/edit-lease', 'POST', { action: 'takeover', token: api.editor })
    ).json(),
  ).toEqual({ granted: true });
  await lost(await start(next));
  expect(await (await start(api.editor)).json()).toEqual(accepted);
  expect(selectChat).toHaveBeenCalledTimes(2);
  expect(executeTextPrompt).not.toHaveBeenCalled();
  const worker = startCanvasTextExecutions(api.store, ports);
  try {
    const read = async () =>
      (await api.rawRequest(path + '/executions/' + accepted.executionId)).json();
    await expect
      .poll(read)
      .toMatchObject({ status: 'succeeded', outputs: [{ index: 0, text: '已完成' }] });
    expect(executeTextPrompt).toHaveBeenCalledOnce();
  } finally {
    await worker.close();
  }
});
