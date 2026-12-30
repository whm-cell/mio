import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createAccountDomainStore } from '../../src/account-deletion/domain-store.ts';
import { releaseDeletedAccountHolds } from '../../src/assets/account-deletion.ts';
import { lockAssetOwner } from '../../src/asset-library/references.ts';
import { startCanvasOperations } from '../../src/canvas/operations.ts';
import { holdCanvasResultAssets } from '../../src/canvas/result-holders.ts';
import { canvasFixture, document, node } from './fixture.ts';

async function awaitOperation(
  f: Awaited<ReturnType<typeof canvasFixture>>,
  op: string,
  status: string,
  cookie = 'bob',
) {
  const read = async () =>
    (await f.request('canvas-operations/' + op, 'GET', undefined, cookie)).json();
  await expect.poll(async () => (await read()).status, { timeout: 6000 }).toBe(status);
  return read();
}

it('shares an explicit current projection and signs exactly the media it exposes', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project('私有项目名称');
  const root = 'canvases/' + firstCanvasId;
  const management = root + '/share';
  expect(await (await f.request(management)).json()).toEqual({ enabled: false, token: null });
  expect((await f.request(management, 'GET', undefined, 'bob')).status).toBe(404);
  const ids = await Promise.all(Array.from({ length: 9 }, () => f.asset()));
  const [
    old,
    selected,
    sibling,
    direct,
    nested,
    hidden,
    materialSource,
    shadowed,
    certifiedFallback,
  ] = ids;
  const groupId = randomUUID();
  const materialId = randomUUID();
  await f.pool.query(
    `WITH groups AS (
      INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,upstream_scope,group_type,name,auth_status,state)
      VALUES($1,$2,'onelink',$3,'onelink-volc-ark','aigc','认证私有分组','not_applicable','ready')
      RETURNING id,owner_id
    )
    INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,upstream_asset_id,asset_type,name,state,registration_credential_version)
    SELECT $4,owner_id,'onelink',id,$5,'supplier_asset_id_private_value','image','内部素材','active',1 FROM groups`,
    [groupId, f.ownerId, randomUUID(), materialId, materialSource],
  );
  const draw = {
    ...document([
      {
        id: 'author-private-group',
        type: 'canvasGroup' as const,
        x: 1,
        y: 2,
        props: { groupWidth: 300, groupHeight: 200, authorEmail: 'author@example.invalid' },
      },
      node('author-image-id', 'image', {
        parentId: 'author-private-group',
        assetId: shadowed,
        parameters: { prompt: 'original-secret-prompt', providerCredential: 'private-credential' },
      }),
      node('direct', 'image', { assetId: direct, reference: { assetId: nested } }),
      node('certified', 'image', { assetId: certifiedFallback }),
      node('text', 'text', { prompt: 'raw-private-instruction' }),
    ]),
    businessBindings: [
      {
        id: 'author-private-edge',
        fromId: 'text',
        toId: 'author-image-id',
        role: 'prompt',
        enabled: true,
        order: 0,
      },
    ],
  };
  expect(
    (
      await f.request(root, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        title: '正要分享的画布',
        document: draw,
      })
    ).status,
  ).toBe(200);
  const append = async (nodeId: string, expectedOutputVersion: number, value: object) => {
    const response = await f.request(root + '/nodes/' + nodeId + '/results', 'POST', {
      requestId: randomUUID(),
      expectedOutputVersion,
      ...value,
    });
    expect(response.status).toBe(201);
    return response.json();
  };
  const omitted = await append('author-image-id', 0, { assetId: old });
  const shown = await append('author-image-id', 1, { assetId: selected });
  await append('certified', 0, { materialId });
  await append('text', 0, { text: '已选择的公开正文' });
  await f.transaction(async (client) => {
    await lockAssetOwner(client, f.ownerId);
    await client.query(
      `INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,asset_id)
      VALUES($1,$2,$3,'author-image-id',$4,1,$5)`,
      [randomUUID(), f.ownerId, firstCanvasId, shown.batch.batchId, sibling],
    );
    await client.query(
      'UPDATE mio_canvas_result_batches SET used_inputs=\'[{"supplier_asset_id":"raw-execution-snapshot"}]\' WHERE id=$1',
      [shown.batch.batchId],
    );
    await holdCanvasResultAssets(client, f.ownerId, [firstCanvasId]);
  });

  const sharing = { requestId: randomUUID(), enabled: true };
  const enabled = await f.request(management, 'PUT', sharing);
  expect(enabled.status).toBe(200);
  const { token } = await enabled.json();
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(await (await f.request(management, 'PUT', sharing)).json()).toEqual({
    enabled: true,
    token,
  });
  const url = 'canvas-shares/' + token;
  const anonymous = (path: string) => f.request(path, 'GET', undefined, 'anonymous', '');
  const share = await anonymous(url);
  expect(share.status).toBe(200);
  expect(share.headers.get('cache-control')).toBe('no-store');
  const snapshot = await share.json();
  expect(Object.keys(snapshot).sort()).toEqual(['document', 'nodeStates', 'title']);
  expect(snapshot.title).toBe('正要分享的画布');
  expect(snapshot.document.records).toEqual([
    { id: 'item-1', type: 'canvasGroup', x: 1, y: 2, props: { groupWidth: 300, groupHeight: 200 } },
    {
      id: 'item-2',
      type: 'free-canvas-node',
      x: 0,
      y: 0,
      props: { parentId: 'item-1', nodeType: 'image' },
    },
    {
      id: 'item-3',
      type: 'free-canvas-node',
      x: 0,
      y: 0,
      props: { assetId: direct, nodeType: 'image' },
    },
    { id: 'item-4', type: 'free-canvas-node', x: 0, y: 0, props: { nodeType: 'image' } },
    { id: 'item-5', type: 'free-canvas-node', x: 0, y: 0, props: { nodeType: 'text' } },
  ]);
  expect(snapshot.document.businessBindings).toEqual([
    { id: 'edge-1', fromId: 'item-5', toId: 'item-2', role: 'prompt', order: 0, enabled: true },
  ]);
  expect(snapshot.nodeStates).toEqual([
    {
      nodeId: 'item-2',
      currentResultId: shown.currentResultId,
      outputs: [
        { index: 0, resultId: shown.currentResultId, assetId: selected },
        { index: 1, resultId: expect.any(String), assetId: sibling },
      ],
    },
    { nodeId: 'item-3', currentResultId: null, outputs: [] },
    { nodeId: 'item-4', currentResultId: null, outputs: [] },
    {
      nodeId: 'item-5',
      currentResultId: expect.any(String),
      outputs: [{ index: 0, resultId: expect.any(String), text: '已选择的公开正文' }],
    },
  ]);
  const serialized = JSON.stringify(snapshot);
  for (const privateValue of [
    f.ownerId,
    materialId,
    'materialId',
    'supplier_asset_id',
    'author@example.invalid',
    'original-secret-prompt',
    'private-credential',
    'raw-private-instruction',
    'raw-execution-snapshot',
    'usedInputs',
    old,
    hidden,
    nested,
    shadowed,
    materialSource,
    certifiedFallback,
  ])
    expect(serialized).not.toContain(privateValue);

  for (const assetId of [selected, sibling, direct]) {
    const signed = await anonymous(url + '/assets/' + assetId);
    expect(signed.status).toBe(200);
    expect(await signed.json()).toEqual({
      assetId,
      url: expect.stringContaining('/mio/raw/' + assetId),
      expiresIn: 600,
    });
  }
  for (const id of [
    old,
    hidden,
    nested,
    shadowed,
    materialSource,
    materialId,
    certifiedFallback,
    randomUUID(),
  ])
    expect((await anonymous(url + '/assets/' + id)).status).toBe(404);
  const cloned = await f.request(url + '/imports', 'POST', { requestId: randomUUID() }, 'bob');
  expect(cloned.status).toBe(202);
  const imported = await awaitOperation(f, (await cloned.json()).operationId, 'succeeded');
  const cloneId = imported.result.canvasId;
  const view = await (await f.request('canvases/' + cloneId, 'GET', undefined, 'bob')).json();
  expect(view.document.records[3]).toEqual(node('item-4', 'image'));
  expect(view.nodeStates[2]).toMatchObject({ nodeId: 'item-4', currentResult: null });
  expect(JSON.stringify(view)).not.toContain(certifiedFallback);
  expect(
    (
      await f.pool.query('SELECT asset_id FROM mio_canvas_granted_assets WHERE canvas_id=$1', [
        cloneId,
      ])
    ).rows
      .map(({ asset_id }) => asset_id)
      .sort(),
  ).toEqual([direct, selected, sibling].sort());

  expect(
    (
      await f.request(root + '/nodes/author-image-id/current-result', 'PUT', {
        requestId: randomUUID(),
        expectedOutputVersion: 2,
        resultId: omitted.currentResultId,
      })
    ).status,
  ).toBe(200);
  expect((await anonymous(url + '/assets/' + old)).status).toBe(200);
  for (const id of [selected, sibling])
    expect((await anonymous(url + '/assets/' + id)).status).toBe(404);

  const rotation = { requestId: randomUUID(), enabled: true, rotate: true };
  const next = await (await f.request(management, 'PUT', rotation)).json();
  expect(next.token).not.toBe(token);
  expect(await (await f.request(management, 'PUT', rotation)).json()).toEqual(next);
  expect((await anonymous(url)).status).toBe(404);
  expect((await anonymous(url + '/assets/' + old)).status).toBe(404);
  expect((await anonymous('canvas-shares/' + next.token)).status).toBe(200);
});

