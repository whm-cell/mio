import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  nodeId,
  resultAssets,
  resultCreation,
  resultSelection,
} from '../../src/canvas/result-input.ts';

it('freezes canonical source and result identities without changing Unicode prose', () => {
  const requestId = randomUUID(),
    assetId = randomUUID(),
    historyId = randomUUID();
  const input = {
    requestId: requestId.toUpperCase(),
    expectedOutputVersion: '9007199254740993',
    assetId: assetId.toUpperCase(),
    source: { kind: 'generation_history', historyId: historyId.toUpperCase() },
    select: false,
  };
  const parsed = resultCreation(input);
  input.source.historyId = randomUUID();
  expect(parsed).toEqual({
    requestId,
    expectedOutputVersion: '9007199254740993',
    assetId,
    source: { kind: 'generation_history', historyId },
    select: false,
  });
  expect(
    resultCreation({
      requestId,
      expectedOutputVersion: '0',
      text: '中文\nhttps://example.invalid\t',
      select: true,
    }),
  ).toMatchObject({ text: '中文\nhttps://example.invalid\t' });
  expect(
    resultCreation({ requestId, expectedOutputVersion: '0', text: '', select: false }),
  ).toMatchObject({ text: '' });
  expect(resultAssets({ assetIds: [assetId.toUpperCase(), assetId, historyId] })).toEqual([
    assetId,
    historyId,
  ]);
});

it.each(['00', '01', '-1', '1.0', '1e3', '9223372036854775808', 0, null])(
  'rejects noncanonical or overflowing output version %j',
  (expectedOutputVersion) => {
    expect(() =>
      resultSelection({ requestId: randomUUID(), expectedOutputVersion, resultId: randomUUID() }),
    ).toThrow('OUTPUT_VERSION_INVALID');
  },
);

it('rejects client result or source authority fields and malformed bodies', () => {
  const base = { requestId: randomUUID(), expectedOutputVersion: '0', text: '正文', select: true };
  for (const patch of [
    { assetId: randomUUID() },
    { resultId: randomUUID() },
    { taskId: 'fake' },
    { ownerId: 'fake' },
    { select: 'true' },
    { text: 'a\u0000b' },
    { text: '\ud800' },
  ])
    expect(() => resultCreation({ ...base, ...patch })).toThrow();
  for (const source of [
    { kind: 'canvas', canvasId: randomUUID() },
    { kind: 'generation_history', historyId: randomUUID(), assetId: randomUUID() },
    { kind: 'direct_upload', assetId: 'invalid' },
  ])
    expect(() =>
      resultCreation({
        requestId: randomUUID(),
        expectedOutputVersion: '0',
        assetId: randomUUID(),
        source,
        select: true,
      }),
    ).toThrow();
  expect(() => resultAssets({ assetIds: [] })).toThrow();
  expect(() =>
    resultAssets({ assetIds: Array.from({ length: 101 }, () => randomUUID()) }),
  ).toThrow();
});

it('uses the exact graph identity constraints for decoded node IDs', () => {
  expect(nodeId('节点/中文%20')).toBe('节点/中文%20');
  expect(nodeId('a'.repeat(255))).toHaveLength(255);
  for (const id of ['', '\ud800', 'a\u0000b', 'a\u0085b', '界'.repeat(86)])
    expect(() => nodeId(id)).toThrow('NODE_ID_INVALID');
});
