import { describe, expect, it } from 'vitest';
import type { DownloadSource } from '../../src/asset-library/download-contracts.ts';
import { CanvasError } from '../../src/canvas/contracts.ts';
import { CANVAS_IMPORT_BODY_LIMIT, canvasImportInput } from '../../src/canvas/import-input.ts';

const requestId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const sourceId = 'bbbbbbbb-cccc-4ddd-9eee-ffffffffffff';
const otherId = 'cccccccc-dddd-4eee-afff-aaaaaaaaaaaa';
const history = { kind: 'generation_history', historyId: sourceId } as const;
const personal = { kind: 'personal_library', libraryItemId: sourceId } as const;
const otherHistory = { kind: 'generation_history', historyId: otherId } as const;

describe('canvas import input', () => {
  it('returns only canonical import fields and a constant default project name', () => {
    expect(CANVAS_IMPORT_BODY_LIMIT).toBe(32768);
    const input = canvasImportInput({ requestId, sources: [history] });
    expect(input).toEqual({ requestId, projectName: '素材导入', sources: [history] });
    expect(canvasImportInput({ requestId, projectName: ' 素材导入 ', sources: [history] })).toEqual(
      input,
    );
    expect(canvasImportInput({ requestId: otherId, sources: [history] })).toEqual({
      ...input,
      requestId: otherId,
    });
  });

  it('accepts 100 logical sources and checks the raw count before deduplication', () => {
    const sources = Array.from({ length: 100 }, (_, index) => ({
      kind: 'generation_history',
      historyId: `aaaaaaaa-bbbb-4ccc-8ddd-${index.toString(16).padStart(12, '0')}`,
    }));
    const input = canvasImportInput({ requestId, projectName: '界'.repeat(85), sources });
    expect(input.sources).toEqual(sources);
    expect(input.sources).toHaveLength(100);
    expect(Buffer.byteLength(JSON.stringify(input))).toBeLessThanOrEqual(CANVAS_IMPORT_BODY_LIMIT);
    expect(canvasImportInput({ requestId, sources: Array(100).fill(history) }).sources).toEqual([
      history,
    ]);
    for (const tooMany of [[...sources, personal], Array(101).fill(history)])
      expect(() => canvasImportInput({ requestId, sources: tooMany })).toThrow(
        expect.objectContaining({ status: 400, code: 'BODY_INVALID' }),
      );
  });

  it('deduplicates exact canonical sources in first-occurrence order and keeps independent IDs', () => {
    const input = canvasImportInput({
      requestId,
      sources: [
        personal,
        { ...history, historyId: sourceId.toUpperCase() },
        otherHistory,
        { ...personal, libraryItemId: sourceId.toUpperCase() },
        history,
        otherHistory,
      ],
    });
    expect(input.sources).toEqual([personal, history, otherHistory]);
    expect(input).toEqual(
      canvasImportInput({ requestId, sources: [personal, history, otherHistory] }),
    );
    expect(input).not.toEqual(
      canvasImportInput({ requestId, sources: [history, personal, otherHistory] }),
    );
    expect(input).not.toEqual(canvasImportInput({ requestId, sources: [personal, history] }));
  });

  it('canonicalizes UUID case and NFC names into identical replay input', () => {
    const input = canvasImportInput({
      requestId: requestId.toUpperCase(),
      projectName: '\u2003Cafe\u0301 素材\u3000',
      sources: [
        { ...history, historyId: sourceId.toUpperCase() },
        { ...personal, libraryItemId: sourceId.toUpperCase() },
        history,
      ],
    });
    const expected = { requestId, projectName: 'Café 素材', sources: [history, personal] };
    expect(input).toEqual(expected);
    expect(JSON.stringify(input)).toBe(JSON.stringify(canvasImportInput(expected)));
    expect(input).not.toEqual(canvasImportInput({ ...expected, projectName: '另一项目' }));
  });

  it('applies the 255 UTF-8 byte name limit after trimming and NFC normalization', () => {
    for (const projectName of ['a'.repeat(255), '界'.repeat(85), 'e\u0301'.repeat(127) + 'a']) {
      const input = canvasImportInput({
        requestId,
        projectName: ` ${projectName} `,
        sources: [history],
      });
      expect(input.projectName).toBe(projectName.normalize('NFC'));
      expect(Buffer.byteLength(input.projectName)).toBe(255);
    }
  });

  it('snapshots every accepted field without retaining caller objects or arrays', () => {
    const first: DownloadSource = { ...history };
    const second: DownloadSource = { ...personal };
    const original = { requestId, projectName: '原项目', sources: [first, second] };
    const input = canvasImportInput(original);
    expect(input).not.toBe(original);
    expect(input.sources).not.toBe(original.sources);
    expect(input.sources[0]).not.toBe(first);
    expect(input.sources[1]).not.toBe(second);
    first.historyId = otherId;
    second.libraryItemId = otherId;
    original.requestId = otherId;
    original.projectName = '已变更';
    original.sources.reverse();
    original.sources.splice(0, 2, { ...otherHistory });
    expect(input).toEqual({ requestId, projectName: '原项目', sources: [history, personal] });
  });

  it('accepts frozen caller inputs without mutating them', () => {
    const sources = Object.freeze([Object.freeze({ ...history }), Object.freeze({ ...personal })]);
    const original = Object.freeze({ requestId, sources });
    expect(canvasImportInput(original)).toEqual({
      requestId,
      projectName: '素材导入',
      sources: [history, personal],
    });
    expect(original.sources).toEqual([history, personal]);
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
  ])('rejects malformed bodies, missing own fields and sparse sources (%j)', (value) => {
    expect(() => canvasImportInput(value)).toThrow(
      expect.objectContaining({ status: 400, code: 'BODY_INVALID' }),
    );
  });

  it.each([
    undefined,
    null,
    false,
    1,
    [],
    {},
    '',
    ` ${requestId}`,
    requestId.replace('-4ccc-', '-1ccc-'),
    requestId.replace('-8ddd-', '-7ddd-'),
  ])('keeps canvas ID errors for invalid requestId (%j)', (invalidId) => {
    expect(() => canvasImportInput({ requestId: invalidId, sources: [history] })).toThrow(
      expect.objectContaining({ status: 400, code: 'ID_INVALID' }),
    );
  });

  it.each([
    undefined,
    null,
    false,
    1,
    [],
    {},
    '',
    ' \u3000 ',
    '\ud800',
    'a\u0000b',
    'a\u001fb',
    'a\u007fb',
    'a\u0085b',
    'a\u009fb',
    'a'.repeat(256),
    '界'.repeat(86),
  ])('keeps canvas name errors for an explicitly invalid projectName (%j)', (projectName) => {
    expect(() => canvasImportInput({ requestId, projectName, sources: [history] })).toThrow(
      expect.objectContaining({ status: 400, code: 'NAME_INVALID' }),
    );
  });

  it.each([
    'targetProjectId',
    'projectId',
    'canvasId',
    'owner',
    'ownerId',
    'assetId',
    'URL',
    'url',
    'document',
    'results',
    'folderId',
    'unexpected',
  ])('rejects client authority or unknown top-level field %s even when undefined', (field) => {
    expect(() => canvasImportInput({ requestId, sources: [history], [field]: undefined })).toThrow(
      expect.objectContaining({ status: 400, code: 'BODY_INVALID' }),
    );
  });

  it.each([
    undefined,
    null,
    false,
    1,
    'source',
    [],
    {},
    { kind: 'asset', assetId: sourceId },
    { kind: 'direct_upload', assetId: sourceId },
    { kind: 'personal_folder', folderId: sourceId },
    { kind: 'generation_history', libraryItemId: sourceId },
    { kind: 'personal_library', historyId: sourceId },
    { kind: 'generation_history', historyId: null },
    { kind: 'personal_library', libraryItemId: 1 },
    { kind: 'generation_history', historyId: sourceId.replace('-4ddd-', '-1ddd-') },
    { kind: 'personal_library', libraryItemId: sourceId.replace('-9eee-', '-7eee-') },
    { ...history, assetId: sourceId },
    { ...personal, owner: requestId },
    { ...history, url: 'https://example.invalid/media.png' },
    { ...personal, document: {} },
    { ...history, results: [] },
    { ...personal, targetProjectId: requestId },
    { ...history, libraryItemId: sourceId },
  ])('translates invalid download source shapes into canvas body errors (%j)', (source) => {
    const parse = () => canvasImportInput({ requestId, sources: [history, source] });
    expect(parse).toThrow(CanvasError);
    expect(parse).toThrow(expect.objectContaining({ status: 400, code: 'BODY_INVALID' }));
  });
});
