import type { AccountDomainStore } from '../account-deletion/domain-store.ts';
import { accountWriteWindowMs, canvasGrantRetention } from './gc.ts';
import type { AssetGc } from './gc.ts';
import { releaseCanvasAccountRows } from '../canvas/account-deletion.ts';

export function releaseDeletedAccountHolds(store: AccountDomainStore, owner: string) {
  return store.batch(owner, 'asset-holds', async (client) => {
    const canvasRows = await releaseCanvasAccountRows(client, owner);
    // Children first; deleting a batch must not cascade beyond the per-table batch bound.
    await client.query(
      `DELETE FROM mio_creation_turns WHERE id IN
        (SELECT id FROM mio_creation_turns WHERE owner_id=$1 LIMIT 100)`,
      [owner],
    );
    await client.query(
      `DELETE FROM mio_creation_sessions WHERE id IN
        (SELECT s.id FROM mio_creation_sessions s WHERE s.owner_id=$1
          AND NOT EXISTS(SELECT 1 FROM mio_creation_turns t WHERE t.session_id=s.id) LIMIT 100)`,
      [owner],
    );
    await client.query(
      `DELETE FROM mio_personal_uploads WHERE ctid IN
        (SELECT ctid FROM mio_personal_uploads WHERE owner_id=$1 LIMIT 100)`,
      [owner],
    );
    await client.query(
      `DELETE FROM mio_personal_items i WHERE i.ctid IN
        (SELECT p.ctid FROM mio_personal_items p WHERE p.owner_id=$1
          AND NOT EXISTS(SELECT 1 FROM mio_personal_uploads u WHERE u.owner_id=p.owner_id AND u.library_item_id=p.id)
          LIMIT 100)`,
      [owner],
    );
    // A pass removes leaves only, including recycled descendants with independent open batches.
    await client.query(
      `DELETE FROM mio_personal_folders WHERE id IN
        (SELECT f.id FROM mio_personal_folders f WHERE f.owner_id=$1
          AND NOT EXISTS(SELECT 1 FROM mio_personal_folders c WHERE c.owner_id=f.owner_id AND c.parent_id=f.id)
          AND NOT EXISTS(SELECT 1 FROM mio_personal_items i WHERE i.owner_id=f.owner_id AND i.folder_id=f.id)
          AND NOT EXISTS(SELECT 1 FROM mio_personal_uploads u WHERE u.owner_id=f.owner_id AND u.target_folder_id=f.id)
          ORDER BY f.id LIMIT 100)`,
      [owner],
    );
    await client.query(
      `DELETE FROM mio_asset_history WHERE ctid IN
        (SELECT ctid FROM mio_asset_history WHERE owner_id=$1 LIMIT 100)`,
      [owner],
    );
    await client.query(
      `DELETE FROM mio_recycle_members WHERE ctid IN
        (SELECT ctid FROM mio_recycle_members WHERE owner_id=$1 LIMIT 100)`,
      [owner],
    );
    await client.query(
      `DELETE FROM mio_recycle_batches b WHERE b.id IN
        (SELECT id FROM mio_recycle_batches b WHERE b.owner_id=$1
          AND NOT EXISTS(SELECT 1 FROM mio_asset_history h WHERE h.owner_id=b.owner_id AND h.recycle_batch_id=b.id)
          AND NOT EXISTS(SELECT 1 FROM mio_personal_items i WHERE i.owner_id=b.owner_id AND i.recycle_batch_id=b.id)
          AND NOT EXISTS(SELECT 1 FROM mio_personal_folders f WHERE f.owner_id=b.owner_id AND f.recycle_batch_id=b.id)
          AND NOT EXISTS(SELECT 1 FROM mio_recycle_members m WHERE m.owner_id=b.owner_id AND m.batch_id=b.id)
          ORDER BY id LIMIT 100)`,
      [owner],
    );
    await client.query(
      `DELETE FROM mio_asset_name_counters WHERE ctid IN
        (SELECT ctid FROM mio_asset_name_counters WHERE owner_id=$1 LIMIT 100)`,
      [owner],
    );
    await client.query(
      `DELETE FROM mio_asset_library_requests WHERE ctid IN
        (SELECT ctid FROM mio_asset_library_requests WHERE owner_id=$1 LIMIT 100)`,
      [owner],
    );
    await client.query(
      `DELETE FROM mio_audio_asset_receipts WHERE ctid IN
        (SELECT ctid FROM mio_audio_asset_receipts WHERE owner_id=$1 LIMIT 100)`,
      [owner],
    );
    await client.query(
      `DELETE FROM mio_asset_holders WHERE ctid IN
      (SELECT ctid FROM mio_asset_holders WHERE owner_id=$1 LIMIT 100)`,
      [owner],
    );
    return (
      canvasRows +
      Number(
        (
          await client.query<{ count: string }>(
            `SELECT (SELECT count(*) FROM mio_asset_holders WHERE owner_id=$1)
            +(SELECT count(*) FROM mio_creation_turns WHERE owner_id=$1)
            +(SELECT count(*) FROM mio_creation_sessions WHERE owner_id=$1)
            +(SELECT count(*) FROM mio_asset_history WHERE owner_id=$1)
            +(SELECT count(*) FROM mio_personal_uploads WHERE owner_id=$1)
            +(SELECT count(*) FROM mio_personal_items WHERE owner_id=$1)
            +(SELECT count(*) FROM mio_personal_folders WHERE owner_id=$1)
            +(SELECT count(*) FROM mio_recycle_members WHERE owner_id=$1)
            +(SELECT count(*) FROM mio_recycle_batches WHERE owner_id=$1)
            +(SELECT count(*) FROM mio_asset_name_counters WHERE owner_id=$1)
            +(SELECT count(*) FROM mio_asset_library_requests WHERE owner_id=$1)
            +(SELECT count(*) FROM mio_audio_asset_receipts WHERE owner_id=$1) AS count`,
            [owner],
          )
        ).rows[0]!.count,
      )
    );
  });
}

