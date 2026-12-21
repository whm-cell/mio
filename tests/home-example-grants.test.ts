import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { AccountDomainStore } from '../src/account-deletion/domain-store.ts';
import { createMediaAssetGc } from '../src/assets/gc.ts';
import { copyGrantedProject, copyOwnCanvas } from '../src/canvas/copy-store.ts';
import { lockCanvasOwners } from '../src/canvas/granted-assets.ts';
import { holdCanvasResultAssets } from '../src/canvas/result-holders.ts';
import { readNodeResults } from '../src/canvas/results.ts';
import { cleanupRetired } from '../src/home-examples/cleanup.ts';
import { HOME_EXAMPLE_OWNER_ID as system } from '../src/home-examples/contracts.ts';
import { runNextExample } from '../src/home-examples/jobs.ts';
import { clearExample, enqueuePublish } from '../src/home-examples/slots.ts';
import { canvasFixture, document, node } from './canvas/fixture.ts';

type Fixture = Awaited<ReturnType<typeof canvasFixture>>;
const key = () => ({ requestId: randomUUID() });
const page = { scope: '', after: null, limit: 10 };
async function resolve(f: Fixture, canvasId: string, assetIds: string[]) {
  const response = await f.request('assets/resolve', 'POST', { canvasId, assetIds }, 'bob');
  expect(response.status).toBe(200);
  return (await response.json()).assets;
}

async function publish(f: Fixture) {
  const { pool, ownerId } = f;
  const { projectId, firstCanvasId } = await f.project('有序示例');
  const added = await f.request('canvases', 'POST', { ...key(), projectId, title: '开头' });
  expect(added.status).toBe(201);
  const second = (await added.json()).canvasId;
  expect(
    (
      await f.request('canvas-projects/' + projectId + '/canvas-order', 'PUT', {
        ...key(),
        expectedOrderVersion: 1,
        canvasIds: [second, firstCanvasId],
      })
    ).status,
  ).toBe(200);
  const image = await f.asset();
  const video = await f.asset(ownerId, 'video/mp4');
  const sibling = await f.asset(ownerId, 'video/mp4');
  for (const role of ['poster', 'thumbnail', 'preview']) {
    const id = await f.asset(ownerId, role === 'preview' ? 'video/mp4' : 'image/webp');
    await pool.query("UPDATE mio_assets SET source_etag='original' WHERE id=$1", [id]);
    await pool.query(
      `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      VALUES($1,$2,$3,$4)`,
      [ownerId, id, 'canvas_video_' + role, video],
    );
  }
  const save = async (id: string, draw: ReturnType<typeof document>) =>
    expect(
      (
        await f.request('canvases/' + id, 'PATCH', {
          ...key(),
          baseRevision: 0,
          document: draw,
        })
      ).status,
    ).toBe(200);
  await save(second, document([node('item', 'image', { assetId: image })]));
  await save(
    firstCanvasId,
    document([node('item', 'video', { assetId: video }), node('text', 'text')]),
  );
  for (const [id, value] of [
    ['item', { assetId: sibling }],
    ['text', { text: '正文' }],
  ] as const) {
    expect(
      (
        await f.request('canvases/' + firstCanvasId + '/nodes/' + id + '/results', 'POST', {
          ...key(),
          expectedOutputVersion: 0,
          ...value,
        })
      ).status,
    ).toBe(201);
  }
  await f.transaction(async (client) => {
    await lockCanvasOwners(client, ownerId, []);
    await client.query(
      `WITH sibling AS (
      INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,asset_id,transcript)
      SELECT gen_random_uuid(),owner_id,canvas_id,node_id,batch_id,3,$3,'字幕'
        FROM mio_canvas_results WHERE owner_id=$1 AND canvas_id=$2 AND node_id='item' RETURNING id
    )
    UPDATE mio_canvas_nodes SET current_result_id=(SELECT id FROM sibling)
      WHERE owner_id=$1 AND canvas_id=$2 AND node_id='item'`,
      [ownerId, firstCanvasId, video],
    );
    await holdCanvasResultAssets(client, ownerId, [firstCanvasId]);
  });
  const copies = new Set<string>();
  f.objects.head = async () => ({ size: 42, etag: 'original' });
  f.objects.copy = async (_, target) => {
    copies.add(target);
    return { etag: 'frozen' };
  };
  await enqueuePublish(pool, 'admin', 'canvas', {
    userId: ownerId,
    projectId,
    expectedRevision: 0,
  });
  expect(await runNextExample(f)).toBe(true);
  const slot = (
    await pool.query<{ example_project_id: string }>(
      'SELECT example_project_id FROM mio_home_examples',
    )
  ).rows[0]!;
  expect(slot).toBeDefined();
  expect(copies.size).toBe(7);
  return { frozen: slot.example_project_id, copies };
}