it('preserves string custom labels for groups and every ordinary node type in a share', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const root = 'canvases/' + firstCanvasId;
  const draw = document([
    { id: 'group', type: 'canvasGroup' as const, x: 10, y: 20, props: { label: '构图组' } },
    node('text', 'text', { label: '文案节点' }),
    node('image', 'image', { label: '图片节点' }),
    node('video', 'video', { label: '视频节点' }),
    node('audio', 'audio', { label: '音频节点' }),
  ]);
  expect(
    (
      await f.request(root, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: draw,
      })
    ).status,
  ).toBe(200);
  const { token } = await (
    await f.request(root + '/share', 'PUT', { requestId: randomUUID(), enabled: true })
  ).json();
  const response = await f.request('canvas-shares/' + token, 'GET', undefined, 'anonymous');
  expect(response.status).toBe(200);
  const snapshot = await response.json();
  expect(
    snapshot.document.records.map((record: { props: { label?: string } }) => record.props.label),
  ).toEqual(['构图组', '文案节点', '图片节点', '视频节点', '音频节点']);
});

it('ignores non-string labels and keeps private share fields out of the snapshot', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const root = 'canvases/' + firstCanvasId;
  const draw = document([
    {
      id: 'group',
      type: 'canvasGroup' as const,
      x: 0,
      y: 0,
      props: { label: 42, authorEmail: 'author@example.invalid' },
    },
    node('image', 'image', {
      label: { hidden: 'private-label-object' },
      prompt: 'private-prompt',
      parameters: { providerCredential: 'private-credential' },
      filename: 'private-filename.mp4',
    }),
    node('text', 'text', { label: null, prompt: 'private-text-prompt' }),
    node('clip', 'clip', { label: ['private-label-array'], clip: { sources: [], segments: [] } }),
  ]);
  expect(
    (
      await f.request(root, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: draw,
      })
    ).status,
  ).toBe(200);
  const { token } = await (
    await f.request(root + '/share', 'PUT', { requestId: randomUUID(), enabled: true })
  ).json();
  const response = await f.request('canvas-shares/' + token, 'GET', undefined, 'anonymous');
  expect(response.status).toBe(200);
  const snapshot = await response.json();
  for (const record of snapshot.document.records) expect(record.props).not.toHaveProperty('label');
  const serialized = JSON.stringify(snapshot);
  for (const privateValue of [
    'private-label-object',
    'private-label-array',
    'private-prompt',
    'private-text-prompt',
    'private-credential',
    'private-filename.mp4',
    'author@example.invalid',
    'materialId',
  ])
    expect(serialized).not.toContain(privateValue);
});

