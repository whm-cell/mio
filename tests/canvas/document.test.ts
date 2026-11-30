import { expect, it } from 'vitest';
import { CanvasError } from '../../src/canvas/contracts.ts';
import { CANVAS_SAVE_BODY_LIMIT, canvasDocument } from '../../src/canvas/document.ts';

type TestRecord = {
  id: string;
  type: string;
  x: number;
  y: number;
  props: Record<string, unknown>;
};
type TestBinding = {
  id: string;
  fromId: string;
  toId: string;
  role: string;
  order: number;
  enabled: boolean;
};

function node(id: string, props: Record<string, unknown> = {}, nodeType = 'text'): TestRecord {
  return { id, type: 'free-canvas-node', x: 12.5, y: -7, props: { nodeType, ...props } };
}

function group(id: string, props: Record<string, unknown> = {}): TestRecord {
  return { id, type: 'canvasGroup', x: 0, y: 0, props };
}

function binding(fromId: string, toId: string, role: string, order = 0): TestBinding {
  return { id: `binding-${order}`, fromId, toId, role, order, enabled: true };
}

function document(records: TestRecord[] = [], businessBindings: TestBinding[] = []) {
  return { schemaVersion: 1, records, businessBindings, viewport: { x: -1.25, y: 80, zoom: 0.75 } };
}

function rejects(value: unknown, status = 400) {
  try {
    canvasDocument(value);
  } catch (error) {
    expect(error).toBeInstanceOf(CanvasError);
    expect(error).toMatchObject({
      status,
      code: status === 413 ? 'DOCUMENT_TOO_LARGE' : 'DOCUMENT_INVALID',
    });
    return;
  }
  expect.fail('Expected an invalid document to be rejected');
}

it('exports the adopted 8 MiB body bound and preserves the empty editable document', () => {
  expect(CANVAS_SAVE_BODY_LIMIT).toBe(8388608);
  const input = document();
  expect(JSON.parse(canvasDocument(input))).toEqual(input);
});

it('retains nested groups, all draft parameters, Unicode, viewport and editor metadata', () => {
  const input = {
    ...document(
      [
        group('inner', {
          label: '分组',
          sequence: 0,
          parentId: 'outer',
          groupWidth: 240.5,
          groupHeight: 100,
          stacked: false,
        }),
        node('text', { content: '原文\nhttps://example.invalid/plain-text', textFlow: true }),
        node('image', {}, 'image'),
        node('video', {}, 'video'),
        node('audio', {}, 'audio'),
        node(
          'draft',
          {
            label: '  草稿 🎨 cafe\u0301  ',
            sequence: 7,
            prompt: '编辑内容\n仍是文字',
            content: '',
            model: 'model-name',
            promptSnapshot: '快照',
            generationMode: 'draft',
            ratio: '16:9',
            resolution: '1080p',
            textFlow: 'flow',
            count: 2,
            parentId: 'inner',
            assetId: '',
            referenceInputs: [
              { sourceId: 'video', slot: 2 },
              { sourceId: 'image', slot: 1 },
              { sourceId: 'video', slot: 7 },
            ],
            textSourceIds: ['text'],
            imageSourceIds: ['image', 'text'],
            videoSourceIds: ['video'],
            audioSourceIds: ['audio'],
          },
          'image',
        ),
        group('outer', { stacked: true }),
      ],
      [
        binding('video', 'draft', 'reference', 0),
        binding('image', 'draft', 'reference', 1),
        binding('text', 'draft', 'prompt', 2),
        binding('image', 'draft', 'material', 3),
        binding('video', 'draft', 'material', 4),
        binding('audio', 'draft', 'material', 5),
      ],
    ),
    engine: 'editor',
    engineVersion: '1.0',
  };
  const before = structuredClone(input);
  expect(JSON.parse(canvasDocument(input))).toEqual(before);
  expect(input).toEqual(before);
});

it.each(['prompt', 'content', 'engine', 'engineVersion'])(
  'rejects PostgreSQL-unrepresentable NUL in %s',
  (field) => {
    const input =
      field === 'engine' || field === 'engineVersion'
        ? { ...document([]), [field]: '无效\u0000文本' }
        : document([node('n', { [field]: '无效\u0000文本' })]);
    expect(() => canvasDocument(input)).toThrowError('DOCUMENT_INVALID');
  },
);

