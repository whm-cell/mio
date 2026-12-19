import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { startCanvasOperations } from '../../src/canvas/operations.ts';
import { canvasFixture, document, node } from './fixture.ts';

it('replays project creation, pages privately, and serializes competing saves and archives', async () => {
  const f = await canvasFixture();
  const creation = { requestId: randomUUID(), name: '夜景 1' };
  const [first, retry] = await Promise.all(
    [1, 2].map(() => f.request('canvas-projects', 'POST', creation)),
  );
  expect(first!.status).toBe(201);
  expect(retry!.status).toBe(201);
  const project = await first!.json();
  expect(await retry!.json()).toEqual(project);
  const conflict = await f.request('canvas-projects', 'POST', { ...creation, name: '另一个' });
  expect(conflict.status).toBe(409);
  expect((await conflict.json()).error.code).toBe('REQUEST_CONFLICT');

  const { projectId, firstCanvasId } = project;
  const projectPath = 'canvas-projects/' + projectId;
  expect(await (await f.request(projectPath)).json()).toMatchObject({
    defaultCanvasId: firstCanvasId,
  });
  const firstPath = 'canvases/' + firstCanvasId;
  expect(await (await f.request(firstPath)).json()).toMatchObject({
    id: firstCanvasId,
    projectId,
    title: '画布1',
    revision: 0,
    document: document(),
    nodeStates: [],
  });
  const renamed = await f.request(projectPath, 'PATCH', {
    requestId: randomUUID(),
    name: '夜景 2',
  });
  expect(await renamed.json()).toMatchObject({ name: '夜景 2' });
  await f.project('夜景 3');
  await f.project('别的项目');
  const page1 = await (await f.request('canvas-projects?q=夜景&limit=1')).json();
  expect(page1.items.map((item: { name: string }) => item.name)).toEqual(['夜景 3']);
  const next = 'canvas-projects?q=夜景&limit=1&cursor=' + page1.nextCursor;
  const page2 = await (await f.request(next)).json();
  expect(page2.items.map((item: { name: string }) => item.name)).toEqual(['夜景 2']);
  expect(page2.nextCursor).toBeNull();
  expect((await f.request(next, 'GET', undefined, 'bob')).status).toBe(400);
  expect((await f.request(next.replace('夜景', '别的'), 'GET')).status).toBe(400);
  expect((await f.request(projectPath, 'GET', undefined, 'bob')).status).toBe(404);
  expect((await f.request(firstPath, 'GET', undefined, 'bob')).status).toBe(404);
  expect((await f.request(firstPath, 'GET', undefined, 'anonymous')).status).toBe(401);
  expect(
    (
      await f.request(
        firstPath,
        'PATCH',
        { requestId: randomUUID(), baseRevision: 0, title: '坏' },
        'alice',
        'https://bad.invalid',
      )
    ).status,
  ).toBe(403);

  const second = await f.request('canvases', 'POST', {
    requestId: randomUUID(),
    projectId,
    title: '画布2',
  });
  const { canvasId: secondCanvasId } = await second.json();
  expect(second.status).toBe(201);
  const list = 'canvases?projectId=' + projectId + '&limit=1';
  const canvases = await (await f.request(list)).json();
  expect(canvases.items[0].id).toBe(firstCanvasId);
  expect(
    (await (await f.request(list + '&cursor=' + canvases.nextCursor)).json()).items[0].id,
  ).toBe(secondCanvasId);
  expect((await f.request(list, 'GET', undefined, 'bob')).status).toBe(404);

  const draw = {
    ...document([
      {
        id: 'group-1',
        type: 'canvasGroup',
        x: -2,
        y: 0,
        props: { groupWidth: 240, groupHeight: 120 },
      },
      node('n-text', 'text', { parentId: 'group-1', label: '标题' }),
      node('n-image', 'image', { textSourceIds: ['n-text'] }),
    ]),
    viewport: { x: -17, y: 8, zoom: 0.5 },
    businessBindings: [
      { id: 'edge', fromId: 'n-text', toId: 'n-image', role: 'prompt', enabled: true, order: 0 },
    ],
  };
  const commits = ['提交 A', '提交 B'].map((title) => ({
    requestId: randomUUID(),
    baseRevision: 0,
    title,
    document: draw,
  }));
  const writes = await Promise.all(commits.map((body) => f.request(firstPath, 'PATCH', body)));
  const success = writes.findIndex((response) => response.ok);
  expect(writes.map((response) => response.status).sort()).toEqual([200, 409]);
  const snapshot = await writes[success]!.json();
  expect(snapshot.revision).toBe(1);
  expect(await (await f.request(firstPath, 'PATCH', commits[success])).json()).toEqual(snapshot);
  expect(await (await f.request(firstPath)).json()).toMatchObject({
    title: snapshot.title,
    revision: 1,
    document: draw,
  });

  const archives = await Promise.all(
    [firstCanvasId, secondCanvasId].map((id) =>
      f.request('canvases/' + id, 'DELETE', { requestId: randomUUID() }),
    ),
  );
  expect(archives.map((response) => response.status).sort()).toEqual([200, 409]);
  expect(await (await archives.find((response) => !response.ok)!.json()).error.code).toBe(
    'LAST_ACTIVE_CANVAS',
  );
  const only = (await (await f.request(list)).json()).items[0].id;
  expect(only).toBe(archives[0]!.ok ? secondCanvasId : firstCanvasId);
  expect(await (await f.request(projectPath)).json()).toMatchObject({ defaultCanvasId: only });
  const archived = await f.request(projectPath, 'DELETE', { requestId: randomUUID() });
  expect(archived.status).toBe(200);
  expect(await (await f.request(list)).json()).toEqual({ items: [], nextCursor: null });
  expect(await (await f.request(firstPath)).json()).toMatchObject({
    document: draw,
    archivedAt: expect.any(String),
  });
  expect(
    (await f.request('canvases', 'POST', { requestId: randomUUID(), projectId, title: '已封存' }))
      .status,
  ).toBe(409);
});

