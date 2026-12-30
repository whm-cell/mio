import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { HttpError } from '@mio/foundation/errors';
import { sha256Utf8 } from '@mio/foundation/hash';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  HOME_EXAMPLE_OWNER_ID as system,
  type DisplayNames,
  type Slot,
} from '../src/home-examples/contracts.ts';
import { createHomeExamplesHandler } from '../src/home-examples/http.ts';
import { createHomeExamples } from '../src/home-examples/service.ts';
import { libraryFixture } from './asset-library/fixture.ts';
import { canvasFixture, document, node } from './canvas/fixture.ts';
import { previewSource } from './home-example-preview-source.ts';
import { listenLoopback } from './support/http-server.ts';

type Fixture = Awaited<ReturnType<typeof libraryFixture>>;
type Canvas = Awaited<ReturnType<typeof canvasFixture>>;
const origin = 'https://app.invalid';
const request = () => ({ requestId: randomUUID() });

async function serve(f: Pick<Fixture, 'objects' | 'ownerId' | 'otherId' | 'pool'> & DisplayNames) {
  const copies = new Map<string, string>();
  f.objects.head = async () => ({ size: 42, etag: 'source' });
  f.objects.copy = async (source, target) => {
    copies.set(target, source);
    return { etag: 'frozen' };
  };
  let claims = 0;
  const identity = vi.fn(async (headers: Headers) =>
    headers.get('cookie') === 'reader' ? { userId: f.otherId } : null,
  );
  const home = createHomeExamples(f);
  const server = createServer(createHomeExamplesHandler(home, identity, [origin]));
  const { port } = await listenLoopback(server);
  onTestFinished(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await home.close();
    expect(identity).toHaveBeenCalledTimes(claims);
  });
  const base = 'http://127.0.0.1:' + port + '/api/v1/home-examples/';
  const get = (slot: Slot, headers?: Record<string, string>) =>
    fetch(base + slot + '/preview', { headers: headers ?? {} });
  async function read(slot: Slot, headers?: Record<string, string>) {
    const response = await get(slot, headers);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toBeNull();
    return response.json();
  }
  async function publish(slot: Slot, projectId: string, expectedRevision = 0) {
    const { jobId } = await home.management.publish('admin', slot, {
      userId: f.ownerId,
      projectId,
      expectedRevision,
      title: '官方示例',
    });
    await expect
      .poll(() => home.management.job(jobId), { timeout: 8000 })
      .toMatchObject({
        status: 'succeeded',
        errorCode: null,
      });
    const { rows } = await f.pool.query<{ example_project_id: string }>(
      'SELECT example_project_id FROM mio_home_examples WHERE slot=$1',
      [slot],
    );
    return rows[0]!.example_project_id;
  }
  async function claim(slot: Slot = 'canvas') {
    const response = await fetch(base + slot + '/claim', {
      method: 'POST',
      headers: { origin, cookie: 'reader' },
    });
    expect(response.status).toBe(slot === 'drama' ? 202 : 200);
    claims++;
    expect(identity).toHaveBeenCalledTimes(claims);
    return response.json();
  }
  return {
    get,
    read,
    publish,
    claim,
    claimJob: home.claimJob,
    clear: home.management.clear,
    base,
    copies,
  };
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({
    error: { code, message: code, requestId: response.headers.get('x-request-id') },
  });
}

it('never authenticates previews, including rejected requests and a cleared slot', async () => {
  const f = await libraryFixture();
  const api = await serve(f);
  const url = api.base + 'drama/preview';
  const preflight = await fetch(url, { method: 'OPTIONS', headers: { origin } });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');
  expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
  await expectError(await fetch(url, { method: 'OPTIONS' }), 403, 'ORIGIN_REQUIRED');
  await expectError(await api.get('drama', { origin: origin + '/' }), 403, 'ORIGIN_DENIED');
  await expectError(await fetch(url + '?revision=1'), 400, 'QUERY_INVALID');
  for (const slot of ['other', 'claims', 'CANVAS'])
    await expectError(await fetch(api.base + slot + '/preview'), 400, 'QUERY_INVALID');
  await expectError(await fetch(url + '/assets/1'), 404, 'NOT_FOUND');
  const post = await fetch(url, { method: 'POST' });
  expect(post.headers.get('allow')).toBe('GET, OPTIONS');
  await expectError(post, 405, 'METHOD_NOT_ALLOWED');
  await expectError(await api.get('canvas'), 404, 'HOME_EXAMPLE_NOT_CONFIGURED');
  await expectError(
    await api.get('drama', { cookie: 'reader' }),
    404,
    'HOME_EXAMPLE_NOT_CONFIGURED',
  );
  const { id } = await f.drama();
  await f.pool.query('INSERT INTO mio_drama_script_workspaces(project_id,owner_id) VALUES($1,$2)', [
    id,
    f.ownerId,
  ]);
  const frozen = await api.publish('drama', id);
  await f.pool.query('DELETE FROM mio_drama_script_workspaces WHERE project_id=$1', [frozen]);
  expect(await api.read('drama')).toEqual({
    slot: 'drama',
    revision: 1,
    title: '官方示例',
    data: { script: { text: '' }, episodes: [], subjects: [], shots: [], films: [] },
    media: [],
  });
  await api.clear('drama', 1);
  await expectError(await api.get('drama'), 404, 'HOME_EXAMPLE_NOT_CONFIGURED');
  // This isolated schema has no canvas tables. A configured slot must expose no SQL detail.
  await f.pool.query(
    `INSERT INTO mio_home_examples(slot,example_project_id,source_owner_id,source_project_id,title,updated_by)
     VALUES('canvas',gen_random_uuid(),$1,gen_random_uuid(),'示例','admin')`,
    [f.ownerId],
  );
  await expectError(await api.get('canvas'), 503, 'HOME_EXAMPLES_UNAVAILABLE');
});

async function save(f: Canvas, canvasId: string, draw: object) {
  const saved = await f.request('canvases/' + canvasId, 'PATCH', {
    ...request(),
    baseRevision: 0,
    document: draw,
  });
  expect(saved.status).toBe(200);
}