it('keeps group and ordinary node labels when importing a shared canvas', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const root = 'canvases/' + firstCanvasId;
  const draw = document([
    { id: 'group', type: 'canvasGroup' as const, x: 0, y: 0, props: { label: '导入分组' } },
    node('text', 'text', { label: '导入文本' }),
    node('image', 'image', { label: '导入图片' }),
    node('video', 'video', { label: '导入视频' }),
    node('audio', 'audio', { label: '导入音频' }),
    node('clip', 'clip', {
      label: '导入时移除',
      clip: { sources: [], segments: [] },
      referenceInputs: [],
    }),
  ]);
  expect(
    (
      await f.request(root, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: draw,
      })
    ).status,
  ).toBe(200);
  const { token } = await (
    await f.request(root + '/share', 'PUT', { requestId: randomUUID(), enabled: true })
  ).json();
  const queued = await f.request(
    'canvas-shares/' + token + '/imports',
    'POST',
    { requestId: randomUUID() },
    'bob',
  );
  expect(queued.status).toBe(202);
  const operation = await awaitOperation(f, (await queued.json()).operationId, 'succeeded');
  const imported = await f.request(
    'canvases/' + operation.result.canvasId,
    'GET',
    undefined,
    'bob',
  );
  expect(imported.status).toBe(200);
  const view = await imported.json();
  expect(
    view.document.records.map(
      (record: { type: string; props: { nodeType?: string; label?: string } }) => ({
        type: record.type,
        nodeType: record.props.nodeType,
        label: record.props.label,
      }),
    ),
  ).toEqual([
    { type: 'canvasGroup', nodeType: undefined, label: '导入分组' },
    { type: 'free-canvas-node', nodeType: 'text', label: '导入文本' },
    { type: 'free-canvas-node', nodeType: 'image', label: '导入图片' },
    { type: 'free-canvas-node', nodeType: 'video', label: '导入视频' },
    { type: 'free-canvas-node', nodeType: 'audio', label: '导入音频' },
  ]);
});

