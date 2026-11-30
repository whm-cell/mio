import { Pool } from 'pg';
import { createLogger } from '@mio/foundation/logging';
import { checkAssetSchema } from '../assets/schema.ts';
import type { ResolveInput } from './contracts.ts';
import { businessHolderType } from './references.ts';
import { HistoryStore } from './history-store.ts';
import { PersonalLibraryStore } from '../personal-library/store.ts';
import { PersonalUploadStore } from '../personal-library/upload-store.ts';
import {
  dramaExportHolderPattern,
  dramaExportMimeType,
  dramaSourceHolderPattern,
  dramaSourceMimeTypes,
  loadDramaImportFile,
} from './project-files.ts';

const log = createLogger('app', 'asset-library');
export interface ResolvableAsset {
  readonly id: string;
  readonly raw_key: string;
  readonly content_type: string;
  readonly filename: string;
  readonly size_bytes: string;
  readonly display_name: string | null;
  readonly transcript: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly duration_seconds: number | null;
}
export interface ResolvableMaterial {
  readonly id: string;
  readonly source_asset_id: string | null;
}
export interface AssetDerivative {
  readonly source_id: string;
  readonly role: string;
  readonly raw_key: string;
  readonly content_type: string;
  readonly job_id: string;
}

/** Optional installed consumers are discovered once, never created by startup or read requests. */
export class AssetLibraryStore {
  readonly history: HistoryStore;
  readonly personal: PersonalLibraryStore;
  readonly uploads: PersonalUploadStore;
  private readonly pool: Pool;
  private readonly materials: boolean;
  private readonly derivatives: boolean;
  constructor(
    pool: Pool,
    installed: { materials: boolean; derivatives: boolean; automaticDerivatives: boolean },
  ) {
    this.pool = pool;
    this.history = new HistoryStore(pool);
    this.personal = new PersonalLibraryStore(pool);
    this.uploads = new PersonalUploadStore(pool, installed.automaticDerivatives);
    this.materials = installed.materials;
    this.derivatives = installed.derivatives;
  }

  async resolve(ownerId: string, input: ResolveInput): Promise<ResolvableAsset[]> {
    const materialAccess = this.materials
      ? `OR EXISTS(
      SELECT 1 FROM mio_materials m JOIN mio_material_groups g ON g.id=m.group_id AND g.owner_id=m.owner_id
      WHERE m.owner_id=a.owner_id AND m.source_asset_id=a.id AND m.state='active' AND g.state='ready')`
      : '';
    const { rows } = await this.pool.query<ResolvableAsset>(
      `SELECT a.id,a.raw_key,a.content_type,a.filename,a.size_bytes,
        h.display_name,CASE WHEN h.id IS NOT NULL THEN h.transcript ELSE p.transcript END AS transcript,
        CASE WHEN h.id IS NOT NULL THEN h.width ELSE p.width END AS width,
        CASE WHEN h.id IS NOT NULL THEN h.height ELSE p.height END AS height,
        CASE WHEN h.id IS NOT NULL THEN h.duration_seconds ELSE p.duration_seconds END AS duration_seconds
       FROM mio_assets a LEFT JOIN LATERAL (
         SELECT id,display_name,transcript,width,height,duration_seconds FROM mio_asset_history
         WHERE owner_id=a.owner_id AND asset_id=a.id
         ORDER BY completed_at DESC NULLS LAST,history_seq DESC LIMIT 1
       ) h ON true LEFT JOIN mio_personal_uploads u ON u.asset_id=a.id AND u.owner_id=a.owner_id
       LEFT JOIN mio_personal_items p ON p.id=u.library_item_id AND p.owner_id=u.owner_id
       WHERE a.owner_id=$1 AND a.id=ANY($2::uuid[]) AND a.state='ready' AND a.raw_key IS NOT NULL
         AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
           AND gc.state IN ('pending','deleting','deleted'))
         AND CASE WHEN $3::text IS NOT NULL THEN EXISTS(
           SELECT 1 FROM mio_asset_holders r WHERE r.owner_id=a.owner_id AND r.asset_id=a.id AND r.holder_type=$3
             AND (a.content_type ~* '^(image|video|audio)/'
               OR ($4::boolean AND (
                 (lower(a.content_type)=ANY($5::text[]) AND r.holder_id ~ $6)
                 OR (lower(a.content_type)=$7 AND r.holder_id ~ $8)
               )))
         ) ELSE a.content_type ~* '^(image|video|audio)/'
           AND (EXISTS(SELECT 1 FROM mio_asset_history visible WHERE visible.owner_id=a.owner_id
           AND visible.asset_id=a.id AND visible.state='active')
           OR EXISTS(SELECT 1 FROM mio_personal_items item
             JOIN mio_asset_holders library ON library.owner_id=item.owner_id AND library.asset_id=item.asset_id
               AND library.holder_type='personal_item' AND library.holder_id=item.id::text
             WHERE item.owner_id=a.owner_id AND item.asset_id=a.id AND item.state='active') ${materialAccess}) END`,
      [
        ownerId,
        input.assetIds,
        input.context === null ? null : businessHolderType(input.context),
        input.context?.type === 'drama_project',
        dramaSourceMimeTypes,
        dramaSourceHolderPattern,
        dramaExportMimeType,
        dramaExportHolderPattern,
      ],
    );
    return rows;
  }