async function seedCanvas(f: Canvas) {
  const { projectId, firstCanvasId } = await f.project('作者项目');
  const labelUuid = randomUUID();
  const add = async (title: string) => {
    const response = await f.request('canvases', 'POST', { ...request(), projectId, title });
    expect(response.status).toBe(201);
    return (await response.json()).canvasId as string;
  };
  const second = await add('片头');
  const archived = await add('私有草稿');
  expect((await f.request('canvases/' + archived, 'DELETE', request())).status).toBe(200);
  const direct = await f.asset();
  const nested = await f.asset();
  const shadowed = await f.asset();
  const chosen = await f.asset();
  const movie = await f.asset(f.ownerId, 'video/mp4');
  const poster = await f.asset(f.ownerId, 'image/webp');
  const thumb = await f.asset(f.ownerId, 'image/jpeg');
  const preview = await f.asset(f.ownerId, 'video/mp4');
  await f.pool.query(
    `INSERT INTO mio_asset_thumbnails(asset_id,owner_id,thumbnail_key,content_type,size_bytes,width,height)
      VALUES($1,$2,'mio/thumbnails/source.webp','image/webp',42,240,120)`,
    [direct, f.ownerId],
  );
  await f.pool.query("UPDATE mio_assets SET source_etag='source' WHERE id=ANY($1::uuid[])", [
    [poster, thumb, preview],
  ]);
  await f.pool.query(
    `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
     VALUES($1,$2,'canvas_video_poster',$5),($1,$3,'canvas_video_thumbnail',$5),($1,$4,'canvas_video_preview',$5)`,
    [f.ownerId, poster, thumb, preview, movie],
  );
  await save(f, second, document([node('private-intro', 'video', { assetId: movie })]));
  await save(f, firstCanvasId, {
    ...document([
      {
        id: 'private-group',
        type: 'canvasGroup',
        x: 8,
        y: 9,
        props: {
          groupWidth: 600,
          groupHeight: 480,
          secret: 'private',
          label: `组 <b>${f.ownerId}</b> ${labelUuid}`,
        },
      },
      node('direct', 'image', {
        assetId: direct,
        params: { assetId: nested },
        width: 240,
        height: 120,
        parentId: 'private-group',
        label: `图片 ${f.ownerId}`,
      }),
      node('private-clip', 'clip', {
        label: `剪辑 ${labelUuid}`,
        clip: { sources: [], segments: [] },
      }),
      node('output', 'image', {
        assetId: shadowed,
        prompt: '海边的灯塔',
        promptSnapshot: { html: '<b>private-prompt</b>' },
        label: 'custom:private-model',
      }),
      node('caption', 'text', {
        promptSnapshot: { text: '编写字幕', html: '<p>private-instruction</p>' },
        label: 'onelink:model:private-model',
      }),
    ]),
    businessBindings: [
      {
        id: 'private-edge',
        fromId: 'direct',
        toId: 'output',
        role: 'reference',
        order: 0,
        enabled: true,
      },
    ],
  });
  const append = async (nodeId: string, expectedOutputVersion: number, value: object) => {
    const response = await f.request(
      'canvases/' + firstCanvasId + '/nodes/' + nodeId + '/results',
      'POST',
      {
        ...request(),
        expectedOutputVersion,
        ...value,
      },
    );
    expect(response.status).toBe(201);
    return response.json();
  };
  await append('output', 0, { assetId: await f.asset() });
  await append('output', 1, { assetId: chosen });
  await append('caption', 0, { text: '公开字幕' });
  return {
    projectId,
    firstCanvasId,
    direct,
    chosen,
    movie,
    poster,
    thumb,
    preview,
    nested,
    shadowed,
    labelUuid,
  };
}

function mediaEntry(
  id: string,
  type: string,
  url: string,
  thumbnailUrl: string | null = null,
  posterUrl: string | null = null,
) {
  expect(isUuidV4(id)).toBe(true);
  return { id, type, url, thumbnailUrl, posterUrl, expiresIn: 600 };
}

