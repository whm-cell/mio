import { isDeepStrictEqual } from 'node:util';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { Pool, type PoolClient } from 'pg';
import { lockAssetOwner, replaceAssetHolders } from '../../src/asset-library/references.ts';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import { StorageError, type StorageHolder } from '../../src/assets/storage.ts';
import { recountStorage, finishedDerivativeInputs } from '../../src/assets/storage-store.ts';
import type { StorageHolderSource } from '../../src/assets/storage-worker.ts';
import { transaction } from '../../src/generations/transaction.ts';

export function previewStorageRepair(pool: Pool, owner: string) {
  return transaction(pool, async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return storageRepairPlan(client, owner);
  });
}

export async function applyStorageRepair(
  pool: Pool,
  reviewed: Awaited<ReturnType<typeof storageRepairPlan>>,
  sources: readonly StorageHolderSource[],
) {
  const { owner } = reviewed;
  return transaction(pool, async (client) => {
    await lockAssetOwner(client, owner);
    const before = await storageRepairPlan(client, owner);
    if (!isDeepStrictEqual(before, reviewed)) throw new StorageError(409, 'STORAGE_REVIEW_CHANGED');
    if (before.missingMaterials.length) throw new StorageError(409, 'STORAGE_SOURCE_CHANGED');
    const held = new Set(
      before.positions.map((row) => JSON.stringify([row.type, row.id, row.assetId])),
    );
    // External sources can veto a release. Their own positions are never rewritten here.
    for (const source of sources) {
      for (const holder of await source.read(owner, 'gc')) {
        if (holder.assetIds === null) throw new StorageError(503, 'STORAGE_SOURCE_UNAVAILABLE');
        if (
          holder.type !== source.type ||
          holder.assetIds.some((id) => !held.has(JSON.stringify([holder.type, holder.id, id])))
        )
          throw new StorageError(409, 'STORAGE_SOURCE_CHANGED');
      }
    }
    const removals = new Map<string, StorageHolder>();
    for (const { type, id, release } of before.positions) {
      if (release) removals.set(JSON.stringify([type, id]), { type, id, assetIds: [] });
    }
    // Repair a low historical total first: holder triggers subtract from it and cannot go negative.
    if (before.needsRecount) await recountStorage(client, owner);
    if (removals.size) {
      await replaceAssetHolders(client, owner, [...removals.values()], undefined, {
        ownerLocked: true,
      });
    }
    const after = await storageRepairPlan(client, owner);
    if (
      after.needsRecount ||
      after.usedBytes !== before.expectedUsedBytes ||
      after.objectCount !== before.expectedObjectCount
    )
      throw new StorageError(409, 'STORAGE_REPAIR_MISMATCH');
    return { before, after };
  });
}

interface StoredPosition {
  assetId: string;
  objectKey: string | null;
  counted: boolean;
  sizeBytes: number;
  contentType: string;
  type: string;
  id: string;
}

