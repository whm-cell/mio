import { imageRecoverableSQL } from '../generations/image/recovery.ts';
import { videoRecoverableSQL } from '../generations/video/recovery.ts';
import { createId, isUuidV4 } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import { monotonicMs, utcISOString } from '@mio/foundation/time';
import { mediaObjectPrefix } from '@mio/compute-contracts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AssetError, waitForObjectHead } from './contracts.ts';
import type { StorageHolderSource } from './storage-worker.ts';
import type { PoolClient } from 'pg';
import type { AccountDomainStore } from '../account-deletion/domain-store.ts';
import type { AssetObjectStore } from './contracts.ts';

export const canvasGrantRetention = 'independent_canvas_grant';
export const accountWriteWindowMs = 300_000;
const ordinaryGcQueue = `(g.media_asset_id IS NOT NULL OR NOT EXISTS(
  SELECT 1 FROM mio_asset_gc_requests r WHERE r.object_key=g.object_key))`;
const claimableOrdinaryGc = `${ordinaryGcQueue}
  AND (NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=g.owner_id)
    OR EXISTS(SELECT 1 FROM mio_assets a WHERE a.raw_key=g.object_key))`;
const dueGcObject = `g.next_attempt_at<=clock_timestamp()
  AND (g.state='pending' OR (g.state='deleting' AND g.lease_until<=clock_timestamp()))`;
const activeCanvasGrant = `FROM mio_canvas_granted_assets g
  WHERE g.source_owner_id=a.owner_id AND g.asset_id=a.id
    AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=g.owner_id)`;

async function closedCanvasGrantCounts(client: PoolClient, keys: readonly string[]) {
  const installed = (
    await client.query<{ installed: boolean }>(
      "SELECT to_regclass('mio_canvas_granted_assets') IS NOT NULL AS installed",
    )
  ).rows[0]!.installed;
  if (!installed) return [];
  return (
    await client.query<{ key: string; refs: number }>(
      `SELECT a.raw_key AS key, grants.refs FROM mio_assets a
        JOIN mio_closed_accounts c ON c.user_id=a.owner_id
        CROSS JOIN LATERAL (SELECT count(*)::integer AS refs ${activeCanvasGrant}) grants
        WHERE a.raw_key=ANY($1::text[]) AND a.state='ready' AND grants.refs>0`,
      [keys],
    )
  ).rows;
}

/** Retain the exact key across a lost PUT response or producer commit. */
export async function rememberAssetObjects(
  client: PoolClient,
  owner: string,
  keys: readonly string[],
): Promise<void> {
  const unique = [...new Set(keys)].sort();
  if (!unique.length) return;
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('mio:closed-account:'||$1,0))",
    [owner],
  );
  if ((await client.query('SELECT 1 FROM mio_closed_accounts WHERE user_id=$1', [owner])).rowCount)
    throw new Error('ACCOUNT_DELETED');
  await client.query(
    'SELECT id FROM mio_assets WHERE raw_key=ANY($1::text[]) ORDER BY id FOR NO KEY UPDATE',
    [unique],
  );
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('mio:asset-gc:'||key,0)) FROM unnest($1::text[]) key ORDER BY key",
    [unique],
  );
  const existing = await client.query(
    `SELECT 1 FROM mio_asset_gc_objects WHERE object_key=ANY($1::text[]) AND
      (owner_id<>$2 OR state IN ('pending','deleting','deleted')) LIMIT 1`,
    [unique, owner],
  );
  if (existing.rowCount) throw new AssetError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  await client.query(
    `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state)
      SELECT key,$2,'held' FROM unnest($1::text[]) key ON CONFLICT(object_key) DO NOTHING`,
    [unique, owner],
  );
}