function checkIds(
  body: {
    slot: Slot;
    media: { id: string; url: string; thumbnailUrl: string | null; posterUrl: string | null }[];
  },
  privateIds: string[],
) {
  const serialized = JSON.stringify(body);
  for (const id of [...privateIds, system, 'private-']) expect(serialized).not.toContain(id);
  const withoutPaths = JSON.stringify(body, (key, value: unknown) => {
    if (!['url', 'thumbnailUrl', 'posterUrl'].includes(key) || typeof value !== 'string')
      return value;
    const url = new URL(value);
    expect(url.origin).toBe('https://cos.invalid');
    expect(url.pathname).toMatch(/^\/mio\/(raw|thumbnails)\//);
    url.pathname = '/';
    return url.href;
  });
  const exposed = withoutPaths.match(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/gi);
  expect(new Set(exposed)).toEqual(new Set(body.media.map((item) => item.id)));
  if (body.slot === 'drama') expect(withoutPaths).not.toMatch(/"(?:prompt|params)":/i);
  expect(withoutPaths).not.toMatch(
    /"(?:html|promptSnapshot|modelRef|upstream_id|canvas_display_meta|nodeResults|resultAssetViews|materialId|liveMaterialAssetId|voiceRef|frozenAudioAssetId|creationForm|extraction|imagePrompt|videoPrompt|displayPrompt)":/i,
  );
}

function copiedKey(copies: Map<string, string>, sourceId: string) {
  const target = [...copies].find(([, source]) =>
    source.startsWith('mio/raw/' + sourceId + '/'),
  )?.[0];
  if (!target) throw new Error('Missing frozen copy');
  return target;
}

it('projects only active canvases, direct inputs and the current batch with stable renewable media', async () => {
  const f = await canvasFixture();
  const seed = await seedCanvas(f);
  const api = await serve(f);
  const frozen = await api.publish('canvas', seed.projectId);
  const { rows } = await f.pool.query<{ id: string }>(
    `UPDATE mio_canvases SET sort_order=0 WHERE owner_id=$1 AND project_id=$2 AND title='片头' RETURNING id`,
    [system, frozen],
  );
  expect(rows).toHaveLength(1);
  await f.pool.query(
    `INSERT INTO mio_canvases(id,owner_id,project_id,title,document,archived_at)
     VALUES(gen_random_uuid(),$1,$2,'private-draft',$3,now())`,
    [system, frozen, document()],
  );
  // Publication normally prunes history. Leave a newer, unselected batch on the frozen node.
  await f.pool.query(
    `WITH b AS (
       INSERT INTO mio_canvas_result_batches(id,owner_id,canvas_id,node_id)
       SELECT gen_random_uuid(),owner_id,canvas_id,node_id FROM mio_canvas_nodes WHERE owner_id=$1 AND node_id='caption'
       RETURNING *
     ) INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,text_body)
       SELECT gen_random_uuid(),owner_id,canvas_id,node_id,id,0,'private-history' FROM b`,
    [system],
  );
  // A sparse batch selects its second result. The other output reuses the visible input.
  await f.pool.query(
    `WITH picked AS (
       UPDATE mio_canvas_results SET output_index=3,transcript=$2 WHERE owner_id=$1 AND node_id='output'
       RETURNING owner_id,canvas_id,node_id,batch_id
     ), sibling AS (
       INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,asset_id)
       SELECT gen_random_uuid(),p.owner_id,p.canvas_id,p.node_id,p.batch_id,0,a.id
       FROM picked p JOIN mio_assets a ON a.owner_id=p.owner_id AND a.raw_key=$3
       RETURNING id,owner_id,canvas_id,asset_id
     ) INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
       SELECT owner_id,asset_id,'canvas:'||canvas_id::text,'result:'||id::text FROM sibling`,
    [system, '成品解说 ' + seed.chosen, copiedKey(api.copies, seed.direct)],
  );
  const body = await api.read('canvas');
  const [movie, direct, chosen] = body.media;
  const key = (id: string) => copiedKey(api.copies, id);
  const sign = f.objects.originalUrl!;
  const thumb = [...api.copies].find(([, from]) => from === 'mio/thumbnails/source.webp')![0];
  expect(body).toEqual({
    slot: 'canvas',
    revision: 1,
    title: '官方示例',
    data: {
      defaultCanvasId: 'canvas-1',
      canvases: [
        {
          id: 'canvas-1',
          title: '片头',
          document: document([node('item-1', 'video', { assetId: movie.id })]),
          nodeStates: [{ nodeId: 'item-1', currentResultId: null, outputs: [] }],
        },
        {
          id: 'canvas-2',
          title: '画布1',
          document: {
            ...document([
              {
                id: 'item-1',
                type: 'canvasGroup',
                x: 8,
                y: 9,
                props: { groupWidth: 600, groupHeight: 480, label: '组 … …' },
              },
              node('item-2', 'image', {
                assetId: direct.id,
                width: 240,
                height: 120,
                parentId: 'item-1',
                label: '图片 …',
              }),
              node('item-3', 'image', { prompt: '海边的灯塔', label: '…' }),
              node('item-4', 'text', { prompt: '编写字幕', label: '…' }),
            ]),
            businessBindings: [
              {
                id: 'edge-1',
                fromId: 'item-2',
                toId: 'item-3',
                role: 'reference',
                order: 0,
                enabled: true,
              },
            ],
          },
          nodeStates: [
            { nodeId: 'item-2', currentResultId: null, outputs: [] },
            {
              nodeId: 'item-3',
              currentResultId: 'res-2',
              outputs: [
                { resultId: 'res-1', index: 0, assetId: direct.id },
                { resultId: 'res-2', index: 3, assetId: chosen.id, transcript: '成品解说 …' },
              ],
            },
            {
              nodeId: 'item-4',
              currentResultId: 'res-3',
              outputs: [{ resultId: 'res-3', index: 0, text: '公开字幕' }],
            },
          ],
        },
      ],
    },
    media: [
      mediaEntry(
        movie.id,
        'video',
        sign(key(seed.movie), 'video/mp4'),
        null,
        sign(key(seed.poster), 'image/webp'),
      ),
      mediaEntry(
        direct.id,
        'image',
        sign(key(seed.direct), 'image/png'),
        sign(thumb, 'image/webp'),
      ),
      mediaEntry(chosen.id, 'image', sign(key(seed.chosen), 'image/png')),
    ],
  });
  checkIds(body, [f.ownerId, frozen, ...Object.values(seed)]);
  expect(await api.read('canvas', { cookie: 'valid', origin })).toEqual(body);
  const before = new Set(body.media.map((item: { id: string }) => item.id));
  expect(before.size).toBe(3);
  await f.pool.query(
    "UPDATE mio_canvas_nodes SET removed=true WHERE owner_id=$1 AND node_id='direct'",
    [system],
  );
  const removed = (await api.read('canvas')).data.canvases[1];
  expect(removed.nodeStates).toHaveLength(2);
  expect(removed.document.businessBindings).toEqual([]);
  expect(removed.document.records.slice(1)).toEqual([
    node('item-2', 'image', { prompt: '海边的灯塔', label: '…' }),
    node('item-3', 'text', { prompt: '编写字幕', label: '…' }),
  ]);
  // An unavailable selection also hides its otherwise eligible sibling, as in a shared canvas.
  await f.pool.query(
    "INSERT INTO mio_asset_gc_objects(owner_id,object_key,state) VALUES($1,$2,'pending')",
    [system, key(seed.chosen)],
  );
  const signing = vi.fn(sign);
  f.objects.originalUrl = signing;
  const unavailable = await api.read('canvas');
  expect(unavailable.data.canvases[1].nodeStates[0]).toEqual({
    nodeId: 'item-2',
    currentResultId: null,
    outputs: [],
  });
  expect(unavailable.media).toEqual([movie]);
  expect(signing.mock.calls.map(([key]) => key)).not.toContain(key(seed.direct));
  await api.publish('canvas', seed.projectId, 1);
  const replacement = await api.read('canvas');
  expect(replacement.revision).toBe(2);
  expect(replacement.media).toHaveLength(3);
  for (const { id } of replacement.media) {
    expect(isUuidV4(id)).toBe(true);
    expect(before.has(id)).toBe(false);
  }
  const path = 'canvas-projects/' + seed.projectId;
  expect((await f.request(path, 'DELETE', request())).status).toBe(200);
  expect(await api.read('canvas')).toEqual(replacement);
  expect((await f.request(path + '/purge', 'POST', request())).status).toBe(200);
  expect(await api.read('canvas')).toEqual(replacement);
});

it('freezes only selected execution display fields and resolves missing names from the author catalog', async () => {
  const { f, projectId, firstCanvasId, drawing, savedVoice, fallbackVoice } = await previewSource();
  const api = await serve(f);
  const frozen = await api.publish('canvas', projectId);
  const {
    rows: [stored],
  } = await f.pool.query(
    `SELECT c.id,c.document,e.canvas_display_meta FROM mio_home_examples e
     JOIN mio_canvases c ON c.project_id=e.example_project_id WHERE c.owner_id=$1 AND e.slot='canvas'`,
    [system],
  );
  const entries = {
    caption: { prompt: '台词 … … …', modelName: '文字模型' },
    image: {
      prompt: '画面',
      modelName: '作者绘图名',
      params: { ratio: '16:9', resolution: '2K', quality: 'high' },
    },
    video: {
      prompt: '运镜',
      modelName: 'film',
      params: { generationMode: 'full', ratio: '4:3', resolution: '720p', duration: -1 },
    },
    audio: { prompt: '原始台词', params: { voiceName: '历史音色', speed: 1.25, pitch: 0 } },
    other: { prompt: '成品旁白', modelName: '文字模型', params: { voiceName: '目录音色' } },
    manual: { prompt: '待续' },
    anonymous: { prompt: '旁白' },
  };
  expect(stored.id).not.toBe(firstCanvasId);
  expect(stored.document).toEqual(drawing);
  expect(stored.canvas_display_meta).toEqual({ [stored.id]: entries });
  // No reads of live catalog or source execution data after publication.
  await f.pool.query("UPDATE mio_canvas_executions SET prepared='{}' WHERE canvas_id=$1", [
    firstCanvasId,
  ]);
  const body = await api.read('canvas');
  const [canvas] = body.data.canvases;
  expect(canvas.document.records).toEqual([
    node('item-1', 'text', entries.caption),
    node('item-2', 'image', entries.image),
    node('item-3', 'video', entries.video),
    node('item-4', 'audio', entries.audio),
    node('item-5', 'audio', entries.other),
    node('item-6', 'text', entries.manual),
    node('item-7', 'audio', entries.anonymous),
    node('item-8', 'image'),
  ]);
  expect(canvas.document.businessBindings).toEqual([
    { id: 'edge-1', fromId: 'item-2', toId: 'item-3', role: 'reference', enabled: true, order: 0 },
  ]);
  expect(canvas.nodeStates[0]).toMatchObject({ nodeId: 'item-1', outputs: [{ text: '正文' }] });
  expect(canvas.nodeStates[4]).toMatchObject({
    nodeId: 'item-5',
    outputs: [{ transcript: '成品旁白' }],
  });
  checkIds(body, [
    f.ownerId,
    frozen,
    firstCanvasId,
    projectId,
    stored.id,
    savedVoice,
    fallbackVoice,
  ]);
  expect(JSON.stringify(body)).not.toMatch(
    /custom:|onelink:model:|<div>|未选草稿|未选结果|private-|更新后的名字/,
  );
  expect(f.resolveModelNames).toHaveBeenCalledOnce();
  expect(f.resolveVoiceNames).toHaveBeenCalledExactlyOnceWith(f.ownerId, [fallbackVoice]);
  const replacement = await f.project('空白示例');
  await api.publish('canvas', replacement.projectId, 1);
  expect(
    (await f.pool.query("SELECT canvas_display_meta FROM mio_home_examples WHERE slot='canvas'"))
      .rows,
  ).toEqual([{ canvas_display_meta: {} }]);
  expect((await api.read('canvas')).data.canvases[0].document).toEqual(document());
});

it('publishes the selected audio segments in order without exposing draft emotion tags', async () => {
  const { f, projectId, firstCanvasId, drawing } = await previewSource();
  const api = await serve(f);
  const prompt = '{happy}天晴了。{/happy}{sad}船走了。{/sad}';
  const saved = await f.request('canvases/' + firstCanvasId, 'PATCH', {
    requestId: randomUUID(),
    baseRevision: 1,
    document: {
      ...drawing,
      records: drawing.records.map((record) =>
        record.id === 'other' ? { ...record, props: { ...record.props, prompt } } : record,
      ),
    },
  });
  expect(saved.status).toBe(200);
  const segments = [
    { text: '天晴了。', emotion: 'happy' },
    { text: '船走了。', emotion: 'sad' },
    { text: '远处传来钟声。' },
  ];
  await f.pool.query(
    `UPDATE mio_canvas_executions SET prepared=jsonb_set(prepared,'{request,segments}',$2::jsonb)
     WHERE canvas_id=$1 AND node_id='other'`,
    [firstCanvasId, JSON.stringify(segments)],
  );
  await api.publish('canvas', projectId);
  const body = await api.read('canvas');
  expect(body.data.canvases[0].document.records).toContainEqual(
    node('item-5', 'audio', {
      prompt: '天晴了。船走了。远处传来钟声。',
      modelName: '文字模型',
      params: { voiceName: '目录音色' },
    }),
  );
  expect(JSON.stringify(body)).not.toMatch(/\{\/?(?:happy|sad)\}/);
});

it('projects saved plain text and video mode for legacy slots but keeps ordinary shares and claims unchanged', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const drawing = document([
    node('clip', 'video', {
      prompt: '旧提示',
      generationMode: 'full',
      model: 'custom:model:' + randomUUID(),
      params: { duration: 20 },
    }),
    node('note', 'text', {
      promptSnapshot: { requestText: '原文 ' + f.ownerId, html: '<u>private-html</u>' },
    }),
    node('blank', 'audio'),
    node('invalid', 'video', { generationMode: 'bogus' }),
  ]);
  await save(f, firstCanvasId, drawing);
  const api = await serve(f);
  const frozen = await api.publish('canvas', projectId);
  const sharing = await f.request('canvases/' + firstCanvasId + '/share', 'PUT', {
    ...request(),
    enabled: true,
  });
  expect(sharing.status).toBe(200);
  const { token } = await sharing.json();
  const share = await f.request('canvas-shares/' + token, 'GET', undefined, '', '');
  expect(share.status).toBe(200);
  const shared = await share.json();
  expect(shared.document).toEqual(
    document([
      node('item-1', 'video'),
      node('item-2', 'text'),
      node('item-3', 'audio'),
      node('item-4', 'video'),
    ]),
  );
  expect(JSON.stringify(shared)).not.toMatch(
    /prompt|model|params|generationMode|旧提示|private-|canvas_display_meta/i,
  );
  const claim = await api.claim();
  expect(claim).toMatchObject({ status: 'ready', reused: false });
  expect([projectId, frozen]).not.toContain(claim.projectId);
  const personal = await f.request('canvases/' + claim.defaultCanvasId, 'GET', undefined, 'bob');
  expect(personal.status).toBe(200);
  expect((await personal.json()).document).toEqual(drawing);
  await f.pool.query(
    "UPDATE mio_home_examples SET canvas_display_meta=DEFAULT WHERE slot='canvas'",
  );
  const legacy = await api.read('canvas');
  expect(legacy.data.canvases[0].document).toEqual(
    document([
      node('item-1', 'video', { prompt: '旧提示', params: { generationMode: 'full' } }),
      node('item-2', 'text', { prompt: '原文 …' }),
      node('item-3', 'audio'),
      node('item-4', 'video'),
    ]),
  );
  checkIds(legacy, [f.ownerId, projectId, firstCanvasId, frozen]);
});

