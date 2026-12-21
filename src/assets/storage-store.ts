import { imageRecoverableSQL } from '../generations/image/recovery.ts';
import { videoRecoverableSQL } from '../generations/video/recovery.ts';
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
      const {
        rows: [tables],
      } = await client.query<{
        materials: boolean;
        image: boolean;
        video: boolean;
        drama: boolean;
        compute: boolean;
        media: boolean;
        video_jobs: boolean;
      }>(
        `SELECT to_regclass('mio_materials') IS NOT NULL AS materials,
          to_regclass('mio_image_jobs') IS NOT NULL AND to_regclass('mio_image_executions') IS NOT NULL
            AND EXISTS(SELECT 1 FROM mio_asset_holders WHERE owner_id=$1
              AND (holder_type='image_output' OR (holder_type='image_input' AND awaiting_recovery))) AS image,
          to_regclass('mio_video_jobs') IS NOT NULL AS video_jobs,
          to_regclass('mio_video_jobs') IS NOT NULL AND to_regclass('mio_video_executions') IS NOT NULL
            AND to_regclass('mio_video_outputs') IS NOT NULL
            AND EXISTS(SELECT 1 FROM mio_asset_holders WHERE owner_id=$1
              AND (holder_type='video_output' OR (holder_type='video_input' AND awaiting_recovery))) AS video,
          to_regclass('mio_drama_tasks') IS NOT NULL AS drama,
          to_regclass('mio_compute_jobs') IS NOT NULL AND EXISTS(SELECT 1 FROM mio_asset_holders
            WHERE owner_id=$1 AND holder_type='compute:result') AS compute,
          to_regclass('mio_media_jobs') IS NOT NULL AND EXISTS(SELECT 1 FROM mio_asset_holders h
            JOIN mio_assets a ON a.owner_id=h.owner_id AND a.id=h.asset_id
            WHERE h.owner_id=$1 AND h.holder_type='media:result' AND a.storage_class='content') AS media`,
        [owner],
      );
      if (tables?.image) await reconcileGenerationHolders(client, owner, 'image');
      if (tables?.video) await reconcileGenerationHolders(client, owner, 'video', tables.drama);
      if (tables?.compute)
        await client.query(
          `DELETE FROM mio_asset_holders h USING mio_compute_jobs j
           WHERE h.owner_id=$1 AND h.holder_type='compute:result' AND j.owner_id=h.owner_id
             AND j.id::text=h.holder_id AND j.state IN ('succeeded','failed')`,
          [owner],
        );
      if (tables?.media)
        await client.query(
          `DELETE FROM mio_asset_holders h USING mio_media_jobs j,mio_assets a
           WHERE h.owner_id=$1 AND h.holder_type='media:result' AND j.owner_id=h.owner_id
             AND j.id::text=h.holder_id AND j.state IN ('succeeded','failed','cancelled')
             AND a.owner_id=h.owner_id AND a.id=h.asset_id AND a.storage_class='content'
             ${tables.video_jobs ? pendingUpscaleExclusion : ''}`,
          [owner],
        );
      if (tables?.materials) {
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
         WHERE h.owner_id=$1 AND h.holder_type='upload_lease'
           AND a.owner_id=h.owner_id AND a.id=h.asset_id AND a.expires_at<=statement_timestamp()`,
        [owner],
      );
      await recountStorage(client, owner);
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

export async function recountStorage(client: PoolClient, owner: string) {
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

const terminalGeneration =
  "j.state IN ('completed','partial','materialization_failed','unknown','failed','rejected','cancelled')";
const timedRecovery = {
  image: "j.state IN ('failed','unknown') AND j.upstream_task_id IS NOT NULL",
  video: "j.state='unknown' AND j.error_code='VIDEO_SUBMISSION_UNKNOWN'",
};
const videoPublished = "COALESCE((j.command#>>'{history,publish}')::boolean,true)";

const pendingUpscaleExclusion = `AND (COALESCE((j.business_context->>'publish')::boolean,true)
  OR NOT EXISTS(SELECT 1 FROM mio_video_jobs v WHERE v.owner_id=j.owner_id
    AND v.state IN ('accepted','submitted','processing','materializing')
    AND v.command#>>'{upscale,postprocessId}'=j.request_id::text))`;

// The runner can still be waiting for the native receipt, before output.jobId is saved.
const pendingShotEdit = `EXISTS (
  SELECT 1 FROM mio_drama_tasks t
  CROSS JOIN LATERAL jsonb_array_elements(t.input->'targets') WITH ORDINALITY v(target,pos)
  CROSS JOIN LATERAL (SELECT t.output->(pos::integer-1) AS item) r
  WHERE t.owner_id=j.owner_id AND t.action='shot_video'
    AND (v.target#>>'{request,requestId}'=j.request_id::text OR item->>'jobId'=j.id::text)
    AND (t.state IN ('pending','running')
      OR (t.state='unknown' AND (item->>'jobId' IS NULL OR item->>'errorCode'='SHOT_VIDEO_EDIT_MEDIA_UNKNOWN'
        OR j.state NOT IN ('unknown','materialization_failed')))
      OR (t.state IN ('failed','conflicted','unknown') AND item ? 'recovery'))
)`;

// The owner lock is already held. Read job state without locking jobs in reverse order.
// Unmarked legacy inputs stay untouched. Terminal outputs can predate the recovery marker.
async function reconcileGenerationHolders(
  client: PoolClient,
  owner: string,
  kind: 'image' | 'video',
  drama = false,
) {
  const recovery = kind === 'image' ? imageRecoverableSQL : videoRecoverableSQL;
  await client.query(
    `DELETE FROM mio_asset_holders h USING mio_${kind}_jobs j
       JOIN mio_${kind}_executions e ON e.job_id=j.id
     WHERE h.owner_id=$1 AND j.owner_id=h.owner_id AND h.holder_id=j.id::text
       AND e.phase='done' AND ${terminalGeneration} AND NOT (${recovery})
       AND ((h.holder_type='${kind}_input' AND h.awaiting_recovery AND ${timedRecovery[kind]})
         OR (h.holder_type='${kind}_output' ${drama ? `AND (${videoPublished} OR NOT ${pendingShotEdit})` : ''}))`,
    [owner],
  );
}

// Settlement owns the job row. Published outputs follow the same recovery window as inputs.
// A private shot edit keeps its output until the storyboard transaction takes it over.
export async function releaseGenerationInputs(
  client: PoolClient,
  owner: string,
  kind: 'image' | 'video',
  jobId: string,
  ownerLocked = false,
) {
  const recovery = kind === 'image' ? imageRecoverableSQL : videoRecoverableSQL;
  const {
    rows: [job],
  } = await client.query<{ recoverable: boolean; timed: boolean; published: boolean }>(
    `SELECT ${recovery} AS recoverable, (${timedRecovery[kind]}) AS timed,
       ${kind === 'video' ? videoPublished : 'true'} AS published
     FROM mio_${kind}_jobs j JOIN mio_${kind}_executions e ON e.job_id=j.id
     WHERE j.owner_id=$1 AND j.id=$2 AND e.phase='done'
       AND ${terminalGeneration}
       AND EXISTS (SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=j.owner_id
         AND h.holder_type IN ('${kind}_input','${kind}_output') AND h.holder_id=j.id::text)`,
    [owner, jobId],
  );
  if (!job || (job.recoverable && !job.timed)) return;
  const types = [kind + '_input'];
  if (job.published) types.push(kind + '_output');
  if (job.recoverable) {
    if (!ownerLocked) await lockAssetOwner(client, owner);
    await client.query(
      'UPDATE mio_asset_holders SET awaiting_recovery=true WHERE owner_id=$1 AND holder_type=ANY($2::text[]) AND holder_id=$3',
      [owner, types, jobId],
    );
    return;
  }
  await replaceAssetHolders(
    client,
    owner,
    types.map((type) => ({ type, id: jobId, assetIds: [] })),
    undefined,
    { ownerLocked },
  );
}

export const intentJob = `j.owner_id=i.owner_id AND j.request_id=i.request_id AND j.operation='video.derivatives'
  AND j.parameters->>'profile'=i.profile AND j.inputs->0->>'assetId'=i.asset_id::text
  AND jsonb_array_length(j.inputs)=1 AND j.business_context IS NULL`;

/** Match the frozen source and request even if the admission response has not yet been linked. */
export async function finishedDerivativeInputs(
  client: PoolClient,
  owner: string,
  jobIds: readonly string[],
) {
  if (!jobIds.length) return [];
  return (
    await client.query<{ id: string; asset_id: string }>(
      `SELECT j.id,a.id AS asset_id FROM mio_media_jobs j
     JOIN mio_assets a ON a.owner_id=j.owner_id AND a.raw_key=j.inputs->0->>'key'
       AND a.id::text=j.inputs->0->>'assetId' AND a.state='ready'
     WHERE j.owner_id=$1 AND j.id=ANY($2::uuid[]) AND j.state IN ('succeeded','failed','cancelled')
       AND j.operation='video.derivatives' AND jsonb_array_length(j.inputs)=1 AND j.business_context IS NULL
       AND (j.automatic_derivative OR (j.automatic_derivative IS NULL AND EXISTS(
         SELECT 1 FROM mio_asset_derivative_intents i WHERE i.asset_id=a.id
         AND ${intentJob} AND (i.job_id IS NULL OR i.job_id=j.id) AND i.error_code IS NULL)))`,
      [owner, jobIds],
    )
  ).rows;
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