it('uses fixed object field order without reordering arrays or normalizing accepted text', () => {
  const first = {
    engine: 'custom',
    engineVersion: 'v1',
    ...document(
      [
        node('b', {
          textFlow: false,
          count: 1,
          sequence: 0,
          label: ' cafe\u0301 ',
          referenceInputs: [],
          audioSourceIds: [],
        }),
        node('a', { textSourceIds: ['b'] }),
      ],
      [binding('b', 'a', 'prompt')],
    ),
  };
  const reversed = {
    engineVersion: first.engineVersion,
    engine: first.engine,
    viewport: { zoom: first.viewport.zoom, y: first.viewport.y, x: first.viewport.x },
    businessBindings: first.businessBindings.map((b) => ({
      enabled: b.enabled,
      order: b.order,
      role: b.role,
      toId: b.toId,
      fromId: b.fromId,
      id: b.id,
    })),
    records: first.records.map((r) => ({
      props: Object.fromEntries(Object.entries(r.props).reverse()),
      y: r.y,
      x: r.x,
      type: r.type,
      id: r.id,
    })),
    schemaVersion: 1,
  };
  const saved = canvasDocument(first);
  expect(canvasDocument(reversed)).toBe(saved);
  const parsed = JSON.parse(saved);
  expect(Object.keys(parsed)).toEqual([
    'schemaVersion',
    'records',
    'businessBindings',
    'viewport',
    'engine',
    'engineVersion',
  ]);
  expect(Object.keys(parsed.records[0])).toEqual(['id', 'type', 'x', 'y', 'props']);
  expect(Object.keys(parsed.records[0].props)).toEqual([
    'nodeType',
    'label',
    'sequence',
    'textFlow',
    'count',
    'referenceInputs',
    'audioSourceIds',
  ]);
  expect(Object.keys(parsed.businessBindings[0])).toEqual([
    'id',
    'fromId',
    'toId',
    'role',
    'order',
    'enabled',
  ]);
  expect(parsed.records.map((r: TestRecord) => r.id)).toEqual(['b', 'a']);
  expect(parsed.records[0].props.label).toBe(' cafe\u0301 ');
  expect(canvasDocument(JSON.parse(saved))).toBe(saved);
  first.records[0]!.props.label = 'mutated';
  first.records[1]!.props.textSourceIds = [];
  first.businessBindings[0]!.id = 'mutated';
  first.viewport.zoom = 4;
  expect(JSON.parse(saved)).toEqual(parsed);
});

it('accepts frozen input without adding defaults or modifying values', () => {
  const source = Object.freeze(node('source', Object.freeze({ nodeType: 'text' })));
  const references = Object.freeze([Object.freeze({ sourceId: 'source', slot: 0 })]);
  const target = Object.freeze(
    node('target', Object.freeze({ nodeType: 'image', referenceInputs: references }), 'image'),
  );
  Object.freeze(source.props);
  Object.freeze(target.props);
  const input = Object.freeze({
    schemaVersion: 1,
    records: Object.freeze([source, target]),
    businessBindings: Object.freeze([Object.freeze(binding('source', 'target', 'reference'))]),
    viewport: Object.freeze({ x: 0, y: 0, zoom: 1 }),
  });
  expect(JSON.parse(canvasDocument(input))).toEqual(input);
  expect(JSON.parse(canvasDocument(document([group('g')]))).records[0].props).toEqual({});
});

it('canonicalizes group and reference objects while preserving reference slot order', () => {
  const input = document(
    [
      group('g', { stacked: true, groupHeight: 50, groupWidth: 100, sequence: 0, label: '' }),
      node('__proto__', { parentId: 'g' }),
      node('target', {
        referenceInputs: [
          { slot: Number.MAX_SAFE_INTEGER, sourceId: '__proto__' },
          { slot: 0, sourceId: '__proto__' },
        ],
        textSourceIds: ['__proto__'],
      }),
    ],
    [binding('__proto__', 'target', 'reference'), binding('__proto__', 'target', 'prompt', 1)],
  );
  const saved = canvasDocument(input);
  const parsed = JSON.parse(saved);
  expect(Object.keys(parsed.records[0].props)).toEqual([
    'label',
    'sequence',
    'groupWidth',
    'groupHeight',
    'stacked',
  ]);
  expect(Object.keys(parsed.records[2].props.referenceInputs[0])).toEqual(['sourceId', 'slot']);
  expect(
    parsed.records[2].props.referenceInputs.map((reference: { slot: number }) => reference.slot),
  ).toEqual([Number.MAX_SAFE_INTEGER, 0]);
  expect(canvasDocument(parsed)).toBe(saved);
});