it('does not sign missing, expired or GC media and fails closed on signer errors', async () => {
  const f = await canvasFixture();
  const seed = await seedCanvas(f);
  const api = await serve(f);
  await api.publish('canvas', seed.projectId);
  const key = (id: string) => copiedKey(api.copies, id);
  const sign = vi.fn(f.objects.originalUrl!);
  f.objects.originalUrl = sign;
  await f.pool.query(
    `INSERT INTO mio_asset_gc_objects(owner_id,object_key,state)
     SELECT owner_id,thumbnail_key,'deleting' FROM mio_asset_thumbnails WHERE owner_id=$1`,
    [system],
  );
  expect((await api.read('canvas')).media[0].thumbnailUrl).toBeNull();
  expect(sign.mock.calls.map(([key]) => key)).not.toContainEqual(
    expect.stringContaining('thumbnails/'),
  );
  sign.mockClear();
  await f.pool.query(
    `INSERT INTO mio_asset_gc_objects(owner_id,object_key,state)
     VALUES($1,$2,'pending'),($1,$3,'deleting')`,
    [system, key(seed.direct), key(seed.poster)],
  );
  await f.pool.query("UPDATE mio_assets SET state='expired' WHERE raw_key=$1", [key(seed.chosen)]);
  const body = await api.read('canvas');
  const [still, movie] = body.data.canvases;
  expect(still.document.records[1].props).not.toHaveProperty('assetId');
  expect(still.nodeStates[1]).toEqual({ nodeId: 'item-3', currentResultId: null, outputs: [] });
  expect(still.nodeStates[2].outputs[0].text).toBe('公开字幕');
  expect(body.media).toHaveLength(1);
  expect(movie.document.records[0].props.assetId).toBe(body.media[0].id);
  expect(sign.mock.calls).toEqual([
    [key(seed.movie), 'video/mp4'],
    [key(seed.thumb), 'image/jpeg'],
  ]);
  await f.pool.query(
    "INSERT INTO mio_asset_gc_objects(owner_id,object_key,state) VALUES($1,$2,'deleted')",
    [system, key(seed.thumb)],
  );
  sign.mockClear();
  expect((await api.read('canvas')).media[0].posterUrl).toBeNull();
  expect(sign.mock.calls).toEqual([[key(seed.movie), 'video/mp4']]);
  sign.mockImplementation(() => {
    throw new HttpError(403, 'private-signing-error');
  });
  await expectError(await api.get('canvas'), 503, 'HOME_EXAMPLES_UNAVAILABLE');
  delete f.objects.originalUrl;
  await expectError(await api.get('canvas'), 503, 'HOME_EXAMPLES_UNAVAILABLE');
});

