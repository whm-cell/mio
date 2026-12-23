import { sha256Bytes } from '@mio/foundation/hash';
import { utcISOString } from '@mio/foundation/time';
import { transaction } from '../generations/transaction.ts';
import { validObjectETag } from './contracts.ts';
import type { AssetObjectStore } from './contracts.ts';
import { accountWriteWindowMs, rememberAssetObjects } from './gc.ts';
import { mediaFormat } from './media-formats.ts';
import { createThumbnail, THUMBNAIL_MAX_SOURCE_BYTES } from './thumbnail.ts';

type MediaPool = Parameters<typeof transaction>[0];
type AssetTransaction = Parameters<typeof rememberAssetObjects>[0];

/** Only published video content can start a new derivative job. */
export async function enqueueVideoDerivativeIntents(
  client: AssetTransaction,
  ownerId: string,
  assetIds: readonly string[],
  enabled: boolean,
  profiles: readonly ('poster' | 'ordinary')[] = ['poster', 'ordinary'],
): Promise<boolean> {
  if (!enabled || !assetIds.length) return false;
  const inserted = await client.query(
    `INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile)
     SELECT a.id,a.owner_id,p.profile FROM mio_assets a
     CROSS JOIN unnest($3::text[]) AS p(profile)
     WHERE a.owner_id=$1 AND a.id=ANY($2::uuid[]) AND a.state='ready'
       AND a.storage_class='content' AND lower(a.content_type) LIKE 'video/%'
     ON CONFLICT(asset_id,profile) DO NOTHING`,
    [ownerId, assetIds, profiles],
  );
  return Boolean(inserted.rowCount);
}

export async function retireUnpublishedObjects(
  client: AssetTransaction,
  ownerId: string,
  keys: readonly string[],
  temporaryForMs = 0,
) {
  // Caller holds the exact-key locks (also acquired by rememberAssetObjects).
  await client.query(
    `UPDATE mio_asset_gc_objects g SET state='pending',
      next_attempt_at=clock_timestamp()+$3::integer*interval '1 millisecond'
      WHERE g.object_key=ANY($1::text[]) AND g.owner_id=$2 AND g.state='held'
        AND NOT EXISTS(SELECT 1 FROM mio_assets a WHERE a.raw_key=g.object_key)`,
    [keys, ownerId, temporaryForMs + accountWriteWindowMs],
  );
}

export async function extendTemporaryObjects(
  client: AssetTransaction,
  owner: string,
  keys: readonly string[],
  temporaryForMs: number,
) {
  await client.query(
    "SELECT pg_advisory_xact_lock_shared(hashtextextended('mio:closed-account:'||$1,0))",
    [owner],
  );
  if ((await client.query('SELECT 1 FROM mio_closed_accounts WHERE user_id=$1', [owner])).rowCount)
    throw new Error('ACCOUNT_DELETED');
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('mio:asset-gc:'||k,0)) FROM unnest($1::text[]) k ORDER BY k",
    [keys],
  );
  // A lost HEAD after DELETE can put a missing object back into pending with attempts > 0.
  const updated = await client.query(
    `UPDATE mio_asset_gc_objects g SET
       next_attempt_at=GREATEST(g.next_attempt_at,clock_timestamp()+$3::integer*interval '1 millisecond')
     WHERE g.owner_id=$1 AND g.object_key=ANY($2::text[]) AND g.state='pending'
       AND g.attempts=0 AND g.media_asset_id IS NULL
       AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_requests r WHERE r.object_key=g.object_key)
       AND NOT EXISTS(SELECT 1 FROM mio_assets a WHERE a.raw_key=g.object_key)`,
    [owner, keys, temporaryForMs + accountWriteWindowMs],
  );
  if (updated.rowCount !== keys.length) throw new Error('ASSET_GC_CLOSED');
}

function thumbnailSkipped(assetId: string) {
  process.stderr.write(
    JSON.stringify({
      timestamp: utcISOString(),
      level: 'warn',
      service: 'app',
      component: 'asset-store',
      event: 'ASSET_THUMBNAIL_SKIPPED',
      assetId,
    }) + '\n',
    () => {},
  );
}

