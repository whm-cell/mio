import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { checkCanvasSchema, migrateCanvasSchema } from '../../src/canvas/schema.ts';
import { canvasFixture, document, node } from './fixture.ts';

type CanvasFixture = Awaited<ReturnType<typeof canvasFixture>>;

async function shareDocument(f: CanvasFixture, draw: object) {
  const { firstCanvasId } = await f.project();
  const saved = await f.request('canvases/' + firstCanvasId, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 0,
    document: draw,
  });
  expect(saved.status).toBe(200);
  const shared = await f.request('canvases/' + firstCanvasId + '/share', 'PUT', {
    requestId: randomUUID(),
    enabled: true,
  });
  expect(shared.status).toBe(200);
  const token = (await shared.json()).token as string;
  return { firstCanvasId, token, url: 'canvas-shares/' + token };
}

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

it('shows empty and grouped clip layouts when an existing share is reopened', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const shared = await f.request(path + '/share', 'PUT', {
    requestId: randomUUID(),
    enabled: true,
  });
  expect(shared.status).toBe(200);
  const url = 'canvas-shares/' + (await shared.json()).token;
  const read = async () => {
    const response = await f.request(url, 'GET', undefined, '');
    expect(response.status).toBe(200);
    return response.json();
  };
  expect((await read()).document.records).toEqual([]);

  const clip = { sources: [], segments: [] };
  const group = {
    id: 'private-group',
    type: 'canvasGroup' as const,
    x: 400,
    y: 200,
    props: { groupWidth: 600, groupHeight: 360, label: '剪辑分组' },
  };
  const size = { width: 320, height: 180 };
  const position = { x: 25, y: 50 };
  const saved = await f.request(path, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 0,
    document: document([
      node('empty', 'clip', { label: '空剪辑', clip, referenceInputs: [] }),
      group,
      {
        ...node('grouped', 'clip', { label: '组内剪辑', clip, parentId: group.id, ...size }),
        ...position,
      },
    ]),
  });
  expect(saved.status).toBe(200);
  const snapshot = await read();
  expect(snapshot.document).toEqual(
    document([
      node('item-1', 'clip', { label: '空剪辑' }),
      { ...group, id: 'item-2' },
      {
        ...node('item-3', 'clip', { label: '组内剪辑', parentId: 'item-2', ...size }),
        ...position,
      },
    ]),
  );
  expect(snapshot.nodeStates).toEqual([
    { nodeId: 'item-1', currentResultId: null, outputs: [] },
    { nodeId: 'item-3', currentResultId: null, outputs: [] },
  ]);
});