it('signs only matching, live thumbnails without hiding the granted original', async () => {
  const f = await canvasFixture();
  const { firstCanvasId: canvasId } = await f.project('接收方', 'bob');
  const assetId = await f.asset();
  const key = `mio/thumbnails/${assetId}.webp`;
  await f.pool.query(
    `INSERT INTO mio_canvas_granted_assets(owner_id,canvas_id,asset_id,source_owner_id)
      VALUES($1,$2,$3,$4)`,
    [f.otherId, canvasId, assetId, f.ownerId],
  );
  const resolve = async () => {
    const response = await f.request(
      'assets/resolve',
      'POST',
      { canvasId, assetIds: [assetId] },
      'bob',
    );
    expect(response.status).toBe(200);
    const { assets } = await response.json();
    expect(assets).toMatchObject([
      {
        assetId,
        available: true,
        originalUrl: expect.stringContaining('/mio/raw/' + assetId),
        expiresIn: 600,
      },
    ]);
    return assets[0].thumbnailUrl;
  };
  expect(await resolve()).toBeNull();
  await f.pool.query(
    `INSERT INTO mio_asset_thumbnails(asset_id,owner_id,thumbnail_key,content_type,size_bytes,width,height)
      VALUES($1,$2,$3,'image/webp',42,480,240)`,
    [assetId, f.otherId, key],
  );
  expect(await resolve()).toBeNull();
  await f.pool.query('UPDATE mio_asset_thumbnails SET owner_id=$1 WHERE asset_id=$2', [
    f.ownerId,
    assetId,
  ]);
  expect(await resolve()).toBe(`https://cos.invalid/${key}?inline=image%2Fwebp`);
  for (const state of ['pending', 'deleting', 'deleted']) {
    await f.pool.query(
      `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state) VALUES($1,$2,$3)
        ON CONFLICT(object_key) DO UPDATE SET state=EXCLUDED.state`,
      [key, f.ownerId, state],
    );
    expect(await resolve()).toBeNull();
  }
});

