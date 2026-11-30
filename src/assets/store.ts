import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import { Pool } from 'pg';
import { checkAssetSchema } from './schema.ts';
import { AssetError } from './contracts.ts';
import { mediaHlsPath } from '../compute/media-hls.ts';
import { recordAssetIntegrities } from '../asset-library/integrity.ts';
import {
  bindLibraryReference,
  generatedDisplayName,
  registerLibraryOutput,
  releaseLibraryReference,
} from '../asset-library/store.ts';

const log = createLogger('app', 'asset-store');

export interface AssetRow {
  id: string;
  owner_id: string;
  filename: string;
  content_type: string;
  size_bytes: string;
  staging_key: string | null;
  raw_key: string | null;
  state: 'pending' | 'finalizing' | 'ready' | 'expired';
  source_etag: string | null;
  lease_id: string | null;
  lease_until: Date | null;
  created_at: Date;
  expires_at: Date;
  upload_expired?: boolean;
  upload_scope?: string | null;
}

interface AudioPublication {
  reference: { consumerKind: 'audio-output' | 'voice-preview'; resourceId: string };
  assetId: string;
  ownerId: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  key: string;
  etag: string;
}

interface DerivativeIntent {
  asset_id: string;
  owner_id: string;
  request_id: string;
  profile: 'ordinary';
}
interface DerivativeProfile {
  profile: 'ordinary';
  jobId: string | null;
  status: 'pending' | 'scheduled' | 'succeeded' | 'failed';
  errorCode: string | null;
  outputs: { assetId: string; name: string; role: string }[];
}
// Both the immutable request and its payload must belong to this intent.
const intentJob = `j.owner_id=i.owner_id AND j.request_id=i.request_id AND j.operation='video.derivatives'
  AND j.parameters->>'profile'=i.profile AND j.inputs->0->>'assetId'=i.asset_id::text`;

export class AssetStore {
  private readonly pool: Pool;
  private readonly derivativesEnabled: boolean;

  constructor(pool: Pool, derivativesEnabled = false) {
    this.pool = pool;
    this.derivativesEnabled = derivativesEnabled;
  }

  async create(id: string, owner: string, filename: string, contentType: string, size: number) {
    return (
      await this.pool.query<AssetRow>(
        `WITH created AS (
           INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,state,expires_at)
           VALUES($1,$2,$3,$4,$5,$6,'pending',now()+interval '24 hours') RETURNING *
         ), origin AS (
           INSERT INTO mio_asset_direct_uploads(asset_id,owner_id)
           SELECT id,owner_id FROM created RETURNING asset_id
         )
         SELECT created.* FROM created JOIN origin ON origin.asset_id=created.id`,
        [id, owner, filename, contentType, size, `mio/staging/${id}`],
      )
    ).rows[0]!;
  }

  async owned(id: string, owner: string): Promise<AssetRow> {
    const row = (
      await this.pool.query<AssetRow>(
        `SELECT a.*, a.expires_at<=now() AS upload_expired,
          (SELECT purpose FROM mio_asset_upload_policies p WHERE p.asset_id=a.id) AS upload_scope
         FROM mio_assets a WHERE a.id=$1 AND a.owner_id=$2`,
        [id, owner],
      )
    ).rows[0];
    if (!row) throw new AssetError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
    return row;
  }

  /** Commit protection before the independent authentication database can store this avatar. */
  async holdAvatarAsset(
    ownerId: string,
    assetId: string,
  ): Promise<'ok' | 'not_found' | 'not_ready' | 'invalid_type'> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const asset = (
        await client.query<AssetRow>(
          'SELECT * FROM mio_assets WHERE id=$1 AND owner_id=$2 FOR UPDATE',
          [assetId, ownerId],
        )
      ).rows[0];
      const status = !asset
        ? 'not_found'
        : asset.state !== 'ready' || !asset.raw_key
          ? 'not_ready'
          : !['image/jpeg', 'image/png', 'image/webp'].includes(asset.content_type.toLowerCase())
            ? 'invalid_type'
            : 'ok';
      if (status !== 'ok') {
        await client.query('ROLLBACK');
        return status;
      }
      await bindLibraryReference(client, {
        ownerId,
        assetId,
        consumerKind: 'profile-avatar',
        resourceId: ownerId,
        // Separate assets retain independent holds through replacement, clearing, or an uncertain commit.
        positionKey: assetId,
      });
      await client.query('COMMIT');
      return 'ok';
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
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

