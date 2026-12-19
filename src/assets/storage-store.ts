import { isDeepStrictEqual } from 'node:util';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { transaction } from '../generations/transaction.ts';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { createLogger } from '@mio/foundation/logging';
import type { StorageHolderSnapshot } from './storage.ts';
import { checkStorageSchema } from './storage-schema.ts';
import { storageReminderVersion, storageStatus, StorageError } from './storage.ts';
import type { StorageHolder, StoragePolicy, StorageUsage } from './storage.ts';
import {
  addAssetHolders,
  addAvailableConversationAssetHolds,
  handoffAssetBootstrap,
  lockAssetOwner,
  replaceAssetHolders,
} from '../asset-library/references.ts';

const log = createLogger('app', 'storage-accounting');
// The worker consumes this store, so keep its read port local to the transaction.
interface StorageHolderSource {
  type: string;
  read: (owner: string, purpose?: 'gc') => Promise<readonly StorageHolderSnapshot[]>;
}
interface UsageRow {
  used_bytes: string;
  object_count: string;
  waterline_epoch: string;
  acknowledged_version: string | null;
  calculated_at: Date;
}
/** One indexed GET. All writes are mutations, explicit migration, acknowledgment or background work. */
export class StorageAccounting {
  private readonly pool: Pool;
  private readonly policy: () => Readonly<StoragePolicy>;
  constructor(pool: Pool, policy: () => Readonly<StoragePolicy>) {
    this.pool = pool;
    this.policy = policy;
  }

  async usage(owner: string): Promise<StorageUsage> {
    const policy = this.policy();
    const { rows } = await this.pool.query<UsageRow>(
      `SELECT COALESCE(u.used_bytes,0)::text AS used_bytes,COALESCE(u.object_count,0)::text AS object_count,
        COALESCE(u.waterline_epoch,0)::text AS waterline_epoch,u.acknowledged_version,
        COALESCE(u.calculated_at,statement_timestamp()) AS calculated_at
       FROM (VALUES($1::text)) AS actor(owner_id) LEFT JOIN mio_storage_usage u USING(owner_id)
       JOIN mio_storage_policy p ON p.singleton AND p.revision=$2
         AND p.quota_bytes=$3 AND p.warning_available_bytes=$4`,
      [owner, policy.revision, policy.quotaBytes, policy.warningAvailableBytes],
    );
    const row = rows[0];
    if (!row) throw new StorageError(503, 'STORAGE_UNAVAILABLE');
    const usedBytes = Number(row.used_bytes),
      objectCount = Number(row.object_count);
    if (!Number.isSafeInteger(usedBytes) || !Number.isSafeInteger(objectCount))
      throw new StorageError(503, 'STORAGE_UNAVAILABLE');
    const status = storageStatus(usedBytes, policy);
    const reminderVersion = storageReminderVersion(status, policy.revision, row.waterline_epoch);
    return {
      quotaBytes: policy.quotaBytes,
      warningAvailableBytes: policy.warningAvailableBytes,
      usedBytes,
      availableBytes: Math.max(0, policy.quotaBytes - usedBytes),
      usageRatio: usedBytes / policy.quotaBytes,
      objectCount,
      status,
      reminderVersion,
      thresholdReminderPending: status !== 'safe' && row.acknowledged_version !== reminderVersion,
      calculatedAt: row.calculated_at.toISOString(),
    };
  }

  async acknowledge(owner: string, version: string): Promise<void> {
    const policy = this.policy();
    // The policy join rejects delayed snapshots; the row predicate also survives a row-lock wait
    // whose statement snapshot still sees an old policy after a newer receipt has committed.
    await this.pool.query(
      `UPDATE mio_storage_usage u SET acknowledged_version=$2 FROM mio_storage_policy p
       WHERE u.owner_id=$1 AND p.singleton AND p.revision=$5
        AND p.quota_bytes=$3 AND p.warning_available_bytes=$4
        AND u.used_bytes>$3::bigint-$4::bigint
        AND $2='storage:v1:'||CASE WHEN u.used_bytes>=$3 THEN 'full' ELSE 'warning' END||':'||$5::text||':'||u.waterline_epoch
        AND (u.acknowledged_version IS NULL OR split_part(u.acknowledged_version,':',4)::bigint<=$5::bigint)
        AND u.acknowledged_version IS DISTINCT FROM $2`,
      [owner, version, policy.quotaBytes, policy.warningAvailableBytes, policy.revision],
    );
  }