export async function enqueueAssetGc(
  client: PoolClient,
  owner: string,
  keys: readonly string[],
  manifest?: { key: string; etag: string; sha256: string },
  closedAttemptReplay = false,
): Promise<void> {
  if (keys.length > 4097 || (manifest && !keys.includes(manifest.key)))
    throw new Error('ASSET_GC_KEY_INVALID');
  const unique = [...new Set(keys)].sort();
  if (!unique.length) return;
  const ownerProof = unique.filter(
    (key) =>
      key.startsWith('mio/thumbnails/') || !/^[A-Za-z0-9/_ .-]+$/.test(key) || key.includes('..'),
  );
  if (
    unique.some(
      (key) =>
        (!/^mio\/(raw|derived|media)\//.test(key) &&
          !isUuidV4(key.match(/^mio\/thumbnails\/(.+)\.webp$/)?.[1] ?? '')) ||
        key.split('/').some((segment) => ['', '.', '..'].includes(segment)),
    ) ||
    (ownerProof.length && (manifest || closedAttemptReplay))
  )
    throw new Error('ASSET_GC_KEY_INVALID');
  // One manifest and all members become eligible atomically.
  // Registered media and ordinary binds take these same rows before any exact-key lease.
  await client.query(
    'SELECT id FROM mio_assets WHERE raw_key=ANY($1::text[]) ORDER BY id FOR NO KEY UPDATE',
    [unique],
  );
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('mio:asset-gc:'||k,0)) FROM unnest($1::text[]) k ORDER BY k",
    [unique],
  );
  if (ownerProof.length) {
    const { rows } = await client.query<RegisteredObject | { id: null }>(
      `SELECT a.id,k AS raw_key,a.asset_kind,a.storage_class,a.filename
       FROM unnest($1::text[]) k
       LEFT JOIN mio_assets a ON a.raw_key=k
       LEFT JOIN mio_asset_gc_objects g ON g.object_key=k
       LEFT JOIN mio_asset_thumbnails t ON t.thumbnail_key=k
       WHERE CASE WHEN k LIKE 'mio/thumbnails/%' THEN
         a.id IS NULL AND EXISTS(SELECT 1 FROM mio_closed_accounts WHERE user_id=$2)
         AND ((t.owner_id=$2 AND k='mio/thumbnails/'||t.asset_id::text||'.webp')
           OR (t.asset_id IS NULL AND g.owner_id=$2 AND g.state='held'))
       ELSE (a.owner_id=$2 AND a.asset_kind='derived' AND a.storage_class='internal'
          AND a.raw_key LIKE 'mio/raw/%')
         OR (a.id IS NULL AND g.owner_id=$2) END`,
      [ownerProof, owner],
    );
    if (
      rows.length !== ownerProof.length ||
      rows.some((row) => row.id !== null && !originalKey(row))
    )
      throw new Error('ASSET_GC_KEY_INVALID');
  }
  if (
    manifest &&
    (
      await client.query(
        'SELECT 1 FROM mio_asset_gc_objects WHERE object_key=$1 AND source_sha256 IS NOT NULL AND (source_sha256<>$2 OR source_etag<>$3)',
        [manifest.key, manifest.sha256, manifest.etag],
      )
    ).rowCount
  )
    throw new Error('ASSET_GC_SOURCE_CONFLICT');
  // A closed source's exact ready object can remain available to its existing recipient.
  const retained = await closedCanvasGrantCounts(client, unique);
  await client.query(
    `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state,retained_reason,retained_refs)
    SELECT k,$2,CASE WHEN r.refs IS NULL THEN 'pending' ELSE 'retained' END,
      CASE WHEN r.refs IS NOT NULL THEN '${canvasGrantRetention}' END,r.refs
    FROM unnest($1::text[]) k
    LEFT JOIN jsonb_to_recordset($3::jsonb) r(key text,refs integer) ON r.key=k
    ON CONFLICT(object_key) DO UPDATE SET state=EXCLUDED.state,lease_id=NULL,lease_until=NULL,
      media_asset_id=NULL,
      next_attempt_at=GREATEST(mio_asset_gc_objects.next_attempt_at, (
        SELECT c.finalized_at+$4::integer*interval '1 millisecond' FROM mio_closed_accounts c
        WHERE c.user_id=mio_asset_gc_objects.owner_id
          AND (mio_asset_gc_objects.state='held' OR NOT EXISTS(
            SELECT 1 FROM mio_asset_gc_requests r WHERE r.object_key=EXCLUDED.object_key))
          AND NOT EXISTS(SELECT 1 FROM mio_assets a WHERE a.raw_key=EXCLUDED.object_key)
      )),
      retained_reason=COALESCE(EXCLUDED.retained_reason,mio_asset_gc_objects.retained_reason),
      retained_refs=COALESCE(EXCLUDED.retained_refs,mio_asset_gc_objects.retained_refs)
    WHERE (mio_asset_gc_objects.media_asset_id IS NULL OR (
        mio_asset_gc_objects.state='deleted' AND mio_asset_gc_objects.retained_reason='${canvasGrantRetention}'
        AND mio_asset_gc_objects.owner_id=$2
        AND EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=$2)
        AND NOT EXISTS(SELECT 1 FROM mio_assets a WHERE a.raw_key=EXCLUDED.object_key)
      )) AND (EXCLUDED.state='pending' OR mio_asset_gc_objects.state NOT IN ('deleting','deleted'))`,
    [unique, owner, JSON.stringify(retained), accountWriteWindowMs],
  );
  await client.query(
    `INSERT INTO mio_asset_gc_requests(owner_id,object_key,settled_at)
    SELECT $2,object_key,CASE WHEN media_asset_id IS NOT NULL AND state='deleted' THEN deleted_at END
    FROM mio_asset_gc_objects WHERE object_key=ANY($1::text[]) ON CONFLICT DO NOTHING`,
    [unique, owner],
  );
  await client.query(
    `UPDATE mio_asset_gc_requests r SET
      settled_at=CASE WHEN g.state='retained' THEN clock_timestamp() END,
      retained_at=CASE WHEN g.state='retained' THEN clock_timestamp() ELSE r.retained_at END,
      retained_refs=CASE WHEN g.state='retained' THEN g.retained_refs ELSE r.retained_refs END
      FROM mio_asset_gc_objects g
      WHERE r.object_key=g.object_key AND r.object_key=ANY($1::text[])
        AND g.state<>'deleted'`,
    [unique],
  );
  if (closedAttemptReplay)
    await client.query(
      `UPDATE mio_asset_gc_requests r SET
        requested_at=GREATEST(clock_timestamp(),r.requested_at+interval '1 microsecond')
      FROM mio_asset_gc_objects g
      WHERE r.object_key=g.object_key AND r.owner_id=$2 AND g.owner_id=$2
        AND g.object_key=ANY($1::text[]) AND g.media_asset_id IS NOT NULL
        AND g.state IN ('pending','deleting') AND g.retained_reason='${canvasGrantRetention}'
        AND EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=$2)`,
      [unique, owner],
    );
  if (manifest)
    await client.query(
      'UPDATE mio_asset_gc_objects SET source_etag=$2,source_sha256=$3 WHERE object_key=$1',
      [manifest.key, manifest.etag, manifest.sha256],
    );
}

