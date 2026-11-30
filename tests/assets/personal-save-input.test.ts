import { sha256Utf8 } from '@mio/foundation/hash';
import { describe, expect, it } from 'vitest';
import { PersonalFolderError } from '../../src/asset-library/personal-contracts.ts';
import {
  PERSONAL_SAVE_BODY_LIMIT,
  personalSaveInput,
  personalSaveSourceKey,
} from '../../src/asset-library/personal-save-input.ts';
import type { PersonalSaveSource } from '../../src/asset-library/personal-save-input.ts';

const requestId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const folderId = 'bbbbbbbb-cccc-4ddd-9eee-ffffffffffff';
const sourceId = 'cccccccc-dddd-4eee-afff-aaaaaaaaaaaa';
const otherId = 'dddddddd-eeee-4fff-baaa-bbbbbbbbbbbb';
const canvasId = 'eeeeeeee-ffff-4aaa-8bbb-cccccccccccc';
const otherCanvasId = 'ffffffff-aaaa-4bbb-9ccc-dddddddddddd';
const history = { kind: 'generation_history', historyId: sourceId } as const;
const otherHistory = { kind: 'generation_history', historyId: otherId } as const;
const reference = {
  kind: 'business_reference',
  module: 'canvas',
  canvasId,
  resultId: sourceId,
} as const;
const upload = { kind: 'project_upload', module: 'canvas', canvasId, assetId: sourceId } as const;

function invalid(value: unknown) {
  expect(() => personalSaveInput(value)).toThrow(expect.objectContaining({ code: 'BODY_INVALID' }));
}

