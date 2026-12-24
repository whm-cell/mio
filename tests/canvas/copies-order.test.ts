import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { canvasFixture, document, node } from './fixture.ts';

it('serializes versioned ordering against complete membership and replays a concurrent request', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const project = 'canvas-projects/' + projectId;
  const canvasList = 'canvases?projectId=' + projectId;
  const write = (body: unknown) => f.request(project + '/canvas-order', 'PUT', body);
  const version = async () => (await (await f.request(project)).json()).canvasOrderVersion;
  expect(await version()).toBe(0);
  const added = await f.request('canvases', 'POST', {
    requestId: randomUUID(),
    projectId,
    title: '画布2',
  });
  const { canvasId } = await added.json();
  const foreign = await f.project('隔离项目', 'bob');
  expect(await version()).toBe(1);
  const originalPage = await (await f.request(canvasList + '&limit=1')).json();
  expect(originalPage.items[0].id).toBe(firstCanvasId);
  const body = {
    requestId: randomUUID(),
    expectedOrderVersion: 1,
    canvasIds: [canvasId, firstCanvasId],
  };
  expect((await write({ ...body, canvasIds: [canvasId, foreign.firstCanvasId] })).status).toBe(409);
  expect((await write({ ...body, canvasIds: [canvasId] })).status).toBe(409);
  expect((await write({ ...body, canvasIds: [canvasId, canvasId] })).status).toBe(400);
  const responses = await Promise.all([write(body), write(body)]);
  expect(responses.map(({ status }) => status)).toEqual([200, 200]);
  const ordered = { projectId, canvasOrderVersion: 2, canvasIds: [canvasId, firstCanvasId] };
  expect(await Promise.all(responses.map((response) => response.json()))).toEqual([
    ordered,
    ordered,
  ]);
  expect((await (await f.request(project)).json()).defaultCanvasId).toBe(canvasId);
  const stalePage = await f.request(canvasList + '&limit=1&cursor=' + originalPage.nextCursor);
  expect(stalePage.status).toBe(409);
  expect((await stalePage.json()).error.code).toBe('CANVAS_ORDER_VERSION_CONFLICT');
  const first = await (await f.request(canvasList + '&limit=1')).json();
  expect(first.items[0].id).toBe(canvasId);
  const next = await (await f.request(canvasList + '&limit=1&cursor=' + first.nextCursor)).json();
  expect(next.items[0].id).toBe(firstCanvasId);
  expect((await write({ ...body, requestId: randomUUID() })).status).toBe(409);
  expect((await write({ ...body, canvasIds: [firstCanvasId, canvasId] })).status).toBe(409);

  const nextVersion = { ...body, expectedOrderVersion: 2, canvasIds: [firstCanvasId, canvasId] };
  const racing = await Promise.all([
    write({ ...nextVersion, requestId: randomUUID() }),
    write({ ...nextVersion, requestId: randomUUID() }),
  ]);
  expect(racing.map(({ status }) => status).sort()).toEqual([200, 409]);
  const third = await (
    await f.request('canvases', 'POST', { requestId: randomUUID(), projectId, title: '末尾' })
  ).json();
  expect(await version()).toBe(4);
  expect(
    (await (await f.request(canvasList)).json()).items.map((row: { id: string }) => row.id),
  ).toEqual([firstCanvasId, canvasId, third.canvasId]);
  expect(
    (await f.request('canvases/' + canvasId, 'DELETE', { requestId: randomUUID() })).status,
  ).toBe(200);
  expect(await version()).toBe(5);
  expect((await write({ ...body, requestId: randomUUID(), expectedOrderVersion: 5 })).status).toBe(
    409,
  );
  expect(await (await write(body)).json()).toEqual(ordered);
});

