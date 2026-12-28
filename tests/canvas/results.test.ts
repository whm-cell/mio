import { createHash, randomUUID } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import {
  handoffAssetBootstrap,
  lockAssetOwner,
  replaceBusinessAssetReference,
} from '../../src/asset-library/references.ts';
import { AssetStore } from '../../src/assets/store.ts';
import { checkUploadCanvas } from '../../src/canvas/media-bindings.ts';
import { StorageAccounting } from '../../src/assets/storage-store.ts';
import { defaultStoragePolicy } from '../../src/assets/storage.ts';
import { PersonalLibraryStore } from '../../src/personal-library/store.ts';
import { migrateCanvasSchema } from '../../src/canvas/schema.ts';
import { uploadSamples, uploadsFixture } from '../asset-library/uploads-fixture.ts';
import { withAudioWorkbench } from '../creation-sessions/audio-workbench.ts';
import { dramaFixture } from '../drama/fixture.ts';
import { canvasFixture, document, node, serveCanvas } from './fixture.ts';

it('retains precise result and slot references across source deletion, archives, and node replacement', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const canvas = 'canvases/' + firstCanvasId;
  const alternate = await f.request('canvases', 'POST', {
    requestId: randomUUID(),
    projectId,
    title: '另外一张',
  });
  const { canvasId: otherCanvasId } = await alternate.json();
  const otherCanvas = 'canvases/' + otherCanvasId;
  const history = await f.history();
  const { assetId } = history.input;
  await f.transaction((client) => handoffAssetBootstrap(client, f.ownerId, [assetId]));
  const foreignAsset = await f.asset(f.otherId);
  const missing = randomUUID();
  const patch = (baseRevision: number, records: Parameters<typeof document>[0], path = canvas) =>
    f.request(path, 'PATCH', {
      requestId: randomUUID(),
      baseRevision,
      document: document(records),
    });
  const longKey = '长'.repeat(1500);
  const separate = node('separate', 'image', { [longKey]: { assetId } });
  expect((await patch(0, [node('result-node', 'image'), separate])).status).toBe(200);
  expect((await patch(0, [node('other-node', 'image', { assetId })], otherCanvas)).status).toBe(
    200,
  );
  const results = canvas + '/nodes/result-node/results';
  const select = canvas + '/nodes/result-node/current-result';
  const initial = { requestId: randomUUID(), expectedOutputVersion: 0, assetId };
  const first = await f.request(results, 'POST', initial);
  expect(first.status).toBe(201);
  const firstResult = await first.json();
  expect(firstResult).toMatchObject({
    outputVersion: 1,
    currentResult: { assetId, index: 0 },
    usedInputs: [],
    batch: { usedInputs: [], outputs: [{ assetId, index: 0 }] },
  });
  const second = await f.request(results, 'POST', {
    ...initial,
    requestId: randomUUID(),
    expectedOutputVersion: 1,
  });
  expect(second.status).toBe(201);
  expect(await (await f.request(results, 'POST', initial)).json()).toEqual(firstResult);
  const conflict = await f.request(results, 'POST', { ...initial, assetId: foreignAsset });
  expect(conflict.status).toBe(409);
  expect((await conflict.json()).error.code).toBe('REQUEST_CONFLICT');
  const selectBody = {
    requestId: randomUUID(),
    expectedOutputVersion: 2,
    resultId: firstResult.currentResultId,
  };
  const selected = await f.request(select, 'PUT', selectBody);
  expect(await selected.json()).toMatchObject({
    currentResultId: firstResult.currentResultId,
    outputVersion: 3,
  });
  expect((await f.request(select, 'PUT', { ...selectBody, requestId: randomUUID() })).status).toBe(
    409,
  );
  expect((await f.request(results, 'GET', undefined, 'bob')).status).toBe(404);
  const before = await (await f.request(results)).json();
  expect(before.batches).toHaveLength(2);

  const deletion = await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [history.historyId],
  });
  const batchId = deletion.items[0]!.recycleBatchId;
  // Seed the terminal U3 state through SQL. This fixture exercises the canvas dependency on U1 holds.
  await f.transaction(async (client) => {
    await client.query("UPDATE mio_asset_history SET state='purged',asset_id=NULL WHERE id=$1", [
      history.historyId,
    ]);
    await client.query('DELETE FROM mio_recycle_members WHERE owner_id=$1 AND batch_id=$2', [
      f.ownerId,
      batchId,
    ]);
    await client.query(
      "DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='recycle_batch' AND holder_id=$2",
      [f.ownerId, batchId],
    );
    await client.query("UPDATE mio_recycle_batches SET state='purged' WHERE id=$1", [batchId]);
  });
  const resolver = (canvasId: string) =>
    f.request('assets/resolve', 'POST', { canvasId, assetIds: [assetId, foreignAsset, missing] });
  const resolved = await (await resolver(firstCanvasId)).json();
  expect(resolved.assets).toMatchObject([
    { assetId, available: true, originalUrl: expect.stringContaining('/mio/raw/' + assetId) },
    { assetId: foreignAsset, available: false },
    { assetId: missing, available: false },
  ]);
  const unrelated = await f.project();
  expect((await (await resolver(unrelated.firstCanvasId)).json()).assets[0]).toEqual({
    assetId,
    available: false,
  });
  const third = 'canvases/' + unrelated.firstCanvasId;
  expect((await patch(0, [node('another-node', 'image')], third)).status).toBe(200);
  const cross = await f.request(third + '/nodes/another-node/results', 'POST', {
    ...initial,
    requestId: randomUUID(),
  });
  expect(cross.status).toBe(404);
  expect((await cross.json()).error.code).toBe('ASSET_NOT_FOUND');

  const refs = async (id: string) =>
    (
      await f.pool.query(
        'SELECT holder_id FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=$2 AND holder_type=$3',
        [f.ownerId, assetId, 'canvas:' + id],
      )
    ).rowCount;
  expect(await refs(firstCanvasId)).toBe(3);
  expect(await refs(otherCanvasId)).toBe(1);
  expect((await f.request(otherCanvas, 'DELETE', { requestId: randomUUID() })).status).toBe(200);
  expect((await patch(0, [separate])).status).toBe(409);
  expect(await refs(firstCanvasId)).toBe(3);
  expect((await patch(1, [separate])).status).toBe(200);
  expect(await refs(firstCanvasId)).toBe(1);
  expect((await f.request(results)).status).toBe(404);
  expect((await patch(2, [node('result-node', 'image')])).status).toBe(200);
  expect(await refs(firstCanvasId)).toBe(0);
  expect(await refs(otherCanvasId)).toBe(1);
  expect((await (await resolver(otherCanvasId)).json()).assets[0].available).toBe(true);
  const stale = await f.request(results, 'POST', { ...initial, requestId: randomUUID() });
  expect(stale.status).toBe(409);
  expect((await stale.json()).error.code).toBe('OUTPUT_VERSION_CONFLICT');
  expect(await (await f.request(results)).json()).toMatchObject({
    outputVersion: 4,
    batches: [],
    currentResultId: null,
  });
});