it('clones to a new recipient project and manages independent holds after share revocation', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const root = 'canvases/' + firstCanvasId;
  const assetId = await f.asset();
  const separate = await f.asset();
  const draw = document([node('output', 'image'), node('direct', 'image', { assetId: separate })]);
  expect(
    (await f.request(root, 'PATCH', { requestId: randomUUID(), baseRevision: 0, document: draw }))
      .status,
  ).toBe(200);
  expect(
    (
      await f.request(root + '/nodes/output/results', 'POST', {
        requestId: randomUUID(),
        expectedOutputVersion: 0,
        assetId,
      })
    ).status,
  ).toBe(201);
  const physicalUsage = async () =>
    (
      await f.pool.query(
        'SELECT owner_id,used_bytes,object_count FROM mio_storage_usage WHERE used_bytes>0 ORDER BY owner_id',
      )
    ).rows;
  const initialUsage = await physicalUsage();
  const { token } = await (
    await f.request(root + '/share', 'PUT', { requestId: randomUUID(), enabled: true })
  ).json();
  const path = 'canvas-shares/' + token;
  const body = { requestId: randomUUID() };
  expect((await f.request(path + '/imports', 'POST', body, 'anonymous')).status).toBe(401);
  const accept = () => f.request(path + '/imports', 'POST', body, 'bob');
  const responses = await Promise.all([accept(), accept()]);
  expect(responses.map(({ status }) => status)).toEqual([202, 202]);
  const accepted = await responses[0]!.json();
  expect(await responses[1]!.json()).toEqual(accepted);
  expect((await f.request('canvas-operations/' + accepted.operationId)).status).toBe(404);
  const completed = await awaitOperation(f, accepted.operationId, 'succeeded');
  expect(completed).toMatchObject({ kind: 'shareImport', errorCode: null });
  const { canvasId, projectId } = completed.result;
  expect(
    (await (await f.request('canvas-projects', 'GET', undefined, 'bob')).json()).items,
  ).toMatchObject([{ id: projectId, coverUrl: expect.stringContaining('/mio/raw/' + assetId) }]);
  const ownCanvas = 'canvases/' + canvasId;
  const bob = (route: string, method = 'GET', input?: unknown) =>
    f.request(route, method, input, 'bob');
  expect((await f.request(ownCanvas)).status).toBe(404);
  expect(await (await bob(ownCanvas)).json()).toMatchObject({
    id: canvasId,
    document: {
      records: [
        { props: { nodeType: 'image' } },
        { props: { assetId: separate, nodeType: 'image' } },
      ],
    },
    nodeStates: [{ currentResult: { assetId }, usedInputs: [] }, { currentResult: null }],
  });
  const receive = (id?: string) =>
    bob('assets/resolve', 'POST', { canvasId: id, assetIds: [assetId, separate] });
  const missing = [assetId, separate].map((id) => ({ assetId: id, available: false }));
  expect((await (await receive()).json()).assets).toEqual(missing);
  expect(
    (await f.request(root + '/share', 'PUT', { requestId: randomUUID(), enabled: false })).status,
  ).toBe(200);
  expect((await f.request(path, 'GET', undefined, 'anonymous')).status).toBe(404);
  expect((await f.request(path + '/assets/' + assetId, 'GET', undefined, 'anonymous')).status).toBe(
    404,
  );
  expect(await (await accept()).json()).toEqual(accepted);
  expect(
    (await f.request(path + '/imports', 'POST', { requestId: randomUUID() }, 'bob')).status,
  ).toBe(404);
  expect(
    (
      await f.request(root, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 1,
        document: document(),
      })
    ).status,
  ).toBe(200);

  const grantHolds = async (target: string) =>
    (
      await f.pool.query(
        'SELECT owner_id,asset_id FROM mio_asset_holders WHERE holder_type=$1 ORDER BY asset_id',
        ['canvas-shared:' + target],
      )
    ).rows;
  expect(await grantHolds(canvasId)).toEqual(
    expect.arrayContaining(
      [assetId, separate].map((id) => ({ owner_id: f.ownerId, asset_id: id })),
    ),
  );
  expect(await physicalUsage()).toEqual(initialUsage);
  expect((await f.pool.query('SELECT id FROM mio_assets')).rowCount).toBe(2);
  expect((await f.pool.query('SELECT id FROM mio_asset_history')).rowCount).toBe(0);
  const grantedAssets = (await (await receive(canvasId)).json()).assets;
  for (const grant of grantedAssets) expect(grant).not.toHaveProperty('filename');
  expect(grantedAssets).toMatchObject(
    [assetId, separate].map((id) => ({
      assetId: id,
      available: true,
      originalUrl: expect.stringContaining('/mio/raw/' + id),
    })),
  );

  const copy = await (await bob(ownCanvas + '/copies', 'POST', { requestId: randomUUID() })).json();
  const destination = (await awaitOperation(f, copy.operationId, 'succeeded')).result.canvasId;
  expect((await (await receive(destination)).json()).assets).toMatchObject(
    [assetId, separate].map((id) => ({ assetId: id, available: true })),
  );
  const projectCopy = await (
    await bob('canvas-projects/' + projectId + '/copies', 'POST', {
      requestId: randomUUID(),
    })
  ).json();
  const copiedProjectCanvas = (await awaitOperation(f, projectCopy.operationId, 'succeeded')).result
    .canvasId;
  expect((await (await receive(copiedProjectCanvas)).json()).assets).toMatchObject(
    [assetId, separate].map((id) => ({ assetId: id, available: true })),
  );
  const unrelated = (await f.project('其他项目', 'bob')).firstCanvasId;
  const bOwned = await f.asset(f.otherId);
  expect(
    (
      await bob(ownCanvas, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: document([
          node('item-1', 'image'),
          node('item-2', 'image', { assetId: separate }),
          node('own-media', 'image', { assetId: bOwned }),
        ]),
      })
    ).status,
  ).toBe(200);
  const reShare = await (
    await bob(ownCanvas + '/share', 'PUT', {
      requestId: randomUUID(),
      enabled: true,
    })
  ).json();
  const republished = 'canvas-shares/' + reShare.token;
  const publicCopy = await f.request(republished, 'GET', undefined, 'anonymous', '');
  expect(publicCopy.status).toBe(200);
  const publishedDocument = await publicCopy.json();
  expect(
    publishedDocument.document.records.map((record: { props: unknown }) => record.props),
  ).toEqual([{ nodeType: 'image' }, { nodeType: 'image' }, { nodeType: 'image', assetId: bOwned }]);
  expect(JSON.stringify(publishedDocument)).not.toContain(assetId);
  expect(JSON.stringify(publishedDocument)).not.toContain(separate);
  expect(
    (await f.request(republished + '/assets/' + bOwned, 'GET', undefined, 'anonymous')).status,
  ).toBe(200);
  const importedAgain = await f.request(republished + '/imports', 'POST', {
    requestId: randomUUID(),
  });
  expect(importedAgain.status).toBe(202);
  const reClone = (
    await awaitOperation(f, (await importedAgain.json()).operationId, 'succeeded', 'alice')
  ).result.canvasId;
  expect(
    (
      await f.pool.query('SELECT asset_id FROM mio_canvas_granted_assets WHERE canvas_id=$1', [
        reClone,
      ])
    ).rows,
  ).toEqual([{ asset_id: bOwned }]);
  const reCloneView = await (await f.request('canvases/' + reClone)).json();
  expect(JSON.stringify(reCloneView)).not.toContain(assetId);
  expect(JSON.stringify(reCloneView)).not.toContain(separate);
  expect(
    (
      await f.request('canvases/' + reClone, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: document(),
      })
    ).status,
  ).toBe(200);
  for (const id of [assetId, separate])
    expect(
      (await f.request(republished + '/assets/' + id, 'GET', undefined, 'anonymous')).status,
    ).toBe(404);
  expect((await (await receive(unrelated)).json()).assets).toEqual(missing);
  expect(
    (
      await bob(ownCanvas, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 1,
        document: document([
          node('item-1', 'image'),
          node('new-slot', 'image', { assetId: separate }),
        ]),
      })
    ).status,
  ).toBe(200);
  expect(await grantHolds(canvasId)).toHaveLength(2);
  expect(
    (
      await bob(ownCanvas, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 2,
        document: document(),
      })
    ).status,
  ).toBe(200);
  expect(await grantHolds(canvasId)).toEqual([]);
  expect((await (await receive(canvasId)).json()).assets).toEqual(missing);
  expect(await grantHolds(destination)).toHaveLength(2);
  expect(await physicalUsage()).toEqual(initialUsage);
  const domain = await createAccountDomainStore(f.database.url, 'canvas-grants');
  try {
    const covers = async () => {
      const page: { items: { coverUrl: string | null }[] } = await (
        await bob('canvas-projects')
      ).json();
      return page.items.map(({ coverUrl }) => coverUrl);
    };
    expect(await covers()).toContainEqual(expect.stringContaining('/mio/raw/' + assetId));
    await domain.closeAccount(f.otherId, new Date());
    // The fixture still authenticates the old cookie before the receiver's rows are cleaned.
    const sign = vi.spyOn(f.objects, 'originalUrl');
    expect(await covers()).not.toContainEqual(expect.any(String));
    expect(sign).not.toHaveBeenCalled();
    sign.mockRestore();
    await releaseDeletedAccountHolds(domain, f.otherId);
    expect(await releaseDeletedAccountHolds(domain, f.otherId)).toMatchObject({
      done: true,
      remaining: 0,
    });
    expect(await grantHolds(destination)).toEqual([]);
    expect(await grantHolds(copiedProjectCanvas)).toEqual([]);
    expect(
      (await f.pool.query('SELECT id FROM mio_assets WHERE owner_id=$1', [f.ownerId])).rowCount,
    ).toBe(2);
  } finally {
    await domain.close();
  }
});