it('copies saved own projects and canvases once per request with independent current results and positions', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project('复制作品');
  const projectPath = 'canvas-projects/' + projectId;
  const source = 'canvases/' + firstCanvasId;
  const { canvasId: secondId } = await (
    await f.request('canvases', 'POST', {
      requestId: randomUUID(),
      projectId,
      title: '画布2',
    })
  ).json();
  expect(
    (
      await f.request(projectPath + '/canvas-order', 'PUT', {
        requestId: randomUUID(),
        expectedOrderVersion: 1,
        canvasIds: [secondId, firstCanvasId],
      })
    ).status,
  ).toBe(200);
  const first = await f.history();
  const current = await f.history();
  const draw = document([
    node('main', 'image', { attachments: [{ assetId: first.input.assetId }] }),
  ]);
  expect(
    (await f.request(source, 'PATCH', { requestId: randomUUID(), baseRevision: 0, document: draw }))
      .status,
  ).toBe(200);
  const append = async (expectedOutputVersion: number, assetId: string) => {
    const response = await f.request(source + '/nodes/main/results', 'POST', {
      requestId: randomUUID(),
      expectedOutputVersion,
      assetId,
    });
    expect(response.status).toBe(201);
    return response.json();
  };
  await append(0, first.input.assetId);
  const selected = await append(1, current.input.assetId);

  const copy = async (path: string) => {
    const body = { requestId: randomUUID() };
    expect((await f.request(path, 'POST', body, 'bob')).status).toBe(404);
    const responses = await Promise.all([
      f.request(path, 'POST', body),
      f.request(path, 'POST', body),
    ]);
    expect(responses.map(({ status }) => status)).toEqual([202, 202]);
    const accepted = await responses[0]!.json();
    expect(await responses[1]!.json()).toEqual(accepted);
    const op = 'canvas-operations/' + accepted.operationId;
    expect((await f.request(op, 'GET', undefined, 'bob')).status).toBe(404);
    const read = async () => (await f.request(op)).json();
    await expect.poll(async () => (await read()).status, { timeout: 6000 }).toBe('succeeded');
    expect(await (await f.request(path, 'POST', body)).json()).toEqual(accepted);
    return read();
  };

  const copiedProject = await copy(projectPath + '/copies');
  expect(copiedProject.kind).toBe('projectCopy');
  expect(copiedProject.result.projectId).not.toEqual(projectId);
  const destination = await (
    await f.request('canvases?projectId=' + copiedProject.result.projectId)
  ).json();
  expect(destination.items.map(({ title }: { title: string }) => title)).toEqual([
    '画布2',
    '画布1',
  ]);
  expect(destination.items[0].id).toBe(copiedProject.result.canvasId);
  const copiedCanvas = await copy(source + '/copies');
  expect(copiedCanvas.kind).toBe('canvasCopy');
  expect(copiedCanvas.result.projectId).toBe(projectId);
  expect(copiedCanvas.result.canvasId).not.toBe(firstCanvasId);
  for (const id of [destination.items[1].id, copiedCanvas.result.canvasId]) {
    const path = 'canvases/' + id;
    expect((await (await f.request(path)).json()).document).toEqual(draw);
    const result = await (await f.request(path + '/nodes/main/results')).json();
    expect(result).toMatchObject({
      outputVersion: 1,
      batches: [{ usedInputs: [], outputs: [{ index: 0, assetId: current.input.assetId }] }],
    });
    expect(result.currentResultId).not.toEqual(selected.currentResultId);
    expect(result.batches[0].batchId).not.toBe(selected.batch.batchId);
    expect(
      (
        await f.pool.query('SELECT 1 FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2', [
          f.ownerId,
          'canvas:' + id,
        ])
      ).rowCount,
    ).toBe(2);
  }
  expect((await (await f.call('/api/v1/asset-history')).json()).items).toHaveLength(2);
  expect((await f.pool.query('SELECT 1 FROM mio_assets')).rowCount).toBe(2);
  expect((await f.pool.query('SELECT 1 FROM mio_canvas_operations')).rowCount).toBe(2);
});

it('updates project activity only for a changed manual order', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const { canvasId } = await (
    await f.request('canvases', 'POST', { requestId: randomUUID(), projectId, title: '补充' })
  ).json();
  const old = '2000-01-01T00:00:00.000Z';
  await f.pool.query('UPDATE mio_canvas_projects SET updated_at=$2 WHERE id=$1', [projectId, old]);
  await f.pool.query('UPDATE mio_canvases SET updated_at=$2 WHERE project_id=$1', [projectId, old]);
  const activity = async () =>
    (await (await f.request('canvas-projects')).json()).items[0].lastActivityAt;
  const order = (expectedOrderVersion: number, canvasIds: string[]) =>
    f.request('canvas-projects/' + projectId + '/canvas-order', 'PUT', {
      requestId: randomUUID(),
      expectedOrderVersion,
      canvasIds,
    });
  expect((await order(1, [firstCanvasId, canvasId])).status).toBe(200);
  expect(await activity()).toBe(old);
  expect((await order(2, [canvasId, firstCanvasId])).status).toBe(200);
  expect(await activity()).not.toBe(old);
});