it('reads the slot and all children in one snapshot even if a revision changes mid-read', async () => {
  const f = await canvasFixture();
  const { projectId, firstCanvasId } = await f.project();
  const source = await f.asset();
  await save(f, firstCanvasId, document([node('pic', 'image', { assetId: source })]));
  const api = await serve(f);
  const frozen = await api.publish('canvas', projectId);
  const prior = await api.read('canvas');
  const asset = copiedKey(api.copies, source).split('/')[2]!;
  expect(prior.media[0].id.replaceAll('-', '').slice(0, 12)).toBe(
    sha256Utf8('canvas:1:' + asset).slice(0, 12),
  );
  let inFlight: Promise<Response>;
  await f.transaction(async (client) => {
    await client.query('LOCK TABLE mio_canvases IN ACCESS EXCLUSIVE MODE');
    const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    inFlight = api.get('canvas');
    await f.waitForBlocked(rows[0]!.pid);
    await client.query(
      "UPDATE mio_home_examples SET revision=2,title='下一版' WHERE slot='canvas'",
    );
    await client.query("UPDATE mio_canvases SET title='片头' WHERE project_id=$1", [frozen]);
  });
  expect(await (await inFlight!).json()).toEqual(prior);
  const next = await api.read('canvas');
  expect(next).toMatchObject({
    revision: 2,
    title: '下一版',
    data: { canvases: [{ title: '片头' }] },
  });
  expect(next.media[0].id).not.toBe(prior.media[0].id);
  await f.pool.query('UPDATE mio_canvases SET archived_at=now() WHERE project_id=$1', [frozen]);
  expect(await api.read('canvas')).toMatchObject({
    data: { defaultCanvasId: null, canvases: [] },
    media: [],
  });
});