/** The sole formal-object deletion pipe. Staging continues through the existing staging cleaner. */
export function createAssetGc(
  store: AccountDomainStore,
  objects: AssetObjectStore,
  deleteEnabled: boolean,
) {
  const enqueue = (
    owner: string,
    keys: readonly string[],
    manifest?: { key: string; etag: string; sha256: string },
    closedAttemptReplay = false,
  ) =>
    store.transaction(owner, (client) =>
      enqueueAssetGc(client, owner, keys, manifest, closedAttemptReplay),
    );
  const knownManifestKeys = async (
    owner: string,
    manifest: { key: string; etag: string; sha256: string },
  ) => {
    const recorded = await store.read(
      `SELECT 1 FROM mio_asset_gc_objects g JOIN mio_asset_gc_requests r USING(object_key)
      WHERE r.owner_id=$1 AND g.object_key=$2 AND g.source_etag=$3 AND g.source_sha256=$4`,
      [owner, manifest.key, manifest.etag, manifest.sha256],
    );
    if (!recorded.length) return;
    const prefix = manifest.key.slice(0, manifest.key.lastIndexOf('/') + 1);
    const keys = await store.read<{ object_key: string }>(
      `SELECT object_key FROM mio_asset_gc_requests
      WHERE owner_id=$1 AND object_key LIKE $2||'%' ORDER BY object_key LIMIT 4098`,
      [owner, prefix],
    );
    if (keys.length > 4097) throw new Error('ASSET_GC_MANIFEST_INVALID');
    return keys.map((row) => row.object_key);
  };
  const collect = async (owner: string, signal: AbortSignal, media = false) => {
    if (!deleteEnabled) throw new Error('ASSET_GC_NOT_READY');
    if (!objects.hasPendingWrites) throw new Error('ASSET_GC_WRITE_TRACKING_REQUIRED');
    if (!media) {
      const [canvas] = await store.read<{ installed: boolean }>(
        "SELECT to_regclass('mio_canvas_granted_assets') IS NOT NULL AS installed",
      );
      if (canvas?.installed) {
        // A grant can disappear between the physical step and the final account scan.
        const orphaned = await store.read<{ raw_key: string }>(
          `SELECT a.raw_key FROM mio_asset_gc_requests r
            JOIN mio_asset_gc_objects j USING(object_key)
            JOIN mio_assets a ON a.owner_id=r.owner_id AND a.raw_key=r.object_key
            WHERE r.owner_id=$1 AND r.retained_at IS NOT NULL AND j.state='retained'
              AND j.retained_reason='${canvasGrantRetention}'
              AND NOT EXISTS(SELECT 1 ${activeCanvasGrant})
            ORDER BY a.raw_key LIMIT 100`,
          [owner],
        );
        if (orphaned.length > 0)
          await enqueue(
            owner,
            orphaned.map((row) => row.raw_key),
          );
      }
    }
    const queue = media
      ? `g.owner_id=$1 AND ${claimableOrdinaryGc}`
      : `g.media_asset_id IS NULL AND EXISTS(SELECT 1 FROM mio_asset_gc_requests r
          WHERE r.object_key=g.object_key AND r.owner_id=$1 AND r.settled_at IS NULL)`;
    const rows = await store.read<{ object_key: string }>(
      `SELECT g.object_key FROM mio_asset_gc_objects g
      WHERE ${queue} AND ${dueGcObject}
      ORDER BY g.next_attempt_at,g.object_key LIMIT 10`,
      [owner],
    );
    for (const row of rows) {
      signal.throwIfAborted();
      if (objects.hasPendingWrites(row.object_key)) {
        await store.transaction(owner, async (client) => {
          await client.query(
            `UPDATE mio_asset_gc_objects g SET next_attempt_at=GREATEST(next_attempt_at,clock_timestamp()+interval '1 minute')
            WHERE object_key=$2 AND state='pending' AND ${queue}`,
            [owner, row.object_key],
          );
        });
        continue;
      }
      const lease = createId();
      const claimed = await store.transaction(owner, async (client) => {
        if (media)
          await client.query(
            "SELECT pg_advisory_xact_lock_shared(hashtextextended('mio:closed-account:'||$1,0))",
            [owner],
          );
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('mio:asset-gc:'||$1,0))",
          [row.object_key],
        );
        const item = (
          await client.query<{
            recovering: boolean;
            retained_reason: string | null;
            requested_at: string | null;
          }>(
            `SELECT g.attempts>0 OR g.state='deleting' AS recovering,g.retained_reason,
              CASE WHEN g.retained_reason='${canvasGrantRetention}' THEN
                (SELECT requested_at::text FROM mio_asset_gc_requests r WHERE r.object_key=g.object_key AND r.owner_id=$1)
              END AS requested_at
              FROM mio_asset_gc_objects g WHERE object_key=$2 AND ${queue} AND ${dueGcObject} FOR UPDATE`,
            [owner, row.object_key],
          )
        ).rows[0];
        if (!item || (!media && !(await canDeleteAccountKey(client, row.object_key)))) return false;
        await client.query(
          `UPDATE mio_asset_gc_objects SET state='deleting',lease_id=$2,
          lease_until=clock_timestamp()+interval '30 seconds' WHERE object_key=$1`,
          [row.object_key, lease],
        );
        return {
          recovering: item.recovering,
          canvasSource: item.retained_reason === canvasGrantRetention,
          requestedAt: item.requested_at,
        };
      });
      if (!claimed) continue;
      // No connection or transaction is retained during potentially slow object I/O.
      try {
        if (!claimed.recovering || !(await objectAbsent(objects, row.object_key, signal))) {
          await objects.delete(row.object_key, signal);
          if (!(await objectAbsent(objects, row.object_key, signal)))
            throw new Error('ASSET_GC_DELETE_UNCONFIRMED');
        }
        await store.transaction(owner, async (client) => {
          if (claimed.canvasSource) {
            await client.query('SELECT id FROM mio_assets WHERE raw_key=$1 FOR NO KEY UPDATE', [
              row.object_key,
            ]);
            await client.query(
              "SELECT pg_advisory_xact_lock(hashtextextended('mio:asset-gc:'||$1,0))",
              [row.object_key],
            );
          }
          await client.query(
            `WITH replayed AS MATERIALIZED (
              SELECT 1 FROM mio_asset_gc_requests
              WHERE owner_id=$3 AND object_key=$1 AND requested_at>$4::timestamptz
            ), committed AS (
              UPDATE mio_asset_gc_objects SET
                state=CASE WHEN EXISTS(SELECT 1 FROM replayed) THEN 'pending' ELSE 'deleted' END,
                media_asset_id=CASE WHEN EXISTS(SELECT 1 FROM replayed) THEN NULL ELSE media_asset_id END,
                next_attempt_at=clock_timestamp(),lease_id=NULL,lease_until=NULL,attempts=0,error_code=NULL,
                deleted_at=CASE WHEN NOT EXISTS(SELECT 1 FROM replayed) THEN clock_timestamp() END
              WHERE object_key=$1 AND lease_id=$2 AND lease_until>clock_timestamp()
              RETURNING object_key,retained_reason,state
            ), released_canvas_source AS (
              DELETE FROM mio_assets a USING committed d WHERE a.owner_id=$3 AND a.raw_key=d.object_key
                AND d.state='deleted' AND d.retained_reason='${canvasGrantRetention}' AND a.staging_key=a.raw_key
                AND EXISTS(SELECT 1 FROM mio_account_cleanup_receipts r WHERE r.user_id=a.owner_id
                  AND r.domain='assets' AND r.completed_at IS NOT NULL)
            )
            UPDATE mio_asset_gc_requests r SET settled_at=CASE WHEN d.state='deleted' THEN clock_timestamp() END
            FROM committed d WHERE r.object_key=d.object_key`,
            [row.object_key, lease, owner, claimed.requestedAt],
          );
        });
      } catch (error) {
        await store.transaction(owner, async (client) => {
          await client.query(
            `UPDATE mio_asset_gc_objects SET state='pending',lease_id=NULL,lease_until=NULL,
            next_attempt_at=clock_timestamp()+CASE WHEN attempts=0 THEN interval '1 minute' WHEN attempts=1 THEN interval '5 minutes' ELSE interval '15 minutes' END,
            attempts=attempts+1,error_code='ASSET_GC_DELETE_FAILED'
            WHERE object_key=$1 AND lease_id=$2 AND lease_until>clock_timestamp()`,
            [row.object_key, lease],
          );
        });
        throw error;
      }
    }
    const remaining = (
      await store.read<{ remaining: number }>(
        `SELECT count(*)::integer AS remaining FROM
      (SELECT 1 FROM ${
        media
          ? `mio_asset_gc_objects g WHERE owner_id=$1 AND ${ordinaryGcQueue}
        AND state IN ('pending','deleting')`
          : 'mio_asset_gc_requests WHERE owner_id=$1 AND settled_at IS NULL'
      }
      LIMIT 101) pending`,
        [owner],
      )
    )[0]!.remaining;
    return { done: remaining === 0, remaining };
  };
  return { enqueue, collect, deleteEnabled, knownManifestKeys };
}
export type AssetGc = ReturnType<typeof createAssetGc>;

