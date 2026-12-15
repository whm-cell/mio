import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { AccountDomainStore } from '../account-deletion/domain-store.ts';
import {
  accountWriteWindowMs,
  createMediaAssetGc,
  rememberAssetObjects,
  startMediaAssetGc,
} from './gc.ts';
import type { AssetObjectStore } from './contracts.ts';
import type { StorageHolderSource } from './storage-worker.ts';
import { checkAssetSchema } from './schema.ts';
import { AssetError, validObjectETag } from './contracts.ts';
import { utcISOString } from '@mio/foundation/time';
import { sha256Bytes } from '@mio/foundation/hash';
import { createThumbnail, THUMBNAIL_MAX_SOURCE_BYTES } from './thumbnail.ts';
import { transaction } from '../generations/transaction.ts';
import { mediaHlsPath } from '../compute/media/hls.ts';
import type { AudioAssetEvent } from '../asset-library/contracts.ts';
import { registerAssetHistory } from '../asset-library/history.ts';
import {
  handoffAssetBootstrap,
  lockAssetOwner,
  replaceAssetHolders,
} from '../asset-library/references.ts';

const log = createLogger('app', 'asset-store');

export interface AssetRow {
  id: string;
  owner_id: string;
  filename: string;
  content_type: string;
  size_bytes: string;
  staging_key: string | null;
  raw_key: string | null;
  asset_kind: 'original' | 'derived';
  state: 'pending' | 'finalizing' | 'ready' | 'expired';
  source_etag: string | null;
  lease_id: string | null;
  lease_until: Date | null;
  created_at: Date;
  expires_at: Date;
  upload_expired?: boolean;
  personal_upload?: boolean;
}

interface AudioPublication {
  assetId: string;
  ownerId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  key: string;
  etag: string;
  assetKind?: 'derived';
  storageClass?: 'internal';
}

interface DerivativeIntent {
  asset_id: string;
  owner_id: string;
  request_id: string;
  profile: 'ordinary' | 'poster';
}
interface DerivativeProfile {
  profile: DerivativeIntent['profile'];
  jobId: string | null;
  status: 'pending' | 'scheduled' | 'succeeded' | 'failed';
  errorCode: string | null;
  outputs: { assetId: string; name: string; role: string }[];
}
// Never select or delete a ready/GC-owned direct-to-raw object whose staging_key equals raw_key.
const cleanableStaging = `((state<>'ready' AND raw_key IS NULL) OR (raw_key IS NOT NULL AND staging_key<>raw_key AND staging_key LIKE 'mio/staging/%'))`;
// Both the immutable request and its payload must belong to this intent.
const intentJob = `j.owner_id=i.owner_id AND j.request_id=i.request_id AND j.operation='video.derivatives'
  AND j.parameters->>'profile'=i.profile AND j.inputs->0->>'assetId'=i.asset_id::text`;

