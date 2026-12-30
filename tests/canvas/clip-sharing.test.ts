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
    props: { groupWidth: 600, groupHeight: 360 },
  };
  const size = { width: 320, height: 180 };
  const position = { x: 25, y: 50 };
  const saved = await f.request(path, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 0,
    document: document([
      node('empty', 'clip', { clip, referenceInputs: [] }),
      group,
      { ...node('grouped', 'clip', { clip, parentId: group.id, ...size }), ...position },
    ]),
  });
  expect(saved.status).toBe(200);
  const snapshot = await read();
  expect(snapshot.document).toEqual(
    document([
      node('item-1', 'clip'),
      { ...group, id: 'item-2' },
      { ...node('item-3', 'clip', { parentId: 'item-2', ...size }), ...position },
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
      node('item-2', 'clip'),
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

it('projects a visible image cover, aspect ratio and sanitized transform from the first track frame', async () => {
  const f = await canvasFixture();
  const first = await f.asset();
  const second = await f.asset();
  const draw = {
    ...document([
      node('first', 'image', { assetId: first }),
      node('second', 'image', { assetId: second }),
      node('edit', 'clip', {
        referenceInputs: [
          { sourceId: 'first', slot: 0 },
          { sourceId: 'second', slot: 1 },
        ],
        clip: {
          sources: [
            { sourceId: 'first', key: first },
            { sourceId: 'second', key: second },
          ],
          segments: [
            {
              id: 'first-frame',
              sourceId: 'first',
              type: 'image',
              track: 'V1',
              start: 0,
              duration: 2,
              offset: 0,
            },
            {
              id: 'second-frame',
              sourceId: 'second',
              type: 'image',
              track: 'V2',
              start: 0,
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
        fromId: 'first',
        toId: 'edit',
        role: 'reference',
        enabled: true,
        order: 0,
      },
      {
        id: 'second-edge',
        fromId: 'second',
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
    width: 1080,
    height: 1920,
    coverAssetId: second,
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
  expect(JSON.stringify(snapshot)).not.toContain('不应公开');
  expect(JSON.stringify(clip.props)).not.toContain('version');
  const signed = await f.request(url + '/assets/' + second, 'GET', undefined, 'anonymous');
  expect(signed.status).toBe(200);
  expect((await signed.json()).url).toContain(second);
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