it('lists canvas and active history activity without changing project timestamps or creation order', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const newest = await f.project();
  const updatedAt = '2026-11-20T00:00:00.000Z';
  const canvasAt = '2026-11-21T00:00:00.123Z';
  const completedAt = '2026-11-22T00:00:00.456Z';
  const ignoredAt = '2026-11-23T00:00:00.000Z';
  await f.pool.query('UPDATE mio_canvas_projects SET updated_at=$2 WHERE owner_id=$1', [
    f.ownerId,
    updatedAt,
  ]);
  await f.pool.query(
    `UPDATE mio_canvases SET updated_at=CASE WHEN id=$1 THEN $2::timestamptz ELSE '2026-11-19T00:00:00Z' END
     WHERE owner_id=$3`,
    [firstCanvasId, canvasAt, f.ownerId],
  );
  await f.pool.query(
    `INSERT INTO mio_canvases(id,owner_id,project_id,title,document,archived_at,updated_at)
     SELECT gen_random_uuid(),owner_id,project_id,title,document,$2,$2 FROM mio_canvases WHERE id=$1`,
    [firstCanvasId, ignoredAt],
  );
  const context = { projectId, contextType: 'canvas', contextId: firstCanvasId };
  const history = await f.history({ context, completedAt });
  await f.history({ context, completedAt: updatedAt });
  await f.history({ context, ownerId: f.otherId, completedAt: ignoredAt });
  const first = await (await f.request('canvas-projects?limit=1')).json();
  expect(first).toMatchObject({
    items: [{ id: newest.projectId, updatedAt, lastActivityAt: updatedAt }],
    nextCursor: expect.any(String),
  });
  const next = async () =>
    (await f.request('canvas-projects?limit=1&cursor=' + first.nextCursor)).json();
  expect(await next()).toMatchObject({
    items: [{ id: projectId, updatedAt, lastActivityAt: completedAt }],
    nextCursor: null,
  });
  await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [history.historyId],
  });
  expect((await next()).items).toMatchObject([
    { id: projectId, updatedAt, lastActivityAt: canvasAt },
  ]);
  const path = 'canvas-projects/' + projectId;
  const detail = await (await f.request(path)).json();
  expect(detail.updatedAt).toBe(updatedAt);
  expect(detail).not.toHaveProperty('lastActivityAt');
  const renamed = await f.request(path, 'PATCH', { requestId: randomUUID(), name: '新名称' });
  expect(renamed.status).toBe(200);
  expect(await renamed.json()).not.toHaveProperty('lastActivityAt');
});