const pendingStagingUpload = `(staging_key LIKE 'mio/staging/%' OR (raw_key IS NULL AND staging_key LIKE 'mio/raw/%'))`;

export async function collectDeletedAccountAssets(
  store: AccountDomainStore,
  gc: AssetGc,
  owner: string,
  finalizedAt: Date,
  signal: AbortSignal,
  cleanStaging: () => Promise<void>,
  drain: () => Promise<void>,
) {
  await drain();
  const cutoff = new Date(finalizedAt.getTime() + accountWriteWindowMs);
  await store.transaction(owner, async (client) => {
    await client.query(
      `UPDATE mio_assets SET expires_at=LEAST(expires_at,clock_timestamp())
      WHERE id IN (SELECT id FROM mio_assets WHERE owner_id=$1 AND ${pendingStagingUpload}
        AND expires_at>clock_timestamp() ORDER BY id LIMIT 100)`,
      [owner],
    );
    // Keep each staging locator until a deletion after the original five-minute PUT window.
    await client.query(
      `UPDATE mio_assets SET staging_deleted_at=NULL WHERE id IN
      (SELECT id FROM mio_assets WHERE owner_id=$1 AND ${pendingStagingUpload}
       AND staging_deleted_at<$2 AND $2::timestamptz<=clock_timestamp() ORDER BY id LIMIT 100)`,
      [owner, cutoff],
    );
    // Take over unpublished reservations after their write window and any active lease.
    await client.query(
      `UPDATE mio_asset_gc_objects g SET state='held',media_asset_id=NULL,lease_id=NULL,lease_until=NULL
       WHERE g.object_key IN (SELECT q.object_key FROM mio_asset_gc_objects q
         WHERE q.owner_id=$1 AND $2::timestamptz<=clock_timestamp()
          AND (q.state='pending' OR (q.state='deleting' AND q.lease_until<=clock_timestamp()))
          AND (q.media_asset_id IS NOT NULL
            OR NOT EXISTS(SELECT 1 FROM mio_asset_gc_requests r WHERE r.object_key=q.object_key))
          AND NOT EXISTS(SELECT 1 FROM mio_assets a WHERE a.raw_key=q.object_key)
         ORDER BY q.object_key LIMIT 100 FOR UPDATE SKIP LOCKED)`,
      [owner, cutoff],
    );
  });
  const candidates = await store.read<{ key: string }>(
    `(SELECT raw_key AS key FROM mio_assets a WHERE owner_id=$1 AND raw_key IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_requests r WHERE r.owner_id=$1 AND r.object_key=a.raw_key) LIMIT 100)
     UNION ALL
     (SELECT t.thumbnail_key FROM mio_asset_thumbnails t WHERE t.owner_id=$1
        AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_requests r WHERE r.owner_id=$1 AND r.object_key=t.thumbnail_key)
        LIMIT 100)
     UNION ALL
     (SELECT object_key FROM mio_asset_gc_objects WHERE owner_id=$1 AND state='held' LIMIT 100)`,
    [owner],
  );
  await gc.enqueue(
    owner,
    candidates.map(({ key }) => key),
  );
  await cleanStaging();
  signal.throwIfAborted();
  const [clock] = await store.read<{ due: boolean }>(
    'SELECT clock_timestamp()>=$1::timestamptz AS due',
    [cutoff],
  );
  if (!clock!.due) return { done: false, remaining: 1 };
  const [staging] = await store.read<{ count: string }>(
    `SELECT count(*) FROM mio_assets WHERE owner_id=$1
     AND ${pendingStagingUpload} AND (staging_deleted_at IS NULL OR staging_deleted_at<$2)`,
    [owner, cutoff],
  );
  if (staging!.count !== '0') return { done: false, remaining: Number(staging!.count) };
  const result = await gc.collect(owner, signal);
  const [scan] = await store.read<{ missing: string }>(
    `SELECT
      (SELECT count(*) FROM mio_assets a WHERE owner_id=$1 AND raw_key IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_requests r WHERE r.owner_id=$1 AND r.object_key=a.raw_key))
      + (SELECT count(*) FROM mio_asset_thumbnails t WHERE t.owner_id=$1
        AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_requests r WHERE r.owner_id=$1 AND r.object_key=t.thumbnail_key))
      + (SELECT count(*) FROM mio_asset_gc_objects g WHERE owner_id=$1
        AND (state='held' OR (state IN ('pending','deleting')
          AND NOT EXISTS(SELECT 1 FROM mio_assets a WHERE a.raw_key=g.object_key)
          AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_requests r WHERE r.owner_id=$1 AND r.object_key=g.object_key))))
      AS missing`,
    [owner],
  );
  const missing = Number(scan!.missing);
  return { done: result.done && missing === 0, remaining: result.remaining + missing };
}