async function seedDrama(f: Fixture) {
  const { pool, ownerId } = f;
  const { id: project } = await f.drama();
  const episode = randomUUID(),
    second = randomUUID(),
    subject = randomUUID();
  const voice = randomUUID(),
    material = randomUUID(),
    set = randomUUID(),
    shot = randomUUID();
  const portrait = await f.asset(),
    unused = await f.asset(),
    image = await f.asset();
  const video = await f.asset(ownerId, 'video/mp4'),
    audio = await f.asset(ownerId, 'audio/mpeg');
  const upload = await f.asset(ownerId, 'text/plain');
  await pool.query(
    "INSERT INTO mio_drama_script_workspaces(owner_id,project_id,text) VALUES($1,$2,'海边的灯塔')",
    [ownerId, project],
  );
  await pool.query(
    `INSERT INTO mio_drama_script_sources(owner_id,project_id,asset_id,kind,summary)
     VALUES($1,$2,$3,'upload','{"name":"private-script.txt"}')`,
    [ownerId, project, upload],
  );
  await pool.query(
    `INSERT INTO mio_drama_episodes(owner_id,project_id,id,episode_number,title,summary,text)
     VALUES($1,$2,$3,2,'归港','重逢','船靠岸了。'),($1,$2,$4,1,'起雾','守望','灯亮了。')`,
    [ownerId, project, second, episode],
  );
  await pool.query(
    `INSERT INTO mio_drama_subjects(owner_id,project_id,id,kind,name,description,attributes,
       material_id,voice_ref,display_prompt,art_style,constraint_text)
     VALUES($1,$2,$3,'character','阿明','守塔人',$4,$5,$6,'private-display','private-art','private-limit')`,
    [
      ownerId,
      project,
      subject,
      {
        衣着: '蓝外套',
        grid: '格纹',
        assetId: unused,
        voiceRef: voice,
        prompt: 'private-attribute',
        api_key: 'private-key',
      },
      material,
      voice,
    ],
  );
  await pool.query(
    `INSERT INTO mio_drama_episode_subjects(owner_id,project_id,episode_id,subject_id)
     VALUES($1,$2,$3,$5),($1,$2,$4,$5)`,
    [ownerId, project, second, episode, subject],
  );
  await pool.query(
    `INSERT INTO mio_drama_subject_candidates(owner_id,project_id,subject_id,asset_id,source)
      VALUES($1,$2,$3,$4,'library_selected'),($1,$2,$3,$5,'edited')`,
    [ownerId, project, subject, unused, portrait],
  );
  await pool.query(
    `UPDATE mio_drama_subjects SET primary_candidate_id=(SELECT id FROM mio_drama_subject_candidates WHERE asset_id=$2)
     WHERE id=$1`,
    [subject, portrait],
  );
  await pool.query(
    `INSERT INTO mio_drama_subject_references(owner_id,project_id,subject_id,asset_id,position)
     VALUES($1,$2,$3,$4,0)`,
    [ownerId, project, subject, unused],
  );
  await pool.query(
    `INSERT INTO mio_drama_storyboard_sets(owner_id,project_id,episode_id,version,id)
     VALUES($1,$2,$3,1,$4),($1,$2,$5,1,gen_random_uuid())`,
    [ownerId, project, episode, set, second],
  );
  const lines = [
    { speaker: '阿明', text: '看见船了。', subjectId: subject, voiceRef: voice },
    { speaker: '旁白', text: '雾散了。' },
  ];
  await pool.query(
    `INSERT INTO mio_drama_shots(id,owner_id,project_id,set_id,sort_order,shot_number,description,
       framing,camera_motion,angle,composition,lighting,ambient_sound,dialogues,duration_seconds,image_prompt,video_prompt)
     VALUES($1,$2,$3,$4,1,5,$5,'近景','推进','平视','居中','晨光','海风',$6,6,'private-image','private-video')`,
    [shot, ownerId, project, set, '@[' + subject + ']举起望远镜', JSON.stringify(lines)],
  );
  await pool.query(
    `INSERT INTO mio_drama_shots(owner_id,project_id,set_id,sort_order,shot_number,description,
       framing,camera_motion,angle,composition,lighting,ambient_sound,dialogues,duration_seconds)
     SELECT owner_id,project_id,id,0,9,'海面','','','','','','','[]',4
     FROM mio_drama_storyboard_sets WHERE project_id=$1`,
    [project],
  );
  await pool.query(
    `INSERT INTO mio_drama_shot_subjects(owner_id,project_id,shot_id,subject_id,position)
     VALUES($1,$2,$3,$4,0)`,
    [ownerId, project, shot, subject],
  );
  await pool.query(
    `INSERT INTO mio_drama_shot_candidates(owner_id,project_id,shot_id,asset_id,media_type,source)
     VALUES($1,$2,$3,$4,'image','edited'),($1,$2,$3,$5,'video','generated'),($1,$2,$3,$6,'image','edited')`,
    [ownerId, project, shot, image, video, unused],
  );
  await pool.query(
    `UPDATE mio_drama_shots SET
       final_image_candidate_id=(SELECT id FROM mio_drama_shot_candidates WHERE asset_id=$2),
       final_video_candidate_id=(SELECT id FROM mio_drama_shot_candidates WHERE asset_id=$3) WHERE id=$1`,
    [shot, image, video],
  );
  await pool.query(
    `INSERT INTO mio_drama_shot_audio_clips(owner_id,project_id,shot_id,asset_id,dialogue_index,voice_ref,transcript)
     VALUES($1,$2,$3,$4,0,$5,'看见船了。')`,
    [ownerId, project, shot, audio, voice],
  );
  return {
    project,
    episode,
    second,
    subject,
    voice,
    material,
    set,
    shot,
    portrait,
    unused,
    image,
    video,
    audio,
    upload,
  };
}