  async updatePolicy(): Promise<void> {
    const policy = this.policy();
    await this.pool.query(
      `UPDATE mio_storage_policy SET revision=$1,quota_bytes=$2,warning_available_bytes=$3
       WHERE singleton AND revision<=$1 AND (revision,quota_bytes,warning_available_bytes)
         IS DISTINCT FROM ($1::bigint,$2::bigint,$3::bigint)`,
      [policy.revision, policy.quotaBytes, policy.warningAvailableBytes],
    );
  }

  private async transaction<T>(owner: string, work: (client: PoolClient) => Promise<T>) {
    const client = await this.pool.connect();
    client.on('error', disconnected);
    function disconnected() {
      /* Rollback and release discard a disconnected transaction. */
    }
    try {
      await client.query('BEGIN');
      await lockAssetOwner(client, owner);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.removeListener('error', disconnected);
      client.release();
    }
  }

  /** Trusted consumer bridge. No caller-supplied owner or holder IDs reach an HTTP route. */
  async replaceHolder(
    owner: string,
    holder: StorageHolder | (() => Promise<StorageHolder>),
  ): Promise<void> {
    await this.updatePolicy();
    await this.transaction(owner, async (client) => {
      const confirmed = typeof holder === 'function' ? await holder() : holder;
      await replaceAssetHolders(client, owner, [confirmed]);
      if (confirmed.type === 'avatar' || confirmed.type === 'conversation')
        await handoffAssetBootstrap(client, owner, confirmed.assetIds);
    });
  }

  /** A prepared cross-database write must protect its IDs before committing its source record. */
  protectHolder(
    owner: string,
    holder: StorageHolder & { type: 'avatar' | 'conversation' },
  ): Promise<void> {
    return this.transaction(owner, (client) => addAssetHolders(client, owner, [holder]));
  }

  protectAvailableConversationAssets(owner: string, id: string, assetIds: readonly string[]) {
    return this.transaction(owner, (client) =>
      addAvailableConversationAssetHolds(client, owner, id, assetIds),
    );
  }

  /** A source failure leaves its previous durable holds untouched. Reads happen inside the owner queue. */
  async reconcileOwner(owner: string, sources: readonly StorageHolderSource[] = []): Promise<void> {
    await this.updatePolicy();
    await this.transaction(owner, async (client) => {
      for (const source of sources) {
        const holders = await source.read(owner);
        for (const holder of holders) {
          if (holder.type !== source.type) throw new Error('STORAGE_HOLDER_SOURCE_INVALID');
        }
        // Null snapshots keep a known, not-yet-materialized position without blocking its siblings.
        const confirmed = holders.filter(
          (holder): holder is StorageHolder => holder.assetIds !== null,
        );
        await replaceAssetHolders(client, owner, confirmed);
        if (source.type === 'avatar' || source.type === 'conversation')
          await handoffAssetBootstrap(
            client,
            owner,
            confirmed.flatMap(({ assetIds }) => assetIds),
          );
        await client.query(
          `DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2 AND NOT(holder_id=ANY($3::text[]))`,
          [owner, source.type, holders.map((holder) => holder.id)],
        );
      }
      const materials = await client.query<{ present: boolean }>(
        "SELECT to_regclass('mio_materials') IS NOT NULL AS present",
      );
      if (materials.rows[0]?.present) {
        await client.query(
          `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
          SELECT m.owner_id,a.id,'material',m.id::text FROM mio_materials m JOIN mio_assets a ON a.id=m.source_asset_id AND a.owner_id=m.owner_id
          WHERE m.owner_id=$1 AND m.state<>'deleted' ON CONFLICT DO NOTHING`,
          [owner],
        );
        await client.query(
          `DELETE FROM mio_asset_holders h WHERE h.owner_id=$1 AND h.holder_type='material'
          AND NOT EXISTS(SELECT 1 FROM mio_materials m WHERE m.id::text=h.holder_id AND m.owner_id=h.owner_id
            AND m.source_asset_id=h.asset_id AND m.state<>'deleted')`,
          [owner],
        );
      }
      await client.query(
        `DELETE FROM mio_asset_holders h USING mio_assets a
         WHERE h.owner_id=$1 AND h.holder_type='canvas_upload'
           AND a.owner_id=h.owner_id AND a.id=h.asset_id AND a.expires_at<=statement_timestamp()`,
        [owner],
      );
      await recountStorage(client, owner);
    });
  }