it.each([
  'assetId',
  'resultId',
  'taskId',
  'history',
  'url',
  'ownerId',
  'authorization',
  'objects',
  'textSubmission',
])('rejects root authority or unknown field %s', (field) => {
  rejects({ ...document(), [field]: 'forged' });
});

it.each([
  'assetId',
  'resultId',
  'result',
  'taskId',
  'history',
  'url',
  'previewUrl',
  'downloadUrl',
  'objects',
  'textSubmission',
  'ownerId',
  'unknown',
])('rejects node authority or unknown prop %s', (field) => {
  rejects(document([node('draft', { [field]: 'forged' })]));
});

it('enforces strict schema at every object boundary and required fields', () => {
  for (const value of [
    null,
    [],
    1,
    'document',
    {},
    { ...document(), schemaVersion: 2 },
    { ...document(), engine: 1 },
    { ...document(), engineVersion: '\ud800' },
  ])
    rejects(value);
  for (const key of ['schemaVersion', 'records', 'businessBindings', 'viewport']) {
    const input: Record<string, unknown> = document();
    delete input[key];
    rejects(input);
  }
  for (const value of [null, {}, 'records']) rejects({ ...document(), records: value });
  for (const value of [null, [], { x: 0, y: 0 }, { x: 0, y: 0, zoom: 1, resultId: 'forged' }])
    rejects({ ...document(), viewport: value });
  for (const key of ['id', 'type', 'x', 'y', 'props']) {
    const record: Record<string, unknown> = node('a');
    delete record[key];
    rejects(document([record as TestRecord]));
  }
  rejects(document([{ ...node('a'), resultId: 'forged' } as TestRecord]));
  rejects(document([{ ...node('a'), type: 'unknown' }]));
  for (const props of [null, [], {}, { nodeType: 'unknown' }, { nodeType: 'text', label: {} }])
    rejects(document([{ ...node('a'), props: props as TestRecord['props'] }]));
  for (const props of [
    { nodeType: 'text' },
    { prompt: '' },
    { referenceInputs: [] },
    { textSourceIds: [] },
    { assetId: '' },
    { label: false },
  ])
    rejects(document([group('g', props)]));
  rejects(document([node('a', { assetId: null })]));
  rejects(
    document([
      node('a', { referenceInputs: [{ sourceId: 'b', slot: 0, enabled: true }] }),
      node('b'),
    ]),
  );
});

it('rejects non-JSON object values instead of invoking getters or stripping hidden keys', () => {
  rejects(Object.assign(new Date(), document()));
  rejects({ ...document(), [Symbol('authority')]: true });
  const hidden = document();
  Object.defineProperty(hidden, 'authority', { value: true });
  rejects(hidden);
  const getter = document();
  Object.defineProperty(getter, 'records', {
    enumerable: true,
    get() {
      throw new Error('getter invoked');
    },
  });
  rejects(getter);
  rejects({ ...document(), toJSON: () => document() });
});

it('validates finite numbers, positive dimensions and zoom, and safe integer fields', () => {
  for (const value of [NaN, Infinity, -Infinity, '1', null, undefined, 1n]) {
    rejects(document([{ ...node('a'), x: value as number }]));
    rejects(document([{ ...node('a'), y: value as number }]));
    for (const field of ['x', 'y', 'zoom'])
      rejects({ ...document(), viewport: { x: 0, y: 0, zoom: 1, [field]: value } });
  }
  for (const value of [0, -1, NaN, Infinity, '1']) {
    rejects({ ...document(), viewport: { x: 0, y: 0, zoom: value } });
    rejects(document([group('g', { groupWidth: value })]));
    rejects(document([group('g', { groupHeight: value })]));
  }
  for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1']) {
    rejects(document([node('a', { sequence: value })]));
    rejects(document([group('g', { sequence: value })]));
    rejects(document([node('a', { count: value })]));
    rejects(
      document(
        [node('a'), node('b', { referenceInputs: [{ sourceId: 'a', slot: value }] })],
        [binding('a', 'b', 'reference')],
      ),
    );
  }
  rejects(document([node('a', { count: 0 })]));
  rejects(document([node('a', { textFlow: 0 })]));
  rejects(document([group('g', { stacked: 'true' })]));
  const input = document([
    node('a', { count: Number.MAX_SAFE_INTEGER, sequence: Number.MAX_SAFE_INTEGER }),
  ]);
  expect(JSON.parse(canvasDocument(input))).toEqual(input);
});