  dramaImportFile(
    ownerId: string,
    projectId: string,
    assetId: string,
  ): ReturnType<typeof loadDramaImportFile> {
    return loadDramaImportFile(this.pool, ownerId, projectId, assetId);
  }

  async resolveMaterials(ownerId: string, ids: readonly string[]): Promise<ResolvableMaterial[]> {
    if (!this.materials || ids.length === 0) return [];
    return (
      await this.pool.query<ResolvableMaterial>(
        `SELECT m.id,m.source_asset_id FROM mio_materials m
        JOIN mio_material_groups g ON g.id=m.group_id AND g.owner_id=m.owner_id
        WHERE m.owner_id=$1 AND m.id=ANY($2::uuid[]) AND m.state='active' AND g.state='ready'`,
        [ownerId, ids],
      )
    ).rows;
  }

  async derivativePreviews(ownerId: string, ids: readonly string[]): Promise<AssetDerivative[]> {
    if (!this.derivatives || ids.length === 0) return [];
    return (
      await this.pool.query<AssetDerivative>(
        `SELECT DISTINCT ON (i.asset_id,f.role) i.asset_id AS source_id,f.role,a.raw_key,a.content_type,j.id AS job_id
        FROM mio_asset_derivative_intents i JOIN mio_media_jobs j ON j.id=i.job_id AND j.owner_id=i.owner_id
          AND j.state='succeeded' AND j.operation='video.derivatives'
          AND j.inputs->0->>'assetId'=i.asset_id::text AND j.parameters->>'profile'=i.profile
        JOIN mio_media_files f ON f.job_id=j.id
        JOIN mio_assets a ON a.id=f.asset_id AND a.owner_id=i.owner_id AND a.state='ready'
        WHERE i.owner_id=$1 AND i.asset_id=ANY($2::uuid[]) AND a.raw_key IS NOT NULL
          AND f.role IN ('thumbnail','poster','preview','hls')
          AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
            AND gc.state IN ('pending','deleting','deleted'))
        ORDER BY i.asset_id,f.role,f.ordinal,f.name`,
        [ownerId, ids],
      )
    ).rows;
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}

export async function createAssetLibraryStore(
  databaseURL: string,
  automaticDerivatives: boolean,
): Promise<AssetLibraryStore> {
  const pool = new Pool({
    connectionString: databaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 8000,
    application_name: 'mio-asset-library',
  });
  pool.on('error', () => log.error('ASSET_LIBRARY_DATABASE_CONNECTION_ERROR'));
  try {
    await checkAssetSchema(pool);
    const installed = (
      await pool.query<{ materials: boolean; derivatives: boolean }>(
        `SELECT to_regclass('mio_materials') IS NOT NULL AS materials,
        to_regclass('mio_media_jobs') IS NOT NULL AND to_regclass('mio_media_files') IS NOT NULL AS derivatives`,
      )
    ).rows[0]!;
    return new AssetLibraryStore(pool, { ...installed, automaticDerivatives });
  } catch (error) {
    await pool.end();
    throw error;
  }
}
