import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { startCanvasDerivatives } from '../../src/canvas/derivatives.ts';
import { canvasFixture, document, node } from './fixture.ts';

it('retains one canvas intent per original and reuses a matching existing job for resolve', async () => {
  const f = await canvasFixture(true);
  const { firstCanvasId } = await f.project();
  const base = 'canvases/' + firstCanvasId;
  const assetId = await f.asset(f.ownerId, 'video/mp4');
  const pendingAssetId = await f.asset(f.ownerId, 'video/mp4');
  const latePublicAssetId = await f.asset(f.ownerId, 'video/mp4');
  async function insertDerivative(input: {
    assetId: string;
    requestId: string;
    profile: 'ordinary' | 'canvas';
    state: 'succeeded' | 'queued';
  }) {
    const id = randomUUID();
    await f.pool.query(
      `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,
       profile,state,attempt,attempt_id,command_id)
       VALUES($1,$2,$3,'fixture','video.derivatives',$4,$5,'standard-media',$6,1,$7,$8)`,
      [
        id,
        f.ownerId,
        input.requestId,
        JSON.stringify({ profile: input.profile }),
        JSON.stringify([{ assetId: input.assetId }]),
        input.state,
        randomUUID(),
        randomUUID(),
      ],
    );
    return id;
  }
  await insertDerivative({
    assetId,
    requestId: randomUUID(),
    profile: 'ordinary',
    state: 'succeeded',
  });
  const existingRequestId = randomUUID();
  const existing = await insertDerivative({
    assetId,
    requestId: existingRequestId,
    profile: 'canvas',
    state: 'succeeded',
  });
  const hls = randomUUID();
  const key = 'mio/media/' + existing + '/master.m3u8';
  const contentType = 'application/vnd.apple.mpegurl';
  await f.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,
      state,expires_at,asset_kind,storage_class) VALUES($1,$2,'master.m3u8',$3,42,NULL,$4,'ready',now(),'derived','internal')`,
    [hls, f.ownerId, contentType, key],
  );
  await f.pool.query(
    `INSERT INTO mio_media_files(asset_id,job_id,name,role,object_key,size_bytes,etag,sha256,content_type,ordinal)
     VALUES($1,$2,'master.m3u8','hls',$3,42,'etag','sha256',$4,0)`,
    [hls, existing, key, contentType],
  );
  const doc = document([
    node('existing', 'video'),
    node('pending', 'video'),
    node('latePublic', 'video'),
  ]);
  expect(
    (await f.request(base, 'PATCH', { requestId: randomUUID(), baseRevision: 0, document: doc }))
      .status,
  ).toBe(200);
  const result = (nodeId: string, body: unknown) =>
    f.request(base + '/nodes/' + nodeId + '/results', 'POST', body);
  expect(
    (await result('existing', { requestId: randomUUID(), expectedOutputVersion: 0, assetId }))
      .status,
  ).toBe(201);
  const pending = { requestId: randomUUID(), expectedOutputVersion: 0, assetId: pendingAssetId };
  expect((await result('pending', pending)).status).toBe(201);
  expect((await result('pending', pending)).status).toBe(201);
  expect(
    (await result('pending', { ...pending, requestId: randomUUID(), expectedOutputVersion: 1 }))
      .status,
  ).toBe(201);
  expect(
    (
      await result('latePublic', {
        requestId: randomUUID(),
        expectedOutputVersion: 0,
        assetId: latePublicAssetId,
      })
    ).status,
  ).toBe(201);
  const latePublic = await insertDerivative({
    assetId: latePublicAssetId,
    requestId: randomUUID(),
    profile: 'canvas',
    state: 'queued',
  });
  const pendingRows = async () =>
    (
      await f.pool.query<{ asset_id: string; request_id: string; job_id: string | null }>(
        'SELECT asset_id,request_id,job_id FROM mio_canvas_derivatives WHERE owner_id=$1',
        [f.ownerId],
      )
    ).rows;
  const intents = await pendingRows();
  expect(intents).toHaveLength(3);
  expect(intents.find((row) => row.asset_id === assetId)).toMatchObject({
    request_id: existingRequestId,
    job_id: existing,
  });

  const admitted: string[] = [];
  let durable: string | undefined;
  const scheduler = startCanvasDerivatives(f.store, {
    async create(actor, input) {
      expect(actor.userId).toBe(f.ownerId);
      expect(input).toMatchObject({
        operation: 'video.derivatives',
        parameters: { profile: 'canvas' },
        inputs: [{ assetId: pendingAssetId }],
      });
      durable = await insertDerivative({
        assetId: pendingAssetId,
        requestId: input.requestId,
        profile: 'canvas',
        state: 'queued',
      });
      admitted.push(input.requestId);
      throw new Error('reply lost after durable admission');
    },
  });
  try {
    await expect
      .poll(() => admitted)
      .toEqual([intents.find((row) => row.asset_id === pendingAssetId)?.request_id]);
  } finally {
    await scheduler.close();
  }
  await f.pool.query(
    'UPDATE mio_canvas_derivatives SET next_attempt_at=now() WHERE job_id IS NULL',
  );
  const restarted = startCanvasDerivatives(f.store, {
    async create() {
      throw new Error('durable jobs must be recovered without another admission');
    },
  });
  try {
    await expect
      .poll(async () =>
        (await pendingRows())
          .map(({ job_id }) => job_id)
          .filter(Boolean)
          .sort(),
      )
      .toEqual([existing, latePublic, durable!].sort());
  } finally {
    await restarted.close();
  }
  const resolved = await (
    await f.request('assets/resolve', 'POST', {
      canvasId: firstCanvasId,
      assetIds: [assetId, pendingAssetId],
    })
  ).json();
  expect(resolved.assets).toMatchObject([
    { assetId, available: true, hlsUrl: '/api/v1/compute/media/' + existing + '/hls' },
    { assetId: pendingAssetId, available: true, hlsUrl: null },
  ]);
  expect(
    (await f.pool.query('SELECT count(*)::int AS count FROM mio_asset_history')).rows[0]?.count,
  ).toBe(0);
});
