import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { authDatabase } from '../support/auth-database.ts';
import {
  applyAssetMigration,
  inventorySnapshot,
  loadSnapshot,
  MigrationConflictError,
  reportFromPlan,
} from '../../scripts/migrations/asset-migration/index.ts';
import type { MigrationObjectTransport } from '../../scripts/migrations/asset-migration/index.ts';

class MemoryTransport implements MigrationObjectTransport {
  readonly objects = new Map<
    string,
    { bytes: Buffer; contentType: string; etag: string; sha256: string }
  >();
  uploads = 0;

  async head(key: string) {
    const object = this.objects.get(key);
    if (!object) throw Object.assign(new Error('not found'), { statusCode: 404 });
    return { size: object.bytes.length, etag: object.etag, sha256: object.sha256 };
  }

  async upload(
    key: string,
    _uploadsDirectory: string,
    path: string,
    sizeBytes: number,
    contentType: string,
    sha256: string,
  ) {
    const bytes = await readFile(path);
    if (bytes.length !== sizeBytes || createHash('sha256').update(bytes).digest('hex') !== sha256)
      throw new Error('source changed');
    const etag = `"${sha256}"`;
    this.objects.set(key, { bytes: Buffer.from(bytes), contentType, etag, sha256 });
    this.uploads++;
    return { etag, sha256 };
  }
}

