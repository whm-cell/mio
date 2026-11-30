import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CanvasError } from '../../src/canvas/contracts.ts';
import {
  CANVAS_EXECUTION_BODY_LIMIT,
  canvasExecutionInput,
} from '../../src/canvas/execution-input.ts';
import { IMAGE_MAX_MESSAGE_BYTES } from '../../src/generations/contracts.ts';

const requestId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const base = () => ({
  requestId,
  nodeId: '节点/中文%20',
  baseRevision: '0',
  expectedOutputVersion: '9007199254740993',
  operation: 'image.generate',
  modelRef: 'provider/model',
  parameters: {},
});
const invalid = (value: unknown) => {
  expect(() => canvasExecutionInput(value)).toThrow(CanvasError);
  expect(() => canvasExecutionInput(value)).toThrow(
    expect.objectContaining({ status: 400, code: 'BODY_INVALID' }),
  );
};

describe('canvas image execution input', () => {
  it('uses the existing image message budget and hashes only canonical intent', () => {
    expect(CANVAS_EXECUTION_BODY_LIMIT).toBe(160_000);
    expect(CANVAS_EXECUTION_BODY_LIMIT).toBe(IMAGE_MAX_MESSAGE_BYTES);
    const input = base();
    const parsed = canvasExecutionInput(input);
    expect(parsed).toEqual({
      ...input,
      inputHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    });
    expect(parsed.inputHash).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.keys(parsed)).toEqual([...Object.keys(input), 'inputHash']);
  });

  it('copies every scalar parameter in fixed order independent of input insertion order', () => {
    const parameters = {
      prompt: ' 图片\nCafe\u0301 ',
      async: false,
      n: 16,
      background: 'opaque',
      moderation: 'auto',
      quality: 'high',
      size: '1024x1024',
      aspect_ratio: '1:1',
      output_format: 'webp',
      user: '用户',
      output_compression: 82,
    };
    const input = { ...base(), parameters };
    const reverse = (value: object) => Object.fromEntries(Object.entries(value).reverse());
    const parsed = canvasExecutionInput(input);
    expect(canvasExecutionInput({ ...reverse(input), parameters: reverse(parameters) })).toEqual(
      parsed,
    );
    expect(
      JSON.stringify(canvasExecutionInput({ ...reverse(input), parameters: reverse(parameters) })),
    ).toBe(JSON.stringify(parsed));
    expect(Object.keys(parsed.parameters)).toEqual(Object.keys(parameters));
    expect(parsed.parameters).toEqual(parameters);
    expect(parsed.parameters).not.toBe(parameters);
    parameters.prompt = '已修改';
    parameters.n = 1;
    input.modelRef = 'changed';
    input.requestId = 'bbbbbbbb-cccc-4ddd-9eee-ffffffffffff';
    expect(parsed.parameters.prompt).toBe(' 图片\nCafe\u0301 ');
    expect(parsed.parameters.n).toBe(16);
    expect(parsed.modelRef).toBe('provider/model');
    expect(parsed.requestId).toBe(requestId);
    expect(parsed.inputHash).toBe(
      canvasExecutionInput({ ...base(), parameters: parsed.parameters }).inputHash,
    );
  });

  it('accepts frozen and null-prototype records without mutating them', () => {
    const input = Object.freeze({ ...base(), parameters: Object.freeze({ prompt: '' }) });
    expect(canvasExecutionInput(input).parameters).toEqual({ prompt: '' });
    const nullPrototype = Object.assign(Object.create(null), base(), {
      parameters: Object.assign(Object.create(null), { prompt: '正文', n: 2 }),
    });
    expect(canvasExecutionInput(nullPrototype)).toEqual(
      canvasExecutionInput({ ...base(), parameters: { prompt: '正文', n: 2 } }),
    );
  });

  it('canonicalizes UUID case while preserving model, node and scalar text exactly', () => {
    const input = {
      ...base(),
      requestId: requestId.toUpperCase(),
      modelRef: ' Cafe\u0301 ',
      parameters: { prompt: '\t\n ' },
    };
    const parsed = canvasExecutionInput(input);
    expect(parsed.requestId).toBe(requestId);
    expect(parsed.modelRef).toBe(input.modelRef);
    expect(parsed.nodeId).toBe(input.nodeId);
    expect(parsed.parameters.prompt).toBe(input.parameters.prompt);
    expect(parsed).toEqual(canvasExecutionInput({ ...input, requestId }));
    expect(canvasExecutionInput({ ...base(), modelRef: ' ' }).modelRef).toBe(' ');
  });

  it('does not collapse omitted, empty and whitespace prompts before upstream text assembly', () => {
    const inputs = [{}, { prompt: '' }, { prompt: ' \t\n' }].map((parameters) =>
      canvasExecutionInput({ ...base(), parameters }),
    );
    expect(inputs.map((input) => input.parameters)).toEqual([
      {},
      { prompt: '' },
      { prompt: ' \t\n' },
    ]);
    expect(new Set(inputs.map((input) => input.inputHash)).size).toBe(3);
  });

  it('accepts exact unsigned PG bigint versions without rounding', () => {
    for (const version of ['0', '1', '9007199254740993', '9223372036854775807']) {
      const parsed = canvasExecutionInput({
        ...base(),
        baseRevision: version,
        expectedOutputVersion: version,
      });
      expect(parsed.baseRevision).toBe(version);
      expect(parsed.expectedOutputVersion).toBe(version);
    }
  });

  it.each(['baseRevision', 'expectedOutputVersion'])(
    'rejects invalid %s representations',
    (field) => {
      for (const value of [
        undefined,
        null,
        0,
        1,
        1n,
        '',
        '00',
        '01',
        '-0',
        '-1',
        '+1',
        ' 1',
        '1 ',
        '1\n',
        '1.0',
        '1e3',
        '１２',
        '9223372036854775808',
        '99999999999999999999',
      ])
        invalid({ ...base(), [field]: value });
    },
  );

  it('requires UUIDv4 request IDs and existing node ID constraints', () => {
    for (const value of [
      undefined,
      null,
      1,
      {},
      '',
      'invalid',
      ` ${requestId}`,
      requestId.replace('-4ccc-', '-1ccc-'),
      requestId.replace('-8ddd-', '-7ddd-'),
    ])
      invalid({ ...base(), requestId: value });
    expect(canvasExecutionInput({ ...base(), nodeId: 'a'.repeat(255) }).nodeId).toHaveLength(255);
    expect(canvasExecutionInput({ ...base(), nodeId: '界'.repeat(85) }).nodeId).toBe(
      '界'.repeat(85),
    );
    for (const value of [
      undefined,
      null,
      1,
      {},
      '',
      '\ud800',
      'a\u0000b',
      'a\u001fb',
      'a\u007fb',
      'a\u0085b',
      'a'.repeat(256),
      '界'.repeat(86),
    ])
      invalid({ ...base(), nodeId: value });
  });

  it('bounds prompts by existing UTF-16 character semantics and validates strings', () => {
    for (const prompt of ['a'.repeat(32_000), '界'.repeat(32_000), '😀'.repeat(16_000)])
      expect(canvasExecutionInput({ ...base(), parameters: { prompt } }).parameters.prompt).toBe(
        prompt,
      );
    for (const prompt of [
      'a'.repeat(32_001),
      '😀'.repeat(16_001),
      null,
      false,
      1,
      [],
      {},
      '\ud800',
      '\udfff',
      'a\u0000b',
    ])
      invalid({ ...base(), parameters: { prompt } });
    for (const modelRef of ['', null, false, 1, [], {}, '\ud800', 'a\u0000b'])
      invalid({ ...base(), modelRef });
    expect(canvasExecutionInput({ ...base(), modelRef: 'm'.repeat(32_001) }).modelRef).toHaveLength(
      32_001,
    );
  });

  it('keeps route-dependent enum, compression and user semantics for existing admission', () => {
    const parameters = {
      background: '',
      moderation: 'route-value',
      quality: 'route-value',
      size: 'route-size',
      aspect_ratio: 'route-ratio',
      output_format: 'route-format',
      user: 'u'.repeat(1000),
      output_compression: -10.5,
    };
    expect(canvasExecutionInput({ ...base(), parameters }).parameters).toEqual(parameters);
    for (const async of [true, false])
      expect(canvasExecutionInput({ ...base(), parameters: { async } }).parameters.async).toBe(
        async,
      );
    for (const n of [1, 16])
      expect(canvasExecutionInput({ ...base(), parameters: { n } }).parameters.n).toBe(n);
    for (const output_compression of [0, 100, 100.5, Number.MAX_VALUE])
      expect(
        canvasExecutionInput({ ...base(), parameters: { output_compression } }).parameters
          .output_compression,
      ).toBe(output_compression);
  });

  it('rejects wrong scalar types, explicit undefined and nonfinite numbers', () => {
    for (const field of [
      'prompt',
      'background',
      'moderation',
      'quality',
      'size',
      'aspect_ratio',
      'output_format',
      'user',
    ])
      for (const value of [undefined, null, true, 1, [], {}, '\ud800', 'a\u0000b'])
        invalid({ ...base(), parameters: { [field]: value } });
    for (const async of [undefined, null, 0, 1, 'true', [], {}])
      invalid({ ...base(), parameters: { async } });
    for (const n of [undefined, null, '1', true, 0, -1, 1.5, 17, NaN, Infinity, -Infinity])
      invalid({ ...base(), parameters: { n } });
    for (const output_compression of [undefined, null, '1', true, [], {}, NaN, Infinity, -Infinity])
      invalid({ ...base(), parameters: { output_compression } });
  });

  it('requires all and only the seven own body fields', () => {
    for (const value of [undefined, null, true, 1, 'body', [], new Date(), new Map()])
      invalid(value);
    for (const field of Object.keys(base())) {
      const input: Record<string, unknown> = base();
      delete input[field];
      invalid(input);
      invalid({ ...base(), [field]: undefined });
    }
    for (const operation of [
      'generate',
      'image.edit',
      'image.outpaint',
      'video.generate',
      '',
      null,
      {},
      1,
    ])
      invalid({ ...base(), operation });
    for (const parameters of [undefined, null, true, 1, 'params', [], new Date(), new Map()])
      invalid({ ...base(), parameters });
  });

  it.each([
    'operation',
    'model',
    'modelRef',
    'imageAssetId',
    'imageAssetIds',
    'maskAssetId',
    'geometry',
    'image',
    'images',
    'mask',
    'source',
    'sources',
    'context',
    'owner',
    'ownerId',
    'key',
    'url',
    'ref',
    'assetId',
    'resultId',
    'historyId',
    'libraryItemId',
    'nodeInstanceId',
    'inputHash',
    'outputCompression',
    '__proto__',
    'constructor',
    'toJSON',
    'unknown',
  ])('rejects client media, authority or unknown parameter field %s', (field) => {
    invalid({ ...base(), parameters: { [field]: undefined } });
    if (!Object.hasOwn(base(), field)) invalid({ ...base(), [field]: 'forged' });
  });

  it('rejects inherited fields and nonplain prototypes at both object levels', () => {
    invalid(Object.create(base()));
    invalid(Object.assign(Object.create({ extra: true }), base()));
    const inheritedRequest = base();
    const { requestId: inherited, ...rest } = inheritedRequest;
    invalid(Object.assign(Object.create({ requestId: inherited }), rest));
    invalid({ ...base(), parameters: Object.create({ prompt: 'inherited' }) });
    invalid({ ...base(), parameters: Object.assign(Object.create({ extra: true }), { n: 1 }) });
    class Body {
      requestId = requestId;
    }
    invalid(Object.assign(new Body(), base()));
    class Params {
      prompt = '正文';
    }
    invalid({ ...base(), parameters: new Params() });
  });

  it('rejects getters and setters without invoking them, including hidden properties', () => {
    let calls = 0;
    for (const target of ['body', 'parameters'] as const) {
      for (const enumerable of [true, false]) {
        for (const descriptor of [
          {
            get: () => {
              calls++;
              return 'forged';
            },
          },
          {
            set: () => {
              calls++;
            },
          },
          { value: 'hidden' },
        ]) {
          if (enumerable && Object.hasOwn(descriptor, 'value')) continue;
          const value = base();
          const object = target === 'body' ? value : value.parameters;
          Object.defineProperty(object, target === 'body' ? 'modelRef' : 'prompt', {
            ...descriptor,
            enumerable,
            configurable: true,
          });
          invalid(value);
        }
      }
    }
    expect(calls).toBe(0);
  });

  it('rejects symbol and unknown nonenumerable properties at both levels', () => {
    for (const target of ['body', 'parameters'] as const) {
      for (const key of [Symbol('secret'), 'unknown']) {
        const value = base();
        Object.defineProperty(target === 'body' ? value : value.parameters, key, {
          value: undefined,
          enumerable: false,
        });
        invalid(value);
      }
      const value = base();
      Object.defineProperty(target === 'body' ? value : value.parameters, Symbol('visible'), {
        value: 1,
        enumerable: true,
      });
      invalid(value);
    }
  });

  it('enforces the inclusive canonical UTF-8 byte limit without including the derived hash', () => {
    const input = base();
    const overhead = Buffer.byteLength(JSON.stringify({ ...input, modelRef: '' }));
    const capacity = CANVAS_EXECUTION_BODY_LIMIT - overhead;
    const modelRef = '界'.repeat(Math.floor(capacity / 3)) + 'a'.repeat(capacity % 3);
    expect(modelRef.length).toBeLessThan(capacity);
    const accepted = { ...input, modelRef };
    expect(Buffer.byteLength(JSON.stringify(accepted))).toBe(CANVAS_EXECUTION_BODY_LIMIT);
    const parsed = canvasExecutionInput(accepted);
    expect(parsed.modelRef).toBe(modelRef);
    expect(Buffer.byteLength(JSON.stringify(parsed))).toBeGreaterThan(CANVAS_EXECUTION_BODY_LIMIT);
    for (const value of [
      { ...accepted, modelRef: modelRef + 'a' },
      { ...input, parameters: { user: 'x'.repeat(CANVAS_EXECUTION_BODY_LIMIT) } },
    ])
      expect(() => canvasExecutionInput(value)).toThrow(
        expect.objectContaining({ status: 413, code: 'BODY_TOO_LARGE' }),
      );
  });

  it('counts JSON escapes toward the same byte budget', () => {
    const input = { ...base(), modelRef: '\n'.repeat(80_000) };
    expect(Buffer.byteLength(input.modelRef)).toBeLessThan(CANVAS_EXECUTION_BODY_LIMIT);
    expect(() => canvasExecutionInput(input)).toThrow(
      expect.objectContaining({ status: 413, code: 'BODY_TOO_LARGE' }),
    );
  });

  it('binds the hash to every accepted execution field and parameter', () => {
    const original = base();
    const hash = canvasExecutionInput(original).inputHash;
    for (const patch of [
      { requestId: 'bbbbbbbb-cccc-4ddd-9eee-ffffffffffff' },
      { nodeId: 'other' },
      { baseRevision: '1' },
      { expectedOutputVersion: '1' },
      { modelRef: 'other' },
      { parameters: { prompt: '' } },
      { parameters: { n: 1 } },
      { parameters: { async: false } },
      { parameters: { output_compression: 0 } },
      ...[
        'background',
        'moderation',
        'quality',
        'size',
        'aspect_ratio',
        'output_format',
        'user',
      ].map((key) => ({ parameters: { [key]: '' } })),
    ])
      expect(canvasExecutionInput({ ...original, ...patch }).inputHash).not.toBe(hash);
  });
});