it('revalidates the accepted share token before a recovered operation can clone', async () => {
  const f = await canvasFixture();
  await f.store.operations.close();
  const { firstCanvasId } = await f.project();
  const root = 'canvases/' + firstCanvasId;
  const { token } = await (
    await f.request(root + '/share', 'PUT', { requestId: randomUUID(), enabled: true })
  ).json();
  const body = { requestId: randomUUID() };
  const path = 'canvas-shares/' + token + '/imports';
  const accepted = await f.request(path, 'POST', body, 'bob');
  expect(accepted.status).toBe(202);
  const operation = await accepted.json();
  expect(
    (await f.request(root + '/share', 'PUT', { requestId: randomUUID(), enabled: false })).status,
  ).toBe(200);
  expect(
    (
      await f.request(root, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        title: '此时已经私有',
      })
    ).status,
  ).toBe(200);
  const reopened = await (
    await f.request(root + '/share', 'PUT', {
      requestId: randomUUID(),
      enabled: true,
    })
  ).json();
  expect(reopened.token).not.toBe(token);
  const fresh = await f.request('canvas-shares/' + reopened.token, 'GET', undefined, 'anonymous');
  expect(await fresh.json()).toMatchObject({ title: '此时已经私有' });
  const restarted = startCanvasOperations(f.store.pool, f.store.materialsInstalled);
  try {
    expect(await awaitOperation(f, operation.operationId, 'failed')).toMatchObject({
      result: null,
      errorCode: 'SHARE_NOT_FOUND',
    });
    expect(await (await f.request(path, 'POST', body, 'bob')).json()).toEqual(operation);
    expect(
      (await (await f.request('canvas-projects', 'GET', undefined, 'bob')).json()).items,
    ).toEqual([]);
  } finally {
    await restarted.close();
  }
});

