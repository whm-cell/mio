import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { lockAssetOwner } from '../../src/asset-library/references.ts';
import { startCanvasDerivatives } from '../../src/canvas/derivatives.ts';
import { holdCanvasResultAssets } from '../../src/canvas/result-holders.ts';
import { canvasFixture, document, node } from './fixture.ts';

it('reads the U1 canvas context, reuses results across canvases, and preserves four outputs after U1 deletion', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const otherCanvas = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const nodePath = path + '/nodes/output/results';
  const historyPath = path + '/generation-history';
  const unrelated = await f.history();
  const businessTaskId = randomUUID();
  const context = { projectId, contextType: 'canvas' as const, contextId: firstCanvasId };
  const outputs: Awaited<ReturnType<typeof f.history>>[] = [];
  for (let outputIndex = 0; outputIndex < 4; outputIndex++)
    outputs.push(await f.history({ businessTaskId, outputIndex, context }));
  for (const id of [firstCanvasId, otherCanvas.firstCanvasId]) {
    expect(
      (
        await f.request('canvases/' + id, 'PATCH', {
          requestId: randomUUID(),
          baseRevision: 0,
          document: document([node('output', 'image')]),
        })
      ).status,
    ).toBe(200);
  }
  // Seed one settled four-image batch. The storage and U1 deletion use the real media database.
  await f.transaction(async (client) => {
    const batch = randomUUID();
    const resultIds = outputs.map(() => randomUUID());
    await lockAssetOwner(client, f.ownerId);
    await client.query(
      "INSERT INTO mio_canvas_result_batches(id,owner_id,canvas_id,node_id) VALUES($1,$2,$3,'output')",
      [batch, f.ownerId, firstCanvasId],
    );
    await client.query(
      `INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,asset_id)
      SELECT r,$1,$2,'output',$3,ordinal-1,a
      FROM unnest($4::uuid[],$5::uuid[]) WITH ORDINALITY as output(r,a,ordinal)`,
      [f.ownerId, firstCanvasId, batch, resultIds, outputs.map((entry) => entry.input.assetId)],
    );
    await client.query(
      "UPDATE mio_canvas_nodes SET output_version=1,current_result_id=$2 WHERE canvas_id=$1 AND node_id='output'",
      [firstCanvasId, resultIds[0]],
    );
    await holdCanvasResultAssets(client, f.ownerId, [firstCanvasId]);
  });
  const globalView = async () => (await f.call('/api/v1/asset-history')).json();
  const canvasView = async (suffix = '') => (await f.request(historyPath + suffix)).json();
  const batchBefore = await (await f.request(nodePath)).json();
  expect(batchBefore.batches[0].outputs).toHaveLength(4);
  const contextHistory = await canvasView();
  expect(contextHistory.items).toHaveLength(4);
  expect((await globalView()).items).toEqual(expect.arrayContaining(contextHistory.items));
  expect(contextHistory.items.map((entry: { historyId: string }) => entry.historyId)).not.toContain(
    unrelated.historyId,
  );
  const first = await canvasView('?mediaType=image&limit=1');
  const second = await canvasView('?mediaType=image&limit=1&cursor=' + first.nextCursor);
  expect(second.items[0].historyId).not.toBe(first.items[0].historyId);
  const historyQuery = '?mediaType=image&limit=1&cursor=';
  const unscoped = await (await f.call('/api/v1/asset-history?mediaType=image&limit=1')).json();
  expect((await f.request(historyPath + historyQuery + unscoped.nextCursor)).status).toBe(400);
  expect(
    (
      await f.request(
        'canvases/' +
          otherCanvas.firstCanvasId +
          '/generation-history' +
          historyQuery +
          first.nextCursor,
      )
    ).status,
  ).toBe(400);
  expect((await f.call('/api/v1/asset-history' + historyQuery + first.nextCursor)).status).toBe(
    400,
  );
  expect((await f.request(historyPath, 'GET', undefined, 'bob')).status).toBe(404);

  const picked = outputs[0]!;
  const result = await f.request(
    'canvases/' + otherCanvas.firstCanvasId + '/nodes/output/results',
    'POST',
    {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      assetId: picked.input.assetId,
    },
  );
  expect(result.status).toBe(201);
  expect((await globalView()).items).toHaveLength(5);
  const deletion = await f.call('/api/v1/asset-history/deletions', {
    requestId: randomUUID(),
    historyIds: [picked.historyId],
  });
  expect(deletion.status).toBe(200);
  const { recycleBatchId } = (await deletion.json()).items[0];
  expect((await canvasView()).items).toHaveLength(3);
  expect((await globalView()).items).toHaveLength(4);
  expect(await (await f.request(nodePath)).json()).toEqual(batchBefore);
  // U3 owns the restore endpoint. Seed its restored persistent state to verify both U1 views.
  await f.transaction(async (client) => {
    await lockAssetOwner(client, f.ownerId);
    await client.query(
      "UPDATE mio_asset_history SET state='active',recycle_batch_id=NULL WHERE id=$1 AND recycle_batch_id=$2",
      [picked.historyId, recycleBatchId],
    );
    await client.query(
      "INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id) VALUES($1,$2,'history',$3)",
      [f.ownerId, picked.input.assetId, picked.historyId],
    );
    await client.query("UPDATE mio_recycle_batches SET state='restored' WHERE id=$1", [
      recycleBatchId,
    ]);
    await client.query(
      "DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='recycle_batch' AND holder_id=$2",
      [f.ownerId, recycleBatchId],
    );
  });
  expect(await canvasView()).toEqual(contextHistory);
  expect((await globalView()).items).toEqual(expect.arrayContaining(contextHistory.items));
  expect(await (await f.request(nodePath)).json()).toEqual(batchBefore);
});