it('shares only the clip layout and incoming edge, keeps owner edits and omits clips from imports', async () => {
  const f = await canvasFixture();
  const { firstCanvasId, projectId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const image = await f.asset();
  const previousImage = await f.asset();
  const video = await f.asset(f.ownerId, 'video/mp4');
  const draft = {
    ...document([
      node('source', 'image', { assetId: image }),
      node('edit', 'clip', {
        label: '时间线剪辑',
        referenceInputs: [{ sourceId: 'source', slot: 0, manual: true }],
        clip: {
          sources: [{ sourceId: 'source', key: previousImage }],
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
      { id: 'input', fromId: 'source', toId: 'edit', role: 'reference', enabled: true, order: 0 },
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
      node('item-2', 'clip', { label: '时间线剪辑' }),
      node('item-3', 'text'),
      node('item-4', 'video'),
    ]),
    businessBindings: [
      {
        id: 'edge-1',
        fromId: 'item-1',
        toId: 'item-2',
        role: 'reference',
        enabled: true,
        order: 0,
      },
      { id: 'edge-2', fromId: 'item-3', toId: 'item-1', role: 'prompt', enabled: true, order: 0 },
    ],
  });
  expect(snapshot.nodeStates).toEqual([
    { nodeId: 'item-1', currentResultId: null, outputs: [] },
    { nodeId: 'item-2', currentResultId: null, outputs: [] },
    { nodeId: 'item-3', currentResultId: null, outputs: [] },
    {
      nodeId: 'item-4',
      currentResultId,
      outputs: [{ index: 0, resultId: currentResultId, assetId: video }],
    },
  ]);
  expect(JSON.stringify(snapshot)).not.toContain('未发布字幕');
  expect(JSON.stringify(snapshot)).not.toContain(previousImage);
  expect((await f.request(url + '/assets/' + previousImage, 'GET', undefined, '')).status).toBe(
    404,
  );
  expect((await f.request(url + '/assets/' + video, 'GET', undefined, 'anonymous')).status).toBe(
    200,
  );
  const imported = await clone(url + '/imports', 'bob');
  expect(imported.document).toEqual({
    ...document([
      node('item-1', 'image', { assetId: image }),
      node('item-2', 'text'),
      node('item-3', 'video'),
    ]),
    businessBindings: [
      { id: 'edge-1', fromId: 'item-2', toId: 'item-1', role: 'prompt', enabled: true, order: 0 },
    ],
  });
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

it('projects the earliest visible frame, keeps untracked inputs out of cover selection, and sanitizes transforms', async () => {
  const f = await canvasFixture();
  const unused = await f.asset();
  const first = await f.asset();
  const draw = {
    ...document([
      node('unused', 'image', { assetId: unused }),
      node('first', 'image', { assetId: first }),
      node('edit', 'clip', {
        label: '时间线剪辑',
        referenceInputs: [
          { sourceId: 'unused', slot: 0 },
          { sourceId: 'first', slot: 1 },
        ],
        clip: {
          sources: [
            { sourceId: 'unused', key: unused },
            { sourceId: 'first', key: first },
          ],
          segments: [
            {
              id: 'first-frame',
              sourceId: 'first',
              type: 'image',
              track: 'V1',
              start: 1,
              duration: 2,
              offset: 0,
              visualTransform: {
                version: 1,
                mode: 'manual',
                center_x: 0.75,
                center_y: 0.25,
                width: 0.5,
                height: 0.8,
              },
            },
            {
              id: 'second-frame',
              sourceId: 'first',
              type: 'image',
              track: 'V2',
              start: 3,
              duration: 2,
              offset: 0,
            },
            {
              id: 'private-subtitle',
              sourceId: null,
              type: 'subtitle',
              track: 'S1',
              start: 0,
              duration: 2,
              text: '不应公开',
            },
          ],
          resolution: '1080p',
          aspectRatio: '9:16',
          trackSettings: {},
        },
      }),
    ]),
    businessBindings: [
      {
        id: 'first-edge',
        fromId: 'unused',
        toId: 'edit',
        role: 'reference',
        enabled: true,
        order: 0,
      },
      {
        id: 'second-edge',
        fromId: 'first',
        toId: 'edit',
        role: 'reference',
        enabled: true,
        order: 1,
      },
    ],
  };
  const { url } = await shareDocument(f, draw);
  const response = await f.request(url, 'GET', undefined, 'anonymous');
  expect(response.status).toBe(200);
  const snapshot = await response.json();
  const clip = snapshot.document.records.find(
    (record: { props: { nodeType: string } }) => record.props.nodeType === 'clip',
  );
  expect(clip.props).toMatchObject({
    nodeType: 'clip',
    label: '时间线剪辑',
    width: 1080,
    height: 1920,
    coverAssetId: first,
    coverTransform: {
      mode: 'manual',
      center_x: 0.75,
      center_y: 0.25,
      width: 0.5,
      height: 0.8,
    },
  });
  expect(clip.props).not.toHaveProperty('clip');
  expect(clip.props).not.toHaveProperty('referenceInputs');
  expect(snapshot.document.businessBindings).toEqual([
    { id: 'edge-1', fromId: 'item-1', toId: 'item-3', role: 'reference', order: 0, enabled: true },
    { id: 'edge-2', fromId: 'item-2', toId: 'item-3', role: 'reference', order: 1, enabled: true },
  ]);
  expect(JSON.stringify(snapshot)).not.toContain('不应公开');
  expect(JSON.stringify(clip.props)).not.toContain('version');
  const signed = await f.request(url + '/assets/' + first, 'GET', undefined, 'anonymous');
  expect(signed.status).toBe(200);
  expect((await signed.json()).url).toContain(first);
});

it('omits covers for empty, non-visual, hidden and hidden-track clip timelines', async () => {
  const f = await canvasFixture();
  const image = await f.asset();
  const audio = await f.asset(f.ownerId, 'audio/mpeg');
  const clip = (id: string, clipValue: object) => node(id, 'clip', clipValue);
  const source = (sourceId: string) => ({ sourceId, key: image });
  const reference = (sourceId: string, order: number, fromId = 'source') => ({
    id: sourceId + '-edge',
    fromId,
    toId: sourceId,
    role: 'reference' as const,
    enabled: true,
    order,
  });
  const withImage = (segment: object, trackSettings: object = {}) => ({
    sources: [source('source')],
    segments: [segment],
    trackSettings,
  });
  const draw = {
    ...document([
      node('source', 'image', { assetId: image }),
      node('audio-source', 'audio', { assetId: audio }),
      clip('empty', { referenceInputs: [], clip: { sources: [], segments: [] } }),
      clip('audio-only', {
        referenceInputs: [{ sourceId: 'audio-source', slot: 0 }],
        clip: {
          sources: [{ sourceId: 'audio-source', key: audio }],
          segments: [
            {
              id: 'audio',
              sourceId: 'audio-source',
              type: 'audio',
              track: 'A1',
              start: 0,
              duration: 2,
            },
          ],
        },
      }),
      clip('subtitle-only', {
        referenceInputs: [],
        clip: {
          sources: [],
          segments: [
            {
              id: 'subtitle',
              sourceId: null,
              type: 'subtitle',
              track: 'S1',
              start: 0,
              duration: 2,
              text: '字幕',
            },
          ],
        },
      }),
      clip('hidden-frame', {
        referenceInputs: [{ sourceId: 'source', slot: 0 }],
        clip: withImage({
          id: 'hidden',
          sourceId: 'source',
          type: 'image',
          track: 'V1',
          start: 0,
          duration: 2,
          hidden: true,
          visualTransform: { mode: 'cover' },
        }),
      }),
      clip('hidden-track', {
        referenceInputs: [{ sourceId: 'source', slot: 0 }],
        clip: withImage(
          {
            id: 'hidden-track',
            sourceId: 'source',
            type: 'image',
            track: 'V2',
            start: 0,
            duration: 2,
            visualTransform: {
              mode: 'manual',
              center_x: 0.5,
              center_y: 0.5,
              width: 0.5,
              height: 0.5,
            },
          },
          { V2: { hidden: true } },
        ),
      }),
    ]),
    businessBindings: [
      reference('audio-only', 0, 'audio-source'),
      reference('hidden-frame', 0),
      reference('hidden-track', 0),
    ],
  };
  const { url } = await shareDocument(f, draw);
  const response = await f.request(url, 'GET', undefined, 'anonymous');
  expect(response.status).toBe(200);
  const snapshot = await response.json();
  for (const record of snapshot.document.records.filter(
    (item: { props: { nodeType: string } }) => item.props.nodeType === 'clip',
  )) {
    expect(record.props).not.toHaveProperty('coverAssetId');
    expect(record.props).not.toHaveProperty('coverTransform');
  }
});

it('uses a ready poster before a thumbnail and stops signing GC derivatives', async () => {
  const f = await canvasFixture(true);
  const video = await f.asset(f.ownerId, 'video/mp4');
  const poster = await f.asset(f.ownerId, 'image/jpeg');
  const thumbnail = await f.asset(f.ownerId, 'image/webp');
  await f.pool.query("UPDATE mio_assets SET source_etag='frozen' WHERE id=ANY($1::uuid[])", [
    [poster, thumbnail],
  ]);
  await f.pool.query(
    `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
     VALUES($1,$2,'canvas_video_poster',$4),($1,$3,'canvas_video_thumbnail',$4)`,
    [f.ownerId, poster, thumbnail, video],
  );
  const draw = {
    ...document([
      node('source', 'video', { assetId: video }),
      node('edit', 'clip', {
        referenceInputs: [{ sourceId: 'source', slot: 0 }],
        clip: {
          sources: [{ sourceId: 'source', key: video }],
          segments: [
            {
              id: 'video-frame',
              sourceId: 'source',
              type: 'video',
              track: 'V1',
              start: 0,
              duration: 2,
              offset: 0,
              visualTransform: { mode: 'cover' },
            },
          ],
          aspectRatio: '16:9',
        },
      }),
    ]),
    businessBindings: [
      {
        id: 'source-edge',
        fromId: 'source',
        toId: 'edit',
        role: 'reference',
        enabled: true,
        order: 0,
      },
    ],
  };
  const { url } = await shareDocument(f, draw);
  const read = async () => {
    const response = await f.request(url, 'GET', undefined, 'anonymous');
    expect(response.status).toBe(200);
    return response.json();
  };
  const first = await read();
  const firstClip = first.document.records.find(
    (record: { props: { nodeType: string } }) => record.props.nodeType === 'clip',
  );
  expect(firstClip.props.coverAssetId).toBe(poster);
  expect(firstClip.props.coverTransform).toEqual({ mode: 'cover' });
  expect((await f.request(url + '/assets/' + poster, 'GET', undefined, 'anonymous')).status).toBe(
    200,
  );
  await f.pool.query(
    `INSERT INTO mio_asset_gc_objects(owner_id,object_key,state)
     SELECT owner_id,raw_key,'deleted' FROM mio_assets WHERE id=$1`,
    [poster],
  );
  const second = await read();
  const secondClip = second.document.records.find(
    (record: { props: { nodeType: string } }) => record.props.nodeType === 'clip',
  );
  expect(secondClip.props.coverAssetId).toBe(thumbnail);
  expect((await f.request(url + '/assets/' + poster, 'GET', undefined, 'anonymous')).status).toBe(
    404,
  );
  await f.pool.query(
    `INSERT INTO mio_asset_gc_objects(owner_id,object_key,state)
     SELECT owner_id,raw_key,'deleted' FROM mio_assets WHERE id=$1`,
    [thumbnail],
  );
  const third = await read();
  const thirdClip = third.document.records.find(
    (record: { props: { nodeType: string } }) => record.props.nodeType === 'clip',
  );
  expect(thirdClip.props).not.toHaveProperty('coverAssetId');
  expect(
    (await f.request(url + '/assets/' + thumbnail, 'GET', undefined, 'anonymous')).status,
  ).toBe(404);
});

it('does not project cross-account granted assets after share import', async () => {
  const f = await canvasFixture();
  const sourceAsset = await f.asset();
  const { firstCanvasId } = await f.project();
  const root = 'canvases/' + firstCanvasId;
  const sourceDocument = document([node('source', 'image', { assetId: sourceAsset })]);
  expect(
    (
      await f.request(root, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: sourceDocument,
      })
    ).status,
  ).toBe(200);
  const { token } = await (
    await f.request(root + '/share', 'PUT', { requestId: randomUUID(), enabled: true })
  ).json();
  const imported = await f.request(
    'canvas-shares/' + token + '/imports',
    'POST',
    {
      requestId: randomUUID(),
    },
    'bob',
  );
  expect(imported.status).toBe(202);
  const operationId = (await imported.json()).operationId as string;
  await expect
    .poll(
      async () =>
        (await f.request('canvas-operations/' + operationId, 'GET', undefined, 'bob')).json(),
      { timeout: 6000 },
    )
    .toMatchObject({ status: 'succeeded' });
  const operation = await (
    await f.request('canvas-operations/' + operationId, 'GET', undefined, 'bob')
  ).json();
  const importedCanvasId = operation.result.canvasId as string;
  const importedView = await (
    await f.request('canvases/' + importedCanvasId, 'GET', undefined, 'bob')
  ).json();
  const clip = node('clip', 'clip', {
    referenceInputs: [{ sourceId: 'item-1', slot: 0 }],
    clip: {
      sources: [{ sourceId: 'item-1', key: sourceAsset }],
      segments: [
        {
          id: 'frame',
          sourceId: 'item-1',
          type: 'image',
          track: 'V1',
          start: 0,
          duration: 2,
          visualTransform: { mode: 'cover' },
        },
      ],
    },
  });
  const saved = await f.request(
    'canvases/' + importedCanvasId,
    'PATCH',
    {
      requestId: randomUUID(),
      baseRevision: importedView.revision,
      document: {
        ...importedView.document,
        records: [...importedView.document.records, clip],
        businessBindings: [
          ...importedView.document.businessBindings,
          {
            id: 'clip-edge',
            fromId: 'item-1',
            toId: 'clip',
            role: 'reference',
            order: 0,
            enabled: true,
          },
        ],
      },
    },
    'bob',
  );
  expect(saved.status).toBe(200);
  const share = await f.request(
    'canvases/' + importedCanvasId + '/share',
    'PUT',
    { requestId: randomUUID(), enabled: true },
    'bob',
  );
  expect(share.status).toBe(200);
  const bobToken = (await share.json()).token as string;
  const url = 'canvas-shares/' + bobToken;
  const snapshot = await (await f.request(url, 'GET', undefined, 'anonymous')).json();
  const sharedClip = snapshot.document.records.find(
    (record: { props: { nodeType: string } }) => record.props.nodeType === 'clip',
  );
  expect(sharedClip.props).not.toHaveProperty('coverAssetId');
  expect(sharedClip.props).not.toHaveProperty('coverTransform');
  expect(
    (await f.request(url + '/assets/' + sourceAsset, 'GET', undefined, 'anonymous')).status,
  ).toBe(404);
});

it('does not project a certified material selected after a regular asset', async () => {
  const f = await canvasFixture();
  const ordinary = await f.asset();
  const materialSource = await f.asset();
  const materialId = randomUUID();
  const groupId = randomUUID();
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
  const { firstCanvasId } = await f.project();
  const root = 'canvases/' + firstCanvasId;
  expect(
    (
      await f.request(root, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: document([node('source', 'image', { assetId: ordinary })]),
      })
    ).status,
  ).toBe(200);
  const replaced = await f.request(root, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 1,
    document: {
      ...document([
        node('source', 'image', { materialId }),
        node('clip', 'clip', {
          referenceInputs: [{ sourceId: 'source', slot: 0 }],
          clip: {
            sources: [{ sourceId: 'source', key: materialId }],
            segments: [
              {
                id: 'material-frame',
                sourceId: 'source',
                type: 'image',
                track: 'V1',
                start: 0,
                duration: 2,
                visualTransform: { mode: 'cover' },
              },
            ],
          },
        }),
      ]),
      businessBindings: [
        {
          id: 'material-edge',
          fromId: 'source',
          toId: 'clip',
          role: 'reference',
          order: 0,
          enabled: true,
        },
      ],
    },
  });
  expect(replaced.status).toBe(200);
  const share = await f.request(root + '/share', 'PUT', {
    requestId: randomUUID(),
    enabled: true,
  });
  expect(share.status).toBe(200);
  const url = 'canvas-shares/' + (await share.json()).token;
  const snapshot = await (await f.request(url, 'GET', undefined, 'anonymous')).json();
  const sharedClip = snapshot.document.records.find(
    (record: { props: { nodeType: string } }) => record.props.nodeType === 'clip',
  );
  expect(sharedClip.props).not.toHaveProperty('coverAssetId');
  expect(sharedClip.props).not.toHaveProperty('coverTransform');
  expect(
    (await f.request(url + '/assets/' + materialId, 'GET', undefined, 'anonymous')).status,
  ).toBe(404);
  expect((await f.request(url + '/assets/' + ordinary, 'GET', undefined, 'anonymous')).status).toBe(
    404,
  );
});

it('revokes rotated share poster signatures and unreferenced old posters', async () => {
  const f = await canvasFixture(true);
  const video = await f.asset(f.ownerId, 'video/mp4');
  const poster = await f.asset(f.ownerId, 'image/jpeg');
  const image = await f.asset(f.ownerId, 'image/png');
  await f.pool.query("UPDATE mio_assets SET source_etag='frozen' WHERE id=$1", [poster]);
  await f.pool.query(
    `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
     VALUES($1,$2,'canvas_video_poster',$3)`,
    [f.ownerId, poster, video],
  );
  const makeDraw = (sourceId: string, sourceType: 'image' | 'video') => ({
    ...document([
      node('source', sourceType, { assetId: sourceId }),
      node('clip', 'clip', {
        referenceInputs: [{ sourceId: 'source', slot: 0 }],
        clip: {
          sources: [{ sourceId: 'source', key: sourceId }],
          segments: [
            {
              id: 'frame',
              sourceId: 'source',
              type: sourceType,
              track: 'V1',
              start: 0,
              duration: 2,
              visualTransform: { mode: 'cover' },
            },
          ],
        },
      }),
    ]),
    businessBindings: [
      {
        id: 'source-edge',
        fromId: 'source',
        toId: 'clip',
        role: 'reference' as const,
        order: 0,
        enabled: true,
      },
    ],
  });
  const { firstCanvasId } = await f.project();
  const root = 'canvases/' + firstCanvasId;
  expect(
    (
      await f.request(root, 'PATCH', {
        requestId: randomUUID(),
        baseRevision: 0,
        document: makeDraw(video, 'video'),
      })
    ).status,
  ).toBe(200);
  const enabled = await f.request(root + '/share', 'PUT', {
    requestId: randomUUID(),
    enabled: true,
  });
  const oldToken = (await enabled.json()).token as string;
  const oldUrl = 'canvas-shares/' + oldToken;
  expect((await f.request(oldUrl, 'GET', undefined, 'anonymous')).status).toBe(200);
  expect(
    (await f.request(oldUrl + '/assets/' + poster, 'GET', undefined, 'anonymous')).status,
  ).toBe(200);
  const rotated = await f.request(root + '/share', 'PUT', {
    requestId: randomUUID(),
    enabled: true,
    rotate: true,
  });
  const newToken = (await rotated.json()).token as string;
  const newUrl = 'canvas-shares/' + newToken;
  expect(newToken).not.toBe(oldToken);
  expect((await f.request(oldUrl, 'GET', undefined, 'anonymous')).status).toBe(404);
  expect(
    (await f.request(oldUrl + '/assets/' + poster, 'GET', undefined, 'anonymous')).status,
  ).toBe(404);
  expect(
    (await f.request(newUrl + '/assets/' + poster, 'GET', undefined, 'anonymous')).status,
  ).toBe(200);
  const updated = await f.request(root, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 1,
    document: {
      ...document([
        node('source', 'video', { assetId: video }),
        node('image-source', 'image', { assetId: image }),
        node('clip', 'clip', {
          referenceInputs: [{ sourceId: 'image-source', slot: 0 }],
          clip: {
            sources: [{ sourceId: 'image-source', key: image }],
            segments: [
              {
                id: 'image-frame',
                sourceId: 'image-source',
                type: 'image',
                track: 'V1',
                start: 0,
                duration: 2,
              },
            ],
          },
        }),
      ]),
      businessBindings: [
        {
          id: 'image-edge',
          fromId: 'image-source',
          toId: 'clip',
          role: 'reference' as const,
          order: 0,
          enabled: true,
        },
      ],
    },
  });
  expect(updated.status).toBe(200);
  const snapshot = await (await f.request(newUrl, 'GET', undefined, 'anonymous')).json();
  const clip = snapshot.document.records.find(
    (record: { props: { nodeType: string } }) => record.props.nodeType === 'clip',
  );
  expect(clip.props.coverAssetId).toBe(image);
  expect(
    (await f.request(newUrl + '/assets/' + poster, 'GET', undefined, 'anonymous')).status,
  ).toBe(404);
});

it('refreshes the same share after a clip edit and revokes the old cover on close', async () => {
  const f = await canvasFixture();
  const oldImage = await f.asset();
  const newImage = await f.asset();
  const makeDraw = (assetId: string) => ({
    ...document([
      node('source', 'image', { assetId }),
      node('edit', 'clip', {
        referenceInputs: [{ sourceId: 'source', slot: 0 }],
        clip: {
          sources: [{ sourceId: 'source', key: assetId }],
          segments: [
            {
              id: 'frame',
              sourceId: 'source',
              type: 'image',
              track: 'V1',
              start: 0,
              duration: 2,
              offset: 0,
            },
          ],
          aspectRatio: '1:1',
        },
      }),
    ]),
    businessBindings: [
      {
        id: 'source-edge',
        fromId: 'source',
        toId: 'edit',
        role: 'reference',
        enabled: true,
        order: 0,
      },
    ],
  });
  const { firstCanvasId, token, url } = await shareDocument(f, makeDraw(oldImage));
  const read = async () => (await f.request(url, 'GET', undefined, 'anonymous')).json();
  const first = await read();
  const firstClip = first.document.records.find(
    (record: { props: { nodeType: string } }) => record.props.nodeType === 'clip',
  );
  expect(firstClip.props.coverAssetId).toBe(oldImage);
  const updated = await f.request('canvases/' + firstCanvasId, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 1,
    document: makeDraw(newImage),
  });
  expect(updated.status).toBe(200);
  const second = await read();
  const secondClip = second.document.records.find(
    (record: { props: { nodeType: string } }) => record.props.nodeType === 'clip',
  );
  expect(secondClip.props.coverAssetId).toBe(newImage);
  expect((await f.request(url + '/assets/' + oldImage, 'GET', undefined, 'anonymous')).status).toBe(
    404,
  );
  const closed = await f.request('canvases/' + firstCanvasId + '/share', 'PUT', {
    requestId: randomUUID(),
    enabled: false,
  });
  expect(closed.status).toBe(200);
  expect((await f.request(url, 'GET', undefined, 'anonymous')).status).toBe(404);
  expect((await f.request(url + '/assets/' + newImage, 'GET', undefined, 'anonymous')).status).toBe(
    404,
  );
  expect(token).toHaveLength(43);
});