it('enforces route-specific JSON byte limits and rejects old canvas write fields', async () => {
  const f = await canvasFixture();
  const project = await f.project();
  const path = 'canvases/' + project.firstCanvasId;
  const doc = (count: number) => document([node('n-text', 'text', { prompt: 'a'.repeat(count) })]);
  expect(
    (
      await f.request(path, 'PATCH', {
        requestId: randomUUID(),
        base_revision: 0,
        document: document(),
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await f.request(path, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: doc(2 * 1024 * 1024),
      })
    ).status,
  ).toBe(413);
  expect(
    (
      await f.request(path, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: doc(9000),
      })
    ).status,
  ).toBe(200);

  const results = path + '/nodes/n-text/results';
  const text = '画布AI'.repeat(2048);
  const first = await f.request(results, 'POST', {
    requestId: randomUUID(),
    expectedOutputVersion: 0,
    text,
  });
  expect(first.status).toBe(201);
  expect((await first.json()).outputVersion).toBe(1);

  const atLimit = { requestId: randomUUID(), expectedOutputVersion: 1, text };
  atLimit.text += 'x'.repeat(256 * 1024 - Buffer.byteLength(JSON.stringify(atLimit)));
  const oversized = await f.request(results, 'POST', { ...atLimit, text: atLimit.text + 'x' });
  expect(oversized.status).toBe(413);
  expect((await oversized.json()).error.code).toBe('BODY_TOO_LARGE');
  const second = await f.request(results, 'POST', atLimit);
  expect(second.status).toBe(201);
  expect((await second.json()).outputVersion).toBe(2);

  const history = await f.request(results);
  expect(history.status).toBe(200);
  expect(await history.json()).toMatchObject({
    outputVersion: 2,
    batches: [{ outputs: [{ text }] }, { outputs: [{ text: atLimit.text }] }],
  });

  const create = { requestId: randomUUID(), projectId: project.projectId, title: '画布2' };
  create.title += ' '.repeat(8 * 1024 + 1 - Buffer.byteLength(JSON.stringify(create)));
  const tooLarge = await f.request('canvases', 'POST', create);
  expect(tooLarge.status).toBe(413);
  expect((await tooLarge.json()).error.code).toBe('BODY_TOO_LARGE');
});