describe('personal save input', () => {
  it('returns canonical request, root, copied sources and the exact legacy hash', () => {
    expect(PERSONAL_SAVE_BODY_LIMIT).toBe(32768);
    const input = personalSaveInput({ requestId, sources: [history] });
    expect(input).toEqual({
      requestId,
      folderId: null,
      sources: [history],
      inputHash: sha256Utf8(JSON.stringify(['generation_history', null, [sourceId]])),
    });
    expect(input.sources[0]).not.toBe(history);
  });

  it('keeps legacy hashes for ordered histories at root and in a target folder', () => {
    for (const target of [null, folderId]) {
      const input = personalSaveInput({
        requestId,
        folderId: target,
        sources: [history, otherHistory, history],
      });
      expect(input.sources).toEqual([history, otherHistory]);
      expect(input.inputHash).toBe(
        sha256Utf8(JSON.stringify(['generation_history', target, [sourceId, otherId]])),
      );
      expect(input.inputHash).not.toBe(
        sha256Utf8(JSON.stringify(['personal-save-v2', target, input.sources])),
      );
    }
  });

  it('accepts 100 histories without changing their legacy fingerprint', () => {
    const sources = Array.from({ length: 100 }, (_, index) => ({
      kind: 'generation_history',
      historyId: `aaaaaaaa-bbbb-4ccc-8ddd-${index.toString(16).padStart(12, '0')}`,
    }));
    const input = personalSaveInput({ requestId, folderId, sources });
    expect(input.sources).toEqual(sources);
    expect(input.sources).toHaveLength(100);
    expect(input.inputHash).toBe(
      sha256Utf8(
        JSON.stringify(['generation_history', folderId, sources.map((source) => source.historyId)]),
      ),
    );
  });

  it('checks the raw 100-source bound before deduplicating either history or canvas sources', () => {
    for (const source of [history, reference, upload]) {
      expect(personalSaveInput({ requestId, sources: Array(100).fill(source) }).sources).toEqual([
        source,
      ]);
      invalid({ requestId, sources: Array(101).fill(source) });
      const sources = Array.from({ length: 101 }, (_, index) => ({
        ...source,
        ...(source.kind === 'generation_history'
          ? { historyId: `aaaaaaaa-bbbb-4ccc-8ddd-${index.toString(16).padStart(12, '0')}` }
          : { canvasId: `aaaaaaaa-bbbb-4ccc-8ddd-${index.toString(16).padStart(12, '0')}` }),
      }));
      invalid({ requestId, sources });
    }
  });

  it('accepts the largest valid canvas batch within the canonical body byte bound', () => {
    const sources = Array.from({ length: 100 }, (_, index) => ({
      ...reference,
      resultId: `aaaaaaaa-bbbb-4ccc-8ddd-${index.toString(16).padStart(12, '0')}`,
    }));
    const input = personalSaveInput({ requestId, folderId, sources });
    expect(input.sources).toEqual(sources);
    expect(
      Buffer.byteLength(JSON.stringify({ requestId, folderId, sources }), 'utf8'),
    ).toBeLessThanOrEqual(PERSONAL_SAVE_BODY_LIMIT);
  });

  it('uses the v2 fingerprint for canvas-only and mixed sources', () => {
    for (const sources of [[reference], [upload], [history, reference, upload]]) {
      const input = personalSaveInput({ requestId, folderId, sources });
      expect(input.sources).toEqual(sources);
      expect(input.inputHash).toBe(
        sha256Utf8(JSON.stringify(['personal-save-v2', folderId, sources])),
      );
    }
  });

  it('normalizes all UUID fields to lowercase before deduplication and hashing', () => {
    const input = personalSaveInput({
      requestId: requestId.toUpperCase(),
      folderId: folderId.toUpperCase(),
      sources: [
        { historyId: sourceId.toUpperCase(), kind: 'generation_history' },
        {
          resultId: sourceId.toUpperCase(),
          canvasId: canvasId.toUpperCase(),
          module: 'canvas',
          kind: 'business_reference',
        },
        {
          assetId: sourceId.toUpperCase(),
          canvasId: canvasId.toUpperCase(),
          module: 'canvas',
          kind: 'project_upload',
        },
        history,
        reference,
        upload,
      ],
    });
    expect(input).toEqual(
      personalSaveInput({ requestId, folderId, sources: [history, reference, upload] }),
    );
    expect(
      personalSaveInput({
        requestId,
        sources: [{ ...history, historyId: sourceId.toUpperCase() }, history],
      }),
    ).toEqual(personalSaveInput({ requestId, sources: [history] }));
  });

  it('deduplicates only exact sources and preserves independent namespaces and contexts', () => {
    const sources = [
      history,
      otherHistory,
      reference,
      { ...reference, resultId: otherId },
      { ...reference, canvasId: otherCanvasId },
      upload,
      { ...upload, assetId: otherId },
      { ...upload, canvasId: otherCanvasId },
    ];
    const input = personalSaveInput({ requestId, sources: [...sources, ...sources] });
    expect(input.sources).toEqual(sources);
    expect(new Set(input.sources.map(personalSaveSourceKey)).size).toBe(sources.length);
  });

  it('keys logical source identity independently of object field insertion order', () => {
    expect(personalSaveSourceKey({ historyId: sourceId, kind: 'generation_history' })).toBe(
      personalSaveSourceKey(history),
    );
    expect(
      personalSaveSourceKey({
        resultId: sourceId,
        canvasId,
        module: 'canvas',
        kind: 'business_reference',
      }),
    ).toBe(personalSaveSourceKey(reference));
    expect(
      personalSaveSourceKey({
        assetId: sourceId,
        canvasId,
        module: 'canvas',
        kind: 'project_upload',
      }),
    ).toBe(personalSaveSourceKey(upload));
  });

  it('treats omitted, null and undefined folder IDs as the same root', () => {
    for (const sources of [
      [history, otherHistory],
      [reference, upload],
    ]) {
      const input = personalSaveInput({ requestId, sources });
      expect(personalSaveInput({ requestId, folderId: null, sources })).toEqual(input);
      expect(personalSaveInput({ requestId, folderId: undefined, sources })).toEqual(input);
      expect(personalSaveInput({ requestId, folderId, sources }).inputHash).not.toBe(
        input.inputHash,
      );
      expect(personalSaveInput({ requestId: otherId, sources }).inputHash).toBe(input.inputHash);
    }
  });

  it('hashes effective first-occurrence order and distinguishes changed source identities', () => {
    for (const sources of [
      [history, otherHistory],
      [reference, upload],
      [history, reference, upload],
    ]) {
      const input = personalSaveInput({ requestId, sources });
      expect(
        personalSaveInput({ requestId, sources: [sources[0], ...sources, ...sources] }),
      ).toEqual(input);
      expect(personalSaveInput({ requestId, sources: [...sources].reverse() }).inputHash).not.toBe(
        input.inputHash,
      );
      expect(personalSaveInput({ requestId, sources: sources.slice(1) }).inputHash).not.toBe(
        input.inputHash,
      );
    }
    const original = personalSaveInput({ requestId, sources: [reference] });
    for (const source of [
      { ...reference, canvasId: otherCanvasId },
      { ...reference, resultId: otherId },
      upload,
    ])
      expect(personalSaveInput({ requestId, sources: [source] }).inputHash).not.toBe(
        original.inputHash,
      );
    expect(
      personalSaveInput({ requestId, sources: [{ ...upload, canvasId: otherCanvasId }] }).inputHash,
    ).not.toBe(personalSaveInput({ requestId, sources: [upload] }).inputHash);
  });

  it('copies every accepted primitive, source object and array before later caller mutation', () => {
    const first: PersonalSaveSource = { ...history };
    const second: PersonalSaveSource = { ...reference };
    const third: PersonalSaveSource = { ...upload };
    const original: { requestId: string; folderId: string | null; sources: PersonalSaveSource[] } =
      {
        requestId,
        folderId,
        sources: [first, second, third],
      };
    const expected = personalSaveInput({
      requestId,
      folderId,
      sources: [history, reference, upload],
    });
    const input = personalSaveInput(original);
    expect(input).not.toBe(original);
    expect(input.sources).not.toBe(original.sources);
    for (let index = 0; index < original.sources.length; index++)
      expect(input.sources[index]).not.toBe(original.sources[index]);
    first.historyId = otherId;
    second.resultId = otherId;
    second.canvasId = otherCanvasId;
    third.assetId = otherId;
    third.canvasId = otherCanvasId;
    original.requestId = otherId;
    original.folderId = null;
    original.sources.reverse();
    original.sources.splice(0, 3, { ...otherHistory });
    expect(input).toEqual(expected);
  });

  it('accepts frozen caller inputs without modifying them', () => {
    const sources = Object.freeze([
      Object.freeze({ ...history }),
      Object.freeze({ ...reference }),
      Object.freeze({ ...upload }),
    ]);
    const original = Object.freeze({ requestId, folderId, sources });
    expect(personalSaveInput(original)).toEqual(
      personalSaveInput({ requestId, folderId, sources: [history, reference, upload] }),
    );
    expect(original.sources).toEqual([history, reference, upload]);
  });

  it.each([
    undefined,
    null,
    false,
    1,
    'body',
    [],
    {},
    { requestId },
    { sources: [history] },
    { requestId, sources: undefined },
    { requestId, sources: null },
    { requestId, sources: history },
    { requestId, sources: 'sources' },
    { requestId, sources: [] },
    { requestId, sources: Array(1) },
    { requestId, sources: Object.assign(Array(3), { 0: history, 2: history }) },
    Object.assign(Object.create({ requestId }), { sources: [history] }),
    Object.assign(Object.create({ sources: [history] }), { requestId }),
  ])('rejects malformed bodies, absent own fields and sparse sources (%j)', invalid);

  it.each([
    undefined,
    null,
    false,
    1,
    [],
    {},
    '',
    ' ',
    'not-a-uuid',
    ` ${sourceId}`,
    `${sourceId} `,
    sourceId.replace('-4eee-', '-1eee-'),
    sourceId.replace('-afff-', '-7fff-'),
    '00000000-0000-0000-0000-000000000000',
  ])('rejects non-v4 identifiers in every required ID position (%j)', (invalidId) => {
    invalid({ requestId: invalidId, sources: [history] });
    if (invalidId !== undefined && invalidId !== null)
      invalid({ requestId, folderId: invalidId, sources: [history] });
    for (const [source, field] of [
      [history, 'historyId'],
      [reference, 'canvasId'],
      [reference, 'resultId'],
      [upload, 'canvasId'],
      [upload, 'assetId'],
    ] as const)
      invalid({ requestId, sources: [{ ...source, [field]: invalidId }] });
  });

  it.each([
    'inputHash',
    'owner',
    'ownerId',
    'name',
    'projectId',
    'targetProjectId',
    'targetproject',
    'url',
    'downloadUrl',
    'historyIds',
  ])('rejects forged or unknown request field %s even when undefined', (field) => {
    for (const value of [undefined, 'forged'])
      invalid({ requestId, sources: [history], [field]: value });
  });

  it.each([
    'businessReferenceId',
    'referenceId',
    'refrow',
    'consumerKind',
    'resourceId',
    'positionKey',
    'owner',
    'ownerId',
    'name',
    'inputHash',
    'projectId',
    'targetProjectId',
    'url',
    'downloadUrl',
  ])('rejects forged authority or metadata on every source kind: %s', (field) => {
    for (const source of [history, reference, upload])
      for (const value of [undefined, 'forged'])
        invalid({ requestId, sources: [{ ...source, [field]: value }] });
  });

  it.each([undefined, null, '', 'Canvas', 'drama', 'storyboard', 1, {}])(
    'rejects unsupported or missing business modules (%j)',
    (module) => {
      for (const source of [reference, upload])
        invalid({ requestId, sources: [{ ...source, module }] });
    },
  );

  it.each([
    undefined,
    null,
    false,
    1,
    'source',
    [],
    {},
    { kind: 'generation_history' },
    { historyId: sourceId },
    { kind: 'personal_library', libraryItemId: sourceId },
    { kind: 'canvas_result', canvasId, resultId: sourceId },
    { kind: 'business_reference', module: 'canvas', canvasId },
    { kind: 'business_reference', module: 'canvas', resultId: sourceId },
    { kind: 'business_reference', canvasId, resultId: sourceId },
    { kind: 'project_upload', module: 'canvas', canvasId },
    { kind: 'project_upload', module: 'canvas', assetId: sourceId },
    { kind: 'project_upload', canvasId, assetId: sourceId },
    { ...history, assetId: sourceId },
    { ...history, module: 'canvas' },
    { ...reference, assetId: sourceId },
    { ...upload, resultId: sourceId },
    Object.create(history),
    Object.assign(Object.create({ historyId: sourceId }), { kind: 'generation_history' }),
    Object.assign(Object.create({ module: 'canvas' }), {
      kind: 'business_reference',
      canvasId,
      resultId: sourceId,
    }),
  ])('rejects malformed, incomplete and cross-kind source fields (%j)', (source) => {
    invalid({ requestId, sources: [source] });
  });

  it('validates every raw occurrence before deduplicating an earlier valid source', () => {
    for (const source of [history, reference, upload])
      invalid({ requestId, sources: [source, { ...source, ownerId: 'forged' }] });
  });

  it('throws the shared pure PersonalFolderError class', () => {
    expect(() => personalSaveInput({ requestId, sources: [] })).toThrow(PersonalFolderError);
  });
});
