import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { lockAssetOwner } from '../src/asset-library/references.ts';
import { parseCanvasDocument } from '../src/canvas/document.ts';
import { holdGrantedAssets, lockCanvasOwners } from '../src/canvas/granted-assets.ts';
import { holdCanvasResultAssets } from '../src/canvas/result-holders.ts';
import { readNodeResults } from '../src/canvas/results.ts';
import { planCopies, withCopies } from '../src/home-examples/assets.ts';
import { snapshotCanvas } from '../src/home-examples/canvas.ts';
import { HOME_EXAMPLE_OWNER_ID as system } from '../src/home-examples/contracts.ts';
import { canvasFixture, document, node } from './canvas/fixture.ts';

type Fixture = Awaited<ReturnType<typeof canvasFixture>>;
const key = () => ({ requestId: randomUUID() });

async function material(f: Fixture, assetId: string | null) {
  const id = randomUUID();
  await f.pool.query(
    `WITH groups AS (
       INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,upstream_scope,group_type,name,auth_status,state)
       VALUES(gen_random_uuid(),$1,'onelink',gen_random_uuid(),'onelink-volc-ark','aigc','分组','not_applicable','ready')
       RETURNING id,owner_id
     )
     INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,asset_type,name,state,registration_credential_version)
     SELECT $2,owner_id,'onelink',id,$3,'image','画布素材','active',1 FROM groups`,
    [f.ownerId, id, assetId],
  );
  return id;
}

async function snapshot(f: Fixture, projectId: string) {
  return f.transaction(async (client) => {
    await lockAssetOwner(client, f.ownerId);
    return snapshotCanvas(client, f.ownerId, projectId);
  });
}