async function storageRepairPlan(client: PoolClient, owner: string) {
  const {
    rows: [tables],
  } = await client.query<{ media: boolean; materials: boolean }>(
    `SELECT to_regclass('mio_media_jobs') IS NOT NULL AS media,
       to_regclass('mio_materials') IS NOT NULL AS materials`,
  );
  const {
    rows: [summary],
  } = await client.query<{ usedBytes: number; objectCount: number }>(
    'SELECT used_bytes::float8 AS "usedBytes",object_count::float8 AS "objectCount" FROM mio_storage_usage WHERE owner_id=$1',
    [owner],
  );
  const recorded = await client.query<{ key: string; size: number }>(
    'SELECT object_key AS key,size_bytes::float8 AS size FROM mio_storage_objects WHERE owner_id=$1 ORDER BY object_key',
    [owner],
  );
  const { rows } = await client.query<StoredPosition>(
    `SELECT h.asset_id AS "assetId",a.raw_key AS "objectKey",a.size_bytes::float8 AS "sizeBytes",a.content_type AS "contentType",
      h.holder_type AS type,h.holder_id AS id,
      COALESCE(a.state='ready' AND a.storage_class='content' AND a.raw_key ~ '^mio/(raw|derived|media)/',false) AS counted
     FROM mio_asset_holders h JOIN mio_assets a ON a.owner_id=h.owner_id AND a.id=h.asset_id
     WHERE h.owner_id=$1
     ORDER BY h.holder_type,h.holder_id,h.asset_id`,
    [owner],
  );
  // A live material omitted from the old index would be added back by the next reconciliation.
  const missingMaterials = tables!.materials
    ? (
        await client.query<{ id: string; assetId: string }>(
          `SELECT m.id, a.id AS "assetId" FROM mio_materials m JOIN mio_assets a ON a.id=m.source_asset_id AND a.owner_id=m.owner_id
     WHERE m.owner_id=$1 AND m.state<>'deleted' AND NOT EXISTS(
       SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=$1 AND h.holder_type='material'
       AND h.holder_id=m.id::text AND h.asset_id=a.id) ORDER BY m.id`,
          [owner],
        )
      ).rows
    : [];
  const materialAssets = new Set(missingMaterials.map((m) => m.assetId));
  const jobs = rows
    .filter((row) => row.type === 'media:input' && isUuidV4(row.id))
    .map((row) => row.id);
  const automatic = new Map(
    (tables!.media ? await finishedDerivativeInputs(client, owner, jobs) : []).map((job) => [
      job.id,
      job.asset_id,
    ]),
  );
  const objects = new Map<
    string,
    { key: string; recordedBytes: number; sizeBytes: number; retainedBytes: number }
  >();
  for (const { key, size } of recorded.rows)
    objects.set(key, { key, recordedBytes: size, sizeBytes: 0, retainedBytes: 0 });
  const protectedPositions = new Set<string>();
  const positionKey = (row: StoredPosition) => JSON.stringify([row.type, row.id]);
  for (const row of rows) {
    if (
      !row.counted ||
      materialAssets.has(row.assetId) ||
      row.contentType.toLowerCase() === 'image/gif' ||
      (row.type === 'media:input' && automatic.get(row.id) !== row.assetId)
    )
      protectedPositions.add(positionKey(row));
  }
  const positions = rows.map((row) => {
    if (!row.counted || !row.objectKey) return { ...row, release: false, evidence: 'not-metered' };
    const key = row.objectKey;
    const object = objects.get(key) ?? { key, recordedBytes: 0, sizeBytes: 0, retainedBytes: 0 };
    object.sizeBytes = Math.max(object.sizeBytes, row.sizeBytes);
    objects.set(key, object);
    // A purge receipt is not proof that any remaining business position can be dropped.
    const proof =
      !protectedPositions.has(positionKey(row)) &&
      row.type === 'media:input' &&
      automatic.get(row.id) === row.assetId
        ? 'automatic-derivative'
        : null;
    if (!proof) object.retainedBytes = Math.max(object.retainedBytes, row.sizeBytes);
    const keep = materialAssets.has(row.assetId)
      ? 'missing-material-hold'
      : row.contentType.toLowerCase() === 'image/gif'
        ? 'legacy-gif'
        : row.type.startsWith('canvas-shared:')
          ? 'shared-grant'
          : row.type === 'asset'
            ? 'independent-or-unknown'
            : row.type === 'media:input'
              ? 'unconfirmed-or-recoverable'
              : 'retained-position';
    return { ...row, release: proof !== null, evidence: proof ?? keep };
  });
  const totals = summary ?? { usedBytes: 0, objectCount: 0 };
  let expectedUsedBytes = 0,
    expectedObjectCount = 0,
    exclusiveBytes = 0,
    heldBytes = 0,
    heldCount = 0,
    drift = false;
  for (const item of objects.values()) {
    heldBytes += item.sizeBytes;
    if (item.sizeBytes) heldCount++;
    expectedUsedBytes += item.retainedBytes;
    if (item.retainedBytes) expectedObjectCount++;
    else exclusiveBytes += item.sizeBytes;
    if (item.recordedBytes !== item.sizeBytes) drift = true;
  }
  return {
    owner,
    ...totals,
    objects: [...objects.values()],
    missingMaterials,
    positions,
    exclusiveBytes,
    expectedUsedBytes,
    expectedObjectCount,
    needsRecount: drift || heldBytes !== totals.usedBytes || heldCount !== totals.objectCount,
  };
}

// The CLI exports a read-only snapshot. Apply from an operator session with the
// reviewed snapshot and that deployment's actual cross-database holder readers.
if (import.meta.main) {
  const [owner, ...extra] = process.argv.slice(2);
  if (!owner?.trim() || extra.length)
    throw new Error('Usage: node scripts/service/storage-repair.ts OWNER');
  const connectionString = readAssetDatabaseURL();
  if (!connectionString) throw new Error('ASSET_CONFIG: database URL required');
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  try {
    console.log(JSON.stringify(await previewStorageRepair(pool, owner), null, 2));
  } finally {
    await pool.end();
  }
}