it('imports complete ordered selections atomically and dispatches a large video canvas intent once', async () => {
  const f = await canvasFixture(true);
  const assetId = await f.asset(f.ownerId, 'video/mp4');
  const size = 21 * 1024 * 1024;
  await f.pool.query('UPDATE mio_assets SET size_bytes=$2 WHERE id=$1', [assetId, size]);
  const video = await f.history({ assetId, mediaType: 'video' });
  const recycled = await f.history();
  const foreign = await f.history({ ownerId: f.otherId });
  const libraryItemId = randomUUID();
  await f.pool.query(
    `WITH item AS (
      INSERT INTO mio_personal_items(id,owner_id,name,asset_id,media_type,source)
      VALUES($1,$2,'已保存副本',$3,'video','{}') RETURNING id
    )
    INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
    SELECT $2,$3,'personal_item',id::text FROM item`,
    [libraryItemId, f.ownerId, assetId],
  );
  expect(
    (
      await f.call('/api/v1/asset-history/deletions', {
        requestId: randomUUID(),
        historyIds: [recycled.historyId],
      })
    ).status,
  ).toBe(200);
  const history = (historyId: string) => ({ type: 'history', historyId });
  const chosen = [history(video.historyId), { type: 'libraryItem', libraryItemId }];
  const input = { requestId: randomUUID(), projectName: '素材画布', items: chosen };
  const send = (body: unknown) => f.request('canvas-project-imports', 'POST', body);
  const counts = async () =>
    (
      await f.pool.query(
        `SELECT (SELECT count(*)::int FROM mio_canvas_projects) AS projects,
      (SELECT count(*)::int FROM mio_canvases) AS canvases,
      (SELECT count(*)::int FROM mio_canvas_nodes) AS nodes,
      (SELECT count(*)::int FROM mio_canvas_results) AS results,
      (SELECT count(*)::int FROM mio_asset_holders WHERE holder_type LIKE 'canvas:%') AS holds,
      (SELECT count(*)::int FROM mio_canvas_derivatives) AS derivatives`,
      )
    ).rows[0];
  const before = await counts();
  expect((await send({ ...input, items: [chosen[0], history(recycled.historyId)] })).status).toBe(
    409,
  );
  expect((await send({ ...input, items: [chosen[0], history(foreign.historyId)] })).status).toBe(
    404,
  );
  expect((await send({ ...input, items: [chosen[0], history(randomUUID())] })).status).toBe(404);
  expect((await send({ ...input, items: [chosen[0], chosen[0]] })).status).toBe(400);
  expect((await send({ ...input, targetProjectId: randomUUID() })).status).toBe(400);
  expect(
    (await send({ ...input, items: Array.from({ length: 201 }, () => history(randomUUID())) }))
      .status,
  ).toBe(400);
  expect(await counts()).toEqual(before);

  const responses = await Promise.all([send(input), send(input)]);
  expect(responses.map(({ status }) => status)).toEqual([201, 201]);
  const [imported, replayed] = await Promise.all(responses.map((response) => response.json()));
  expect(replayed).toEqual(imported);
  expect(imported).toEqual({
    projectId: expect.any(String),
    canvasId: expect.any(String),
    inputToNode: chosen.map((item) => ({ ...item, nodeId: expect.any(String) })),
  });
  expect(new Set(imported.inputToNode.map((item: { nodeId: string }) => item.nodeId)).size).toBe(2);
  expect((await send({ ...input, projectName: 'changed' })).status).toBe(409);
  expect(await counts()).toEqual({
    projects: 1,
    canvases: 1,
    nodes: 2,
    results: 2,
    holds: 2,
    derivatives: 1,
  });
  const importedCanvas = await (await f.request('canvases/' + imported.canvasId)).json();
  expect(importedCanvas).toMatchObject({
    projectId: imported.projectId,
    title: '画布1',
    document: {
      records: [
        { x: 0, y: 0, props: { nodeType: 'video' } },
        { x: 320, y: 0, props: { nodeType: 'video' } },
      ],
    },
    nodeStates: [
      { outputVersion: 1, currentResult: { assetId } },
      { outputVersion: 1, currentResult: { assetId } },
    ],
  });
  expect((await (await f.call('/api/v1/asset-history')).json()).items).toHaveLength(1);
  expect(
    (await (await f.request('canvases/' + imported.canvasId + '/generation-history')).json()).items,
  ).toEqual([]);

  const admissions: unknown[] = [];
  const derivativeJobId = randomUUID();
  const scheduler = startCanvasDerivatives(f.store, {
    async create(actor, request) {
      admissions.push({ actor, request });
      return { job: { jobId: derivativeJobId } };
    },
  });
  try {
    await expect
      .poll(
        async () =>
          (
            await f.pool.query(
              'SELECT job_id FROM mio_canvas_derivatives WHERE owner_id=$1 AND asset_id=$2',
              [f.ownerId, assetId],
            )
          ).rows[0]?.job_id,
      )
      .toBe(derivativeJobId);
    expect((await send(input)).status).toBe(201);
    expect(admissions).toEqual([
      {
        actor: { userId: f.ownerId, sessionId: 'canvas-derivatives' },
        request: {
          requestId: expect.any(String),
          operation: 'video.derivatives',
          inputs: [{ assetId }],
          parameters: { profile: 'canvas' },
        },
      },
    ]);
  } finally {
    await scheduler.close();
  }
});

