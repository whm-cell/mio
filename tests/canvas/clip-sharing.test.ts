import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { checkCanvasSchema, migrateCanvasSchema } from '../../src/canvas/schema.ts';
import { canvasFixture, document, node } from './fixture.ts';

it('upgrades the four-kind constraint in place and preserves existing documents', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const saved = document([node('old', 'text', { prompt: '已有节点' })]);
  await f.pool.query(`ALTER TABLE mio_canvas_nodes
    DROP CONSTRAINT mio_canvas_nodes_node_type_check,
    ADD CONSTRAINT mio_canvas_nodes_node_type_check CHECK(node_type IN ('text','image','video','audio'))`);
  const write = await f.request(path, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 0,
    document: saved,
  });
  expect(write.status).toBe(200);
  await expect(checkCanvasSchema(f.pool)).rejects.toThrow('CANVAS_SCHEMA: invalid node type');
  await migrateCanvasSchema(f.database.url);
  expect(await checkCanvasSchema(f.pool)).toBe(true);
  expect(await (await f.request(path)).json()).toMatchObject({ revision: 1, document: saved });

  const extended = document([
    ...saved.records,
    node('empty', 'clip', { clip: { sources: [], segments: [] } }),
  ]);
  const edit = await f.request(path, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 1,
    document: extended,
  });
  expect(edit.status).toBe(200);
  await migrateCanvasSchema(f.database.url);
  expect(await (await f.request(path)).json()).toMatchObject({ revision: 2, document: extended });
  await expect(
    f.pool.query("UPDATE mio_canvas_nodes SET node_type='unknown' WHERE canvas_id=$1", [
      firstCanvasId,
    ]),
  ).rejects.toMatchObject({ code: '23514', constraint: 'mio_canvas_nodes_node_type_check' });
});

it('keeps private clip edits in owner copies and projects only ordinary nodes into shares and imports', async () => {
  const f = await canvasFixture();
  const { firstCanvasId, projectId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const image = await f.asset();
  const video = await f.asset(f.ownerId, 'video/mp4');
  const draft = {
    ...document([
      node('source', 'image', { assetId: image }),
      node('edit', 'clip', {
        referenceInputs: [{ sourceId: 'source', slot: 0, manual: true }],
        clip: {
          sources: [{ sourceId: 'source', key: image }],
          segments: [
            {
              id: 'still',
              sourceId: 'source',
              type: 'image',
              track: 'V1',
              start: 0,
              duration: 3,
              offset: 0,
            },
            {
              id: 'caption',
              sourceId: null,
              type: 'subtitle',
              track: 'S1',
              start: 1,
              duration: 2,
              text: '未发布字幕',
            },
          ],
          trackSettings: {},
        },
      }),
      node('prompt', 'text'),
      node('final', 'video'),
    ]),
    businessBindings: [
      { id: 'private', fromId: 'source', toId: 'edit', role: 'reference', enabled: true, order: 0 },
      { id: 'public', fromId: 'prompt', toId: 'source', role: 'prompt', enabled: true, order: 0 },
    ],
  };
  const save = await f.request(path, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 0,
    document: draft,
  });
  expect(save.status).toBe(200);
  const append = await f.request(path + '/nodes/final/results', 'POST', {
    requestId: randomUUID(),
    expectedOutputVersion: 0,
    assetId: video,
  });
  expect(append.status).toBe(201);
  const { currentResultId } = await append.json();

  const clone = async (route: string, cookie: string) => {
    const response = await f.request(route, 'POST', { requestId: randomUUID() }, cookie);
    expect(response.status).toBe(202);
    const { operationId } = await response.json();
    const read = async () =>
      (await f.request('canvas-operations/' + operationId, 'GET', undefined, cookie)).json();
    await expect.poll(async () => (await read()).status, { timeout: 6000 }).toBe('succeeded');
    const { canvasId } = (await read()).result;
    expect(canvasId).not.toBe(firstCanvasId);
    return (await f.request('canvases/' + canvasId, 'GET', undefined, cookie)).json();
  };
  for (const route of [path + '/copies', 'canvas-projects/' + projectId + '/copies']) {
    const copied = await clone(route, 'alice');
    expect(copied.document).toEqual(draft);
    expect(copied.nodeStates).toContainEqual(
      expect.objectContaining({ nodeId: 'edit', currentResult: null, outputVersion: 0 }),
    );
    const { rows } = await f.pool.query(
      'SELECT node_id,asset_id FROM mio_canvas_inputs WHERE canvas_id=$1',
      [copied.id],
    );
    expect(rows).toEqual([{ node_id: 'source', asset_id: image }]);
  }

  const shared = await f.request(path + '/share', 'PUT', {
    requestId: randomUUID(),
    enabled: true,
  });
  expect(shared.status).toBe(200);
  const url = 'canvas-shares/' + (await shared.json()).token;
  const anonymous = await f.request(url, 'GET', undefined, 'anonymous');
  expect(anonymous.status).toBe(200);
  const snapshot = await anonymous.json();
  expect(snapshot.document).toEqual({
    ...document([
      node('item-1', 'image', { assetId: image }),
      node('item-2', 'text'),
      node('item-3', 'video'),
    ]),
    businessBindings: [
      { id: 'edge-1', fromId: 'item-2', toId: 'item-1', role: 'prompt', enabled: true, order: 0 },
    ],
  });
  expect(snapshot.nodeStates).toEqual([
    { nodeId: 'item-1', currentResultId: null, outputs: [] },
    { nodeId: 'item-2', currentResultId: null, outputs: [] },
    {
      nodeId: 'item-3',
      currentResultId,
      outputs: [{ index: 0, resultId: currentResultId, assetId: video }],
    },
  ]);
  expect(JSON.stringify(snapshot)).not.toContain('未发布字幕');
  expect((await f.request(url + '/assets/' + video, 'GET', undefined, 'anonymous')).status).toBe(
    200,
  );
  const imported = await clone(url + '/imports', 'bob');
  expect(imported.document).toEqual(snapshot.document);
  expect(imported.nodeStates).toMatchObject([
    { nodeId: 'item-1', currentResult: null },
    { nodeId: 'item-2', currentResult: null },
    { nodeId: 'item-3', currentResult: { assetId: video } },
  ]);
  expect(imported.nodeStates[2].currentResultId).not.toBe(currentResultId);
  const grants = await f.pool.query(
    'SELECT asset_id FROM mio_canvas_granted_assets WHERE canvas_id=$1',
    [imported.id],
  );
  expect(grants.rows.map((row) => row.asset_id).sort()).toEqual([image, video].sort());
});