it('validates well-formed Unicode and UTF-8 ID limits without imposing prose quotas', () => {
  for (const id of [
    '',
    'a\u0000b',
    'a\u001fb',
    'a\u007fb',
    'a\u0085b',
    '\ud800',
    '\udfff',
    '字'.repeat(86),
    'x'.repeat(256),
  ])
    rejects(document([node(id)]));
  const id = '字'.repeat(85);
  const input = document([
    node(id, {
      content: '文'.repeat(300000),
      label: '',
      prompt: '\n\t',
      model: '',
      promptSnapshot: '',
      generationMode: '',
      ratio: '',
      resolution: '',
    }),
  ]);
  expect(JSON.parse(canvasDocument(input))).toEqual(input);
  for (const field of [
    'label',
    'prompt',
    'content',
    'model',
    'promptSnapshot',
    'generationMode',
    'ratio',
    'resolution',
    'textFlow',
  ])
    rejects(document([node('a', { [field]: '\ud800' })]));
  rejects(document([group('g', { label: '\udfff' })]));
  const edges = [binding('a', 'b', 'prompt')];
  edges[0]!.id = '😀'.repeat(256);
  const connected = document([node('a'), node('b', { textSourceIds: ['a'] })], edges);
  expect(JSON.parse(canvasDocument(connected))).toEqual(connected);
  for (const bad of ['x'.repeat(1025), '\ud800', '', 'bad\n']) {
    edges[0]!.id = bad;
    rejects(connected);
  }
});

it('rejects duplicate IDs and foreign, missing, non-group, self and cyclic parents', () => {
  rejects(document([node('a'), group('a')]));
  rejects(document([node('a'), node('a')]));
  rejects(document([node('a', { parentId: 'foreign' })]));
  rejects(document([node('a'), node('b', { parentId: 'a' })]));
  rejects(document([group('a', { parentId: 'a' })]));
  rejects(
    document([
      group('a', { parentId: 'b' }),
      group('b', { parentId: 'c' }),
      group('c', { parentId: 'a' }),
    ]),
  );
});

it.each(['textSourceIds', 'imageSourceIds', 'videoSourceIds', 'audioSourceIds', 'referenceInputs'])(
  'rejects foreign, self, group and cyclic sources in %s',
  (field) => {
    const props = (sourceId: string) => ({
      [field]: field === 'referenceInputs' ? [{ sourceId, slot: 0 }] : [sourceId],
    });
    rejects(document([node('a', props('foreign'))]));
    rejects(document([node('a', props('a'))]));
    rejects(document([group('g'), node('a', props('g'))]));
    rejects(
      document(
        [node('a', props('b')), node('b', props('c')), node('c', props('a'))],
        [
          binding('b', 'a', field === 'referenceInputs' ? 'reference' : 'prompt', 0),
          binding('c', 'b', field === 'referenceInputs' ? 'reference' : 'prompt', 1),
          binding('a', 'c', field === 'referenceInputs' ? 'reference' : 'prompt', 2),
        ],
      ),
    );
    for (const value of [null, {}, 'a', [null], [1], ['\ud800']])
      rejects(document([node('a'), node('b', { [field]: value })]));
  },
);

it('rejects a cycle that crosses reference and ordinary source fields', () => {
  rejects(
    document(
      [
        node('a', { referenceInputs: [{ sourceId: 'b', slot: 0 }] }),
        node('b', { audioSourceIds: ['a'] }),
      ],
      [binding('b', 'a', 'reference'), binding('a', 'b', 'prompt', 1)],
    ),
  );
});