  /** Explicit one-account review only. Neither GET nor the periodic reconciler calls this. */
  previewStorageRepair(owner: string) {
    return transaction(this.pool, async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      return storageRepairPlan(client, owner);
    });
  }

  async applyStorageRepair(
    reviewed: Awaited<ReturnType<typeof storageRepairPlan>>,
    sources: readonly StorageHolderSource[],
  ) {
    const { owner } = reviewed;
    return this.transaction(owner, async (client) => {
      const before = await storageRepairPlan(client, owner);
      if (!isDeepStrictEqual(before, reviewed))
        throw new StorageError(409, 'STORAGE_REVIEW_CHANGED');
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

  async owners(after: string, limit = 10): Promise<string[]> {
    const { rows } = await this.pool.query<{ owner_id: string }>(
      `SELECT owner_id FROM mio_storage_usage WHERE owner_id>$1 ORDER BY owner_id LIMIT $2`,
      [after, limit],
    );
    return rows.map((row) => row.owner_id);
  }
}

async function recountStorage(client: PoolClient, owner: string) {
  // One set-based owner scan repairs missing objects and totals, even after legacy writers drifted.
  await client.query(
    `WITH desired AS MATERIALIZED (
           SELECT a.raw_key AS object_key,max(a.size_bytes) AS size_bytes FROM mio_assets a
           WHERE a.owner_id=$1 AND a.state='ready' AND a.storage_class='content'
             AND a.raw_key ~ '^mio/(raw|derived|media)/'
             AND EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id)
           GROUP BY a.raw_key
         ), updated AS (
           INSERT INTO mio_storage_objects(owner_id,object_key,size_bytes)
             SELECT $1,object_key,size_bytes FROM desired
           ON CONFLICT(owner_id,object_key) DO UPDATE SET size_bytes=EXCLUDED.size_bytes
             WHERE mio_storage_objects.size_bytes<>EXCLUDED.size_bytes
         ), removed AS (
           DELETE FROM mio_storage_objects o WHERE o.owner_id=$1
             AND NOT EXISTS(SELECT 1 FROM desired d WHERE d.object_key=o.object_key)
         )
         SELECT mio_storage_adjust($1,COALESCE(sum(d.size_bytes),0)::bigint-u.used_bytes,
           count(d.object_key)-u.object_count)
         FROM mio_storage_usage u LEFT JOIN desired d ON true
         WHERE u.owner_id=$1 GROUP BY u.used_bytes,u.object_count`,
    [owner],
  );
}

export const intentJob = `j.owner_id=i.owner_id AND j.request_id=i.request_id AND j.operation='video.derivatives'
  AND j.parameters->>'profile'=i.profile AND j.inputs->0->>'assetId'=i.asset_id::text
  AND jsonb_array_length(j.inputs)=1 AND j.business_context IS NULL`;

export async function canvasIntentsInstalled(client: PoolClient) {
  return (
    await client.query<{ present: boolean }>(
      "SELECT to_regclass('mio_canvas_derivatives') IS NOT NULL AS present",
    )
  ).rows[0]!.present;
}

/** Match the frozen source and request even if the admission response has not yet been linked. */
export async function finishedDerivativeInputs(
  client: PoolClient,
  owner: string,
  jobIds: readonly string[],
) {
  if (!jobIds.length) return [];
  const canvas = (await canvasIntentsInstalled(client))
    ? `OR (j.id=j.request_id AND j.parameters->>'profile'='canvas'
    AND EXISTS(SELECT 1 FROM mio_canvas_derivatives d WHERE d.owner_id=j.owner_id AND d.asset_id=a.id
      AND d.request_id=j.request_id AND (d.job_id IS NULL OR d.job_id=j.id) AND d.error_code IS NULL))`
    : '';
  return (
    await client.query<{ id: string; asset_id: string }>(
      `SELECT j.id,a.id AS asset_id FROM mio_media_jobs j
     JOIN mio_assets a ON a.owner_id=j.owner_id AND a.raw_key=j.inputs->0->>'key'
       AND a.id::text=j.inputs->0->>'assetId' AND a.state='ready'
     WHERE j.owner_id=$1 AND j.id=ANY($2::uuid[]) AND j.state IN ('succeeded','failed','cancelled')
       AND j.operation='video.derivatives' AND jsonb_array_length(j.inputs)=1 AND j.business_context IS NULL
       AND (EXISTS(SELECT 1 FROM mio_asset_derivative_intents i WHERE i.asset_id=a.id
         AND ${intentJob} AND (i.job_id IS NULL OR i.job_id=j.id) AND i.error_code IS NULL) ${canvas})`,
      [owner, jobIds],
    )
  ).rows;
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

async function purgedWorks(client: PoolClient, owner: string, canvas: boolean, drama: boolean) {
  const evidence = new Map<string, string>();
  if (canvas) {
    // A missing row alone says nothing about purge. A project receipt also needs a durable
    // settled operation or creation receipt connecting this exact child to the deleted project.
    const result = await client.query<{ id: string; scope: string }>(
      `WITH purges AS (
        SELECT scope,response->>'id' AS target FROM mio_canvas_requests
        WHERE owner_id=$1 AND response->'purged'='true'::jsonb AND fingerprint=''
          AND scope IN ('POST canvasPurge:'||(response->>'id'),'POST projectPurge:'||(response->>'id'))
      ), children AS (
        SELECT response->>'projectId' AS project_id,
          CASE WHEN scope='POST projects' THEN response->>'firstCanvasId' ELSE response->>'canvasId' END AS id
        FROM mio_canvas_requests WHERE owner_id=$1 AND scope IN ('POST projects','POST canvases','POST project-imports')
        UNION ALL
        SELECT result->>'projectId',result->>'canvasId' FROM mio_canvas_operations
        WHERE owner_id=$1 AND status='succeeded'
      ), removed AS (
        SELECT target AS id,scope FROM purges WHERE scope='POST canvasPurge:'||target
        UNION ALL
        SELECT c.id,p.scope FROM children c JOIN purges p ON p.scope='POST projectPurge:'||c.project_id
        WHERE NOT EXISTS(SELECT 1 FROM mio_canvas_projects WHERE owner_id=$1 AND id::text=p.target)
      ) SELECT id,scope FROM removed r WHERE NOT EXISTS(
        SELECT 1 FROM mio_canvases WHERE owner_id=$1 AND id::text=r.id) ORDER BY id,scope`,
      [owner],
    );
    for (const row of result.rows)
      if (isUuidV4(row.id)) evidence.set('canvas:' + row.id, row.scope);
  }
  if (drama) {
    const result = await client.query<{ id: string; scope: string }>(
      `SELECT response->>'id' AS id,scope FROM mio_drama_requests r
       WHERE owner_id=$1 AND scope='project-purge:'||(response->>'id') AND response->'purged'='true'::jsonb
       AND NOT EXISTS(SELECT 1 FROM mio_drama_projects WHERE owner_id=$1 AND id::text=r.response->>'id')`,
      [owner],
    );
    for (const row of result.rows)
      if (isUuidV4(row.id)) evidence.set('drama_project:' + row.id, row.scope);
  }
  return evidence;
}

function savedPosition({ type, id }: StoredPosition) {
  if (type.startsWith('canvas:'))
    return /^input:[0-9a-f]{64}$/.test(id) || (id.startsWith('result:') && isUuidV4(id.slice(7)));
  if (!type.startsWith('drama_project:')) return false;
  if (id === 'cover') return true;
  const parts = id.split('/');
  if (parts[0] === 'episode' && parts[1] && isUuidV4(parts[1])) parts.splice(0, 2);
  return (
    parts.length === 2 &&
    isUuidV4(parts[1]!) &&
    [
      'source',
      'subject',
      'shot-candidate',
      'shot-audio',
      'creation-form',
      'composition',
      'render',
      'export',
    ].includes(parts[0]!)
  );
}

async function storageRepairPlan(client: PoolClient, owner: string) {
  const {
    rows: [tables],
  } = await client.query<{ media: boolean; canvas: boolean; drama: boolean; materials: boolean }>(
    `SELECT to_regclass('mio_media_jobs') IS NOT NULL AS media,
       to_regclass('mio_canvas_requests') IS NOT NULL AS canvas,
       to_regclass('mio_drama_requests') IS NOT NULL AS drama,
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
  const purged = await purgedWorks(client, owner, tables!.canvas, tables!.drama);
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
    const receipt = purged.get(row.type);
    const derivative = row.type === 'media:input' && automatic.get(row.id) === row.assetId;
    const proof = protectedPositions.has(positionKey(row))
      ? null
      : derivative
        ? 'automatic-derivative'
        : receipt && savedPosition(row)
          ? receipt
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
              : 'no-purge-proof';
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

export async function createStorageAccounting(
  databaseURL: string,
  policy: () => Readonly<StoragePolicy>,
) {
  const pool = new Pool({
    connectionString: databaseURL,
    max: 3,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 5000,
  });
  pool.on('error', () => log.error('STORAGE_DATABASE_CONNECTION_ERROR'));
  try {
    await checkStorageSchema(pool);
    return { store: new StorageAccounting(pool, policy), close: () => pool.end() };
  } catch (error) {
    await pool.end();
    throw error;
  }
}