it('isolates archive cursors and purges an owned scope once, refusing unsettled work and the last active canvas', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const root = 'canvas-projects/' + projectId;
  const path = 'canvases/' + firstCanvasId;
  const key = () => ({ requestId: randomUUID() });
  const purge = path + '/purge';
  expect((await f.request(purge, 'POST', key(), 'bob')).status).toBe(404);
  expect((await f.request(purge, 'POST', key(), 'alice', 'https://bad.invalid')).status).toBe(403);
  expect((await f.request(purge, 'POST', { ...key(), confirm: true })).status).toBe(400);
  expect((await (await f.request(purge, 'POST', key())).json()).error.code).toBe(
    'LAST_ACTIVE_CANVAS',
  );
  const other = await (
    await f.request('canvases', 'POST', { ...key(), projectId, title: 'second' })
  ).json();
  const list = 'canvases?projectId=' + projectId + '&limit=1';
  const page = await (await f.request(list)).json();
  expect((await f.request(list + '&status=archived&cursor=' + page.nextCursor)).status).toBe(400);
  expect((await f.request('canvas-projects?status=all')).status).toBe(400);
  const taskId = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_canvas_executions(id,owner_id,canvas_id,node_id,node_generation,
    expected_output_version,prepared,used_inputs,status,can_recover)
    VALUES($1,$2,$3,'n',1,0,'{}','[]','running',false)`,
    [taskId, f.ownerId, firstCanvasId],
  );
  expect((await f.request(root + '/purge', 'POST', key())).status).toBe(409);
  await f.pool.query(
    "UPDATE mio_canvas_executions SET status='partial',can_recover=true WHERE id=$1",
    [taskId],
  );
  expect((await f.request(purge, 'POST', key())).status).toBe(409);
  await f.pool.query('UPDATE mio_canvas_executions SET recovery_until=now() WHERE id=$1', [taskId]);
  expect((await f.request(path, 'DELETE', key())).status).toBe(200);
  expect((await (await f.request(list + '&status=archived')).json()).items[0].id).toBe(
    firstCanvasId,
  );
  const request = key();
  const receipts = await Promise.all([1, 2].map(() => f.request(purge, 'POST', request)));
  for (const receipt of receipts) {
    expect(receipt.status).toBe(200);
    expect(await receipt.json()).toEqual({ id: firstCanvasId, purged: true });
  }
  expect((await f.request(purge, 'POST', key())).status).toBe(404);
  expect(
    (await f.request(path, 'PATCH', { ...key(), title: 'late', baseRevision: 0 })).status,
  ).toBe(404);
  expect(await (await f.request(root)).json()).toMatchObject({
    defaultCanvasId: other.canvasId,
    canvasOrderVersion: 3,
  });
  expect((await f.request(root, 'DELETE', key())).status).toBe(200);
  expect((await (await f.request('canvas-projects?status=archived')).json()).items[0].id).toBe(
    projectId,
  );
  expect((await (await f.request(list + '&status=archived')).json()).items[0].id).toBe(
    other.canvasId,
  );
  expect((await f.request(root + '/purge', 'POST', key())).status).toBe(200);
  expect((await f.request(root)).status).toBe(404);
});

it('preserves restorable snapshots, scopes deletion by canvas and fences pending copies', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const { canvasId } = await (
    await f.request('canvases', 'POST', { requestId: randomUUID(), projectId, title: 'other' })
  ).json();
  const first = await f.history({
    context: { projectId, contextType: 'canvas', contextId: firstCanvasId },
  });
  const second = await f.history({
    context: { projectId, contextType: 'canvas', contextId: canvasId },
  });
  const bin = await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [first.historyId],
  });
  const path = 'canvases/' + firstCanvasId;
  const purge = () => f.request(path + '/purge', 'POST', { requestId: randomUUID() });
  await f.store.operations.close();
  const pending = await f.request(path + '/copies', 'POST', { requestId: randomUUID() });
  expect(pending.status).toBe(202);
  expect((await purge()).status).toBe(409);
  const { operationId } = await pending.json();
  const worker = startCanvasOperations(f.pool, f.store.materialsInstalled);
  try {
    await expect
      .poll(async () => (await (await f.request('canvas-operations/' + operationId)).json()).status)
      .toBe('succeeded');
  } finally {
    await worker.close();
  }
  expect((await purge()).status).toBe(200);
  const restored = await f.call('/api/v1/recycle-bin/restores', {
    requestId: randomUUID(),
    batchIds: [bin.items[0]!.recycleBatchId],
  });
  expect(restored.status).toBe(200);
  const read = async (id: string) =>
    (
      await f.pool.query(
        'SELECT source_deleted,source_snapshot,state FROM mio_asset_history WHERE id=$1',
        [id],
      )
    ).rows[0];
  expect(await read(first.historyId)).toMatchObject({
    source_deleted: true,
    source_snapshot: first.input.sourceSnapshot,
    state: 'active',
  });
  expect((await read(second.historyId)).source_deleted).toBe(false);
});