it('freezes ordered active canvases with private and granted media, then restores after the author purges the source', async () => {
  const f = await canvasFixture(true);
  const { projectId, firstCanvasId } = await f.project('原项目');
  const path = 'canvas-projects/' + projectId;
  const add = async (title: string): Promise<string> => {
    const response = await f.request('canvases', 'POST', { ...key(), projectId, title });
    expect(response.status).toBe(201);
    return (await response.json()).canvasId;
  };
  const second = await add('排在前面');
  const archived = await add('已归档');
  expect((await f.request('canvases/' + archived, 'DELETE', key())).status).toBe(200);
  expect(
    (
      await f.request(path + '/canvas-order', 'PUT', {
        ...key(),
        expectedOrderVersion: 3,
        canvasIds: [second, firstCanvasId],
      })
    ).status,
  ).toBe(200);

  const direct = await f.asset();
  const source = await f.asset();
  const materialId = await material(f, source);
  const video = await f.asset(f.otherId, 'video/mp4');
  await f.transaction(async (client) => {
    await lockCanvasOwners(client, f.ownerId, [f.otherId]);
    await client.query(
      'INSERT INTO mio_canvas_granted_assets(owner_id,canvas_id,asset_id,source_owner_id) VALUES($1,$2,$3,$4)',
      [f.ownerId, firstCanvasId, video, f.otherId],
    );
    await holdGrantedAssets(client, f.ownerId, [firstCanvasId]);
  });
  const save = async (id: string, draw: ReturnType<typeof document>) => {
    const response = await f.request('canvases/' + id, 'PATCH', {
      ...key(),
      baseRevision: 0,
      document: draw,
    });
    expect(response.status).toBe(200);
  };
  const original = document([
    node('image', 'image', {
      prompt: direct,
      attachments: [{ materialId, caption: materialId }, { value: { assetId: direct } }],
    }),
    node('movie', 'video', { assetId: video }),
    node('note', 'text', { prompt: video }),
  ]);
  await save(firstCanvasId, original);
  await save(second, document([node('image', 'image', { materialId })]));

  const append = async (id: string, value: object, expectedOutputVersion = 0) => {
    const response = await f.request(
      'canvases/' + firstCanvasId + '/nodes/' + id + '/results',
      'POST',
      { ...key(), expectedOutputVersion, ...value },
    );
    expect(response.status).toBe(201);
    return response.json();
  };
  await append('image', { assetId: await f.asset() });
  const chosen = await append('image', { materialId }, 1);
  await append('movie', { assetId: video });
  await append('note', { text: direct });
  const sibling = await f.asset();
  const selected = randomUUID();
  await f.transaction(async (client) => {
    await lockAssetOwner(client, f.ownerId);
    await client.query(
      `INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,asset_id,transcript)
       VALUES($6,$1,$2,'image',$3,3,$4,$5)`,
      [f.ownerId, firstCanvasId, chosen.batch.batchId, sibling, video, selected],
    );
    await holdCanvasResultAssets(client, f.ownerId, [firstCanvasId]);
  });
  expect(
    (
      await f.request('canvases/' + firstCanvasId + '/nodes/image/current-result', 'PUT', {
        ...key(),
        expectedOutputVersion: 2,
        resultId: selected,
      })
    ).status,
  ).toBe(200);
  const frozen = await snapshot(f, projectId);
  expect(frozen.assets).toEqual(
    new Map([
      [direct, f.ownerId],
      [source, f.ownerId],
      [sibling, f.ownerId],
      [video, f.otherId],
    ]),
  );
  const copies = await planCopies(f.pool, f.objects, frozen, null, true);
  const written = new Map<string, string>();
  const { projectId: restored } = await withCopies(
    {
      ...f.objects,
      head: async () => ({ size: 42, etag: 'example' }),
      copy: async (from, to, _etag, acl) => {
        expect(acl).toBe('private');
        written.set(to, from);
        return { etag: 'copied' };
      },
      delete: async (key) => {
        written.delete(key);
      },
    },
    copies.transfers,
    async () => {
      expect((await f.request(path + '/purge', 'POST', key())).status).toBe(200);
      await f.pool.query('DELETE FROM mio_materials WHERE id=$1', [materialId]);
      return f.transaction(async (client) => {
        await lockAssetOwner(client, system);
        await copies.register(client, system);
        return frozen.restore(client, system, copies.ids);
      });
    },
  );

  expect(written.size).toBe(4);
  expect(restored).not.toBe(projectId);
  const canvases = await f.store.canvases(system, restored, { scope: '', after: null, limit: 10 });
  expect(canvases.items.map((item) => item.title)).toEqual(['排在前面', '画布1']);
  const [front, back] = canvases.items;
  const newId = back!.id;
  expect(newId).not.toBe(firstCanvasId);
  expect(await f.store.project(system, restored)).toMatchObject({
    name: '原项目',
    defaultCanvasId: front!.id,
  });
  const asset = (id: string) => copies.ids.get(id)!;
  const main = await f.store.canvas(system, newId);
  const other = await f.store.canvas(system, front!.id);
  expect(other.document.records[0]).toEqual(node('image', 'image', { assetId: asset(source) }));
  expect(other.nodeStates).toMatchObject([{ currentResultId: null, outputVersion: 0 }]);
  expect(main.document).toEqual(
    document([
      node('image', 'image', {
        prompt: direct,
        attachments: [
          { assetId: asset(source), caption: materialId },
          { value: { assetId: asset(direct) } },
        ],
      }),
      node('movie', 'video', { assetId: asset(video) }),
      node('note', 'text', { prompt: video }),
    ]),
  );
  expect(main.nodeStates).toMatchObject([
    { nodeId: 'image', currentResult: { assetId: asset(sibling) }, outputVersion: 1 },
    { nodeId: 'movie', currentResult: { assetId: asset(video) } },
    { nodeId: 'note', currentResult: { text: direct } },
  ]);
  const results = await readNodeResults(f.pool, system, newId, 'image');
  expect(results.currentResultId).not.toBe(selected);
  expect(results.batches[0]!.batchId).not.toBe(chosen.batch.batchId);
  expect(results.batches).toMatchObject([
    {
      usedInputs: [],
      outputs: [
        { index: 0, assetId: asset(source) },
        { resultId: results.currentResultId, index: 3, assetId: asset(sibling), transcript: video },
      ],
    },
  ]);
  const positions = await f.pool.query(
    `SELECT i.position_id,i.position_order,i.asset_id FROM mio_canvas_inputs i
     JOIN mio_asset_holders h ON h.owner_id=i.owner_id AND h.asset_id=i.asset_id
       AND h.holder_type='canvas:'||i.canvas_id::text AND h.holder_id=i.position_id
     WHERE i.owner_id=$1 AND i.canvas_id=$2 ORDER BY i.position_order`,
    [system, newId],
  );
  expect(positions.rows).toEqual(
    parseCanvasDocument(main.document).inputs.map((input, order) => ({
      position_id: input.positionId,
      position_order: order,
      asset_id: input.selection.assetId,
    })),
  );
  expect(
    (
      await f.pool.query(
        `SELECT 1 FROM mio_canvas_results r JOIN mio_asset_holders h
       ON h.owner_id=r.owner_id AND h.asset_id=r.asset_id AND h.holder_type='canvas:'||r.canvas_id::text
         AND h.holder_id='result:'||r.id::text WHERE r.owner_id=$1`,
        [system],
      )
    ).rowCount,
  ).toBe(3);
  expect(
    (await f.pool.query('SELECT 1 FROM mio_canvas_granted_assets WHERE owner_id=$1', [system]))
      .rowCount,
  ).toBe(0);
});

it('fails before copying a supplier-only material with no local object', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const materialId = await material(f, null);
  const response = await f.request('canvases/' + firstCanvasId, 'PATCH', {
    ...key(),
    baseRevision: 0,
    document: document([node('n', 'image', { materialId })]),
  });
  expect(response.status).toBe(200);
  await expect(snapshot(f, projectId)).rejects.toMatchObject({ code: 'MATERIAL_NOT_FOUND' });
});