it('accepts the full 200-item mixed history and personal library selection', async () => {
  const f = await canvasFixture();
  const still = await f.history();
  const videoAsset = await f.asset(f.ownerId, 'video/mp4');
  const video = await f.history({ assetId: videoAsset, mediaType: 'video' });
  const audio = await f.asset(f.ownerId, 'audio/mpeg');
  const { rows } = await f.pool.query<{ id: string }>(
    `WITH entries AS (
      INSERT INTO mio_personal_items(owner_id,name,asset_id,media_type,source)
      SELECT $1,'音频 '||i,$2,'audio','{}' FROM generate_series(1,198) i RETURNING id
    ), holds AS (
      INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      SELECT $1,$2,'personal_item',id::text FROM entries
    ) SELECT id FROM entries ORDER BY id`,
    [f.ownerId, audio],
  );
  const items = [
    { type: 'history', historyId: still.historyId },
    { type: 'history', historyId: video.historyId },
    ...rows.map(({ id }) => ({ type: 'libraryItem', libraryItemId: id })),
  ];
  const response = await f.request('canvas-project-imports', 'POST', {
    requestId: randomUUID(),
    projectName: '完整混合选择',
    items,
  });
  expect(response.status).toBe(201);
  const imported = await response.json();
  expect(imported.inputToNode).toHaveLength(200);
  expect(new Set(imported.inputToNode.map((item: { nodeId: string }) => item.nodeId)).size).toBe(
    200,
  );
  const canvas = await (await f.request('canvases/' + imported.canvasId)).json();
  expect(
    canvas.document.records.map((row: { props: { nodeType: string } }) => row.props.nodeType),
  ).toEqual(['image', 'video', ...Array<string>(198).fill('audio')]);
  expect(
    (
      await f.pool.query('SELECT 1 FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2', [
        f.ownerId,
        'canvas:' + imported.canvasId,
      ])
    ).rowCount,
  ).toBe(200);
});
