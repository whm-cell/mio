import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import {
  loadSnapshot,
  SnapshotFormatError,
} from '../../scripts/migrations/asset-migration/index.ts';

async function snapshotFile(lines: unknown[]): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'mio-migration-format-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'items.jsonl');
  await writeFile(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return path;
}

const output = (completedAt: string | null) => ({
  formatVersion: 1,
  kind: 'generated-output',
  sourceId: 'legacy-output-1',
  ownerId: 'owner-1',
  objectId: 'storage-object-1',
  path: 'legacy/images/result.png',
  filename: 'result.png',
  contentType: 'image/png',
  sourceState: 'active',
  sourceDomain: 'legacy-images',
  dedupeKey: 'legacy-output-1',
  businessTaskId: randomUUID(),
  outputIndex: 0,
  completedAt,
  displayName: 'result.png',
  mediaType: 'image',
  sourceSnapshot: { prompt: 'sunrise' },
});

it('accepts version 1 and preserves an unknown completion time as null', async () => {
  const loaded = await loadSnapshot(await snapshotFile([output(null)]));
  expect(loaded.records).toHaveLength(1);
  expect(loaded.records[0]).toMatchObject({ kind: 'generated-output', completedAt: null });
  expect(loaded.fingerprint).toMatch(/^[0-9a-f]{64}$/);
});

it('rejects invalid calendar dates instead of normalizing them', async () => {
  await expect(
    loadSnapshot(await snapshotFile([{ ...output('2026-02-30T00:00:00.000Z') }])),
  ).rejects.toThrow(/not a real timestamp/);
  const leap = await loadSnapshot(await snapshotFile([output('2024-02-29T00:00:00.000Z')]));
  expect(leap.records[0]).toMatchObject({ completedAt: '2024-02-29T00:00:00.000Z' });
});

it('rejects unsupported versions, duplicate identities, traversal, and sensitive source fields', async () => {
  await expect(
    loadSnapshot(await snapshotFile([{ ...output(null), formatVersion: 2 }])),
  ).rejects.toBeInstanceOf(SnapshotFormatError);
  await expect(loadSnapshot(await snapshotFile([output(null), output(null)]))).rejects.toThrow(
    /duplicate sourceId/,
  );
  await expect(
    loadSnapshot(await snapshotFile([{ ...output(null), path: '../secret.png' }])),
  ).rejects.toThrow(/normalized relative file path/);
  await expect(
    loadSnapshot(
      await snapshotFile([{ ...output(null), sourceSnapshot: { phone: '+8613800000000' } }]),
    ),
  ).rejects.toThrow(/forbidden/);
});

it('accepts deferred business domains without inventing an asset identity', async () => {
  const loaded = await loadSnapshot(
    await snapshotFile([
      {
        formatVersion: 1,
        kind: 'deferred',
        sourceId: 'drama-1',
        domain: 'drama',
        reason: 'drama target storage is not part of this slice',
      },
    ]),
  );
  expect(loaded.records[0]).toEqual({
    formatVersion: 1,
    kind: 'deferred',
    sourceId: 'drama-1',
    domain: 'drama',
    reason: 'drama target storage is not part of this slice',
  });
});