it('keeps ordered canvases, selected outputs and video previews after retirement without compute', async () => {
  const f = await canvasFixture();
  const { pool, otherId } = f;
  const { frozen, copies } = await publish(f);
  const source = await f.store.canvases(system, frozen, page);
  const original = await f.store.canvas(system, source.items[1]!.id);
  const results = await readNodeResults(pool, system, original.id, 'item');
  const { rows: inputs } = await pool.query<{ asset_id: string }>(
    `SELECT i.asset_id FROM mio_canvas_inputs i
    JOIN mio_canvases c ON c.id=i.canvas_id WHERE c.project_id=$1 ORDER BY c.list_order`,
    [frozen],
  );
  const image = inputs[0]!.asset_id;
  const video = inputs[1]!.asset_id;
  const copy = await f.transaction(async (client) => {
    await lockCanvasOwners(client, otherId, [system]);
    const slot = await client.query(
      "SELECT example_project_id FROM mio_home_examples WHERE slot='canvas' FOR SHARE",
    );
    return copyGrantedProject(client, otherId, system, slot.rows[0].example_project_id);
  });
  expect(copies.size).toBe(7);
  expect(
    (await pool.query('SELECT id FROM mio_assets WHERE owner_id=$1', [otherId])).rowCount,
  ).toBe(0);
  const claimed = await f.store.canvases(otherId, copy.projectId, page);
  expect(claimed.items.map((item) => item.title)).toEqual(['开头', '画布1']);
  expect(claimed.items[0]!.id).toBe(copy.canvasId);
  const back = claimed.items[1]!.id;
  const detail = await f.store.canvas(otherId, back);
  expect(detail.document).toEqual(original.document);
  expect(detail.nodeStates).toMatchObject([
    { nodeId: 'item', currentResult: { assetId: video, index: 3, transcript: '字幕' } },
    { nodeId: 'text', currentResult: { text: '正文' } },
  ]);
  const current = await readNodeResults(pool, otherId, back, 'item');
  expect(current.currentResultId).not.toBe(results.currentResultId);
  expect(current.batches).toMatchObject([
    {
      outputs: [
        { index: 0, assetId: expect.any(String) },
        { index: 3, assetId: video, resultId: current.currentResultId },
      ],
    },
  ]);
  expect(
    (
      await pool.query(
        `SELECT granted_asset_id FROM mio_canvas_inputs
    WHERE owner_id=$1 AND asset_id IS NULL ORDER BY canvas_id=$2 DESC`,
        [otherId, copy.canvasId],
      )
    ).rows,
  ).toEqual([{ granted_asset_id: image }, { granted_asset_id: video }]);
  await clearExample(pool, 'canvas', 1);
  expect(await cleanupRetired(pool)).toBe(true);
  expect(
    (await pool.query('SELECT id FROM mio_canvases WHERE project_id=$1', [frozen])).rowCount,
  ).toBe(0);
  const grants = await pool.query<{ asset_id: string }>(
    `SELECT g.asset_id FROM mio_canvas_granted_assets g JOIN mio_asset_holders h
    ON h.owner_id=g.source_owner_id AND h.asset_id=g.asset_id AND h.holder_type='canvas-shared:'||g.canvas_id::text
    WHERE g.owner_id=$1 AND g.source_owner_id=$2`,
    [otherId, system],
  );
  expect(grants.rowCount).toBe(3);
  const { rows: files } = await pool.query<{ asset_id: string; filename: string; raw_key: string }>(
    `SELECT h.asset_id,a.filename,a.raw_key FROM mio_asset_holders h
    JOIN mio_assets a ON a.id=h.asset_id AND a.owner_id=h.owner_id
    WHERE h.owner_id=$1 AND h.holder_id=$2 AND h.holder_type LIKE 'canvas_video_%'`,
    [system, video],
  );
  expect(files).toHaveLength(3);
  const url = (role: string) =>
    expect.stringContaining(files.find((file) => file.filename === role)!.raw_key);
  const expected = {
    assetId: video,
    available: true,
    posterUrl: url('poster'),
    thumbnailUrl: url('thumbnail'),
    previewVideoUrl: url('preview'),
    hlsUrl: null,
  };
  expect(await resolve(f, back, [video, image, files[0]!.asset_id])).toMatchObject([
    expected,
    { available: false },
    { available: false },
  ]);
  const gc = createMediaAssetGc(new AccountDomainStore(pool), f.objects, [], false);
  const { observations } = await gc.scan();
  for (const { asset_id } of [...grants.rows, ...files])
    expect(observations.find((item) => item.assetId === asset_id)?.outcome).toBe('held');

  const again = await f.transaction(async (client) => {
    await lockCanvasOwners(client, otherId, [system]);
    return copyOwnCanvas(client, otherId, { kind: 'projectCopy', sourceId: copy.projectId }, true);
  });
  const duplicate = await f.store.canvases(otherId, again.projectId, page);
  expect(duplicate.items.map((item) => item.title)).toEqual(['开头', '画布1']);
  expect(
    (await f.request('canvas-projects/' + copy.projectId + '/purge', 'POST', key(), 'bob')).status,
  ).toBe(200);
  expect(await resolve(f, duplicate.items[1]!.id, [video])).toMatchObject([expected]);
  expect(await gc.inspect(system, video)).toBeNull();
  expect(
    (await f.request('canvas-projects/' + again.projectId + '/purge', 'POST', key(), 'bob')).status,
  ).toBe(200);
  for (const { asset_id } of [...grants.rows, ...files])
    expect(await gc.inspect(system, asset_id)).toMatchObject({ assetId: asset_id });
});