it('resolves bound certification materials and preserves manual text without creating media history', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const canvas = 'canvases/' + firstCanvasId;
  const group = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,
      upstream_scope,group_type,name,auth_status,state)
      VALUES($1,$2,'onelink',$3,'onelink-volc-ark','aigc','组','not_applicable','ready')`,
    [group, f.ownerId, randomUUID()],
  );
  const history = await f.history();
  const materialIds = [randomUUID(), randomUUID(), randomUUID()];
  for (const [index, materialId] of materialIds.entries()) {
    await f.pool.query(
      `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,
       upstream_asset_id,asset_type,name,state,registration_credential_version)
       VALUES($1,$2,'onelink',$3,$4,$5,'image','图片',$6,1)`,
      [
        materialId,
        f.ownerId,
        group,
        index === 0 ? history.input.assetId : null,
        'fixture-supplier-' + materialId,
        index === 2 ? 'rejected' : 'active',
      ],
    );
  }
  const drawn = await f.request(canvas, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 0,
    document: document([node('n1', 'image'), node('n2', 'text')]),
  });
  expect(drawn.status).toBe(200);
  const result = await f.request(canvas + '/nodes/n1/results', 'POST', {
    requestId: randomUUID(),
    expectedOutputVersion: 0,
    materialId: materialIds[0],
  });
  expect(result.status).toBe(201);
  const invalidMaterial = await f.request(canvas + '/nodes/n1/results', 'POST', {
    requestId: randomUUID(),
    expectedOutputVersion: 1,
    materialId: materialIds[2],
  });
  expect(invalidMaterial.status).toBe(404);
  await f.service.deleteHistory(f.actor, {
    requestId: randomUUID(),
    historyIds: [history.historyId],
  });
  await f.pool.query("UPDATE mio_asset_history SET state='purged',asset_id=NULL WHERE id=$1", [
    history.historyId,
  ]);
  const response = await f.request('assets/resolve', 'POST', {
    canvasId: firstCanvasId,
    assetIds: [],
    materialIds,
  });
  expect(response.status).toBe(200);
  const resolved = await response.json();
  expect(resolved.materials).toMatchObject([
    { materialId: materialIds[0], available: true, assetId: history.input.assetId },
    { materialId: materialIds[1], available: false },
    { materialId: materialIds[2], available: false },
  ]);
  expect(JSON.stringify(resolved)).not.toContain('fixture-supplier-');
  const cover = async () => (await (await f.request('canvas-projects')).json()).items[0].coverUrl;
  expect(await cover()).toContain('/mio/raw/' + history.input.assetId);
  await f.pool.query("UPDATE mio_material_groups SET state='deleting' WHERE id=$1", [group]);
  expect(await cover()).toBeNull();
  await f.pool.query("UPDATE mio_material_groups SET state='ready' WHERE id=$1", [group]);
  await f.pool.query("UPDATE mio_materials SET state='rejected' WHERE id=$1", [materialIds[0]]);
  expect(await cover()).toBeNull();

  const text = await f.request(canvas + '/nodes/n2/results', 'POST', {
    requestId: randomUUID(),
    expectedOutputVersion: 0,
    text: ' 空格和换行\n保留 ',
  });
  expect(text.status).toBe(201);
  const view = await (await f.request(canvas)).json();
  expect(view.nodeStates[1]).toMatchObject({
    nodeId: 'n2',
    currentResult: { text: ' 空格和换行\n保留 ', index: 0 },
    outputVersion: 1,
  });
  expect(
    (await f.pool.query('SELECT 1 FROM mio_asset_history WHERE owner_id=$1', [f.ownerId])).rowCount,
  ).toBe(1);
});

it('binds and copies video material results only on matching video nodes', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const groupId = randomUUID();
  const materialId = randomUUID();
  await f.pool.query(
    `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,
      upstream_scope,group_type,name,auth_status,state)
      VALUES($1,$2,'onelink',$3,'onelink-volc-ark','aigc','Video group','not_applicable','ready')`,
    [groupId, f.ownerId, randomUUID()],
  );
  await f.pool.query(
    `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,upstream_asset_id,asset_type,
      name,state,registration_credential_version)
      VALUES($1,$2,'onelink',$3,'asset-20261130000000-Copy1','video','Clip','active',1)`,
    [materialId, f.ownerId, groupId],
  );
  expect(
    (
      await f.request(path, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: document([node('poster', 'image'), node('clip', 'video')]),
      })
    ).status,
  ).toBe(200);
  const select = (nodeId: string) =>
    f.request(path + '/nodes/' + nodeId + '/results', 'POST', {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      materialId,
    });
  const mismatch = await select('poster');
  expect(mismatch.status).toBe(400);
  expect(await mismatch.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  const matching = await select('clip');
  expect(matching.status).toBe(201);
  const original = await matching.json();
  const copy = async () => {
    const receipt = await f.request(path + '/copies', 'POST', { requestId: randomUUID() });
    expect(receipt.status).toBe(202);
    const { operationId } = await receipt.json();
    const operation = async () => (await f.request('canvas-operations/' + operationId)).json();
    await expect.poll(async () => (await operation()).status, { timeout: 6000 }).toBe('succeeded');
    const { result } = await operation();
    return (await f.request('canvases/' + result.canvasId + '/nodes/clip/results')).json();
  };
  const copied = await copy();
  expect(copied).toMatchObject({
    currentResultId: expect.any(String),
    outputVersion: 1,
    batches: [{ outputs: [{ index: 0, materialId }] }],
  });
  expect(copied.currentResultId).not.toBe(original.currentResultId);
  await f.pool.query("UPDATE mio_materials SET asset_type='image' WHERE id=$1", [materialId]);
  await expect(copy()).resolves.toMatchObject({
    currentResultId: null,
    outputVersion: 0,
    batches: [],
  });
});

it('authorizes direct-to-raw uploads while rejecting unadopted published audio rows without upload expiry', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  expect(
    (
      await f.request(path, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: document([node('img', 'image'), node('aud', 'audio')]),
      })
    ).status,
  ).toBe(200);
  const directId = randomUUID();
  const directKey = `mio/raw/${directId}/${randomUUID()}`;
  const publishedAudioId = randomUUID();
  const publishedAudioKey = `mio/raw/${publishedAudioId}/${randomUUID()}`;
  await f.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,
       source_etag,state,expires_at,staging_deleted_at)
     VALUES($1,$2,'direct.png','image/png',42,$3,$3,'"etag-direct"','ready',
       now()+interval '24 hours',now())`,
    [directId, f.ownerId, directKey],
  );
  await f.pool.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,
       source_etag,state,created_at,expires_at,staging_deleted_at)
     VALUES($1,$2,'speech.mp3','audio/mpeg',42,$3,$3,'"etag-audio"','ready',
       date_trunc('second',now()),date_trunc('second',now()),now())`,
    [publishedAudioId, f.ownerId, publishedAudioKey],
  );
  const ok = await f.request(path + '/nodes/img/results', 'POST', {
    requestId: randomUUID(),
    expectedOutputVersion: 0,
    assetId: directId,
  });
  expect(ok.status).toBe(201);
  const bootstrapLeft = await f.pool.query(
    `SELECT 1 FROM mio_asset_holders
     WHERE owner_id=$1 AND asset_id=$2 AND holder_type='asset'`,
    [f.ownerId, directId],
  );
  expect(bootstrapLeft.rowCount).toBe(0);
  const rejected = await f.request(path + '/nodes/aud/results', 'POST', {
    requestId: randomUUID(),
    expectedOutputVersion: 0,
    assetId: publishedAudioId,
  });
  expect(rejected.status).toBe(404);
  expect(await rejected.json()).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
});

it('purges active and archived positions together but keeps a real share import until its last position goes', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const key = () => ({ requestId: randomUUID() });
  const root = 'canvases/' + firstCanvasId;
  const assetId = await f.asset();
  const privateId = await f.asset();
  const usage = async () =>
    (
      await f.pool.query(
        'SELECT used_bytes,object_count FROM mio_storage_usage WHERE owner_id=$1',
        [f.ownerId],
      )
    ).rows[0];
  expect(
    (
      await f.request(root, 'PATCH', {
        ...key(),
        baseRevision: 0,
        document: document([node('a', 'image', { assetId }), node('b', 'image')]),
      })
    ).status,
  ).toBe(200);
  for (const expectedOutputVersion of [0, 1]) {
    expect(
      (
        await f.request(root + '/nodes/b/results', 'POST', {
          ...key(),
          assetId,
          expectedOutputVersion,
        })
      ).status,
    ).toBe(201);
  }
  const { token } = await (
    await f.request(root + '/share', 'PUT', { ...key(), enabled: true })
  ).json();
  const share = 'canvas-shares/' + token;
  const { operationId } = await (await f.request(share + '/imports', 'POST', key(), 'bob')).json();
  const operation = async () =>
    (await f.request('canvas-operations/' + operationId, 'GET', undefined, 'bob')).json();
  await expect.poll(async () => (await operation()).status).toBe('succeeded');
  const receiver = (await operation()).result;
  const { canvasId } = await (
    await f.request('canvases', 'POST', { ...key(), projectId, title: 'old' })
  ).json();
  const old = 'canvases/' + canvasId;
  expect(
    (
      await f.request(old, 'PATCH', {
        ...key(),
        baseRevision: 0,
        document: document([node('c', 'image', { assetId: privateId })]),
      })
    ).status,
  ).toBe(200);
  expect((await f.request(old, 'DELETE', key())).status).toBe(200);
  expect(await usage()).toEqual({ used_bytes: '84', object_count: '2' });
  const request = key();
  const purge = 'canvas-projects/' + projectId + '/purge';
  for (const attempt of [request, request]) {
    expect(await (await f.request(purge, 'POST', attempt)).json()).toEqual({
      id: projectId,
      purged: true,
    });
    expect(await usage()).toEqual({ used_bytes: '42', object_count: '1' });
  }
  expect((await f.request(old)).status).toBe(404);
  expect((await f.request(share)).status).toBe(404);
  const result = await f.request(
    'assets/resolve',
    'POST',
    { canvasId: receiver.canvasId, assetIds: [assetId] },
    'bob',
  );
  expect((await result.json()).assets[0].available).toBe(true);
  expect(
    (await f.request('canvas-projects/' + receiver.projectId + '/purge', 'POST', key(), 'bob'))
      .status,
  ).toBe(200);
  expect(await usage()).toEqual({ used_bytes: '0', object_count: '0' });
});

it('counts one key across real personal, history, canvas and copy holders and releases it on the last purge', async () => {
  const f = await canvasFixture();
  const personal = new PersonalLibraryStore(f.pool);
  const key = () => ({ requestId: randomUUID() });
  const { projectId, firstCanvasId } = await f.project();
  const history = await f.history({
    context: { projectId, contextType: 'canvas', contextId: firstCanvasId },
  });
  const { assetId } = history.input;
  const item = (
    await personal.save(f.ownerId, {
      ...key(),
      targetFolderId: null,
      sources: [{ kind: 'generation_history', historyId: history.historyId }],
    })
  ).items[0]!;
  const second = await (
    await f.request('canvases', 'POST', { ...key(), projectId, title: 'second' })
  ).json();
  for (const id of [firstCanvasId, second.canvasId]) {
    expect(
      (
        await f.request('canvases/' + id, 'PATCH', {
          ...key(),
          baseRevision: 0,
          document: document([node('a', 'image', { assetId })]),
        })
      ).status,
    ).toBe(200);
  }
  const source = 'canvases/' + firstCanvasId;
  const { operationId } = await (await f.request(source + '/copies', 'POST', key())).json();
  const operation = async () => (await f.request('canvas-operations/' + operationId)).json();
  await expect.poll(async () => (await operation()).status).toBe('succeeded');
  const copy = (await operation()).result;
  const usage = async () =>
    (
      await f.pool.query(
        'SELECT used_bytes,object_count FROM mio_storage_usage WHERE owner_id=$1',
        [f.ownerId],
      )
    ).rows[0];
  const one = { used_bytes: '42', object_count: '1' };
  expect(await usage()).toEqual(one);
  const removed = await personal.operate(f.ownerId, 'deletions', {
    ...key(),
    targetFolderId: null,
    items: [{ kind: 'item', libraryItemId: item.libraryItemId, baseRevision: item.revision }],
  });
  const deleted = await f.service.deleteHistory(f.actor, {
    ...key(),
    historyIds: [history.historyId],
  });
  const purge = await f.call('/api/v1/recycle-bin/purges', {
    ...key(),
    batchIds: [...removed.recycleBatchIds, deleted.items[0]!.recycleBatchId],
  });
  expect(await purge.json()).toEqual({ purgedBatchCount: 2 });
  expect(await usage()).toEqual(one);
  expect((await f.request(source + '/purge', 'POST', key())).status).toBe(200);
  expect(
    (
      await f.request(source + '/nodes/a/results', 'POST', {
        ...key(),
        expectedOutputVersion: 0,
        assetId,
      })
    ).status,
  ).toBe(404);
  const resolve = async (canvasId: string) =>
    (await f.request('assets/resolve', 'POST', { canvasId, assetIds: [assetId] })).json();
  expect((await resolve(firstCanvasId)).assets[0].available).toBe(false);
  expect((await resolve(copy.canvasId)).assets[0].available).toBe(true);
  expect(await usage()).toEqual(one);
  expect((await f.request('canvas-projects/' + projectId + '/purge', 'POST', key())).status).toBe(
    200,
  );
  expect(await usage()).toEqual({ used_bytes: '0', object_count: '0' });
});

it('charges scoped uploads once, adopts only inside the target and rejects expired siblings even before reconciliation', async () => {
  const f = await canvasFixture();
  const { firstCanvasId: id } = await f.project();
  const other = await f.project();
  const store = new AssetStore(f.pool, false, checkUploadCanvas);
  const storage = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  await storage.reconcileOwner(f.ownerId);
  const upload = async (canvasId?: string) => {
    const asset = randomUUID(),
      lease = randomUUID();
    const ticket = await store.create(asset, f.ownerId, 'twin.png', 'image/png', 422, canvasId);
    await f.pool.query(
      "UPDATE mio_assets SET created_at=now()-interval '22 hours',expires_at=now()+interval '2 hours' WHERE id=$1",
      [asset],
    );
    await store.claim(asset, f.ownerId, 'etag', lease);
    const ready = await store.commit(asset, f.ownerId, lease, ticket.staging_key!);
    expect(ready).not.toBeNull();
    if (canvasId) {
      expect(
        (
          await f.pool.query(
            "SELECT expires_at>now()+interval '23 hours' AS renewed FROM mio_assets WHERE id=$1",
            [asset],
          )
        ).rows[0].renewed,
      ).toBe(true);
      expect(await store.commit(asset, f.ownerId, lease, ticket.staging_key!)).toBeNull();
      expect((await store.owned(asset, f.ownerId)).expires_at).toEqual(ready!.expires_at);
    }
    return asset;
  };
  const ordinary = await upload(),
    adopted = await upload(id),
    expired = await upload(id);
  const usage = () => storage.usage(f.ownerId);
  expect(await usage()).toMatchObject({ usedBytes: 1266, objectCount: 3 });
  const patch = (target: string, ids: string[], baseRevision = 0) =>
    f.request('canvases/' + target, 'PATCH', {
      requestId: randomUUID(),
      baseRevision,
      document: document(ids.map((assetId, i) => node('n' + i, 'image', { assetId }))),
    });
  expect((await patch(other.firstCanvasId, [adopted])).status).toBe(404);
  await storage.reconcileOwner(f.ownerId);
  expect(await usage()).toMatchObject({ usedBytes: 1266 });
  await f.pool.query('UPDATE mio_assets SET expires_at=now() WHERE id=ANY($1::uuid[])', [
    [expired, ordinary],
  ]);
  expect((await patch(id, [expired])).status).toBe(404);
  // Stage expiry while owning the very lock both adoption and reconciliation require.
  const racing = await upload(id);
  let attempts!: Promise<[Response, void]>;
  await f.transaction(async (client) => {
    await lockAssetOwner(client, f.ownerId);
    await client.query('UPDATE mio_assets SET expires_at=statement_timestamp() WHERE id=$1', [
      racing,
    ]);
    attempts = Promise.all([patch(id, [racing]), storage.reconcileOwner(f.ownerId)]);
  });
  expect((await attempts)[0].status).toBe(404);
  expect(await usage()).toMatchObject({ usedBytes: 844, objectCount: 2 });
  const [save] = await Promise.all([patch(id, [adopted]), storage.reconcileOwner(f.ownerId)]);
  expect(save.status).toBe(200);
  expect(
    (
      await f.pool.query('SELECT holder_type FROM mio_asset_holders WHERE owner_id=$1 ORDER BY 1', [
        f.ownerId,
      ])
    ).rows,
  ).toEqual([{ holder_type: 'asset' }, { holder_type: 'canvas:' + id }]);
  expect(await usage()).toMatchObject({ usedBytes: 844, objectCount: 2 });
  expect((await patch(id, [adopted, expired], 1)).status).toBe(404);
  expect((await patch(id, [], 1)).status).toBe(200);
  await storage.reconcileOwner(f.ownerId);
  expect(await usage()).toMatchObject({ usedBytes: 422, objectCount: 1 });
});

it('hands a general upload lease to a canvas position and releases the last position immediately', async () => {
  const f = await canvasFixture();
  const { firstCanvasId: id } = await f.project();
  const store = new AssetStore(f.pool, false, checkUploadCanvas);
  const storage = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const asset = randomUUID(),
    lease = randomUUID();
  const ticket = await store.create(asset, f.ownerId, 'file.png', 'image/png', 422, 'upload');
  await store.claim(asset, f.ownerId, 'etag', lease);
  await store.commit(asset, f.ownerId, lease, ticket.staging_key!);
  const patch = (baseRevision: number) =>
    f.request('canvases/' + id, 'PATCH', {
      requestId: randomUUID(),
      baseRevision,
      document: document(baseRevision ? [] : [node('img', 'image', { assetId: asset })]),
    });
  expect((await patch(0)).status).toBe(200);
  expect(
    (await f.pool.query('SELECT holder_type FROM mio_asset_holders WHERE asset_id=$1', [asset]))
      .rows,
  ).toEqual([{ holder_type: 'canvas:' + id }]);
  expect((await patch(1)).status).toBe(200);
  expect(await storage.usage(f.ownerId)).toMatchObject({ usedBytes: 0, objectCount: 0 });
});

it('serializes scoped upload confirmation with archive and invalidates all outstanding leases at purge', async () => {
  const f = await canvasFixture(),
    store = new AssetStore(f.pool, false, checkUploadCanvas);
  const { projectId, firstCanvasId: id } = await f.project();
  const ticket = (owner = f.ownerId) =>
    store.create(randomUUID(), owner, 'blue.png', 'image/png', 422, id);
  await expect(ticket(f.otherId)).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' });
  const ready = await ticket(),
    pending = await ticket(),
    claimed = await ticket();
  const lease = randomUUID();
  const commit = (a: typeof ready) => store.commit(a.id, f.ownerId, lease, a.staging_key!);
  const bytes = async () =>
    (await f.pool.query('SELECT used_bytes FROM mio_storage_usage WHERE owner_id=$1', [f.ownerId]))
      .rows[0].used_bytes;
  expect(await bytes()).toBe('0');
  await store.claim(ready.id, f.ownerId, 'etag', lease);
  expect(await commit(ready)).not.toBeNull();
  const path = 'canvas-projects/' + projectId;
  expect((await f.request(path, 'DELETE', { requestId: randomUUID() })).status).toBe(200);
  await expect(ticket()).rejects.toMatchObject({ code: 'ASSET_INPUT_INVALID' });
  await store.claim(claimed.id, f.ownerId, 'etag', lease);
  await expect(commit(claimed)).rejects.toMatchObject({ code: 'ASSET_INPUT_INVALID' });
  expect(await bytes()).toBe('422');
  expect((await f.request(path + '/purge', 'POST', { requestId: randomUUID() })).status).toBe(200);
  expect(await store.claim(pending.id, f.ownerId, 'etag', lease)).toBeNull();
  expect(await store.owned(pending.id, f.ownerId)).toMatchObject({
    state: 'expired',
    expires_at: pending.expires_at,
  });
  expect(await store.expiredStaging()).toHaveLength(0);
  expect(await commit(claimed)).toBeNull();
  expect(await bytes()).toBe('0');
});

it.each(['missing', 'foreign', 'archived', 'unwired'])(
  'rejects a %s canvas scope on issue and first ready',
  async (fault) => {
    const f = await canvasFixture();
    const { projectId, firstCanvasId: id } = await f.project();
    const wired = new AssetStore(f.pool, false, checkUploadCanvas);
    const issue = (store: AssetStore, scope: string) =>
      store.create(randomUUID(), f.ownerId, 'scope.png', 'image/png', 42, scope);
    const ticket = await issue(wired, id);
    const claim = randomUUID();
    expect(await wired.claim(ticket.id, f.ownerId, 'etag', claim)).not.toBeNull();
    const store = fault === 'unwired' ? new AssetStore(f.pool) : wired;
    let scope: string = id;
    if (fault === 'archived') {
      expect(
        (
          await f.request('canvases', 'POST', {
            projectId,
            title: 'sibling',
            requestId: randomUUID(),
          })
        ).status,
      ).toBe(201);
      expect(
        (await f.request('canvases/' + id, 'DELETE', { requestId: randomUUID() })).status,
      ).toBe(200);
    } else if (fault !== 'unwired') {
      scope = fault === 'missing' ? randomUUID() : (await f.project('other', 'bob')).firstCanvasId;
      // Model a stale stored scope after a successful issue, before the asset becomes ready.
      await f.pool.query(
        "UPDATE mio_asset_holders SET holder_id=$1 WHERE owner_id=$2 AND asset_id=$3 AND holder_type='upload_lease'",
        [scope, f.ownerId, ticket.id],
      );
    }
    const error =
      fault === 'archived'
        ? { status: 409, code: 'ASSET_INPUT_INVALID' }
        : { status: 404, code: 'ASSET_NOT_FOUND' };
    await expect(issue(store, scope)).rejects.toMatchObject(error);
    await expect(
      store.commit(ticket.id, f.ownerId, claim, ticket.staging_key!),
    ).rejects.toMatchObject(error);
    expect(
      (await f.pool.query('SELECT id,state,raw_key FROM mio_assets WHERE owner_id=$1', [f.ownerId]))
        .rows,
    ).toEqual([{ id: ticket.id, state: 'finalizing', raw_key: null }]);
    expect(
      (
        await f.pool.query(
          'SELECT holder_id,holder_type FROM mio_asset_holders WHERE owner_id=$1',
          [f.ownerId],
        )
      ).rows,
    ).toEqual([{ holder_id: scope, holder_type: 'upload_lease' }]);
  },
);

it('takes the account lock before checking the project at issue and the canvas at first ready', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId: id } = await f.project();
  const store = new AssetStore(f.pool, false, checkUploadCanvas);
  const accounting = new StorageAccounting(f.pool, () => defaultStoragePolicy);
  const asset = randomUUID(),
    claim = randomUUID();
  const whileLocked = async <T>(
    table: 'mio_canvas_projects' | 'mio_canvases',
    target: string,
    run: () => Promise<T>,
  ) => {
    const attempts = await f.transaction(async (gate) => {
      const { rows } = await gate.query(
        `SELECT pg_backend_pid() AS pid FROM ${table} WHERE id=$1 FOR UPDATE`,
        [target],
      );
      const operation = run();
      const writer = await f.waitForBlocked(rows[0].pid);
      const reconcile = accounting.reconcileOwner(f.ownerId);
      await f.waitForBlocked(writer);
      return [operation, reconcile] as const;
    });
    return (await Promise.all(attempts))[0];
  };
  const ticket = await whileLocked('mio_canvas_projects', projectId, () =>
    store.create(asset, f.ownerId, 'blue.png', 'image/png', 42, id),
  );
  await store.claim(asset, f.ownerId, 'etag', claim);
  const ready = await whileLocked('mio_canvases', id, () =>
    store.commit(asset, f.ownerId, claim, ticket.staging_key!),
  );
  expect(ready?.state).toBe('ready');
  expect(await accounting.usage(f.ownerId)).toMatchObject({ usedBytes: 42, objectCount: 1 });
});

type CanvasApi = Awaited<ReturnType<typeof serveCanvas>>;

async function sibling(api: CanvasApi, projectId: string, cookie = 'alice') {
  const response = await api.request(
    'canvases',
    'POST',
    { requestId: randomUUID(), projectId, title: 'B' },
    cookie,
  );
  expect(response.status).toBe(201);
  return 'canvases/' + (await response.json()).canvasId;
}

function saveNodes(
  api: CanvasApi,
  path: string,
  records: Parameters<typeof document>[0],
  baseRevision = 0,
  cookie = 'alice',
) {
  return api.request(
    path,
    'PATCH',
    { requestId: randomUUID(), baseRevision, document: document(records) },
    cookie,
  );
}

async function registerAudio(api: CanvasApi, path: string, assetId: string, transcript: string) {
  const results = path + '/nodes/voice/results';
  const response = await api.request(results, 'POST', {
    requestId: randomUUID(),
    expectedOutputVersion: 0,
    assetId,
  });
  expect(response.status, await response.clone().text()).toBe(201);
  expect(await response.json()).toMatchObject({ currentResult: { assetId, transcript } });
  expect(await (await api.request(results)).json()).toMatchObject({
    outputVersion: 1,
    batches: [{ outputs: [{ assetId, transcript }] }],
  });
}

it('adopts scoped HTTP uploads for all three media types and keeps B playable after clearing A', async () => {
  const f = await dramaFixture({ imports: true, media: true, materials: true });
  onTestFinished(f.close);
  await migrateCanvasSchema(f.database.url);
  await f.reload();
  const token = randomUUID();
  const request = async (path: string, body?: object, method?: string, status = 200) => {
    const response = await f.api('/api/v1/' + path, body, f.owner.cookie, method, {
      'X-Canvas-Editor': token,
    });
    expect(response.status, await response.clone().text()).toBe(status);
    return response.json();
  };
  const { projectId, firstCanvasId: a } = await request(
    'canvas-projects',
    { requestId: randomUUID(), name: '复制' },
    'POST',
    201,
  );
  const { canvasId: b } = await request(
    'canvases',
    { projectId, requestId: randomUUID(), title: 'B' },
    'POST',
    201,
  );
  const records = [];
  const ids: string[] = [];
  for (const { filename, contentType, bytes } of (await uploadSamples()).slice(2)) {
    const type = contentType.split('/')[0] as 'image' | 'video' | 'audio';
    const { assetId, uploadUrl } = await request(
      'assets/uploads',
      { filename, contentType, size: bytes.length, canvasId: a },
      'POST',
      201,
    );
    f.stored.set(new URL(uploadUrl).pathname.slice(1), {
      bytes,
      contentType,
      etag: randomUUID(),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    expect(await request('assets/' + assetId + '/complete', {})).toMatchObject({
      assetId,
      status: 'ready',
    });
    ids.push(assetId);
    records.push(node(type, type, { assetId, prompt: '不能当作台词' }));
  }
  const leases = async () =>
    (
      await f.pool.query(
        "SELECT 1 FROM mio_asset_holders WHERE holder_type='upload_lease' AND holder_id=$1 AND asset_id=ANY($2::uuid[])",
        [a, ids],
      )
    ).rowCount;
  expect(await leases()).toBe(3);
  for (const id of [a, b]) {
    const path = 'canvases/' + id;
    await request(path + '/edit-lease', { action: 'acquire', token });
    await request(
      path,
      { requestId: randomUUID(), baseRevision: 0, document: document(records) },
      'PATCH',
    );
    expect(await leases()).toBe(0);
    for (const record of records) {
      const assetId = record.props.assetId;
      const results = path + '/nodes/' + record.id + '/results';
      const added = await request(
        results,
        { requestId: randomUUID(), expectedOutputVersion: 0, assetId },
        'POST',
        201,
      );
      expect(added.currentResult).toMatchObject({ assetId });
      expect(added.currentResult).not.toHaveProperty('transcript');
    }
  }
  await request(
    'canvases/' + a,
    { requestId: randomUUID(), baseRevision: 1, document: document() },
    'PATCH',
  );
  const { assets } = await request('assets/resolve', { canvasId: b, assetIds: ids });
  expect(assets).toMatchObject(ids.map((assetId) => ({ assetId, available: true })));
  const voice = await request('canvases/' + b + '/nodes/audio/results');
  expect(voice.batches[0].outputs[0]).not.toHaveProperty('transcript');
});

it('copies a generated non-upload audio result after its history is recycled and the draft changes', async () => {
  await withAudioWorkbench(async (f) => {
    const api = await serveCanvas(
      f.database.url,
      f.actor,
      f.otherId,
      false,
      f,
      undefined,
      undefined,
      undefined,
      { ports: { audio: f.audio } },
    );
    const { projectId, firstCanvasId } = await api.project();
    const a = 'canvases/' + firstCanvasId;
    const b = await sibling(api, projectId);
    expect((await saveNodes(api, a, [node('voice', 'audio', { prompt: '你好' })])).status).toBe(
      200,
    );
    const { modelRef, voiceRef } = f.audioInput;
    const execution = await api.request(a + '/executions', 'POST', {
      requestId: randomUUID(),
      baseRevision: 1,
      nodeId: 'voice',
      operation: 'audio.generate',
      modelRef,
      expectedOutputVersion: 0,
      parameters: { voiceRef, text: '你好', parameters: { format: 'mp3' } },
    });
    expect(execution.status).toBe(202);
    const { executionId } = await execution.json();
    await expect
      .poll(
        async () => {
          await f.deliver();
          return (await api.request(a + '/executions/' + executionId)).json();
        },
        { timeout: 12000 },
      )
      .toMatchObject({ status: 'succeeded', outputs: [{ transcript: '你好' }] });
    const {
      items: [{ historyId, assetId }],
    } = await (await api.request(a + '/generation-history?mediaType=audio')).json();
    expect(
      (
        await f.pool.query(
          'SELECT 1 FROM mio_assets WHERE id=$1 AND staging_key=raw_key AND expires_at<=created_at',
          [assetId],
        )
      ).rowCount,
    ).toBe(1);
    expect(
      (
        await f.libraryCall('/api/v1/asset-history/deletions', {
          requestId: randomUUID(),
          historyIds: [historyId],
        })
      ).status,
    ).toBe(200);
    const edited = [node('voice', 'audio', { assetId, prompt: '再见' })];
    expect((await saveNodes(api, a, edited, 1)).status).toBe(200);
    expect((await saveNodes(api, b, edited)).status).toBe(200);
    await registerAudio(api, b, assetId, '你好');
    expect((await saveNodes(api, a, [], 2)).status).toBe(200);
    expect(await (await api.request(b + '/nodes/voice/results')).json()).toMatchObject({
      batches: [{ outputs: [{ assetId, transcript: '你好' }] }],
    });
  });
}, 90_000);

it.each(['history', 'personal'])(
  'inherits first manual audio from active %s, then registers on a sibling without a prior asset slot',
  async (source) => {
    const f = await uploadsFixture();
    const api = await serveCanvas(f.database.url, f.actor, f.otherId, true, f);
    const { projectId, firstCanvasId } = await api.project();
    const a = 'canvases/' + firstCanvasId;
    const b = await sibling(api, projectId);
    const assetId = await f.asset(f.ownerId, 'audio/mpeg');
    const transcript = '真实台词 ' + source;
    const { historyId } = await f.history({
      assetId,
      producerKind: 'audio',
      mediaType: 'audio',
      displayPrompt: '旧草稿',
      transcript,
      width: null,
      height: null,
      sourceSnapshot: { kind: 'tts' },
    });
    const recycle = () =>
      f.call('/api/v1/asset-history/deletions', {
        requestId: randomUUID(),
        historyIds: [historyId],
      });
    if (source === 'personal') {
      const item = await f.personalCall('/saves', {
        requestId: randomUUID(),
        targetFolderId: null,
        sources: [{ kind: 'generation_history', historyId }],
      });
      expect(item.ok, await item.clone().text()).toBe(true);
      expect((await recycle()).status).toBe(200);
    }
    await f.transaction((client) => handoffAssetBootstrap(client, f.ownerId, [assetId]));
    for (const path of [a, b])
      expect(
        (await saveNodes(api, path, [node('voice', 'audio', { prompt: '再见' })])).status,
      ).toBe(200);
    await registerAudio(api, a, assetId, transcript);
    if (source === 'history') expect((await recycle()).status).toBe(200);
    expect(
      (await saveNodes(api, a, [node('voice', 'audio', { prompt: '另一个草稿' })], 1)).status,
    ).toBe(200);
    await registerAudio(api, b, assetId, transcript);
    expect(await (await api.request(a + '/nodes/voice/results')).json()).toMatchObject({
      batches: [{ outputs: [{ transcript }] }],
    });
  },
);

it('rejects temporary, foreign, other-project, GC and archived references and cannot process a sibling input', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const a = 'canvases/' + firstCanvasId;
  const b = await sibling(f, projectId);
  const store = new AssetStore(f.pool, false, checkUploadCanvas);
  const upload = async () => {
    const id = randomUUID();
    const lease = randomUUID();
    const ticket = await store.create(
      id,
      f.ownerId,
      'picture.png',
      'image/png',
      128,
      firstCanvasId,
    );
    await store.claim(id, f.ownerId, 'etag', lease);
    expect(await store.commit(id, f.ownerId, lease, ticket.staging_key!)).not.toBeNull();
    return id;
  };
  const assetId = await upload();
  const temporary = await f.asset();
  await f.transaction((client) =>
    replaceBusinessAssetReference(client, f.ownerId, {
      context: { type: 'canvas', id: firstCanvasId },
      positionId: 'voice/task/' + randomUUID(),
      assetIds: [temporary],
    }),
  );
  await f.transaction((client) => handoffAssetBootstrap(client, f.ownerId, [temporary]));
  const records = [node('photo', 'image', { assetId })];
  const denied = async (response: Response) => {
    expect(response.status, await response.clone().text()).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
  };
  await denied(await saveNodes(f, b, records));
  await denied(await saveNodes(f, b, [node('photo', 'image', { assetId: temporary })]));
  const gc = await upload();
  expect((await saveNodes(f, a, [...records, node('gc', 'image', { assetId: gc })])).status).toBe(
    200,
  );
  expect((await saveNodes(f, b, [node('wrong', 'audio', { assetId })])).status).toBe(400);
  await denied(await saveNodes(f, 'canvases/' + (await f.project()).firstCanvasId, records));
  await denied(
    await saveNodes(
      f,
      'canvases/' + (await f.project('他人', 'bob')).firstCanvasId,
      records,
      0,
      'bob',
    ),
  );
  await f.pool.query(
    "INSERT INTO mio_asset_gc_objects(object_key,owner_id,state) SELECT raw_key,owner_id,'pending' FROM mio_assets WHERE id=$1",
    [gc],
  );
  await denied(await saveNodes(f, b, [node('photo', 'image', { assetId: gc })]));
  expect((await saveNodes(f, b, [node('photo', 'image')])).status).toBe(200);
  await denied(
    await f.request(b + '/executions', 'POST', {
      requestId: randomUUID(),
      nodeId: 'photo',
      baseRevision: 1,
      expectedOutputVersion: 0,
      operation: 'image.transform',
      parameters: { sourceAssetId: assetId, assetId: await f.asset() },
    }),
  );
  expect((await f.request(a, 'DELETE', { requestId: randomUUID() })).status).toBe(200);
  await denied(await saveNodes(f, b, records, 1));
  await denied(
    await f.request(b + '/nodes/photo/results', 'POST', {
      requestId: randomUUID(),
      expectedOutputVersion: 0,
      assetId,
    }),
  );
});

it('limits granted audio to its imported canvas without reading the other owner’s transcript', async () => {
  const f = await canvasFixture();
  const a = 'canvases/' + (await f.project()).firstCanvasId;
  const assetId = await f.asset(f.ownerId, 'audio/mpeg');
  await f.history({ assetId, mediaType: 'audio', producerKind: 'audio', transcript: '仅授权画布' });
  expect((await saveNodes(f, a, [node('voice', 'audio', { assetId })])).status).toBe(200);
  await registerAudio(f, a, assetId, '仅授权画布');
  const { token } = await (
    await f.request(a + '/share', 'PUT', { requestId: randomUUID(), enabled: true })
  ).json();
  const { operationId } = await (
    await f.request(
      'canvas-shares/' + token + '/imports',
      'POST',
      { requestId: randomUUID() },
      'bob',
    )
  ).json();
  const operation = async () =>
    (await f.request('canvas-operations/' + operationId, 'GET', undefined, 'bob')).json();
  await expect.poll(async () => (await operation()).status).toBe('succeeded');
  const { canvasId, projectId } = (await operation()).result;
  const imported = await (await f.request('canvases/' + canvasId, 'GET', undefined, 'bob')).json();
  const append = (path: string, expectedOutputVersion: number, nodeId = 'voice') =>
    f.request(
      path + '/nodes/' + nodeId + '/results',
      'POST',
      { requestId: randomUUID(), expectedOutputVersion, assetId },
      'bob',
    );
  const local = await append('canvases/' + canvasId, 1, imported.nodeStates[0].nodeId);
  expect(local.status, await local.clone().text()).toBe(201);
  const { currentResult } = await local.json();
  expect(currentResult.assetId).toBe(assetId);
  expect(currentResult).not.toHaveProperty('transcript');
  const siblingPath = await sibling(f, projectId, 'bob');
  expect(
    (await saveNodes(f, siblingPath, [node('voice', 'audio', { assetId })], 0, 'bob')).status,
  ).toBe(404);
  expect((await saveNodes(f, siblingPath, [node('voice', 'audio')], 0, 'bob')).status).toBe(200);
  expect((await append(siblingPath, 0)).status).toBe(404);
});