it('rejects duplicate source-array entries and duplicate slots, but permits distinct slots', () => {
  for (const field of ['textSourceIds', 'imageSourceIds', 'videoSourceIds', 'audioSourceIds'])
    rejects(
      document([node('a'), node('b', { [field]: ['a', 'a'] })], [binding('a', 'b', 'prompt')]),
    );
  rejects(
    document(
      [
        node('a'),
        node('b', {
          referenceInputs: [
            { sourceId: 'a', slot: 2 },
            { sourceId: 'a', slot: 2 },
          ],
        }),
      ],
      [binding('a', 'b', 'reference')],
    ),
  );
  const input = document(
    [
      node('a'),
      node('b', {
        referenceInputs: [
          { sourceId: 'a', slot: 2 },
          { sourceId: 'a', slot: 3 },
        ],
        textSourceIds: ['a'],
        imageSourceIds: ['a'],
      }),
    ],
    [binding('a', 'b', 'reference'), binding('a', 'b', 'prompt', 1)],
  );
  expect(JSON.parse(canvasDocument(input))).toEqual(input);
});

it('keeps tuple identity unambiguous when IDs contain common tuple delimiters', () => {
  const input = document(
    [
      node('a|b'),
      node('a'),
      node('c', { textSourceIds: ['a|b'] }),
      node('b|c', { textSourceIds: ['a'] }),
      node('a:b'),
      node('d', { referenceInputs: [{ sourceId: 'a:b', slot: 1 }] }),
      node('b:d', { referenceInputs: [{ sourceId: 'a', slot: 1 }] }),
      node('a,b'),
      node('e', { textSourceIds: ['a,b'] }),
      node('b,e', { textSourceIds: ['a'] }),
      node('a","b'),
      node('f', { textSourceIds: ['a","b'] }),
      node('b","f', { textSourceIds: ['a'] }),
    ],
    [
      binding('a|b', 'c', 'prompt'),
      binding('a', 'b|c', 'prompt', 1),
      binding('a:b', 'd', 'reference', 2),
      binding('a', 'b:d', 'reference', 3),
      binding('a,b', 'e', 'prompt', 4),
      binding('a', 'b,e', 'prompt', 5),
      binding('a","b', 'f', 'prompt', 6),
      binding('a', 'b","f', 'prompt', 7),
    ],
  );
  expect(JSON.parse(canvasDocument(input))).toEqual(input);
});

it('requires bindings in derived target/field/source order with exact authority-free fields', () => {
  const base = () =>
    document(
      [node('a'), node('b', {}, 'image'), node('c', { textSourceIds: ['a', 'b'] })],
      [binding('a', 'c', 'prompt'), binding('b', 'c', 'material', 1)],
    );
  for (const businessBindings of [
    null,
    {},
    [],
    [binding('a', 'c', 'prompt')],
    [...base().businessBindings, binding('a', 'b', 'prompt', 2)],
  ])
    rejects({ ...base(), businessBindings });
  for (const change of [
    { fromId: 'foreign' },
    { toId: 'a' },
    { role: 'reference' },
    { role: 'unknown' },
    { enabled: false },
    { enabled: 1 },
    { order: 1 },
    { order: 0.5 },
    { order: Number.MAX_SAFE_INTEGER + 1 },
    { assetId: '' },
    { resultId: 'forged' },
    { url: 'https://example.invalid' },
  ]) {
    const input = base();
    input.businessBindings[0] = { ...input.businessBindings[0]!, ...change } as TestBinding;
    rejects(input);
  }
  for (const key of ['id', 'fromId', 'toId', 'role', 'order', 'enabled']) {
    const input = base();
    delete (input.businessBindings[0] as unknown as Record<string, unknown>)[key];
    rejects(input);
  }
  const duplicateId = base();
  duplicateId.businessBindings[1]!.id = duplicateId.businessBindings[0]!.id;
  rejects(duplicateId);
  const duplicateTuple = base();
  duplicateTuple.businessBindings[1] = { ...binding('a', 'c', 'prompt', 1) };
  rejects(duplicateTuple);
  const reordered = base();
  reordered.businessBindings.reverse();
  reordered.businessBindings.forEach((edge, index) => {
    edge.order = index;
  });
  rejects(reordered);
});