it('clears unavailable granted input slots when copying after a lost original and allows saving the copy', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const source = 'canvases/' + firstCanvasId;
  const grantedAssetId = await f.asset();
  const localAssetId = await f.asset(f.otherId);
  expect(
    (
      await f.request(source, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: document([node('source', 'image', { assetId: grantedAssetId })]),
      })
    ).status,
  ).toBe(200);
  const { token } = await (
    await f.request(source + '/share', 'PUT', {
      requestId: randomUUID(),
      enabled: true,
    })
  ).json();
  const bob = (path: string, method = 'GET', input?: unknown) =>
    f.request(path, method, input, 'bob');
  const accepted = await (
    await bob('canvas-shares/' + token + '/imports', 'POST', {
      requestId: randomUUID(),
    })
  ).json();
  const imported = await awaitOperation(f, accepted.operationId, 'succeeded');
  const received = 'canvases/' + imported.result.canvasId;
  expect((await (await bob('canvas-projects')).json()).items[0].coverUrl).toContain(
    '/mio/raw/' + grantedAssetId,
  );
  expect(
    (
      await bob(received, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: document([
          node('item-1', 'image', {
            assetId: grantedAssetId,
            slots: [{ assetId: grantedAssetId }, { assetId: localAssetId }],
          }),
          node('local-output', 'image', { label: '保留节点结果' }),
        ]),
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await bob(received + '/nodes/local-output/results', 'POST', {
        requestId: randomUUID(),
        expectedOutputVersion: 0,
        assetId: localAssetId,
      })
    ).status,
  ).toBe(201);
  // A migrated or missing original may be unavailable even while a logical grant still exists.
  await f.pool.query("UPDATE mio_assets SET state='expired' WHERE owner_id=$1 AND id=$2", [
    f.ownerId,
    grantedAssetId,
  ]);

  const queued = await bob(received + '/copies', 'POST', { requestId: randomUUID() });
  expect(queued.status).toBe(202);
  const copied = await awaitOperation(f, (await queued.json()).operationId, 'succeeded');
  const canvasId = copied.result.canvasId;
  const copiedPath = 'canvases/' + canvasId;
  const view = await (await bob(copiedPath)).json();
  expect(view.document.records).toEqual([
    node('item-1', 'image', { slots: [{}, { assetId: localAssetId }] }),
    node('local-output', 'image', { label: '保留节点结果' }),
  ]);
  expect(view.nodeStates).toMatchObject([
    { nodeId: 'item-1', currentResult: null },
    { nodeId: 'local-output', currentResult: { assetId: localAssetId } },
  ]);
  const moved = {
    ...view.document,
    records: [{ ...view.document.records[0], x: 80 }, view.document.records[1]],
  };
  expect(
    (
      await bob(copiedPath, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: moved,
      })
    ).status,
  ).toBe(200);
  expect((await (await bob(copiedPath)).json()).document).toEqual(moved);
  expect(
    (
      await f.pool.query(
        'SELECT asset_id,granted_asset_id FROM mio_canvas_inputs WHERE canvas_id=$1',
        [canvasId],
      )
    ).rows,
  ).toEqual([{ asset_id: localAssetId, granted_asset_id: null }]);
});