const retainedCanvasSource = `EXISTS(SELECT 1 FROM mio_asset_gc_objects g JOIN mio_asset_gc_requests r USING(object_key)
  WHERE g.object_key=a.raw_key AND r.owner_id=a.owner_id AND r.retained_at IS NOT NULL
    AND g.retained_reason='${canvasGrantRetention}')`;

export const remainingAccountAssets = `SELECT (
  SELECT count(*) FROM mio_assets a WHERE a.owner_id=$1
    AND NOT (a.staging_key IS NOT DISTINCT FROM a.raw_key AND a.filename='media' AND a.source_etag IS NULL
      AND a.lease_id IS NULL AND a.lease_until IS NULL AND a.staging_deleted_at IS NOT NULL
      AND ${retainedCanvasSource})
  ) + (SELECT count(*) FROM mio_asset_derivative_intents WHERE owner_id=$1)
    + (SELECT count(*) FROM mio_asset_thumbnails WHERE owner_id=$1) AS count`;

export function deleteAssetAccountRows(store: AccountDomainStore, owner: string) {
  return store.batch(owner, 'assets', async (client) => {
    await client.query('SELECT owner_id FROM mio_storage_usage WHERE owner_id=$1 FOR UPDATE', [
      owner,
    ]);
    await client.query(
      `DELETE FROM mio_asset_derivative_intents WHERE ctid IN
        (SELECT ctid FROM mio_asset_derivative_intents WHERE owner_id=$1 ORDER BY asset_id LIMIT 100)`,
      [owner],
    );
    await client.query(
      `DELETE FROM mio_asset_thumbnails WHERE asset_id IN
        (SELECT t.asset_id FROM mio_asset_thumbnails t JOIN mio_asset_gc_objects g
          ON g.object_key=t.thumbnail_key AND g.state='deleted'
        WHERE t.owner_id=$1 ORDER BY t.asset_id LIMIT 100)`,
      [owner],
    );
    await client.query(
      `DELETE FROM mio_assets WHERE id IN (SELECT a.id FROM mio_assets a WHERE a.owner_id=$1
      AND NOT EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.asset_id=a.id)
      AND NOT EXISTS(SELECT 1 FROM mio_asset_derivative_intents i WHERE i.asset_id=a.id)
      AND NOT EXISTS(SELECT 1 FROM mio_asset_thumbnails t WHERE t.asset_id=a.id)
      AND (a.staging_key IS NULL OR a.staging_key=a.raw_key OR a.staging_deleted_at IS NOT NULL)
      AND (a.raw_key IS NULL OR EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key AND g.state='deleted'))
      ORDER BY a.id LIMIT 100)`,
      [owner],
    );
    // The retired account keeps no user-facing filename, upload locator or lease for a retained key.
    await client.query(
      `UPDATE mio_assets SET filename='media',staging_key=raw_key,source_etag=NULL,lease_id=NULL,lease_until=NULL,
        staging_deleted_at=COALESCE(staging_deleted_at,clock_timestamp())
      WHERE id IN (SELECT a.id FROM mio_assets a WHERE a.owner_id=$1 AND a.state='ready'
        AND (a.staging_key IS NULL OR a.staging_key=a.raw_key OR a.staging_deleted_at IS NOT NULL)
        AND (a.filename<>'media' OR a.staging_key IS DISTINCT FROM a.raw_key OR a.source_etag IS NOT NULL
          OR a.lease_id IS NOT NULL OR a.lease_until IS NOT NULL OR a.staging_deleted_at IS NULL)
        AND ${retainedCanvasSource} ORDER BY a.id LIMIT 100)`,
      [owner],
    );
    const remaining = Number(
      (await client.query<{ count: string }>(remainingAccountAssets, [owner])).rows[0]!.count,
    );
    if (!remaining) {
      await client.query('DELETE FROM mio_storage_objects WHERE owner_id=$1', [owner]);
      await client.query('DELETE FROM mio_storage_usage WHERE owner_id=$1', [owner]);
    }
    return remaining;
  });
}