export interface ImageThumbnail {
  assetId: string;
  key: string;
  size: number;
  width: number;
  height: number;
}

/** Reserve the exact key before PUT. A lost reply or rolled-back publication leaves a GC candidate. */
export async function uploadThumbnail(
  pool: MediaPool,
  objects: AssetObjectStore,
  owner: string,
  assetId: string,
  contentType: string,
  source: Uint8Array | { key: string; size: number; etag: string },
  signal: AbortSignal,
): Promise<ImageThumbnail | undefined> {
  const mime = contentType.toLowerCase();
  const size = source instanceof Uint8Array ? source.byteLength : source.size;
  if (mediaFormat(mime)?.previewMode !== 'thumbnail' || size > THUMBNAIL_MAX_SOURCE_BYTES) return;
  try {
    const bytes =
      source instanceof Uint8Array
        ? source
        : await objects.readImage!(source.key, source.etag, source.size, signal);
    const { data, info } = await createThumbnail(bytes, mime);
    const key = `mio/thumbnails/${assetId}.webp`;
    await transaction(
      pool,
      async (client) => {
        await rememberAssetObjects(client, owner, [key]);
        await retireUnpublishedObjects(client, owner, [key]);
      },
      signal,
    );
    const sha256 = sha256Bytes(data);
    const receipt = await objects.putImage!(key, data, 'webp', sha256, signal, 'private');
    if (
      receipt.key !== key ||
      receipt.sizeBytes !== data.length ||
      receipt.contentType !== 'image/webp' ||
      receipt.sha256 !== sha256 ||
      !validObjectETag(receipt.etag)
    )
      throw new Error('THUMBNAIL_RECEIPT_INVALID');
    return { assetId, key, size: data.length, width: info.width, height: info.height };
  } catch {
    thumbnailSkipped(assetId);
  }
}

export async function registerThumbnails(
  db: MediaPool | AssetTransaction,
  owner: string,
  thumbnails: ImageThumbnail[],
) {
  if (!thumbnails.length) return;
  // Adopt only unclaimed reservations. Lock the source first, just as media GC does.
  const saved = await db.query<{ asset_id: string }>(
    `WITH ready AS MATERIALIZED (
       SELECT a.id,t.* FROM jsonb_to_recordset($2::jsonb) t("assetId" uuid,key text,size bigint,width integer,height integer)
       JOIN mio_assets a ON a.id=t."assetId" AND a.owner_id=$1 AND a.state='ready' ORDER BY a.id FOR UPDATE OF a
     ), adopted AS (
       UPDATE mio_asset_gc_objects g SET state='held' FROM ready r
       WHERE g.object_key=r.key AND g.owner_id=$1 AND g.state='pending' AND g.attempts=0 AND g.media_asset_id IS NULL
         AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_requests q WHERE q.object_key=g.object_key)
       RETURNING r.id,r.key,r.size,r.width,r.height
     )
     INSERT INTO mio_asset_thumbnails(asset_id,owner_id,thumbnail_key,content_type,size_bytes,width,height)
       SELECT id,$1,key,'image/webp',size,width,height FROM adopted RETURNING asset_id`,
    [owner, JSON.stringify(thumbnails)],
  );
  if (saved.rowCount !== thumbnails.length)
    for (const { assetId } of thumbnails)
      if (!saved.rows.some((row) => row.asset_id === assetId)) thumbnailSkipped(assetId);
}

export async function thumbnailForReadyAsset(
  pool: MediaPool,
  objects: AssetObjectStore,
  owner: string,
  assetId: string,
  contentType: string,
  key: string,
  head: { size: number; etag: string },
  signal: AbortSignal,
) {
  const thumbnail = await uploadThumbnail(
    pool,
    objects,
    owner,
    assetId,
    contentType,
    { key, size: head.size, etag: head.etag },
    signal,
  );
  if (!thumbnail) return;
  try {
    await registerThumbnails(pool, owner, [thumbnail]);
  } catch {
    // The original is already ready. The unadopted reservation remains eligible for GC.
    thumbnailSkipped(assetId);
  }
}