it('replays without duplicate writes, preserves null completion, honors tombstones, and rejects changed input', async () => {
  const database = await authDatabase();
  const directory = await mkdtemp(join(tmpdir(), 'mio-migration-'));
  const uploads = join(directory, 'uploads');
  const snapshotPath = join(directory, 'snapshot.jsonl');
  const pool = new Pool({ connectionString: database.url });
  const taskId = randomUUID();
  const prefix = randomUUID().replaceAll('-', '').slice(0, 12);
  const scoped = (value: string) => `${prefix}:${value}`;
  const outActive = scoped('out-active');
  const image = Buffer.from('image-bytes');
  const canvas = Buffer.from('canvas-bytes');
  try {
    await mkdir(join(uploads, 'legacy', 'images'), { recursive: true });
    await mkdir(join(uploads, 'canvas'), { recursive: true });
    await writeFile(join(uploads, 'legacy/images/result.png'), image);
    await writeFile(join(uploads, 'canvas/local.bin'), canvas);
    await writeFile(join(uploads, 'old-deleted.bin'), 'old');
    await writeFile(join(uploads, 'deleted-output.png'), 'deleted result');
    await writeFile(join(uploads, 'orphan.txt'), 'orphan');

    const generated = (overrides: Record<string, unknown> = {}) => ({
      formatVersion: 1,
      kind: 'generated-output',
      sourceId: scoped('out-active'),
      ownerId: scoped('owner-1'),
      objectId: scoped('object-image'),
      path: 'legacy/images/result.png',
      filename: 'result.png',
      contentType: 'image/png',
      sourceState: 'active',
      sourceDomain: 'legacy-image',
      dedupeKey: scoped('out-active'),
      businessTaskId: taskId,
      outputIndex: 0,
      completedAt: null,
      displayName: 'result.png',
      mediaType: 'image',
      sourceSnapshot: { prompt: 'sunrise' },
      expectedSha256: createHash('sha256').update(image).digest('hex'),
      ...overrides,
    });
    const media = (overrides: Record<string, unknown> = {}) => ({
      formatVersion: 1,
      kind: 'media-reference',
      sourceId: scoped('ref-canvas-1'),
      ownerId: scoped('owner-1'),
      objectId: scoped('object-canvas'),
      path: 'canvas/local.bin',
      filename: 'local.bin',
      contentType: 'application/octet-stream',
      sourceState: 'active',
      consumerKind: 'canvas',
      resourceId: scoped('canvas-1'),
      positionKey: scoped('node-1'),
      ...overrides,
    });
    const base = [
      generated(),
      media(),
      media({
        sourceId: scoped('ref-canvas-2'),
        resourceId: scoped('canvas-1'),
        positionKey: scoped('node-2'),
      }),
      media({
        sourceId: scoped('ref-missing'),
        objectId: scoped('object-missing'),
        path: 'missing.bin',
        filename: 'missing.bin',
      }),
      media({
        sourceId: scoped('ref-deleted'),
        objectId: scoped('object-deleted'),
        path: 'old-deleted.bin',
        filename: 'old-deleted.bin',
        sourceState: 'soft-deleted',
      }),
      generated({
        sourceId: 'out-revive',
        objectId: scoped('object-revive'),
        path: 'deleted-output.png',
        filename: 'deleted-output.png',
        dedupeKey: scoped('deleted-output-1'),
        businessTaskId: randomUUID(),
      }),
      {
        formatVersion: 1,
        kind: 'generated-tombstone',
        sourceId: scoped('tombstone-1'),
        dedupeKey: scoped('deleted-output-1'),
        ownerId: scoped('owner-1'),
        deletedAt: '2026-11-01T00:00:00.000Z',
      },
      {
        formatVersion: 1,
        kind: 'deferred',
        sourceId: scoped('drama-project-1'),
        domain: 'legacy-generated-assets',
        reason: 'drama target storage is outside this slice',
      },
    ];

    const writeSnapshot = async (records: unknown[]) =>
      writeFile(snapshotPath, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
    await writeSnapshot(base);
    const firstPlan = await inventorySnapshot(await loadSnapshot(snapshotPath), uploads);
    expect(firstPlan.counts).toMatchObject({
      records: { total: 8, mediaReferences: 4, generatedOutputs: 2, tombstones: 1, deferred: 1 },
      references: { total: 6, activeExisting: 3, activeMissing: 1, suppressed: 2 },
      objects: {
        total: 5,
        referencedExisting: 2,
        suppressedExisting: 2,
        unreferenced: 1,
        referencedMissing: 1,
      },
      immediateUploads: 2,
    });
    expect(reportFromPlan(firstPlan, 'dry-run', null).unreferenced).toEqual([
      { path: 'orphan.txt', sizeBytes: 6 },
    ]);

    const transport = new MemoryTransport();
    const first = await applyAssetMigration(pool, transport, firstPlan, uploads);
    expect(first.writes).toMatchObject({
      uploadedObjects: 2,
      registeredObjects: 2,
      references: 2,
      generatedOutputs: 1,
      tombstones: 1,
      missing: 1,
    });
    expect(first.report.target).toEqual({
      registeredObjects: 2,
      loadedRecords: 4,
      tombstoneRows: 1,
      missingReferenceRows: 1,
      deferredRows: 1,
      generatedHistories: 1,
    });
    expect((await pool.query('SELECT count(*)::int AS count FROM mio_assets')).rows[0].count).toBe(
      2,
    );
    expect(
      (
        await pool.query<{ completed_at: Date | null }>(
          'SELECT completed_at FROM mio_library_history',
        )
      ).rows,
    ).toEqual([{ completed_at: null }]);
    expect(
      (await pool.query('SELECT count(*)::int AS count FROM mio_library_references')).rows[0].count,
    ).toBe(2);
    expect(
      (await pool.query("SELECT to_regclass('mio_personal_items') AS table")).rows[0].table,
    ).toBeNull();

    const secondPlan = await inventorySnapshot(await loadSnapshot(snapshotPath), uploads);
    const second = await applyAssetMigration(pool, transport, secondPlan, uploads);
    expect(second.writes).toMatchObject({
      uploadedObjects: 0,
      registeredObjects: 0,
      references: 0,
      generatedOutputs: 0,
      tombstones: 0,
    });
    expect(second.report).toEqual(first.report);
    expect(transport.uploads).toBe(2);

    const conflictRecords = base.map((record) =>
      record.sourceId === outActive
        ? { ...record, completedAt: '2026-11-30T10:00:00.000Z' }
        : record,
    );
    await writeFile(join(uploads, 'extra.png'), 'extra');
    await writeSnapshot([
      ...conflictRecords,
      media({
        sourceId: scoped('ref-extra'),
        objectId: scoped('object-extra'),
        path: 'extra.png',
        filename: 'extra.png',
        contentType: 'image/png',
        resourceId: scoped('canvas-2'),
      }),
    ]);
    const conflictPlan = await inventorySnapshot(await loadSnapshot(snapshotPath), uploads);
    await expect(
      applyAssetMigration(pool, transport, conflictPlan, uploads),
    ).rejects.toBeInstanceOf(MigrationConflictError);
    expect(transport.uploads).toBe(2);
    expect((await pool.query('SELECT count(*)::int AS count FROM mio_assets')).rows[0].count).toBe(
      2,
    );
    expect(
      (await pool.query('SELECT completed_at FROM mio_library_history')).rows[0].completed_at,
    ).toBeNull();

    const promotedRecords = base
      .filter((record) => record.kind !== 'deferred')
      .map((record) =>
        record.sourceId === outActive ? { ...record, sourceId: scoped('drama-project-1') } : record,
      );
    await writeSnapshot([
      ...promotedRecords,
      media({
        sourceId: scoped('ref-extra'),
        objectId: scoped('object-extra'),
        path: 'extra.png',
        filename: 'extra.png',
        contentType: 'image/png',
        resourceId: scoped('canvas-2'),
      }),
    ]);
    const promotionPlan = await inventorySnapshot(await loadSnapshot(snapshotPath), uploads);
    await expect(applyAssetMigration(pool, transport, promotionPlan, uploads)).rejects.toThrow(
      /deferred output requires reconciliation/,
    );
    expect(transport.uploads).toBe(2);
    expect(
      (await pool.query('SELECT count(*)::int AS count FROM mio_migration_deferred_records'))
        .rows[0].count,
    ).toBe(1);

    await writeSnapshot([
      ...base,
      media({
        sourceId: scoped('ref-extra'),
        objectId: scoped('object-extra'),
        path: 'extra.png',
        filename: 'extra.png',
        contentType: 'image/png',
        resourceId: scoped('canvas-2'),
      }),
    ]);
    const incrementalPlan = await inventorySnapshot(await loadSnapshot(snapshotPath), uploads);
    const incremental = await applyAssetMigration(pool, transport, incrementalPlan, uploads);
    expect(incremental.writes).toMatchObject({
      uploadedObjects: 1,
      registeredObjects: 1,
      references: 1,
    });
    expect(transport.uploads).toBe(3);
    await writeSnapshot([...base, generated({ sourceId: scoped('duplicate-output-source') })]);
    const duplicatePlan = await inventorySnapshot(await loadSnapshot(snapshotPath), uploads);
    await expect(applyAssetMigration(pool, transport, duplicatePlan, uploads)).rejects.toThrow(
      /output position already claimed/,
    );
    expect(
      (
        await pool.query(
          'SELECT 1 FROM mio_migration_record_mappings WHERE kind=$1 AND source_id=$2',
          ['generated-output', scoped('duplicate-output-source')],
        )
      ).rowCount,
    ).toBe(0);
    const promotable = promotedRecords.map((record) =>
      record.sourceId === scoped('drama-project-1')
        ? { ...record, businessTaskId: randomUUID() }
        : record,
    );
    await writeSnapshot(promotable);
    const promotedPlan = await inventorySnapshot(await loadSnapshot(snapshotPath), uploads);
    await expect(
      applyAssetMigration(pool, transport, promotedPlan, uploads, [
        { ...firstPlan.deferred[0]!, reason: 'tampered' },
      ]),
    ).rejects.toThrow(/deferred output requires reconciliation/);
    await writeSnapshot([
      ...promotable,
      generated({
        sourceId: scoped('z-conflict'),
        objectId: scoped('object-extra'),
        path: 'extra.png',
        filename: 'extra.png',
        expectedSha256: undefined,
      }),
    ]);
    const rollbackPlan = await inventorySnapshot(await loadSnapshot(snapshotPath), uploads);
    await expect(
      applyAssetMigration(pool, transport, rollbackPlan, uploads, firstPlan.deferred),
    ).rejects.toBeInstanceOf(MigrationConflictError);
    expect(
      (
        await pool.query('SELECT 1 FROM mio_migration_deferred_records WHERE source_id=$1', [
          scoped('drama-project-1'),
        ])
      ).rowCount,
    ).toBe(1);
    expect(
      (
        await pool.query('SELECT 1 FROM mio_migration_deferred_resolutions WHERE source_id=$1', [
          scoped('drama-project-1'),
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await pool.query(
          'SELECT 1 FROM mio_migration_record_mappings WHERE kind=$1 AND source_id=$2',
          ['generated-output', scoped('drama-project-1')],
        )
      ).rowCount,
    ).toBe(0);
    const promotion = await applyAssetMigration(
      pool,
      transport,
      promotedPlan,
      uploads,
      firstPlan.deferred,
    );
    expect(promotion.writes.generatedOutputs).toBe(1);
    const audit = await pool.query(
      'SELECT old_input_sha256,new_input_sha256,target_output_id FROM mio_migration_deferred_resolutions WHERE source_id=$1',
      [scoped('drama-project-1')],
    );
    expect(audit.rowCount).toBe(1);
    expect(audit.rows[0].target_output_id).toBeTruthy();
    expect(
      (
        await pool.query('SELECT 1 FROM mio_migration_deferred_records WHERE source_id=$1', [
          scoped('drama-project-1'),
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (await applyAssetMigration(pool, transport, promotedPlan, uploads, firstPlan.deferred)).writes
        .generatedOutputs,
    ).toBe(0);
    await expect(
      applyAssetMigration(pool, transport, promotedPlan, uploads, [
        { ...firstPlan.deferred[0]!, reason: 'tampered' },
      ]),
    ).rejects.toThrow(/deferred resolution changed/);
    await expect(applyAssetMigration(pool, transport, firstPlan, uploads)).rejects.toThrow(
      /deferred already resolved/,
    );
  } finally {
    for (const statement of [
      'DELETE FROM mio_migration_record_mappings WHERE owner_id LIKE $1',
      'DELETE FROM mio_migration_generated_tombstones WHERE owner_id LIKE $1',
      'DELETE FROM mio_migration_missing_references WHERE owner_id LIKE $1',
      'DELETE FROM mio_migration_deferred_records WHERE source_id LIKE $1',
      'DELETE FROM mio_migration_deferred_resolutions WHERE source_id LIKE $1',
      'DELETE FROM mio_migration_object_mappings WHERE owner_id LIKE $1',
    ]) {
      await pool.query(statement, [`${prefix}:%`]).catch(() => {});
    }
    await pool.end();
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps generated tombstones owner-scoped for the same dedupe key', async () => {
  const database = await authDatabase();
  const directory = await mkdtemp(join(tmpdir(), 'mio-migration-owners-'));
  const uploads = join(directory, 'uploads');
  const snapshotPath = join(directory, 'snapshot.jsonl');
  const pool = new Pool({ connectionString: database.url });
  const prefix = randomUUID().replaceAll('-', '').slice(0, 12);
  const dedupeKey = `${prefix}:shared-tombstone`;
  try {
    await mkdir(uploads, { recursive: true });
    await writeFile(
      snapshotPath,
      [
        {
          formatVersion: 1,
          kind: 'generated-tombstone',
          sourceId: `${prefix}:owner-a`,
          dedupeKey,
          ownerId: `${prefix}:owner-a`,
          deletedAt: '2026-11-01T00:00:00.000Z',
        },
        {
          formatVersion: 1,
          kind: 'generated-tombstone',
          sourceId: `${prefix}:owner-b`,
          dedupeKey,
          ownerId: `${prefix}:owner-b`,
          deletedAt: '2026-11-02T00:00:00.000Z',
        },
      ]
        .map((record) => JSON.stringify(record))
        .join('\n') + '\n',
    );
    const plan = await inventorySnapshot(await loadSnapshot(snapshotPath), uploads);
    await applyAssetMigration(pool, new MemoryTransport(), plan, uploads);
    const rows = (
      await pool.query<{ owner_id: string; dedupe_key: string }>(
        'SELECT owner_id,dedupe_key FROM mio_migration_generated_tombstones WHERE dedupe_key=$1 ORDER BY owner_id',
        [dedupeKey],
      )
    ).rows;
    expect(rows).toEqual([
      { owner_id: `${prefix}:owner-a`, dedupe_key: dedupeKey },
      { owner_id: `${prefix}:owner-b`, dedupe_key: dedupeKey },
    ]);
  } finally {
    for (const statement of [
      'DELETE FROM mio_migration_record_mappings WHERE owner_id LIKE $1',
      'DELETE FROM mio_migration_generated_tombstones WHERE owner_id LIKE $1',
    ]) {
      await pool.query(statement, [`${prefix}:%`]).catch(() => {});
    }
    await pool.end();
    await database.close();
    await rm(directory, { recursive: true, force: true });
  }
});