async function retireUnpublishedObjects(
  client: PoolClient,
  ownerId: string,
  keys: readonly string[],
) {
  // Caller holds the exact-key locks (also acquired by rememberAssetObjects).
  await client.query(
    `UPDATE mio_asset_gc_objects g SET state='pending',
      next_attempt_at=clock_timestamp()+$3::integer*interval '1 millisecond'
      WHERE g.object_key=ANY($1::text[]) AND g.owner_id=$2 AND g.state='held'
        AND NOT EXISTS(SELECT 1 FROM mio_assets a WHERE a.raw_key=g.object_key)`,
    [keys, ownerId, accountWriteWindowMs],
  );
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
  pool: Pool,
  objects: AssetObjectStore,
  owner: string,
  assetId: string,
  contentType: string,
  source: Uint8Array | (() => Promise<Uint8Array>),
  signal: AbortSignal,
): Promise<ImageThumbnail | undefined> {
  try {
    const bytes = typeof source === 'function' ? await source() : source;
    const { data, info } = await createThumbnail(bytes, contentType);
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
  db: Pool | PoolClient,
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

export async function thumbnailForUpload(
  pool: Pool,
  objects: AssetObjectStore,
  owner: string,
  assetId: string,
  contentType: string,
  key: string,
  head: { size: number; etag: string },
  signal: AbortSignal,
) {
  const mime = contentType.toLowerCase();
  if (
    !['image/jpeg', 'image/png', 'image/webp'].includes(mime) ||
    head.size > THUMBNAIL_MAX_SOURCE_BYTES
  )
    return;
  const thumbnail = await uploadThumbnail(
    pool,
    objects,
    owner,
    assetId,
    mime,
    () => objects.readImage!(key, head.etag, head.size, signal),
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

export class AssetStore {
  private readonly pool: Pool;
  private readonly derivativesEnabled: boolean;

  constructor(pool: Pool, derivativesEnabled = false) {
    this.pool = pool;
    this.derivativesEnabled = derivativesEnabled;
  }

  startMediaGc(
    objects: AssetObjectStore,
    sources: readonly StorageHolderSource[],
    deleteEnabled: boolean,
  ) {
    const gc = createMediaAssetGc(
      new AccountDomainStore(this.pool),
      objects,
      sources,
      deleteEnabled,
    );
    return startMediaAssetGc(gc, deleteEnabled);
  }

  async accountClosed(owner: string): Promise<boolean> {
    return Boolean(
      (await this.pool.query('SELECT 1 FROM mio_closed_accounts WHERE user_id=$1', [owner]))
        .rowCount,
    );
  }
  async rememberObject(owner: string, key: string) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await rememberAssetObjects(client, owner, [key]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async create(id: string, owner: string, filename: string, contentType: string, size: number) {
    return (
      await this.pool.query<AssetRow>(
        `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,state,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,'pending',now()+interval '24 hours') RETURNING *`,
        [id, owner, filename, contentType, size, `mio/raw/${id}/${createId()}`],
      )
    ).rows[0]!;
  }

  async owned(id: string, owner: string): Promise<AssetRow> {
    const row = (
      await this.pool.query<AssetRow>(
        `SELECT a.*, a.expires_at<=now() AS upload_expired,
          EXISTS(SELECT 1 FROM mio_personal_uploads u WHERE u.asset_id=a.id) AS personal_upload
         FROM mio_assets a WHERE a.id=$1 AND a.owner_id=$2
          AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key
            AND g.state IN ('pending','deleting','deleted'))`,
        [id, owner],
      )
    ).rows[0];
    if (!row) throw new AssetError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
    return row;
  }

  /** Uploaded originals carry a staging ETag. Generated raw assets have no separate staging key. */
  async readyOwned(ownerId: string, ids: readonly string[]) {
    return (
      await this.pool.query<{
        id: string;
        raw_key: string;
        content_type: string;
        size_bytes: string;
        raw_etag: string | null;
      }>(
        `SELECT id,raw_key,content_type,size_bytes,
         CASE WHEN raw_key LIKE 'mio/raw/%' AND staging_key<>raw_key THEN NULL
              ELSE source_etag END AS raw_etag
         FROM mio_assets a
         WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND state='ready' AND raw_key IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key
            AND g.state IN ('pending','deleting','deleted'))`,
        [ownerId, ids],
      )
    ).rows;
  }

  /** Check both unique identities before changing permissions on a recovered object. */
  async checkAudioPublicationIdentity(input: AudioPublication): Promise<void> {
    const conflict = await this.pool.query(
      `SELECT id FROM mio_assets WHERE (id=$1 OR raw_key=$2) AND
         (id=$1 AND raw_key=$2 AND owner_id=$3 AND state='ready' AND source_etag=$4
           AND size_bytes=$5 AND content_type=$6 AND filename=$7) IS NOT TRUE LIMIT 1`,
      [
        input.assetId,
        input.key,
        input.ownerId,
        input.etag,
        input.sizeBytes,
        input.contentType,
        input.filename,
      ],
    );
    if (conflict.rowCount) throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
  }

  /** The job owns the output ID; replay accepts only the same ready asset. */
  async publishAudio(input: AudioPublication): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await lockAssetOwner(client, input.ownerId);
      const values = [
        input.assetId,
        input.ownerId,
        input.filename,
        input.contentType,
        input.sizeBytes,
        input.key,
        input.etag,
        input.assetKind ?? 'original',
        input.storageClass ?? 'content',
      ];
      const result = await client.query(
        `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at,staging_deleted_at,asset_kind,storage_class)
         VALUES($1,$2,$3,$4,$5,$6,$6,'ready',$7,now(),now(),$8,$9)
         ON CONFLICT(id) DO NOTHING`,
        values,
      );
      if (!result.rowCount) {
        const existing = await client.query(
          `SELECT id FROM mio_assets WHERE id=$1 AND owner_id=$2 AND filename=$3
           AND content_type=$4 AND size_bytes=$5 AND raw_key=$6 AND state='ready'
           AND source_etag=$7 AND asset_kind=$8 AND storage_class=$9`,
          values,
        );
        if (!existing.rowCount) throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
      } else if (input.storageClass === 'internal') {
        // Keep the media row live until the provider's ordered holder event takes over.
        await client.query(
          "INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id) VALUES($1,$2::uuid,'asset',$2::uuid::text)",
          [input.ownerId, input.assetId],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** One-way audio outbox consumer: receipt, history and holder transfer commit together. */
  async applyAudioAssetEvent(eventId: string, event: AudioAssetEvent): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock_shared(hashtextextended('mio:closed-account:'||$1,0))",
        [event.ownerId],
      );
      if (
        (await client.query('SELECT 1 FROM mio_closed_accounts WHERE user_id=$1', [event.ownerId]))
          .rowCount
      ) {
        // Acknowledging an event for a closed account must not recreate even its usage row.
        await client.query('COMMIT');
        return;
      }
      await lockAssetOwner(client, event.ownerId);
      const receipt = await client.query(
        `INSERT INTO mio_audio_asset_receipts(owner_id,event_id) VALUES($1,$2)
          ON CONFLICT DO NOTHING RETURNING event_id`,
        [event.ownerId, eventId],
      );
      if (receipt.rowCount) {
        const ownerLock = { ownerLocked: true };
        await replaceAssetHolders(
          client,
          event.ownerId,
          [
            ...event.holders.map((holder) => ({
              type: holder.holderType,
              id: holder.holderId,
              assetIds: holder.assetIds,
            })),
            ...(event.bootstrapAssetIds ?? []).map((id) => ({ type: 'asset', id, assetIds: [] })),
          ],
          undefined,
          ownerLock,
        );
        if (event.history) {
          await registerAssetHistory(client, event.history, ownerLock);
          if (!event.bootstrapAssetIds?.includes(event.history.assetId))
            await handoffAssetBootstrap(client, event.ownerId, [event.history.assetId], ownerLock);
        }
        if (event.retireUnpublishedKeys?.length) {
          const keys = event.retireUnpublishedKeys;
          // Serialize retirement with publication through the same exact-key lock.
          await client.query(
            "SELECT pg_advisory_xact_lock(hashtextextended('mio:asset-gc:'||k,0)) FROM unnest($1::text[]) k ORDER BY k",
            [[...new Set(keys)]],
          );
          await retireUnpublishedObjects(client, event.ownerId, keys);
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** Publish the immutable first-frame result only while the same owned original remains ready. */
  async publishAvatar(
    source: AssetRow,
    output: { assetId: string; key: string; filename: string; sizeBytes: number; etag: string },
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await lockAssetOwner(client, source.owner_id);
      const result = await client.query(
        `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at,staging_deleted_at)
       SELECT $1,s.owner_id,$3,'image/webp',$4,$2,$2,'ready',$5,now(),now() FROM mio_assets s
       WHERE s.id=$6 AND s.owner_id=$7 AND s.state='ready' AND s.raw_key=$8
         AND s.size_bytes=$9 AND s.content_type=$10 AND s.source_etag IS NOT DISTINCT FROM $11
       ON CONFLICT(id) DO UPDATE SET id=EXCLUDED.id
       WHERE mio_assets.owner_id=EXCLUDED.owner_id AND mio_assets.state='ready'
         AND mio_assets.raw_key=EXCLUDED.raw_key AND mio_assets.source_etag=EXCLUDED.source_etag
         AND mio_assets.size_bytes=EXCLUDED.size_bytes AND mio_assets.content_type=EXCLUDED.content_type
         AND mio_assets.filename=EXCLUDED.filename`,
        [
          output.assetId,
          output.key,
          output.filename,
          output.sizeBytes,
          output.etag,
          source.id,
          source.owner_id,
          source.raw_key,
          source.size_bytes,
          source.content_type,
          source.source_etag,
        ],
      );
      if (!result.rowCount) throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async claim(id: string, owner: string, etag: string, lease: string): Promise<AssetRow | null> {
    return (
      (
        await this.pool.query<AssetRow>(
          `UPDATE mio_assets SET state='finalizing', source_etag=COALESCE(source_etag,$3),
         lease_id=$4, lease_until=now()+interval '5 minutes'
         WHERE id=$1 AND owner_id=$2 AND expires_at>now()
         AND (source_etag IS NULL OR source_etag=$3)
         AND (state='pending' OR (state='finalizing' AND lease_until<=now())) RETURNING *`,
          [id, owner, etag, lease],
        )
      ).rows[0] ?? null
    );
  }

  async commit(id: string, owner: string, lease: string, rawKey: string): Promise<AssetRow | null> {
    return (
      (
        await this.pool.query<AssetRow>(
          `WITH ready AS (
             UPDATE mio_assets SET state='ready', raw_key=$4,
               staging_deleted_at=CASE WHEN staging_key=$4 THEN now() ELSE staging_deleted_at END,
               lease_id=NULL, lease_until=NULL
             WHERE id=$1 AND owner_id=$2 AND state='finalizing' AND lease_id=$3
             AND lease_until>now() AND expires_at>now() RETURNING *
           ), intent AS (
             INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile)
             SELECT id,owner_id,profile FROM ready CROSS JOIN (VALUES ('poster'),('ordinary')) AS p(profile)
             WHERE $5 AND lower(content_type) LIKE 'video/%'
               AND (staging_key='mio/staging/'||id OR staging_key=raw_key)
             ON CONFLICT(asset_id,profile) DO NOTHING
           )
           SELECT * FROM ready`,
          [id, owner, lease, rawKey, this.derivativesEnabled],
        )
      ).rows[0] ?? null
    );
  }

  async thumbnailForUpload(
    objects: AssetObjectStore,
    row: AssetRow,
    head: { size: number; etag: string },
    signal: AbortSignal,
  ) {
    await thumbnailForUpload(
      this.pool,
      objects,
      row.owner_id,
      row.id,
      row.content_type,
      row.raw_key!,
      head,
      signal,
    );
  }

  async claimDerivative(): Promise<DerivativeIntent | undefined> {
    return (
      await this.pool.query<DerivativeIntent>(`
        WITH due AS (
          SELECT asset_id, profile FROM mio_asset_derivative_intents
          WHERE job_id IS NULL AND error_code IS NULL AND next_attempt_at<=now()
          ORDER BY CASE WHEN profile='poster' THEN 0 ELSE 1 END, next_attempt_at, asset_id, profile
          LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        UPDATE mio_asset_derivative_intents i SET next_attempt_at=now()+interval '5 seconds'
        FROM due WHERE i.asset_id=due.asset_id AND i.profile=due.profile
        RETURNING i.asset_id,i.owner_id,i.request_id,i.profile
      `)
    ).rows[0];
  }

  async linkDerivative(intent: DerivativeIntent, jobId: string): Promise<void> {
    await this.pool.query(
      `UPDATE mio_asset_derivative_intents i SET job_id=j.id, error_code=NULL
       FROM mio_media_jobs j WHERE i.asset_id=$1 AND i.profile=$2 AND j.id=$3 AND ${intentJob}
       AND i.job_id IS NULL`,
      [intent.asset_id, intent.profile, jobId],
    );
  }

  async rejectDerivative(intent: DerivativeIntent, errorCode: string): Promise<void> {
    await this.pool.query(
      `UPDATE mio_asset_derivative_intents i SET error_code=$3
       WHERE i.asset_id=$1 AND i.profile=$2 AND i.job_id IS NULL AND i.error_code IS NULL
       AND NOT EXISTS (SELECT 1 FROM mio_media_jobs j WHERE ${intentJob})`,
      [intent.asset_id, intent.profile, errorCode],
    );
  }

  async derivativeView(assetId: string, owner: string) {
    if (!this.derivativesEnabled)
      return { enabled: false as const, status: 'disabled' as const, profiles: [] };
    const { rows } = await this.pool.query<DerivativeProfile>(
      `SELECT i.profile,j.id AS "jobId",
        CASE WHEN j.state='succeeded' THEN 'succeeded'
             WHEN j.state IN ('failed','cancelled') OR i.error_code IS NOT NULL THEN 'failed'
             WHEN j.id IS NULL THEN 'pending' ELSE 'scheduled' END AS status,
        CASE WHEN j.state='cancelled' THEN 'MEDIA_CANCELLED' ELSE COALESCE(j.error_code,i.error_code) END AS "errorCode",
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object('assetId',f.asset_id,'name',f.name,'role',f.role)
                           ORDER BY f.ordinal,f.name)
          FROM mio_media_files f WHERE f.job_id=j.id AND j.state='succeeded'
        ),'[]'::jsonb) AS outputs
       FROM mio_asset_derivative_intents i
       LEFT JOIN mio_media_jobs j ON j.id=i.job_id AND j.owner_id=i.owner_id
       WHERE i.asset_id=$1 AND i.owner_id=$2 ORDER BY i.profile`,
      [assetId, owner],
    );
    return {
      enabled: true as const,
      status: rows.length ? ('enabled' as const) : ('not_applicable' as const),
      profiles: rows.map((row) => ({
        ...row,
        ...(row.jobId &&
        row.outputs.some((file) => file.role === 'hls' && file.name === 'master.m3u8')
          ? { playbackUrl: mediaHlsPath(row.jobId) }
          : {}),
      })),
    };
  }

  async release(id: string, lease: string): Promise<void> {
    await this.pool.query(
      `UPDATE mio_assets SET lease_until=now() WHERE id=$1 AND state='finalizing' AND lease_id=$2`,
      [id, lease],
    );
  }

  /** Terminal states are immutable; mutable candidates retain the finalizer lock/recheck fence. */
  async expiredStaging(after?: { expires_at: string; id: string }): Promise<
    {
      id: string;
      staging_key: string;
      raw_key: string | null;
      expires_at: string;
      owner_closed: boolean;
    }[]
  > {
    return (
      await this.pool.query<{
        id: string;
        staging_key: string;
        raw_key: string | null;
        expires_at: string;
        owner_closed: boolean;
      }>(
        `WITH selected AS (
           SELECT id,owner_id,staging_key,raw_key,expires_at,state FROM mio_assets
           WHERE expires_at<=now() AND staging_deleted_at IS NULL AND staging_key IS NOT NULL
           AND ${cleanableStaging}
           AND (state<>'finalizing' OR lease_until<=now())
           AND ($1::timestamptz IS NULL OR (expires_at,id)>($1::timestamptz,$2::uuid))
           ORDER BY expires_at,id LIMIT 100
         ), locked AS (
           SELECT id,owner_id,staging_key,raw_key,expires_at FROM mio_assets
           WHERE id IN (SELECT id FROM selected WHERE state NOT IN ('ready','expired'))
           AND expires_at<=now() AND staging_deleted_at IS NULL AND staging_key IS NOT NULL
           AND ${cleanableStaging}
           AND (state<>'finalizing' OR lease_until<=now()) FOR UPDATE
         ), updated AS (
           UPDATE mio_assets SET state='expired'
           WHERE id IN (SELECT id FROM locked) AND state NOT IN ('ready','expired')
         )
         SELECT id,staging_key,raw_key,expires_at::text,EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=locked.owner_id) AS owner_closed FROM locked
         UNION ALL
         SELECT id,staging_key,raw_key,expires_at::text,EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=selected.owner_id) AS owner_closed FROM selected WHERE state IN ('ready','expired')
         ORDER BY expires_at,id`,
        [after?.expires_at ?? null, after?.id ?? null],
      )
    ).rows;
  }

  async stagingDeleted(id: string, key: string): Promise<void> {
    await this.pool.query(
      `UPDATE mio_assets SET staging_deleted_at=now()
       WHERE id=$1 AND staging_key=$2 AND expires_at<=now() AND ${cleanableStaging}`,
      [id, key],
    );
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}

export async function createAssetStore(
  databaseURL: string,
  derivativesEnabled = false,
): Promise<AssetStore> {
  const pool = new Pool({
    connectionString: databaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 8000,
    application_name: 'mio-assets',
  });
  pool.on('error', () => log.error('ASSET_DATABASE_CONNECTION_ERROR'));
  try {
    await checkAssetSchema(pool);
    return new AssetStore(pool, derivativesEnabled);
  } catch {
    await pool.end();
    throw new Error('ASSET_SCHEMA: run assets:migrate and check database access');
  }
}
