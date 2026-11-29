import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseCanvasDocument } from '../../src/canvas/document.ts';
import type { CanvasRecord } from '../../src/canvas/contracts.ts';
import { document, node } from './fixture.ts';

const edge = (fromId: string, toId: string, role: 'prompt' | 'reference', order = 0) => ({
  id: 'binding:' + JSON.stringify([fromId, toId]),
  fromId,
  toId,
  order,
  role,
  enabled: true,
});
const group = (id: string, parentId?: string): CanvasRecord => ({
  id,
  type: 'canvasGroup',
  x: 0,
  y: 0,
  props: parentId === undefined ? {} : { parentId },
});

describe('canvas document parsing', () => {
  it('retains valid zero values and collects separate asset and material positions without copying the document', () => {
    const assetId = randomUUID();
    const materialId = randomUUID();
    const doc = {
      ...document([
        node('first', 'text', { parentId: 'p1', prompt: '', value: 0, flag: false }),
        node('image', 'image', {
          assetId,
          parentId: 'p1',
          textSourceIds: ['first'],
          slot: { materialId },
        }),
        node('video', 'video', {
          videoSourceIds: ['first', 'image'],
          referenceInputs: [{ sourceId: 'image', slot: 0 }],
        }),
        group('p1', 'p2'),
        group('p2'),
      ]),
      businessBindings: [
        edge('first', 'image', 'prompt'),
        edge('first', 'video', 'prompt'),
        edge('image', 'video', 'reference'),
      ],
    };
    const result = parseCanvasDocument(doc);
    expect(result.document).toBe(doc);
    expect(result.inputs).toMatchObject([
      { nodeId: 'image', selection: { assetId }, mediaType: 'image' },
      { nodeId: 'image', selection: { materialId }, mediaType: null },
    ]);
    expect(new Set(result.inputs.map((input) => input.positionId)).size).toBe(2);
  });

  it.each([
    { url: '' },
    { nested: [{ posterUrl: 'x' }] },
    { nested: [{ note: 'look at https://x.invalid' }] },
    { value: ['blob:local'] },
    { value: 'data:image/png;base64,' },
    { value: '//media.invalid/path' },
    { value: '/api/v1/compute/media/job/hls' },
    { value: { assetId: randomUUID(), materialId: randomUUID() } },
    { asset_id: randomUUID() },
    { creation_session_id: randomUUID() },
    { nodeResults: [] },
    { value: '\u0000' },
    { value: Number.POSITIVE_INFINITY },
  ])('rejects prohibited document values %j', (props) => {
    expect(() => parseCanvasDocument(document([node('image', 'image', props)]))).toThrow(
      'BODY_INVALID',
    );
  });

  it('rejects duplicate records, missing or cyclic parents, unknown endpoints and mismatched slots', () => {
    const valid = [
      node('video', 'video'),
      node('image', 'image', { referenceInputs: [{ sourceId: 'video', slot: 0 }] }),
    ];
    expect(() => parseCanvasDocument(document([group('a'), group('a')]))).toThrow('BODY_INVALID');
    expect(() => parseCanvasDocument(document([group('a', 'b'), group('b', 'a')]))).toThrow(
      'BODY_INVALID',
    );
    expect(() => parseCanvasDocument(document([node('a', 'text', { parentId: 'b' })]))).toThrow(
      'BODY_INVALID',
    );
    expect(() => parseCanvasDocument(document(valid))).toThrow('BODY_INVALID');
    expect(() =>
      parseCanvasDocument({
        ...document(valid),
        businessBindings: [edge('missing', 'image', 'reference')],
      }),
    ).toThrow('BODY_INVALID');
    expect(() =>
      parseCanvasDocument({
        ...document(valid),
        businessBindings: [edge('video', 'image', 'prompt')],
      }),
    ).toThrow('BODY_INVALID');
    expect(() =>
      parseCanvasDocument({
        ...document(valid),
        businessBindings: [edge('video', 'image', 'reference')],
      }),
    ).not.toThrow();
  });

  it('accepts a 2,400-record parent chain without recursive node traversal', () => {
    const records = Array.from({ length: 2400 }, (_, index) =>
      group('group-' + index, index === 2399 ? undefined : 'group-' + (index + 1)),
    );
    expect(parseCanvasDocument(document(records)).document.records).toHaveLength(2400);
    expect(() => parseCanvasDocument(document([...records, group('too-many')]))).toThrow(
      'BODY_INVALID',
    );
  });
});

it('gives named inputs one canonical order across JSONB object ordering while preserving arrays', () => {
  const left = randomUUID();
  const right = randomUUID();
  const first = {
    folder: { z: { assetId: right }, alphabetical: { assetId: left } },
    references: [{ assetId: right }, { assetId: left }],
  };
  const reopened = {
    references: [{ assetId: right }, { assetId: left }],
    folder: { alphabetical: { assetId: left }, z: { assetId: right } },
  };
  const before = parseCanvasDocument(document([node('image', 'image', first)])).inputs;
  const after = parseCanvasDocument(document([node('image', 'image', reopened)])).inputs;
  expect(before.map((item) => item.selection.assetId)).toEqual([left, right, right, left]);
  expect(after).toEqual(before);
});