async function canDeleteAccountKey(client: PoolClient, key: string): Promise<boolean> {
  const refs = (
    await client.query<{ count: string; legal: string }>(
      `SELECT
      (SELECT count(*) FROM mio_assets a JOIN mio_asset_holders h ON h.asset_id=a.id AND h.owner_id=a.owner_id WHERE a.raw_key=$1) AS count,
      (SELECT count(*) FROM mio_assets a WHERE a.raw_key=$1
       AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=a.owner_id)) AS legal`,
      [key],
    )
  ).rows[0]!;
  const canvasRefs =
    refs.legal === '0' ? (await closedCanvasGrantCounts(client, [key]))[0]?.refs : undefined;
  const legal = canvasRefs ?? Number(refs.legal);
  if (legal > 0) {
    await client.query(
      `UPDATE mio_asset_gc_objects SET state='retained',retained_reason=$3,retained_refs=$2
      WHERE object_key=$1`,
      [key, legal, canvasRefs === undefined ? 'independent_holder' : canvasGrantRetention],
    );
    await client.query(
      `UPDATE mio_asset_gc_requests SET settled_at=clock_timestamp(),retained_at=clock_timestamp(),retained_refs=$2
      WHERE object_key=$1`,
      [key, legal],
    );
    return false;
  }
  if (refs.count === '0') return true;
  await client.query(
    "UPDATE mio_asset_gc_objects SET next_attempt_at=clock_timestamp()+interval '1 minute' WHERE object_key=$1",
    [key],
  );
  return false;
}

async function objectAbsent(
  objects: AssetObjectStore,
  key: string,
  signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted();
  try {
    await waitForObjectHead(() => objects.head(key, signal), signal);
    return false;
  } catch (error) {
    if ((error as { statusCode?: number } | null)?.statusCode === 404) return true;
    throw error;
  }
}

const log = createLogger('app', 'media-gc');
const scanSize = 40;

export interface MediaGcClaim {
  readonly assetId: string;
  readonly ownerId: string;
  readonly exactObjectKeys: readonly string[];
}
type MediaGcInspection =
  | { readonly outcome: 'candidate'; readonly claim: MediaGcClaim }
  | { readonly outcome: 'held' | 'missing' | 'related' | 'journal' | 'unverified' | 'unavailable' };

interface RegisteredObject {
  id: string;
  raw_key: string;
  readonly asset_kind: string;
  readonly storage_class: string;
  readonly filename: string;
}
interface MediaPackFile {
  readonly id: string | null;
  readonly raw_key: string | null;
  readonly ready: boolean;
  readonly job_id: string;
  readonly attempt_id: string;
  readonly source_id: string | null;
  readonly manifest_key: string | null;
  readonly registered: boolean;
  readonly ready_inputs: readonly string[];
}

const liveGeneration = "'accepted','submitted','processing','materializing'";
function liveHolderConditions(tables: ReadonlySet<string>, audioSource: boolean): string {
  const conditions = [
    "h.holder_type IN ('avatar','conversation','provider_voice','audio_record','audio_job','home_example_cover')",
    "h.holder_type='upload_lease' AND a.expires_at>statement_timestamp()",
    `h.holder_type IN ('canvas_video_poster','canvas_video_thumbnail','canvas_video_preview') AND EXISTS(
      SELECT 1 FROM mio_asset_holders v WHERE v.owner_id=h.owner_id AND v.asset_id::text=h.holder_id
        AND (v.holder_type LIKE 'canvas:%' OR v.holder_type LIKE 'canvas-shared:%'))`,
    "h.holder_type LIKE 'canvas:%' OR h.holder_type LIKE 'drama_project:%'",
    `h.holder_type='creation_turn_input' AND EXISTS(
      SELECT 1 FROM mio_creation_turns t
      JOIN mio_creation_sessions s ON s.id=t.session_id AND s.owner_id=t.owner_id
      WHERE t.owner_id=a.owner_id AND s.deleted_at IS NULL AND t.deleted_at IS NULL
        AND t.id=CASE WHEN h.holder_type='creation_turn_input' THEN h.holder_id::uuid END)`,
    `h.holder_type='history_input' AND EXISTS(
      SELECT 1 FROM mio_asset_history history
      LEFT JOIN mio_recycle_batches b ON b.owner_id=history.owner_id AND b.id=history.recycle_batch_id
      WHERE history.owner_id=a.owner_id
        AND history.id=CASE WHEN h.holder_type='history_input' THEN h.holder_id::uuid END
        AND history.context_type='workbench'
        AND (history.state='active' OR (history.state='recycled'
          AND b.state='open' AND b.expires_at>statement_timestamp())))`,
    `h.holder_type='asset' AND h.holder_id=a.id::text AND a.asset_kind='original'
      AND a.source_etag IS NOT NULL AND (
        (
          a.staging_key='mio/staging/'||a.id::text
          OR (a.staging_key=a.raw_key AND a.raw_key LIKE 'mio/raw/'||a.id::text||'/%'
            AND a.expires_at>a.created_at)
        )
        AND NOT EXISTS(SELECT 1 FROM mio_personal_uploads u WHERE u.asset_id=a.id)
        OR a.staging_key=a.raw_key AND a.raw_key='mio/raw/'||a.id::text||'/'||a.id::text
          AND a.content_type='image/webp' AND a.filename ~ '^avatar-[0-9a-f-]{36}\\.webp$'
      )`,
    `h.holder_type='asset' AND h.holder_id=a.id::text AND a.asset_kind='derived'
      AND a.storage_class='internal' AND a.source_etag IS NOT NULL
      AND a.staging_key=a.raw_key AND a.raw_key='mio/raw/'||a.id::text||'/'||a.filename
      AND a.filename NOT LIKE '%/%' AND a.filename NOT IN ('','.','..')`,
    `h.holder_type='asset' AND h.holder_id=a.id::text AND a.staging_key=a.raw_key
      AND a.asset_kind='original' AND a.content_type LIKE 'audio/%'
      ${audioSource ? "AND a.filename='voice-preview.mp3'" : ''}`,
  ];
  const job = (table: string, types: string, active: string) => {
    if (tables.has(table))
      conditions.push(
        `h.holder_type IN (${types}) AND EXISTS (SELECT 1 FROM ${table} j
        WHERE j.id::text=h.holder_id AND j.owner_id=a.owner_id AND (${active}))`,
      );
  };
  job(
    'mio_compute_jobs',
    "'compute:input','compute:result'",
    "j.state IN ('accepted','queued','running')",
  );
  job(
    'mio_media_jobs',
    "'media:input','media:result'",
    "j.state NOT IN ('succeeded','failed','cancelled')",
  );
  job(
    'mio_canvas_clip_exports',
    "'canvas_execution','clip_export_output'",
    `j.status IN ('queued','processing') OR (j.status='succeeded' AND j.output_id IS NOT NULL)`,
  );
  job(
    'mio_canvas_executions',
    "'canvas_execution'",
    `j.status IN ('queued','running') OR (j.can_recover AND j.downstream_id IS NOT NULL
      AND (j.recovery_until IS NULL OR j.recovery_until>statement_timestamp()))`,
  );
  job(
    'mio_image_jobs',
    "'image_input','image_output'",
    `j.state IN (${liveGeneration}) OR EXISTS(SELECT 1 FROM mio_image_executions e
      WHERE e.job_id=j.id AND ${imageRecoverableSQL})`,
  );
  job(
    'mio_video_jobs',
    "'video_input','video_output'",
    `j.state IN (${liveGeneration}) OR EXISTS(SELECT 1 FROM mio_video_executions e
      WHERE e.job_id=j.id AND ${videoRecoverableSQL})`,
  );
  return conditions.map((condition) => `(${condition})`).join(' OR ');
}

