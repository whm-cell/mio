import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import {
  personalFormatBoundaryMp4,
  assertPersonalFormatResolveDenied,
  assertPersonalFormatSignatureBudget,
} from './personal-formats-live-support.ts';
import { MAX_PERSONAL_UPLOAD_BYTES } from '../../src/asset-library/personal-upload-files.ts';

it('rejects empty, mismatched and leaking unavailable responses instead of accepting a partial denial', () => {
  const ids = ['asset-a', 'asset-b'];
  expect(() =>
    assertPersonalFormatResolveDenied(
      ids.map((assetId) => ({ assetId, available: false })),
      ids,
    ),
  ).not.toThrow();
  for (const items of [
    [],
    [{ assetId: 'asset-a', available: false }],
    [
      { assetId: 'asset-a', available: false, downloadUrl: 'https://fixture.invalid/secret' },
      { assetId: 'asset-b', available: false },
    ],
  ])
    expect(() => assertPersonalFormatResolveDenied(items, ids)).toThrow(
      'LIVE_RESOLVE_DENIAL_SHAPE',
    );
});

it('checks the remaining PUT signature budget before sending a preflight or upload', () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  try {
    expect(() => assertPersonalFormatSignatureBudget(new Date(70000).toISOString())).not.toThrow();
    for (const value of [new Date(69999).toISOString(), new Date(0).toISOString(), 'invalid'])
      expect(() => assertPersonalFormatSignatureBudget(value)).toThrow(
        'LIVE_UPLOAD_SIGNATURE_BUDGET',
      );
  } finally {
    vi.useRealTimers();
  }
});

it('pads an MP4 with one valid free box at the exact upload boundary without altering the source', () => {
  const source = Buffer.alloc(32);
  source.writeUInt32BE(16);
  source.write('ftyp', 4);
  source.write('isom', 8);
  const padded = personalFormatBoundaryMp4(source);
  expect(padded.length).toBe(MAX_PERSONAL_UPLOAD_BYTES);
  expect(padded.subarray(0, source.length)).toEqual(source);
  expect(padded.readUInt32BE(source.length)).toBe(MAX_PERSONAL_UPLOAD_BYTES - source.length);
  expect(padded.toString('ascii', source.length + 4, source.length + 8)).toBe('free');
  expect(() => personalFormatBoundaryMp4(Buffer.alloc(16))).toThrow('LIVE_SAMPLE_MP4');
});

it('refuses the actual formats entry before reading private configuration without opt-in', () => {
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./personal-formats-live.ts', import.meta.url))],
    {
      cwd: tmpdir(),
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  expect(child.status).toBe(1);
  expect(child.stderr).toContain('PERSONAL_FORMATS_LIVE_REQUIRES_EXPLICIT_TEST_ENV');
  expect(child.stdout).toBe('');
});