it('resolves ordinary grants from the actual source job while excluding reclaimed files', async () => {
  const f = await canvasFixture(true);
  const { pool, ownerId, otherId } = f;
  const { firstCanvasId: id } = await f.project('接收', 'bob');
  const source = await f.asset(ownerId, 'video/mp4');
  const request = randomUUID();
  const job = randomUUID();
  await pool.query(
    `INSERT INTO mio_canvas_granted_assets(owner_id,canvas_id,asset_id,source_owner_id)
    VALUES($1,$2,$3,$4)`,
    [otherId, id, source, ownerId],
  );
  await pool.query(
    `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,
    profile,state,attempt,attempt_id,command_id)
    VALUES($1,$2,$3,'demo','video.derivatives','{"profile":"canvas"}',$4,'standard-media','succeeded',1,
      gen_random_uuid(),gen_random_uuid())`,
    [job, ownerId, request, JSON.stringify([{ assetId: source }])],
  );
  await pool.query(
    'INSERT INTO mio_canvas_derivatives(owner_id,asset_id,request_id,job_id) VALUES($1,$2,$3,$4)',
    [ownerId, source, request, job],
  );
  const poster = await f.asset();
  const foreign = await f.asset(otherId);
  await pool.query(
    `INSERT INTO mio_media_files(asset_id,job_id,name,role,object_key,size_bytes,etag,sha256,content_type)
    SELECT id,$1,id::text,CASE WHEN id=$2 THEN 'poster' ELSE 'thumbnail' END,raw_key,size_bytes,'tag','digest',content_type
    FROM mio_assets WHERE id IN ($2,$3)`,
    [job, poster, foreign],
  );
  expect(await resolve(f, id, [source, poster])).toMatchObject([
    {
      assetId: source,
      available: true,
      posterUrl: expect.stringContaining(poster),
      thumbnailUrl: null,
    },
    { assetId: poster, available: false },
  ]);
  const mark = (asset: string) =>
    pool.query(
      `INSERT INTO mio_asset_gc_objects(owner_id,object_key,state)
    SELECT owner_id,raw_key,'pending' FROM mio_assets WHERE id=$1`,
      [asset],
    );
  await mark(poster);
  expect(await resolve(f, id, [source])).toMatchObject([{ available: true, posterUrl: null }]);
  await mark(source);
  expect(await resolve(f, id, [source])).toMatchObject([{ available: false }]);
});