async function hasLiveHolders(
  client: PoolClient,
  ownerId: string,
  ids: readonly string[],
  tables: ReadonlySet<string>,
  audioSource: boolean,
): Promise<boolean> {
  const materials = tables.has('mio_materials')
    ? `OR EXISTS(SELECT 1 FROM mio_materials m WHERE m.owner_id=a.owner_id AND m.source_asset_id=a.id AND m.state<>'deleted')`
    : `OR EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id AND h.holder_type='material')`;
  const { rowCount } = await client.query(
    `SELECT 1 FROM mio_assets a WHERE a.owner_id=$1 AND a.id=ANY($2::uuid[]) AND (
      EXISTS(SELECT 1 FROM mio_asset_history h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id AND h.state='active')
      OR EXISTS(SELECT 1 FROM mio_personal_items i WHERE i.owner_id=a.owner_id AND i.asset_id=a.id AND i.state='active')
      OR EXISTS(SELECT 1 FROM mio_recycle_members m JOIN mio_recycle_batches b ON b.id=m.batch_id AND b.owner_id=m.owner_id
        WHERE m.owner_id=a.owner_id AND m.asset_id=a.id AND b.state='open' AND b.expires_at>statement_timestamp())
      OR EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id
        AND (${liveHolderConditions(tables, audioSource)})) ${materials}
      ${tables.has('mio_canvas_granted_assets') ? `OR EXISTS(SELECT 1 ${activeCanvasGrant})` : ''}
    ) LIMIT 1`,
    [ownerId, ids],
  );
  return Boolean(rowCount);
}

const companionSourceJoin = `LEFT JOIN mio_media_files src ON j.operation<>'video.derivatives'
  AND f.role='poster' AND src.job_id=j.id AND src.role='primary'`;

/** Look up exact persisted media members, including worker-owned playlists, segments and receipt key. */
async function packFiles(
  client: PoolClient,
  ownerId: string,
  id: string,
): Promise<MediaPackFile[]> {
  return (
    await client.query<MediaPackFile>(
      `WITH RECURSIVE linked(id) AS (
      VALUES($2::uuid) UNION
      SELECT f.asset_id FROM linked root JOIN mio_media_jobs j
        ON j.owner_id=$1 AND j.operation='video.derivatives' AND j.state='succeeded'
          AND j.inputs->0->>'assetId'=root.id::text
      JOIN mio_media_files f ON f.job_id=j.id
    ), linked_inputs AS MATERIALIZED (
      SELECT jsonb_build_array(jsonb_build_object('assetId',input.id,'key',input.raw_key)) AS needle
      FROM linked l JOIN mio_assets input ON input.id=l.id AND input.owner_id=$1
    ), relevant AS MATERIALIZED (
      SELECT j.id,j.attempt_id,j.command_id,j.inputs,j.operation,
        CASE WHEN j.operation='video.derivatives' THEN j.inputs->0->>'assetId' END AS source_id
      FROM mio_media_jobs j WHERE j.owner_id=$1 AND j.state='succeeded'
        AND (j.id=(SELECT job_id FROM mio_media_files WHERE asset_id=$2)
          OR (j.operation='video.derivatives' AND j.inputs->0->>'assetId' IN(SELECT id::text FROM linked))
          OR (NOT EXISTS(SELECT 1 FROM mio_media_files output WHERE output.job_id=j.id)
            AND EXISTS(SELECT 1 FROM linked_inputs li WHERE j.inputs @> li.needle)))
    ), manifests AS MATERIALIZED (
      SELECT j.*, receipt.manifest_key FROM relevant j LEFT JOIN LATERAL (
        SELECT i.payload->'manifest'->>'key' AS manifest_key FROM mio_media_inbox i
        WHERE i.payload->>'jobId'=j.id::text AND i.payload->>'attemptId'=j.attempt_id::text
          AND i.payload->>'commandId'=j.command_id::text AND i.payload->>'state'='succeeded'
          ORDER BY i.created_at,i.id LIMIT 1
      ) receipt ON true
    ) SELECT f.asset_id AS id,f.object_key AS raw_key,COALESCE(a.state='ready',false) AS ready,
      j.id AS job_id,j.attempt_id,COALESCE(src.asset_id::text,j.source_id) AS source_id,
      j.manifest_key,a.id IS NOT NULL AS registered,
      ARRAY(SELECT input.id FROM jsonb_array_elements(j.inputs) source JOIN mio_assets input
        ON input.owner_id=$1 AND input.id::text=source->>'assetId' AND input.raw_key=source->>'key'
        WHERE f.asset_id IS NULL AND input.state='ready') AS ready_inputs
      FROM manifests j LEFT JOIN mio_media_files f ON f.job_id=j.id
      ${companionSourceJoin}
      LEFT JOIN mio_assets a ON a.owner_id=$1 AND a.id=f.asset_id AND a.raw_key=f.object_key
      ORDER BY j.id,f.ordinal,f.asset_id`,
      [ownerId, id],
    )
  ).rows;
}