  /** Protect the frozen input before the other database can accept a clone request. */
  async holdAudioSample(input: {
    ownerId: string;
    assetId: string;
    requestId: string;
    inputDigest: string;
    sample: { key: string; sizeBytes: number; filename: string; contentType: string; etag: string };
  }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await bindLibraryReference(client, {
        ownerId: input.ownerId,
        assetId: input.assetId,
        consumerKind: 'audio-clone-input',
        resourceId: JSON.stringify([input.requestId, input.inputDigest]),
        positionKey: 'sample',
      });
      const current = await client.query(
        `SELECT id FROM mio_assets WHERE id=$1 AND raw_key=$2 AND size_bytes=$3
         AND filename=$4 AND lower(content_type)=$5 AND (source_etag IS NULL OR source_etag=$6)`,
        [
          input.assetId,
          input.sample.key,
          input.sample.sizeBytes,
          input.sample.filename,
          input.sample.contentType,
          input.sample.etag,
        ],
      );
      if (!current.rowCount) throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** The consumer commits the output identity, verified integrity and hold together. */
  async publishAudio(input: AudioPublication): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at,staging_deleted_at)
       VALUES($1,$2,$3,$4,$5,$6,$6,'ready',$7,now(),now())
       ON CONFLICT(id) DO UPDATE SET id=EXCLUDED.id
       WHERE mio_assets.owner_id=EXCLUDED.owner_id AND mio_assets.state='ready'
         AND mio_assets.raw_key=EXCLUDED.raw_key AND mio_assets.source_etag=EXCLUDED.source_etag
         AND mio_assets.size_bytes=EXCLUDED.size_bytes AND mio_assets.content_type=EXCLUDED.content_type
         AND mio_assets.filename=EXCLUDED.filename`,
        [
          input.assetId,
          input.ownerId,
          input.filename,
          input.contentType,
          input.sizeBytes,
          input.key,
          input.etag,
        ],
      );
      if (!result.rowCount) throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
      await recordAssetIntegrities(client, [
        {
          ownerId: input.ownerId,
          assetId: input.assetId,
          objectKey: input.key,
          contentType: input.contentType,
          sizeBytes: input.sizeBytes,
          sha256: input.sha256,
        },
      ]);
      await bindLibraryReference(client, {
        ownerId: input.ownerId,
        assetId: input.assetId,
        ...input.reference,
        positionKey: input.reference.consumerKind === 'voice-preview' ? 'preview' : 'output',
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async publishAudioHistory(input: {
    jobId: string;
    ownerId: string;
    assetId: string;
    text: string;
    format: string;
    completedAt: Date;
  }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (!['mp3', 'wav', 'flac'].includes(input.format))
        throw new Error('AUDIO_HISTORY_FORMAT_INVALID');
      const displayName = await generatedDisplayName(
        client,
        input.text,
        '音频',
        input.format,
        input.completedAt,
      );
      await registerLibraryOutput(client, {
        ownerId: input.ownerId,
        sourceKind: 'audio',
        businessTaskId: input.jobId,
        outputIndex: 0,
        assetId: input.assetId,
        completedAt: input.completedAt,
        displayName,
        mediaType: 'audio',
        sourceSnapshot: { sourceName: '语音合成' },
      });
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
         AND NOT EXISTS (SELECT 1 FROM mio_asset_upload_policies p WHERE p.asset_id=mio_assets.id)
         AND (source_etag IS NULL OR source_etag=$3)
         AND (state='pending' OR (state='finalizing' AND lease_until<=now())) RETURNING *`,
          [id, owner, etag, lease],
        )
      ).rows[0] ?? null
    );
  }

  async commit(id: string, owner: string, lease: string, rawKey: string): Promise<AssetRow | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const ready =
        (
          await client.query<AssetRow>(
            `UPDATE mio_assets SET state='ready',raw_key=$4,lease_id=NULL,lease_until=NULL
         WHERE id=$1 AND owner_id=$2 AND state='finalizing' AND lease_id=$3
         AND NOT EXISTS (SELECT 1 FROM mio_asset_upload_policies p WHERE p.asset_id=mio_assets.id)
         AND lease_until>now() AND expires_at>now() RETURNING *`,
            [id, owner, lease, rawKey],
          )
        ).rows[0] ?? null;
      if (
        ready &&
        this.derivativesEnabled &&
        ready.content_type.toLowerCase().startsWith('video/') &&
        ready.staging_key === `mio/staging/${id}`
      ) {
        await client.query(
          `INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile)
           VALUES($1,$2,'ordinary') ON CONFLICT(asset_id,profile) DO NOTHING`,
          [id, owner],
        );
        await bindLibraryReference(client, {
          ownerId: owner,
          assetId: id,
          consumerKind: 'asset-derivative-intent',
          resourceId: id,
          positionKey: 'ordinary',
        });
      }
      await client.query('COMMIT');
      return ready;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async claimDerivative(): Promise<DerivativeIntent | undefined> {
    return (
      await this.pool.query<DerivativeIntent>(`
        WITH due AS (
          SELECT asset_id, profile FROM mio_asset_derivative_intents
          WHERE job_id IS NULL AND error_code IS NULL AND next_attempt_at<=now()
          ORDER BY next_attempt_at, asset_id, profile
          LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        UPDATE mio_asset_derivative_intents i SET next_attempt_at=now()+interval '5 seconds'
        FROM due WHERE i.asset_id=due.asset_id AND i.profile=due.profile
        RETURNING i.asset_id,i.owner_id,i.request_id,i.profile
      `)
    ).rows[0];
  }

  async linkDerivative(intent: DerivativeIntent, jobId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Match the whole frozen source and request before transferring this intent's protection.
      const job = (
        await client.query<{ state: string }>(
          `SELECT j.state FROM mio_media_jobs j JOIN mio_assets a ON a.id=$1 AND a.owner_id=$4
         WHERE j.id=$3 AND j.owner_id=$4 AND j.request_id=$5 AND j.operation='video.derivatives'
           AND j.parameters->>'profile'=$2 AND jsonb_array_length(j.inputs)=1
           AND j.inputs->0->>'assetId'=$1::text AND j.inputs->0->>'key'=a.raw_key
           AND j.inputs->0->>'sizeBytes'=a.size_bytes::text
           AND a.state='ready' AND a.raw_key IS NOT NULL FOR UPDATE OF j`,
          [intent.asset_id, intent.profile, jobId, intent.owner_id, intent.request_id],
        )
      ).rows[0];
      if (job) {
        if (!['succeeded', 'failed', 'cancelled'].includes(job.state))
          await bindLibraryReference(client, {
            ownerId: intent.owner_id,
            assetId: intent.asset_id,
            consumerKind: 'media-task',
            resourceId: jobId,
            positionKey: 'input:0',
          });
        const linked = await client.query(
          `UPDATE mio_asset_derivative_intents SET job_id=$3,error_code=NULL
           WHERE asset_id=$1 AND profile=$2 AND owner_id=$4 AND request_id=$5
             AND (job_id IS NULL OR job_id=$3) RETURNING asset_id`,
          [intent.asset_id, intent.profile, jobId, intent.owner_id, intent.request_id],
        );
        if (linked.rowCount)
          await releaseLibraryReference(client, {
            ownerId: intent.owner_id,
            assetId: intent.asset_id,
            consumerKind: 'asset-derivative-intent',
            resourceId: intent.asset_id,
            positionKey: intent.profile,
          });
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async rejectDerivative(intent: DerivativeIntent, errorCode: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const rejected = await client.query(
        `UPDATE mio_asset_derivative_intents i SET error_code=$3
         WHERE i.asset_id=$1 AND i.profile=$2 AND i.owner_id=$4 AND i.request_id=$5
           AND i.job_id IS NULL AND i.error_code IS NULL
           AND NOT EXISTS (SELECT 1 FROM mio_media_jobs j WHERE ${intentJob}) RETURNING asset_id`,
        [intent.asset_id, intent.profile, errorCode, intent.owner_id, intent.request_id],
      );
      if (rejected.rowCount)
        await releaseLibraryReference(client, {
          ownerId: intent.owner_id,
          assetId: intent.asset_id,
          consumerKind: 'asset-derivative-intent',
          resourceId: intent.asset_id,
          positionKey: intent.profile,
        });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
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

  /** Only keys generated for this domain are selected; ready raw objects are never selected. */
  async expiredStaging(after?: {
    expires_at: string;
    id: string;
  }): Promise<{ id: string; staging_key: string; expires_at: string }[]> {
    return (
      await this.pool.query<{ id: string; staging_key: string; expires_at: string }>(
        `WITH selected AS (
           SELECT id FROM mio_assets WHERE expires_at<=now() AND staging_deleted_at IS NULL AND staging_key IS NOT NULL
           AND (state<>'finalizing' OR lease_until<=now())
           AND ($1::timestamptz IS NULL OR (expires_at,id)>($1::timestamptz,$2::uuid))
           ORDER BY expires_at,id LIMIT 100
         ), updated AS (
           UPDATE mio_assets SET state=CASE WHEN state='ready' THEN state ELSE 'expired' END
           WHERE id IN (SELECT id FROM selected)
           AND expires_at<=now() AND staging_deleted_at IS NULL
           AND (state<>'finalizing' OR lease_until<=now()) RETURNING id,staging_key,expires_at
         ) SELECT id,staging_key,expires_at::text FROM updated ORDER BY expires_at,id`,
        [after?.expires_at ?? null, after?.id ?? null],
      )
    ).rows;
  }

  async stagingDeleted(id: string, key: string): Promise<void> {
    await this.pool.query(
      'UPDATE mio_assets SET staging_deleted_at=now() WHERE id=$1 AND staging_key=$2 AND expires_at<=now()',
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
    query_timeout: 5000,
    application_name: 'mio-assets',
  });
  pool.on('error', () => log.error('ASSET_DATABASE_CONNECTION_ERROR'));
  pool.on('connect', (client) =>
    client.on('error', () => log.error('ASSET_DATABASE_CONNECTION_ERROR')),
  );
  try {
    await checkAssetSchema(pool);
    return new AssetStore(pool, derivativesEnabled);
  } catch {
    await pool.end();
    throw new Error('ASSET_SCHEMA: run assets:migrate and check database access');
  }
}
