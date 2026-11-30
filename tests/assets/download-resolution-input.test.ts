import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  parseDownloadResolutionSource,
  parseDownloadSource,
  parseManifestSources,
} from '../../src/asset-library/download-contracts.ts';
import { canvasImportInput } from '../../src/canvas/import-input.ts';

const canvasId = randomUUID();
const resultId = randomUUID();
const assetId = randomUUID();
const business = { kind: 'business_reference', module: 'canvas', canvasId, resultId };
const upload = { kind: 'project_upload', module: 'canvas', canvasId, assetId };

it.each([business, upload])('copies canonical single-original identity %j', (source) => {
  const uppercase = Object.fromEntries(
    Object.entries(source).map(([key, value]) => [
      key,
      key.endsWith('Id') ? value.toUpperCase() : value,
    ]),
  );
  const parsed = parseDownloadResolutionSource(uppercase);
  expect(parsed).toEqual(source);
  expect(parsed).not.toBe(uppercase);
  uppercase.canvasId = randomUUID();
  expect('canvasId' in parsed && parsed.canvasId).toBe(canvasId);
});

it.each([
  { kind: 'generation_history', historyId: randomUUID() },
  { kind: 'personal_library', libraryItemId: randomUUID() },
])('keeps legacy logical identity %j', (source) => {
  expect(parseDownloadResolutionSource(source)).toEqual(parseDownloadSource(source));
});

it.each([
  null,
  [],
  {},
  { kind: 'asset', assetId },
  { ...business, module: 'drama' },
  { ...upload, module: 'drama' },
  { kind: 'business_reference', referenceId: resultId },
  { kind: 'project_upload', assetId },
  { ...business, resultId: 'bad' },
  { ...upload, canvasId: 'bad' },
  { ...business, owner: 'owner' },
  { ...upload, filename: 'trusted.png' },
  { ...business, assetId },
  { ...upload, resultId },
  { ...business, downloadUrl: 'https://private.invalid' },
  { ...upload, projectId: randomUUID() },
  { ...business, canvasId: '00000000-0000-0000-0000-000000000000' },
  Object.assign(Object.create({ module: 'canvas' }), { kind: 'project_upload', canvasId, assetId }),
])('rejects incomplete or client-forged business identity %j', (value) => {
  expect(() => parseDownloadResolutionSource(value)).toThrowError(
    expect.objectContaining({ status: 400, code: 'BODY_INVALID' }),
  );
});

it.each([business, upload])(
  'keeps business renewal outside manifest and canvas imports %j',
  (source) => {
    expect(() => parseDownloadSource(source)).toThrowError(
      expect.objectContaining({ code: 'BODY_INVALID' }),
    );
    expect(() => parseManifestSources({ sources: [source] })).toThrowError(
      expect.objectContaining({ code: 'BODY_INVALID' }),
    );
    expect(() => canvasImportInput({ requestId: randomUUID(), sources: [source] })).toThrowError(
      expect.objectContaining({ code: 'BODY_INVALID' }),
    );
  },
);