function originalKey(asset: RegisteredObject): boolean {
  const [scope, category, group, ...path] = asset.raw_key.split('/');
  if (scope !== 'mio' || group === undefined || !isUuidV4(group)) return false;
  if (category === 'raw') {
    const [filename] = path;
    if (group !== asset.id || filename === undefined || path.length !== 1) return false;
    return (
      isUuidV4(filename) ||
      (asset.asset_kind === 'derived' &&
        asset.storage_class === 'internal' &&
        asset.filename === filename &&
        !['', '.', '..'].includes(filename))
    );
  }
  if (category !== 'derived') return false;
  if (path.length === 1) return group === asset.id && path[0] === 'avatar.webp';
  if (path.length !== 2) return false;
  if (isUuidV4(path[0]!)) return path[1] === 'result.mp4';
  const image = path[1]!.match(/^(?:[0-9]|1[0-5])-([0-9a-f-]{36})\.(?:png|jpeg|webp)$/);
  return path[0] === 'images' && image !== null && isUuidV4(image[1]!);
}

function freezePacks(files: readonly MediaPackFile[], ids: ReadonlySet<string>): string[] | null {
  const manifests = new Set<string>();
  const remaining = new Set(
    files
      .filter((file) => file.ready && file.id !== null && !ids.has(file.id))
      .map((file) => file.job_id),
  );
  for (const file of files) {
    // A manifest-only result remains attached until none of its frozen inputs are still ready.
    if (file.raw_key === null && file.ready_inputs.some((id) => !ids.has(id))) continue;
    const prefix = mediaObjectPrefix(file.job_id, file.attempt_id);
    if (file.raw_key !== null) {
      const name = file.raw_key.slice(prefix.length);
      if (
        !file.registered ||
        !file.raw_key.startsWith(prefix) ||
        !/^[A-Za-z0-9/_ .-]+$/.test(name) ||
        name.includes('..')
      )
        return null;
    }
    if (!remaining.has(file.job_id)) {
      if (file.manifest_key !== prefix + 'manifest.json') return null;
      manifests.add(file.manifest_key);
    }
  }
  return [...manifests];
}

/** The owner lock is held. Only retire private outputs, never the task's source holds. */
export async function retireClipOutputs(
  client: PoolClient,
  owner: string,
  jobs: readonly string[],
) {
  if (!jobs.length) return;
  const { rows } = await client.query<RegisteredObject>(
    `DELETE FROM mio_asset_holders h USING mio_assets a
     WHERE h.owner_id=$1 AND h.holder_type='clip_export_output' AND h.holder_id=ANY($2::text[])
       AND a.id=h.asset_id AND a.owner_id=h.owner_id AND a.storage_class='internal' AND a.asset_kind='derived'
     RETURNING a.id,a.raw_key,a.storage_class,a.asset_kind,a.filename`,
    [owner, jobs],
  );
  if (!rows.length) return;
  const ids = new Set(rows.map((row) => row.id));
  const keys = new Set<string>();
  for (const row of rows) {
    if (keys.has(row.raw_key)) continue;
    if (originalKey(row)) {
      keys.add(row.raw_key);
      continue;
    }
    // A verified composition and its companion files share one manifest.
    const files = await packFiles(client, owner, row.id);
    const manifests = freezePacks(files, ids);
    if (!manifests || !files.some((file) => file.raw_key === row.raw_key))
      throw new Error('CLIP_EXPORT_UNVERIFIED');
    for (const file of files)
      if (file.raw_key && file.id && ids.has(file.id)) keys.add(file.raw_key);
    for (const key of manifests) keys.add(key);
  }
  // The shared GC worker, with its separate opt-in deletion identity, handles physical removal.
  await client.query(
    `UPDATE mio_assets SET state='expired' WHERE owner_id=$1 AND id=ANY($2::uuid[])`,
    [owner, [...ids]],
  );
  const exactKeys = [...keys].sort();
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('mio:asset-gc:'||k,0)) FROM unnest($1::text[]) k ORDER BY k",
    [exactKeys],
  );
  await client.query(
    `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state)
     SELECT k,$2,'pending' FROM unnest($1::text[]) k ON CONFLICT DO NOTHING`,
    [exactKeys, owner],
  );
}