it('serves only frozen script, ordered episodes, primary subjects and current final shot media', async () => {
  const f = await libraryFixture();
  const seed = await seedDrama(f);
  const api = await serve(f);
  const frozen = await api.publish('drama', seed.project);
  await f.pool.query(
    `WITH old AS (
       INSERT INTO mio_drama_storyboard_sets(owner_id,project_id,episode_id,version,is_current)
       SELECT owner_id,project_id,episode_id,2,false FROM mio_drama_storyboard_sets WHERE project_id=$1
       RETURNING id,owner_id,project_id
     ) INSERT INTO mio_drama_shots(owner_id,project_id,set_id,sort_order,shot_number,description,
       framing,camera_motion,angle,composition,lighting,ambient_sound,dialogues,duration_seconds)
       SELECT owner_id,project_id,id,0,1,'private-obsolete','','','','','','','[]',4 FROM old`,
    [frozen],
  );
  const originalUrl = f.objects.originalUrl!;
  const sign = vi.fn(originalUrl);
  f.objects.originalUrl = sign;
  const body = await api.read('drama');
  expect(sign).toHaveBeenCalledTimes(4);
  const key = (id: string) => copiedKey(api.copies, id);
  const url = (id: string, type: string) => originalUrl(key(id), type);
  const [portrait, audio, image, video] = body.media;
  const sea = {
    order: 0,
    shotNumber: 9,
    description: '海面',
    framing: '',
    cameraMotion: '',
    angle: '',
    composition: '',
    lighting: '',
    ambientSound: '',
    durationSeconds: 4,
    subjectIds: [],
    dialogues: [],
    imageId: null,
    videoId: null,
  };
  expect(body).toEqual({
    slot: 'drama',
    revision: 1,
    title: '官方示例',
    data: {
      script: { text: '海边的灯塔' },
      films: [],
      episodes: [
        { id: 'ep-1', episodeNumber: 1, title: '起雾', summary: '守望', text: '灯亮了。' },
        { id: 'ep-2', episodeNumber: 2, title: '归港', summary: '重逢', text: '船靠岸了。' },
      ],
      subjects: [
        {
          id: 'sub-1',
          kind: 'character',
          name: '阿明',
          description: '守塔人',
          attributes: { 衣着: '蓝外套', grid: '格纹' },
          episodeIds: ['ep-1', 'ep-2'],
          imageId: portrait.id,
        },
      ],
      shots: [
        { id: 'shot-1', episodeId: 'ep-1', ...sea },
        {
          id: 'shot-2',
          episodeId: 'ep-1',
          order: 1,
          shotNumber: 5,
          description: '@[sub-1]举起望远镜',
          framing: '近景',
          cameraMotion: '推进',
          angle: '平视',
          composition: '居中',
          lighting: '晨光',
          ambientSound: '海风',
          durationSeconds: 6,
          subjectIds: ['sub-1'],
          dialogues: [
            { speaker: '阿明', text: '看见船了。', subjectId: 'sub-1', audioId: audio.id },
            { speaker: '旁白', text: '雾散了。', subjectId: null, audioId: null },
          ],
          imageId: image.id,
          videoId: video.id,
        },
        { id: 'shot-3', episodeId: 'ep-2', ...sea },
      ],
    },
    media: [
      mediaEntry(portrait.id, 'image', url(seed.portrait, 'image/png')),
      mediaEntry(audio.id, 'audio', url(seed.audio, 'audio/mpeg')),
      mediaEntry(image.id, 'image', url(seed.image, 'image/png')),
      mediaEntry(video.id, 'video', url(seed.video, 'video/mp4')),
    ],
  });
  checkIds(body, [f.ownerId, frozen, ...Object.values(seed), key(seed.unused), key(seed.upload)]);
  expect(await api.read('drama', { cookie: 'reader' })).toEqual(body);
  // Better Auth IDs need not be UUIDs. Publication preserves literal text and arbitrary labels.
  const author = 'author_' + randomUUID().replaceAll('-', '');
  await f.pool.query(
    "UPDATE mio_home_examples SET source_owner_id=$1,title='作者 '||$1 WHERE slot='drama'",
    [author],
  );
  await f.pool.query(
    "UPDATE mio_drama_script_workspaces SET text='剧本 '||$1 WHERE project_id=$2",
    [author, frozen],
  );
  await f.pool.query('UPDATE mio_drama_subjects SET attributes=$1 WHERE project_id=$2', [
    { [author]: 'private-label', 署名: author },
    frozen,
  ]);
  const redacted = await api.read('drama');
  expect(redacted.title).toBe('作者 …');
  expect(redacted.data.script.text).toBe('剧本 …');
  expect(redacted.data.subjects[0].attributes).toEqual({ 署名: '…' });
  checkIds(redacted, [author]);
  await f.pool.query(
    `INSERT INTO mio_asset_gc_objects(owner_id,object_key,state) VALUES($1,$2,'pending'),($1,$3,'deleted')`,
    [system, key(seed.audio), key(seed.image)],
  );
  const reduced = await api.read('drama');
  expect(reduced.media).toEqual([portrait, video]);
  expect(reduced.data.shots[1].imageId).toBeNull();
  expect(reduced.data.shots[1].dialogues[0]).toEqual({
    speaker: '阿明',
    text: '看见船了。',
    subjectId: 'sub-1',
    audioId: null,
  });
});

