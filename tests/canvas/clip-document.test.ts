import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { parseCanvasDocument } from '../../src/canvas/document.ts';
import { canvasFixture, document, node } from './fixture.ts';

const subtitle = {
  id: 'caption',
  sourceId: null,
  track: 'S1',
  type: 'subtitle',
  start: 0,
  duration: 2,
  text: '官网 https://example.org/a',
};
const photo = {
  id: 'first',
  sourceId: 'image',
  track: 'V1',
  type: 'image',
  start: 0,
  duration: 3,
  offset: 0,
};
const empty = { sources: [], segments: [] };

function project(assetId: string, segments: readonly unknown[]) {
  const sources = [
    { sourceId: 'image', key: assetId },
    { sourceId: 'text', key: '0000000000000001' },
  ];
  const clip = {
    sources,
    segments,
    aspectRatio: '5:4',
    resolution: '1080p',
    trackSettings: { V1: { excludeGaps: true } },
    mainTracks: { V: 'V1', S: null, A: null },
  };
  const referenceInputs = [
    { sourceId: 'image', slot: 0, manual: true },
    { sourceId: 'text', slot: 1 },
  ];
  return {
    ...document([
      node('image', 'image', { assetId }),
      node('text', 'text'),
      node('cut', 'clip', { referenceInputs, clip }),
    ]),
    businessBindings: sources.map(({ sourceId }, order) => ({
      id: sourceId,
      fromId: sourceId,
      toId: 'cut',
      role: order ? 'prompt' : 'reference',
      order,
      enabled: true,
    })),
  };
}

it('round-trips a saved clip, keeps one upstream position, and rejects stale writers, outgoing edges and node output writes', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const patch = (baseRevision: number, doc: unknown) => ({
    requestId: randomUUID(),
    baseRevision,
    document: doc,
  });
  const blank = document([node('cut', 'clip', { clip: empty })]);
  expect((await f.request(path, 'PATCH', patch(0, blank))).status).toBe(200);
  const { input } = await f.history();
  const assetId = input.assetId!;
  const full = project(assetId, [
    photo,
    { ...photo, id: 'copy', start: 4 },
    subtitle,
    { ...subtitle, id: 'text-line', sourceId: 'text', start: 2 },
  ]);
  const body = patch(1, full);
  for (let attempt = 0; attempt < 2; attempt++)
    expect((await f.request(path, 'PATCH', body)).status).toBe(200);
  expect(await (await f.request(path)).json()).toMatchObject({ document: full, revision: 2 });
  expect(
    (
      await f.pool.query('SELECT node_id,asset_id FROM mio_canvas_inputs WHERE canvas_id=$1', [
        firstCanvasId,
      ])
    ).rows,
  ).toEqual([{ node_id: 'image', asset_id: assetId }]);
  expect((await f.request(path, 'PATCH', patch(1, blank))).status).toBe(409);
  expect(
    (await f.rawRequest(path, 'PATCH', patch(2, blank), { editor: randomUUID() })).status,
  ).toBe(409);
  const backwards = {
    ...full,
    businessBindings: [
      ...full.businessBindings,
      { id: 'illegal', fromId: 'cut', toId: 'image', role: 'reference', order: 0, enabled: true },
    ],
  };
  expect((await f.request(path, 'PATCH', patch(2, backwards))).status).toBe(400);
  const write = { expectedOutputVersion: 0, requestId: randomUUID() };
  expect((await f.request(path + '/nodes/cut/results', 'POST', { ...write, assetId })).status).toBe(
    400,
  );
  expect(
    (
      await f.request(path + '/nodes/cut/current-result', 'PUT', {
        ...write,
        requestId: randomUUID(),
        resultId: randomUUID(),
      })
    ).status,
  ).toBe(400);
  const generation = await f.request(path + '/executions', 'POST', {
    ...write,
    requestId: randomUUID(),
    nodeId: 'cut',
    baseRevision: 2,
    operation: 'video.trim',
    parameters: { targetNodeId: 'out', startSeconds: 0, endSeconds: 1 },
  });
  expect(generation.status).toBe(400);
  expect(await generation.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  expect((await f.request(path, 'PATCH', patch(2, document()))).status).toBe(200);
  expect(
    (
      await f.request(
        path,
        'PATCH',
        patch(3, document([node('cut', 'clip', { clip: { sources: [], segments: [subtitle] } })])),
      )
    ).status,
  ).toBe(200);
  expect(await (await f.request(path + '/nodes/cut/results')).json()).toMatchObject({
    outputVersion: 0,
    batches: [],
  });
});

it('rejects blank subtitles and oversize ratios on PATCH without advancing the saved revision', async () => {
  const f = await canvasFixture();
  const { firstCanvasId } = await f.project();
  const path = 'canvases/' + firstCanvasId;
  const patch = (clip: object, baseRevision: number) =>
    f.request(path, 'PATCH', {
      requestId: randomUUID(),
      baseRevision,
      document: document([node('cut', 'clip', { clip })]),
    });
  const saved = {
    sources: [],
    segments: [{ ...subtitle, text: '  字幕\nhttps://example.org/a  ' }],
    resolution: '720p',
    aspectRatio: '16:1',
  };
  expect((await patch(saved, 0)).status).toBe(200);
  for (const clip of [
    { ...saved, segments: [{ ...subtitle, text: ' \n\t　' }] },
    { ...saved, resolution: '1080p' },
    { ...empty, aspectRatio: '1:16' },
  ]) {
    const rejected = await patch(clip, 1);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ error: { code: 'BODY_INVALID' } });
  }
  expect(await (await f.request(path)).json()).toMatchObject({
    revision: 1,
    document: { records: [{ props: { clip: saved } }] },
  });
});

it('closes clip properties and source references while allowing URLs only inside storable subtitle text', () => {
  const assetId = randomUUID();
  for (const segment of [
    { ...photo, sourceId: 'absent' },
    { ...photo, sourceId: 'text' },
    { ...photo, sourceId: null },
    { ...photo, assetId },
    { ...photo, track: 'V7' },
    { ...photo, posterUrl: 'https://example.org/a' },
    {
      ...photo,
      visualTransform: { mode: 'manual', width: 1, height: 1, center_x: 2, center_y: 0.5 },
    },
    { ...subtitle, text: 'a'.repeat(4097) },
    { ...subtitle, text: 'a\0' },
    { ...subtitle, style: { fontFamily: 'https://example.org/a' } },
    { ...subtitle, start: 3599 },
  ]) {
    expect(() => parseCanvasDocument(project(assetId, [segment]))).toThrow('BODY_INVALID');
  }
  const full = project(assetId, [photo]);
  const props = full.records[2]!.props;
  for (const extra of [
    { assetId },
    { nested: { assetId } },
    { label: 'https://example.org/' },
    {
      referenceInputs: [
        { sourceId: 'image', slot: 0, manual: 'yes' },
        { sourceId: 'text', slot: 1 },
      ],
    },
    {
      clip: {
        ...empty,
        sources: [
          { sourceId: 'image', key: assetId },
          { sourceId: 'text', key: '字幕正文' },
        ],
      },
    },
  ]) {
    expect(() =>
      parseCanvasDocument({
        ...full,
        records: [...full.records.slice(0, 2), node('cut', 'clip', { ...props, ...extra })],
      }),
    ).toThrow('BODY_INVALID');
  }
  expect(() =>
    parseCanvasDocument(
      project(
        assetId,
        Array.from({ length: 257 }, (_, i) => ({ ...photo, id: 'id' + i })),
      ),
    ),
  ).toThrow('BODY_INVALID');
});