it('enforces target record order and source array order independently of binding order numbers', () => {
  const input = document(
    [
      node('a'),
      node('b'),
      node('c', { textSourceIds: ['b', 'a'] }),
      node('d', { textSourceIds: ['a'] }),
    ],
    [binding('b', 'c', 'prompt'), binding('a', 'c', 'prompt', 1), binding('a', 'd', 'prompt', 2)],
  );
  expect(JSON.parse(canvasDocument(input))).toEqual(input);
  input.records.reverse();
  rejects(input);
});

it('accepts exactly 20000 records and rejects 20001 without a caller-side quota change', () => {
  const input = document(Array.from({ length: 20000 }, (_, index) => node(`n${index}`)));
  expect(JSON.parse(canvasDocument(input)).records).toHaveLength(20000);
  input.records.push(node('overflow'));
  rejects(input, 413);
});

it('walks a 20000-record parent chain iteratively, including a late cycle', () => {
  const input = document(
    Array.from({ length: 20000 }, (_, index) =>
      group(`g${index}`, index === 19999 ? {} : { parentId: `g${index + 1}` }),
    ),
  );
  expect(JSON.parse(canvasDocument(input)).records).toHaveLength(20000);
  input.records[19999]!.props.parentId = 'g0';
  rejects(input);
});

it('walks a 20000-record directed input chain iteratively, including a late cycle', () => {
  const input = document(
    Array.from({ length: 20000 }, (_, index) =>
      node(`n${index}`, index === 0 ? {} : { textSourceIds: [`n${index - 1}`] }),
    ),
    Array.from({ length: 19999 }, (_, index) =>
      binding(`n${index}`, `n${index + 1}`, 'prompt', index),
    ),
  );
  expect(JSON.parse(canvasDocument(input)).businessBindings).toHaveLength(19999);
  input.records[0]!.props.textSourceIds = ['n19999'];
  input.businessBindings.unshift(binding('n19999', 'n0', 'prompt'));
  input.businessBindings.forEach((edge, index) => {
    edge.id = `b${index}`;
    edge.order = index;
  });
  rejects(input);
});

it('counts distinct reference slots before deduplication at exactly 100000 and 100001 positions', () => {
  const references = Array.from({ length: 100000 }, (_, slot) => ({ sourceId: 'source', slot }));
  const input = document(
    [node('source'), node('target', { referenceInputs: references })],
    [binding('source', 'target', 'reference')],
  );
  const parsed = JSON.parse(canvasDocument(input));
  expect(parsed.records[1].props.referenceInputs).toHaveLength(100000);
  expect(parsed.businessBindings).toHaveLength(1);
  references.push({ sourceId: 'source', slot: 100000 });
  rejects(input, 413);
});

it('counts repeated positions across every source field and target, excluding group membership', () => {
  const sources = Array.from({ length: 500 }, (_, index) => node(`s${index}`, { parentId: 'g' }));
  const ids = sources.map((record) => record.id);
  const targets = Array.from({ length: 50 }, (_, index) =>
    node(`t${index}`, {
      parentId: 'g',
      textSourceIds: [...ids],
      imageSourceIds: [...ids],
      videoSourceIds: [...ids],
      audioSourceIds: [...ids],
    }),
  );
  const expected = targets.flatMap((target, targetIndex) =>
    ids.map((id, index) => binding(id, target.id, 'prompt', targetIndex * ids.length + index)),
  );
  const input = document([group('g'), ...sources, ...targets], expected);
  expect(JSON.parse(canvasDocument(input)).businessBindings).toHaveLength(25000);
  targets[49]!.props.referenceInputs = [{ sourceId: 's0', slot: 0 }];
  rejects(input, 413);
});

it('accepts exactly 100000 distinct bindings and rejects the next input position', () => {
  const sources = Array.from({ length: 500 }, (_, index) => node(`s${index}`));
  const ids = sources.map((record) => record.id);
  const targets = Array.from({ length: 200 }, (_, index) =>
    node(`t${index}`, { imageSourceIds: [...ids] }, 'image'),
  );
  const expected = targets.flatMap((target, targetIndex) =>
    ids.map((id, index) => binding(id, target.id, 'prompt', targetIndex * ids.length + index)),
  );
  const input = document([...sources, ...targets], expected);
  expect(JSON.parse(canvasDocument(input)).businessBindings).toHaveLength(100000);
  targets[199]!.props.audioSourceIds = ['s0'];
  rejects(input, 413);
});