it('freezes the latest eligible film per episode, isolates guest playback and retires film holds without copying them to readers', async () => {
  const f = await libraryFixture();
  const { pool, ownerId } = f;
  const { id: project } = await f.drama();
  const first = randomUUID(),
    second = randomUUID();
  await pool.query(
    "INSERT INTO mio_drama_script_workspaces(owner_id,project_id,text) VALUES($1,$2,'海上日出')",
    [ownerId, project],
  );
  await pool.query(
    `INSERT INTO mio_drama_episodes(owner_id,project_id,id,episode_number,title)
     VALUES($1,$2,$3,2,'归港'),($1,$2,$4,1,'起雾'),($1,$2,gen_random_uuid(),3,'未导出')`,
    [ownerId, project, second, first],
  );
  const video = () => f.asset(ownerId, 'video/mp4');
  const chosen = await f.asset(ownerId, 'Video/MP4');
  const next = await video();
  const rejected = await video();
  const expired = await video();
  const noKey = await video();
  await pool.query("UPDATE mio_assets SET state='expired' WHERE id=$1", [expired]);
  await pool.query('UPDATE mio_assets SET raw_key=NULL WHERE id=$1', [noKey]);
  const earlier = '2026-10-01T01:02:03.123Z';
  const later = '2026-10-02T04:05:06.456Z';
  const render = (
    episode: string,
    asset: string,
    completed: string | null = later,
    state = 'succeeded',
  ) => ({ id: randomUUID(), episode, asset, completed, state });
  const renders = [
    { ...render(first, rejected, earlier), id: '00000000-0000-4000-8000-000000000001' },
    { ...render(first, chosen, earlier), id: 'ffffffff-ffff-4fff-bfff-ffffffffffff' },
    render(first, rejected, null),
    render(first, rejected, later, 'failed'),
    render(first, await f.asset()),
    render(first, expired),
    render(first, noKey),
    render(randomUUID(), rejected),
    // The first episode is outside any global page of the latest 100 successes.
    ...Array.from({ length: 101 }, () => render(second, rejected, '2026-10-02T01:00:00.000Z')),
    render(second, next),
  ];
  for (const state of ['pending', 'deleting', 'deleted']) {
    const asset = await video();
    await pool.query(
      'INSERT INTO mio_asset_gc_objects(owner_id,object_key,state) SELECT owner_id,raw_key,$2 FROM mio_assets WHERE id=$1',
      [asset, state],
    );
    renders.push(render(first, asset));
  }
  await pool.query(
    `INSERT INTO mio_drama_composition_renders(id,owner_id,project_id,episode_id,composition_id,base_revision,version,
       request_id,native_request_id,snapshot,asset_id,state,completed_at)
     SELECT id,$1,$2,episode,gen_random_uuid(),1,1,gen_random_uuid(),gen_random_uuid(),'{}',asset,state,completed
     FROM jsonb_to_recordset($3) AS r(id uuid,episode uuid,asset uuid,state text,completed timestamptz)`,
    [ownerId, project, JSON.stringify(renders)],
  );
  const api = await serve(f);
  const frozen = await api.publish('drama', project);
  expect(api.copies.size).toBe(2);
  const keys = [copiedKey(api.copies, chosen), copiedKey(api.copies, next)];
  const episodes = await pool.query<{ id: string }>(
    'SELECT id FROM mio_drama_episodes WHERE owner_id=$1 AND project_id=$2 ORDER BY episode_number',
    [system, frozen],
  );
  const films = keys.map((key, i) => ({
    episodeId: episodes.rows[i]!.id,
    assetId: key.split('/')[2]!,
    completedAt: i === 0 ? earlier : later,
  }));
  const stored = (await pool.query("SELECT drama_films FROM mio_home_examples WHERE slot='drama'"))
    .rows[0].drama_films;
  expect(stored).toHaveLength(2);
  expect(stored).toEqual(expect.arrayContaining(films));
  const holds = async () =>
    (
      await pool.query(
        `SELECT h.holder_id,a.raw_key FROM mio_asset_holders h JOIN mio_assets a ON a.owner_id=h.owner_id AND a.id=h.asset_id
       WHERE h.owner_id=$1 AND h.holder_type=$2`,
        [system, 'drama_project:' + frozen],
      )
    ).rows;
  expect(new Set(await holds())).toEqual(
    new Set(
      films.map(({ episodeId }, i) => ({
        holder_id: 'film/' + episodeId,
        raw_key: keys[i],
      })),
    ),
  );

  // Public order comes from frozen episodes, independent of storage order and the author's live renders.
  await pool.query('DELETE FROM mio_drama_composition_renders WHERE project_id=$1', [project]);
  const setFilms = (items: object[]) =>
    pool.query("UPDATE mio_home_examples SET drama_films=$1 WHERE slot='drama'", [
      JSON.stringify(items),
    ]);
  await setFilms(films.toReversed());
  const body = await api.read('drama');
  checkIds(body, [ownerId, project, frozen, first, second, chosen, next]);
  expect(body.data.episodes.map((e: { title: string }) => e.title)).toEqual([
    '起雾',
    '归港',
    '未导出',
  ]);
  const urls = keys.map((key, i) =>
    f.objects.originalUrl!(key, i === 0 ? 'Video/MP4' : 'video/mp4'),
  );
  const media = urls.map((url) => body.media.find((item: { url: string }) => item.url === url));
  expect(body.media).toHaveLength(2);
  expect(body.data.films).toEqual([
    { episodeId: 'ep-1', mediaId: media[0].id, completedAt: earlier },
    { episodeId: 'ep-2', mediaId: media[1].id, completedAt: later },
  ]);
  for (const entry of media) expect(entry.type).toBe('video');

  const claim = await api.claim('drama');
  await expect
    .poll(() => api.claimJob(f.otherId, claim.jobId), { timeout: 8000 })
    .toMatchObject({ status: 'succeeded', projectId: expect.any(String) });
  expect(api.copies.size).toBe(2);
  expect(
    (await pool.query('SELECT id FROM mio_assets WHERE owner_id=$1', [f.otherId])).rows,
  ).toEqual([]);
  expect(
    (
      await pool.query('SELECT id FROM mio_drama_composition_renders WHERE owner_id=$1', [
        f.otherId,
      ])
    ).rows,
  ).toEqual([]);

  const reduced = {
    ...body,
    data: { ...body.data, films: [body.data.films[1]] },
    media: [media[1]],
  };
  for (const invalid of [
    { ...films[0], assetId: randomUUID() },
    { ...films[0], assetId: chosen },
    { ...films[0], assetId: 'malformed-asset-id' },
    { ...films[0], assetId: [films[0]!.assetId] },
    { episodeId: films[0]!.episodeId, assetId: films[0]!.assetId },
    { ...films[0], completedAt: 'not-a-date' },
    { ...films[0], completedAt: 0 },
  ]) {
    await setFilms([invalid, films[1]!]);
    expect(await api.read('drama')).toEqual(reduced);
  }
  await setFilms(films);
  await pool.query(
    "INSERT INTO mio_asset_gc_objects(owner_id,object_key,state) VALUES($1,$2,'pending')",
    [system, keys[0]],
  );
  expect(await api.read('drama')).toEqual(reduced);
  await api.publish('drama', project, 1);
  expect((await api.read('drama')).data.films).toEqual([]);
  await expect.poll(holds, { timeout: 8000 }).toEqual([]);
}, 30_000);