export async function isAssetGcUnavailable(
  db: Pick<PoolClient, 'query'>,
  ownerId: string,
  key: string,
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM mio_asset_gc_objects WHERE object_key=$1 AND state IN ('pending','deleting','deleted')
      AND (owner_id=$2 OR media_asset_id IS NULL)`,
    [key, ownerId],
  );
  return Boolean(result.rowCount);
}

/** A producer can retire a local checkpoint only after this exact object has a confirmed tombstone. */
export async function isAssetGcDeleted(
  db: Pick<PoolClient, 'query'>,
  ownerId: string,
  key: string,
): Promise<boolean> {
  const result = await db.query(
    "SELECT 1 FROM mio_asset_gc_objects WHERE object_key=$1 AND owner_id=$2 AND state='deleted'",
    [key, ownerId],
  );
  return Boolean(result.rowCount);
}

async function freezeMediaAsset(
  client: PoolClient,
  ownerId: string,
  id: string,
  tables: ReadonlySet<string>,
  crossDatabaseHolds: ReadonlySet<string>,
  deleteEnabled: boolean,
  audioSource: boolean,
): Promise<MediaGcInspection> {
  const root = await client.query(
    `SELECT 1 FROM mio_assets WHERE owner_id=$1 AND id=$2 AND state='ready'
      AND raw_key IS NOT NULL FOR UPDATE`,
    [ownerId, id],
  );
  if (!root.rowCount) return { outcome: 'missing' };
  if (
    crossDatabaseHolds.has(id) ||
    (await hasLiveHolders(client, ownerId, [id], tables, audioSource))
  ) {
    // A held derivative or companion poster still belongs to its ready source.
    const related =
      tables.has('mio_media_files') &&
      (
        await client.query(
          `SELECT 1 FROM mio_media_files f JOIN mio_media_jobs j ON j.id=f.job_id
          ${companionSourceJoin}
          JOIN mio_assets source ON source.id=CASE WHEN j.operation='video.derivatives'
            THEN NULLIF(j.inputs->0->>'assetId','')::uuid ELSE src.asset_id END
          WHERE f.asset_id=$2 AND j.owner_id=$1 AND j.state='succeeded'
            AND source.owner_id=$1 AND source.state='ready'`,
          [ownerId, id],
        )
      ).rowCount;
    return { outcome: related ? 'related' : 'held' };
  }
  const files = tables.has('mio_media_files') ? await packFiles(client, ownerId, id) : [];
  const originalId = files.find((file) => file.id === id)?.source_id;
  if (
    originalId &&
    (
      await client.query("SELECT 1 FROM mio_assets WHERE owner_id=$1 AND id=$2 AND state='ready'", [
        ownerId,
        originalId,
      ])
    ).rowCount
  )
    return { outcome: 'related' };
  const ids = [
    ...new Set([
      id,
      ...files.flatMap((file) =>
        file.ready && file.source_id !== null && file.id !== null ? [file.id] : [],
      ),
    ]),
  ];
  // A lost thumbnail PUT acknowledgement leaves just its exact write-ahead locator.
  const assets = (
    await client.query<RegisteredObject & { thumbnail_key: string | null }>(
      `SELECT a.id,a.raw_key,a.asset_kind,a.storage_class,a.filename,
        COALESCE(t.thumbnail_key,g.object_key) AS thumbnail_key
      FROM mio_assets a
      LEFT JOIN mio_asset_thumbnails t ON t.asset_id=a.id AND t.owner_id=a.owner_id
      LEFT JOIN mio_asset_gc_objects g ON g.object_key='mio/thumbnails/'||a.id::text||'.webp'
        AND g.owner_id=a.owner_id AND g.state='held'
      WHERE a.owner_id=$1 AND a.id=ANY($2::uuid[]) AND a.state='ready'
      AND a.raw_key IS NOT NULL ORDER BY a.id FOR UPDATE OF a`,
      [ownerId, ids],
    )
  ).rows;
  if (
    ids.some((assetId) => crossDatabaseHolds.has(assetId)) ||
    (await hasLiveHolders(client, ownerId, ids, tables, audioSource))
  )
    return { outcome: 'held' };
  const mediaKeys = new Set(files.map((file) => file.raw_key));
  const manifests = freezePacks(files, new Set(ids));
  if (
    manifests === null ||
    assets.some(
      (asset) =>
        (!mediaKeys.has(asset.raw_key) && !originalKey(asset)) ||
        (asset.thumbnail_key !== null &&
          asset.thumbnail_key !== 'mio/thumbnails/' + asset.id + '.webp'),
    )
  )
    return { outcome: 'unverified' };
  const keys = assets.flatMap(({ raw_key, thumbnail_key }) =>
    thumbnail_key ? [raw_key, thumbnail_key] : [raw_key],
  );
  const exactObjectKeys = [...new Set([...keys, ...manifests])].sort();
  // Share the exact-key protocol with account erasure before examining or changing its journal rows.
  if (deleteEnabled)
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('mio:asset-gc:'||k,0)) FROM unnest($1::text[]) k ORDER BY k",
      [exactObjectKeys],
    );
  const busy = await client.query(
    `SELECT 1 FROM mio_asset_gc_objects WHERE object_key=ANY($1::text[])
      AND (state IN ('pending','deleting','deleted') OR owner_id<>$2 AND state='held') LIMIT 1`,
    [exactObjectKeys, ownerId],
  );
  if (busy.rowCount) return { outcome: 'journal' };
  if (deleteEnabled) {
    await client.query(
      `INSERT INTO mio_asset_gc_objects(object_key,owner_id,media_asset_id,state)
      SELECT k,$2,$3,'pending' FROM unnest($1::text[]) k
      ON CONFLICT(object_key) DO UPDATE SET state='pending',media_asset_id=EXCLUDED.media_asset_id,
        owner_id=EXCLUDED.owner_id,
        lease_id=NULL,lease_until=NULL,next_attempt_at=clock_timestamp(),attempts=0,error_code=NULL`,
      [exactObjectKeys, ownerId, id],
    );
    await client.query(
      `UPDATE mio_assets SET state='expired' WHERE owner_id=$1 AND id=ANY($2::uuid[])`,
      [ownerId, ids],
    );
    await client.query(
      `WITH thumbnails AS (
         DELETE FROM mio_asset_thumbnails WHERE owner_id=$1 AND asset_id=ANY($2::uuid[])
       ), intents AS (
         DELETE FROM mio_asset_derivative_intents WHERE owner_id=$1 AND asset_id=ANY($2::uuid[])
       )
       DELETE FROM mio_asset_holders WHERE owner_id=$1 AND asset_id=ANY($2::uuid[])`,
      [ownerId, ids],
    );
  }
  return { outcome: 'candidate', claim: { assetId: id, ownerId, exactObjectKeys } };
}

/** Closed sources have only a previously frozen raw key and recipient grants left to inspect. */
async function freezeClosedCanvasMedia(
  client: PoolClient,
  ownerId: string,
  assetId: string,
  deleteEnabled: boolean,
): Promise<MediaGcInspection> {
  const asset = (
    await client.query<{ raw_key: string }>(
      `SELECT a.raw_key FROM mio_assets a JOIN mio_asset_gc_objects j ON j.object_key=a.raw_key
        WHERE a.owner_id=$1 AND a.id=$2 AND a.state='ready' AND a.staging_key=a.raw_key
          AND j.state='retained' AND j.retained_reason='${canvasGrantRetention}'
          AND EXISTS(SELECT 1 FROM mio_account_cleanup_receipts r WHERE r.user_id=a.owner_id
            AND r.domain='assets' AND r.completed_at IS NOT NULL)
        FOR UPDATE OF a`,
      [ownerId, assetId],
    )
  ).rows[0];
  if (!asset) return { outcome: 'held' };
  if (
    (
      await client.query(
        `SELECT 1 FROM mio_assets a WHERE a.id=$1
      AND EXISTS(SELECT 1 ${activeCanvasGrant})`,
        [assetId],
      )
    ).rowCount
  )
    return { outcome: 'held' };

  const key = asset.raw_key;
  if (deleteEnabled) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mio:asset-gc:'||$1,0))", [
      key,
    ]);
    const claimed = await client.query(
      `UPDATE mio_asset_gc_objects SET state='pending',owner_id=$2,media_asset_id=$3,
        lease_id=NULL,lease_until=NULL,next_attempt_at=clock_timestamp(),attempts=0,error_code=NULL
        WHERE object_key=$1 AND state='retained' AND retained_reason='${canvasGrantRetention}'`,
      [key, ownerId, assetId],
    );
    if (!claimed.rowCount) return { outcome: 'journal' };
    await client.query('UPDATE mio_asset_gc_requests SET settled_at=NULL WHERE object_key=$1', [
      key,
    ]);
  }
  return { outcome: 'candidate', claim: { assetId, ownerId, exactObjectKeys: [key] } };
}

/** Ordinary reclamation admits exact keys to the existing deletion executor after one frozen decision. */
export function createMediaAssetGc(
  store: AccountDomainStore,
  objects: AssetObjectStore,
  sources: readonly StorageHolderSource[],
  deleteEnabled: boolean,
) {
  const audioSource = sources.some(({ type }) => type === 'audio');
  let installed: ReadonlySet<string> | undefined;
  async function tables() {
    installed ??= new Set(
      (
        await store.read<{ name: string }>(
          'SELECT tablename AS name FROM pg_tables WHERE schemaname=ANY(current_schemas(false))',
        )
      ).map((row) => row.name),
    );
    return installed;
  }
  async function inspectOwner(ownerId: string, ids: readonly string[]) {
    const knownTables = await tables();
    return store.transaction(ownerId, async (client) => {
      await client.query(
        "SELECT pg_advisory_xact_lock_shared(hashtextextended('mio:closed-account:'||$1,0))",
        [ownerId],
      );
      await client.query('SELECT owner_id FROM mio_storage_usage WHERE owner_id=$1 FOR UPDATE', [
        ownerId,
      ]);
      if (
        (await client.query('SELECT 1 FROM mio_closed_accounts WHERE user_id=$1', [ownerId]))
          .rowCount
      ) {
        const result: (MediaGcInspection & { assetId: string; ownerId: string })[] = [];
        for (const assetId of ids) {
          const inspection = knownTables.has('mio_canvas_granted_assets')
            ? await freezeClosedCanvasMedia(client, ownerId, assetId, deleteEnabled)
            : { outcome: 'held' as const };
          result.push({ assetId, ownerId, ...inspection });
        }
        return result;
      }
      const crossDatabaseHolds = new Set<string>();
      for (const source of sources) {
        const snapshots = await source.read(ownerId, 'gc');
        for (const snapshot of snapshots) {
          if (snapshot.assetIds === null) throw new Error('MEDIA_GC_SOURCE_UNAVAILABLE');
          for (const id of snapshot.assetIds) crossDatabaseHolds.add(id);
        }
      }
      const result: (MediaGcInspection & { assetId: string; ownerId: string })[] = [];
      for (const assetId of ids) {
        const inspection = await freezeMediaAsset(
          client,
          ownerId,
          assetId,
          knownTables,
          crossDatabaseHolds,
          deleteEnabled,
          audioSource,
        );
        result.push({ assetId, ownerId, ...inspection });
      }
      return result;
    });
  }
  const gc = createAssetGc(store, objects, deleteEnabled);
  return {
    async inspect(ownerId: string, assetId: string) {
      const result = (await inspectOwner(ownerId, [assetId]))[0];
      return result?.outcome === 'candidate' ? result.claim : null;
    },
    async scan(after?: string) {
      const rows = await store.read<{ id: string; owner_id: string }>(
        `SELECT id,owner_id FROM mio_assets WHERE state='ready' AND raw_key IS NOT NULL
         AND ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT $2`,
        [after ?? null, scanSize],
      );
      const grouped = new Map<string, string[]>();
      for (const row of rows) {
        const group = grouped.get(row.owner_id) ?? [];
        group.push(row.id);
        grouped.set(row.owner_id, group);
      }
      const observations: {
        assetId: string;
        ownerId: string;
        outcome: MediaGcInspection['outcome'];
      }[] = [];
      const candidates: MediaGcClaim[] = [];
      for (const [owner, group] of grouped) {
        try {
          for (const result of await inspectOwner(owner, group)) {
            observations.push({
              assetId: result.assetId,
              ownerId: result.ownerId,
              outcome: result.outcome,
            });
            if (result.outcome === 'candidate') candidates.push(result.claim);
          }
        } catch {
          for (const assetId of group)
            observations.push({ assetId, ownerId: owner, outcome: 'unavailable' });
        }
      }
      return {
        observations,
        candidates,
        next: rows.length === scanSize ? rows.at(-1)!.id : undefined,
      };
    },
    collect: (ownerId: string, signal: AbortSignal) => gc.collect(ownerId, signal, true),
    async pendingOwners() {
      return (
        await store.read<{ owner_id: string }>(
          `SELECT owner_id FROM mio_asset_gc_objects g WHERE ${claimableOrdinaryGc}
          AND next_attempt_at<=statement_timestamp()
          AND (state='pending' OR (state='deleting' AND lease_until<=statement_timestamp()))
          GROUP BY owner_id ORDER BY min(next_attempt_at),owner_id LIMIT 10`,
        )
      ).map((row) => row.owner_id);
    },
  };
}

export function startMediaAssetGc(
  gc: ReturnType<typeof createMediaAssetGc>,
  deleteEnabled: boolean,
) {
  const stop = new AbortController();
  let scan: Promise<void> | undefined;
  let collect: Promise<void> | undefined;
  let cursor: string | undefined;
  let nextScanAt = 0;
  const tick = () => {
    if (!scan && monotonicMs() >= nextScanAt)
      scan = gc
        .scan(cursor)
        .then(({ observations, next }) => {
          cursor = next;
          if (next === undefined) nextScanAt = monotonicMs() + 60 * 60 * 1000;
          const record = deleteEnabled
            ? observations.filter(({ outcome }) =>
                ['candidate', 'unverified', 'unavailable'].includes(outcome),
              )
            : observations;
          // A single bounded evidence record per page. No signatures, raw keys, or source content.
          if (record.length > 0)
            process.stdout.write(
              JSON.stringify({
                timestamp: utcISOString(),
                level: 'info',
                service: 'app',
                component: 'media-gc',
                event: deleteEnabled ? 'MEDIA_GC_SCAN' : 'MEDIA_GC_DRY_RUN',
                scannedCount: observations.length,
                observations: record,
              }) + '\n',
              () => {},
            );
        })
        .catch(() => log.warn('MEDIA_GC_SCAN_UNAVAILABLE'))
        .finally(() => {
          scan = undefined;
        });
    if (deleteEnabled && !collect)
      collect = (async () => {
        for (const owner of await gc.pendingOwners()) {
          if (stop.signal.aborted) return;
          const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]);
          await gc.collect(owner, signal).catch(() => log.warn('MEDIA_GC_DELETE_PENDING'));
        }
      })()
        .catch(() => log.warn('MEDIA_GC_DELETE_PENDING'))
        .finally(() => {
          collect = undefined;
        });
  };
  const timer = setInterval(tick, 1000);
  timer.unref();
  return {
    async close() {
      clearInterval(timer);
      stop.abort();
      await Promise.allSettled([scan, collect]);
    },
  };
}
