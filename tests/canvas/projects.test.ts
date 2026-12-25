import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createCanvasService } from '../../src/canvas/service.ts';
import { startCanvasOperations } from '../../src/canvas/operations.ts';
import { libraryFixture } from '../asset-library/fixture.ts';
import { canvasFixture, document, node, serveCanvas } from './fixture.ts';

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
  const firstPage = await f.request('canvas-projects?limit=1');
  expect(firstPage.headers.get('cache-control')).toBe('no-store');
  const first = await firstPage.json();
  expect(first).toMatchObject({
    items: [{ id: newest.projectId, updatedAt, lastActivityAt: updatedAt, coverUrl: null }],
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
  expect(detail).not.toHaveProperty('coverUrl');
  const renamed = await f.request(path, 'PATCH', { requestId: randomUUID(), name: '新名称' });
  expect(renamed.status).toBe(200);
  const updated = await renamed.json();
  expect(updated).not.toHaveProperty('lastActivityAt');
  expect(updated).not.toHaveProperty('coverUrl');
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

it.each(['archive', 'purge'])(
  'advances project activity after removing the latest canvas via %s exactly once',
  async (operation) => {
    const f = await canvasFixture();
    const { projectId, firstCanvasId } = await f.project();
    const key = () => ({ requestId: randomUUID() });
    const created = await f.request('canvases', 'POST', { ...key(), projectId, title: 'second' });
    expect(created.status).toBe(201);
    const old = '2020-01-01T00:00:00.000Z';
    const latest = '2020-01-02T00:00:00.000Z';
    await f.pool.query('UPDATE mio_canvas_projects SET updated_at=$2 WHERE id=$1', [
      projectId,
      old,
    ]);
    await f.pool.query(
      `UPDATE mio_canvases SET updated_at=CASE WHEN id=$1 THEN $2::timestamptz ELSE $3::timestamptz END
       WHERE project_id=$4`,
      [firstCanvasId, latest, old, projectId],
    );
    const read = async () => (await (await f.request('canvas-projects')).json()).items[0];
    expect(await read()).toMatchObject({ id: projectId, updatedAt: old, lastActivityAt: latest });
    const path = 'canvases/' + firstCanvasId;
    const body = key();
    const remove = () =>
      operation === 'archive'
        ? f.request(path, 'DELETE', body)
        : f.request(path + '/purge', 'POST', body);
    expect((await remove()).status).toBe(200);
    const after = await read();
    expect(after.updatedAt > latest).toBe(true);
    expect(after.lastActivityAt).toBe(after.updatedAt);
    expect((await remove()).status).toBe(200);
    if (operation === 'archive') expect((await f.request(path, 'DELETE', key())).status).toBe(200);
    expect(await read()).toEqual(after);
  },
);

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

it('signs only this page in bulk and falls back by input date and position without object reads', async () => {
  const f = await canvasFixture();
  await f.store.operations.close();
  const add = async (records: Parameters<typeof document>[0]) => {
    const project = await f.project();
    const saved = await f.request('canvases/' + project.firstCanvasId, 'PATCH', {
      requestId: randomUUID(),
      baseRevision: 0,
      document: document(records),
    });
    expect(saved.status).toBe(200);
    return project.projectId;
  };
  const video = await f.asset(f.ownerId, 'video/mp4');
  const outside = await add([node('outside-page', 'video', { assetId: video })]);
  const poster = await f.asset();
  await f.pool.query("UPDATE mio_assets SET source_etag='frozen' WHERE id=$1", [poster]);
  await f.pool.query(
    "INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id) VALUES($1,$2,'canvas_video_poster',$3)",
    [f.ownerId, poster, video],
  );
  const first = await f.asset();
  const later = await f.asset();
  const project = await add([
    node('earlier', 'image', { assetId: first }),
    node('later', 'image', { assetId: later }),
  ]);
  const third = await f.asset();
  const newest = await add([node('input', 'image', { assetId: third })]);
  await f.pool.query('UPDATE mio_assets SET created_at=now() WHERE id=ANY($1::uuid[])', [
    [first, later],
  ]);
  const query = vi.spyOn(f.store.pool, 'query');
  const sign = vi.spyOn(f.objects, 'originalUrl');
  const head = vi.spyOn(f.objects, 'head');
  const list = async () => (await (await f.request('canvas-projects?limit=2')).json()).items;
  expect(await list()).toMatchObject([
    { id: newest, coverUrl: expect.stringContaining('/mio/raw/' + third) },
    { id: project, coverUrl: expect.stringContaining('/mio/raw/' + later) },
  ]);
  expect(query).toHaveBeenCalledTimes(2);
  expect(sign).toHaveBeenCalledTimes(2);
  expect(head).not.toHaveBeenCalled();
  query.mockClear();
  sign.mockClear();
  const all = await (await f.request('canvas-projects')).json();
  expect(all.items[2]).toMatchObject({
    id: outside,
    coverUrl: expect.stringContaining('/mio/raw/' + poster),
  });
  expect(query).toHaveBeenCalledTimes(2);
  expect(sign).toHaveBeenCalledTimes(3);
  expect(head).not.toHaveBeenCalled();
  query.mockRestore();
  sign.mockRestore();
  head.mockRestore();
  await f.pool.query("UPDATE mio_assets SET created_at=now()-interval '1 day' WHERE id=$1", [
    later,
  ]);
  expect((await list())[1].coverUrl).toContain('/mio/raw/' + first);
  const metadata = await createCanvasService(f.store).projects(
    f.ownerId,
    { scope: 'metadata', limit: 2, after: null },
    null,
  );
  expect(metadata.items.map((item) => item.coverUrl)).toEqual([null, null]);
});

it('selects the current batch across active canvases and skips unavailable originals or thumbnails', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const first = 'canvases/' + firstCanvasId;
  const { canvasId } = await (
    await f.request('canvases', 'POST', { requestId: randomUUID(), projectId, title: '另一画布' })
  ).json();
  const second = 'canvases/' + canvasId;
  const recent = await f.asset();
  const image = await f.asset();
  const sibling = await f.asset();
  const fallback = await f.asset();
  const input = node('input', 'image', { assetId: fallback });
  const save = async (
    path: string,
    baseRevision: number,
    records: Parameters<typeof document>[0],
  ) =>
    f.request(path, 'PATCH', {
      requestId: randomUUID(),
      baseRevision,
      document: document(records),
    });
  expect((await save(first, 0, [node('out', 'image'), input])).status).toBe(200);
  expect((await save(second, 0, [node('out', 'image')])).status).toBe(200);
  const append = async (path: string, assetId: string, expectedOutputVersion = 0) => {
    const response = await f.request(path + '/nodes/out/results', 'POST', {
      requestId: randomUUID(),
      assetId,
      expectedOutputVersion,
    });
    expect(response.status).toBe(201);
    return response.json();
  };
  const { batch } = await append(first, image);
  const selected = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,asset_id)
      VALUES($1,$2,$3,'out',$4,1,$5)`,
    [selected, f.ownerId, firstCanvasId, batch.batchId, sibling],
  );
  await append(first, await f.asset(), 1);
  const switched = await f.request(first + '/nodes/out/current-result', 'PUT', {
    requestId: randomUUID(),
    resultId: selected,
    expectedOutputVersion: 2,
  });
  expect(switched.status).toBe(200);
  await append(second, recent);
  const cover = async () => (await (await f.request('canvas-projects')).json()).items[0].coverUrl;
  expect(await cover()).toContain('/mio/raw/' + recent);
  expect((await f.request(second, 'DELETE', { requestId: randomUUID() })).status).toBe(200);
  const key = 'mio/thumbnails/' + image + '.webp';
  await f.pool.query(
    `INSERT INTO mio_asset_thumbnails(asset_id,owner_id,thumbnail_key,content_type,size_bytes,width,height)
      VALUES($1,$2,$3,'image/webp',42,480,240)`,
    [image, f.ownerId, key],
  );
  expect(await cover()).toBe('https://cos.invalid/' + key + '?inline=image%2Fwebp');
  await f.pool.query(
    "INSERT INTO mio_asset_gc_objects(object_key,owner_id,state) VALUES($1,$2,'pending')",
    [key, f.ownerId],
  );
  expect(await cover()).toMatch(new RegExp('/mio/raw/' + image + '/.+[?]inline=image%2Fpng$'));
  await f.pool.query(
    `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state)
     SELECT raw_key,owner_id,'deleting' FROM mio_assets WHERE id=$1`,
    [image],
  );
  expect(await cover()).toContain('/mio/raw/' + sibling);
  expect((await save(first, 1, [input])).status).toBe(200);
  expect(await cover()).toContain('/mio/raw/' + fallback);
  expect((await save(first, 2, [])).status).toBe(200);
  expect(await cover()).toBeNull();
});

it('uses ready video posters ahead of frozen thumbnails, never a preview or the video original', async () => {
  const library = await libraryFixture(true);
  // Previously computed posters remain usable after disabling the worker.
  const f = {
    ...library,
    ...(await serveCanvas(library.database.url, library.actor, library.otherId, false, library)),
  };
  await f.store.operations.close();
  const { firstCanvasId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const video = await f.asset(f.ownerId, 'video/mp4');
  const fallback = await f.asset();
  const saved = await f.request(path, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 0,
    document: document([node('clip', 'video'), node('ref', 'image', { assetId: fallback })]),
  });
  expect(saved.status).toBe(200);
  const result = await f.request(path + '/nodes/clip/results', 'POST', {
    requestId: randomUUID(),
    expectedOutputVersion: 0,
    assetId: video,
  });
  expect(result.status).toBe(201);
  const cover = async () => (await (await f.request('canvas-projects')).json()).items[0].coverUrl;
  expect(await cover()).toContain('/mio/raw/' + fallback);
  const preview = await f.asset(f.ownerId, 'video/mp4');
  const thumbnail = await f.asset(f.ownerId, 'image/webp');
  await f.pool.query("UPDATE mio_assets SET source_etag='frozen' WHERE id=ANY($1::uuid[])", [
    [thumbnail, preview],
  ]);
  await f.pool.query(
    `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
     VALUES ($1,$2,'canvas_video_thumbnail',$4),($1,$3,'canvas_video_preview',$4)`,
    [f.ownerId, thumbnail, preview, video],
  );
  const poster = await f.asset(f.ownerId, 'image/jpeg');
  const job = randomUUID();
  await f.pool.query(
    `WITH job AS (
       INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,
         profile,state,attempt,attempt_id,command_id) VALUES(
         $1,$2,gen_random_uuid(),'fixture','video.derivatives','{"profile":"poster"}',$3,
         'standard-media','running',1,gen_random_uuid(),gen_random_uuid()) RETURNING id
     )
     INSERT INTO mio_media_files(asset_id,job_id,name,role,object_key,size_bytes,etag,sha256,content_type)
     SELECT a.id,j.id,'poster.jpg','poster',a.raw_key,a.size_bytes,'etag','sha256',a.content_type
     FROM job j CROSS JOIN mio_assets a WHERE a.id=$4`,
    [job, f.ownerId, JSON.stringify([{ assetId: video }]), poster],
  );
  expect(await cover()).toContain('/mio/raw/' + thumbnail);
  await f.pool.query("UPDATE mio_media_jobs SET state='succeeded' WHERE id=$1", [job]);
  const query = vi.spyOn(f.store.pool, 'query');
  expect(await cover()).toContain('/mio/raw/' + poster);
  expect(query).toHaveBeenCalledTimes(2);
  query.mockRestore();
  const collect = (id: string) =>
    f.pool.query(
      `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state)
     SELECT raw_key,owner_id,'deleted' FROM mio_assets WHERE id=$1`,
      [id],
    );
  await collect(poster);
  expect(await cover()).toContain('/mio/raw/' + thumbnail);
  await collect(thumbnail);
  expect(await cover()).toContain('/mio/raw/' + fallback);
  await collect(fallback);
  expect(await cover()).toBeNull();
});

it('counts manual result writes and changed selections, preserving document revision and replay semantics', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const key = () => ({ requestId: randomUUID() });
  expect(
    (
      await f.request(path, 'PATCH', {
        ...key(),
        baseRevision: 0,
        document: document([node('txt', 'text')]),
      })
    ).status,
  ).toBe(200);
  const out = path + '/nodes/txt';
  const old = '2000-01-01T00:00:00.000Z';
  await f.pool.query('UPDATE mio_canvas_projects SET updated_at=$2 WHERE id=$1', [projectId, old]);
  const reset = () =>
    f.pool.query('UPDATE mio_canvases SET updated_at=$2 WHERE id=$1', [firstCanvasId, old]);
  const activity = async () =>
    (await (await f.request('canvas-projects')).json()).items[0].lastActivityAt;
  await reset();
  const body = { ...key(), expectedOutputVersion: 0, text: '第一次' };
  const add = await f.request(out + '/results', 'POST', body);
  expect(add.status).toBe(201);
  const { currentResultId: resultId } = await add.json();
  expect(await activity()).not.toBe(old);
  await reset();
  expect((await f.request(out + '/results', 'POST', body)).status).toBe(201);
  const select = (expectedOutputVersion: number) =>
    f.request(out + '/current-result', 'PUT', { ...key(), expectedOutputVersion, resultId });
  expect((await select(1)).status).toBe(200);
  expect(await activity()).toBe(old);
  expect(
    (
      await f.request(out + '/results', 'POST', {
        ...key(),
        text: '第二次',
        expectedOutputVersion: 1,
      })
    ).status,
  ).toBe(201);
  await reset();
  expect((await select(2)).status).toBe(200);
  expect(await activity()).not.toBe(old);
  expect((await (await f.request(path)).json()).revision).toBe(1);
});
