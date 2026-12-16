import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { PERSONAL_SUBTREE_LIMIT } from '../personal-library/contracts.ts';
import { selectTree } from '../personal-library/tree.ts';
import { AssetLibraryError } from './contracts.ts';
import type { HistoryState } from './contracts.ts';
import type {
  BusinessDownloadSource,
  DownloadFile,
  DownloadFolder,
  DownloadManifest,
  DownloadSelection,
  DownloadSource,
} from './download-contracts.ts';
import { createLogger } from '@mio/foundation/logging';
import { checkAssetSchema } from '../assets/schema.ts';
import type { ResolveInput } from './contracts.ts';
import { businessHolderType } from './references.ts';
import { HistoryStore, RecycleStore } from './history-store.ts';
import { PersonalLibraryStore } from '../personal-library/store.ts';
import { PersonalUploadStore } from '../personal-library/upload-store.ts';
import {
  adoptedProjectDownloads,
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
  readonly job_id: string | null;
}

/** Optional installed consumers are discovered once, never created by startup or read requests. */
export class AssetLibraryStore {
  readonly history: HistoryStore;
  readonly recycle: RecycleStore;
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
    this.recycle = new RecycleStore(pool);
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
         AND CASE WHEN $9::uuid IS NOT NULL THEN
           a.content_type ~* '^(image|video|audio)/' AND EXISTS(
             SELECT 1 FROM mio_asset_history source
             JOIN mio_asset_holders r ON r.owner_id=source.owner_id AND r.holder_type='history_input'
               AND r.holder_id=source.id::text AND r.asset_id=a.id
             WHERE source.owner_id=a.owner_id AND source.id=$9 AND source.state='active'
               AND source.context_type='workbench'
           )
         WHEN $10::uuid[] IS NOT NULL THEN
           a.content_type ~* '^(image|video|audio)/' AND a.id IN (
             WITH turns AS (
               SELECT t.id,t.media_type,t.task_id FROM mio_creation_turns t
               JOIN mio_creation_sessions s ON s.id=t.session_id AND s.owner_id=t.owner_id
               WHERE t.owner_id=$1 AND t.id=ANY($10) AND s.deleted_at IS NULL
             )
             SELECT r.asset_id FROM turns t JOIN mio_asset_holders r
               ON r.owner_id=$1 AND r.holder_type='creation_turn_input' AND r.holder_id=t.id::text
             UNION ALL
             SELECT output.asset_id FROM turns t JOIN mio_asset_history output
               ON output.owner_id=$1 AND output.producer_kind=t.media_type
                 AND output.business_task_id=t.task_id::text
             WHERE $11::boolean AND output.state='active'
           )
         WHEN $3::text IS NOT NULL THEN EXISTS(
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
        input.historyId ?? null,
        input.turnId === undefined ? input.turnIds : [input.turnId],
        input.turnIds !== undefined,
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

  async derivativePreviews(ownerId: string, ids: readonly string[]) {
    if (!ids.length) return new Map<string, AssetDerivative[]>();
    const videos = this.derivatives
      ? `UNION ALL (SELECT DISTINCT ON (source_id,role) source_id,role,raw_key,content_type,job_id
        FROM (
          SELECT src.asset_id AS source_id,p.role,pa.raw_key,pa.content_type,j.id AS job_id,
            0 AS priority,p.ordinal,p.name
          FROM mio_media_files src JOIN mio_media_jobs j ON j.id=src.job_id AND j.owner_id=$1
            AND j.state='succeeded' AND j.operation<>'video.derivatives'
          JOIN mio_media_files p ON p.job_id=j.id AND p.role='poster'
          JOIN mio_assets pa ON pa.id=p.asset_id AND pa.owner_id=j.owner_id AND pa.state='ready'
            AND pa.raw_key=p.object_key
          WHERE src.asset_id=ANY($2::uuid[]) AND src.role='primary'
            AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=pa.raw_key
              AND gc.state IN ('pending','deleting','deleted'))
          UNION ALL
          SELECT i.asset_id,f.role,a.raw_key,a.content_type,j.id,
            CASE WHEN i.profile='poster' THEN 1 ELSE 2 END,f.ordinal,f.name
          FROM mio_asset_derivative_intents i JOIN mio_media_jobs j ON j.id=i.job_id AND j.owner_id=i.owner_id
            AND j.state='succeeded' AND j.operation='video.derivatives'
            AND j.inputs->0->>'assetId'=i.asset_id::text AND j.parameters->>'profile'=i.profile
          JOIN mio_media_files f ON f.job_id=j.id
          JOIN mio_assets a ON a.id=f.asset_id AND a.owner_id=i.owner_id AND a.state='ready'
          WHERE i.owner_id=$1 AND i.asset_id=ANY($2::uuid[]) AND a.raw_key IS NOT NULL
            AND f.role IN ('thumbnail','poster','preview','hls')
            AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
              AND gc.state IN ('pending','deleting','deleted'))
        ) candidates ORDER BY source_id,role,priority,ordinal,name)`
      : '';
    const { rows } = await this.pool.query<AssetDerivative>(
      `SELECT t.asset_id AS source_id,'thumbnail' AS role,t.thumbnail_key AS raw_key,t.content_type,NULL::uuid AS job_id
       FROM mio_asset_thumbnails t WHERE t.owner_id=$1 AND t.asset_id=ANY($2::uuid[])
       AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=t.thumbnail_key
         AND g.state IN ('pending','deleting','deleted'))
       ${videos}`,
      [ownerId, ids],
    );
    return Map.groupBy(rows, (row) => row.source_id);
  }

  /** Keep authorization and the directory snapshot together. COS metadata is fetched after release. */
  async planDownload(ownerId: string, input: DownloadManifest) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const items =
        'items' in input
          ? input.items
          : await adoptedProjectDownloads(client, ownerId, input.dramaProjectId);
      const histories = await historyFiles(client, ownerId, items);
      const business = await businessFiles(
        client,
        ownerId,
        items.filter((item) => item.kind === 'business_reference'),
      );
      const { folders, files } = await personalFiles(client, ownerId, items);
      if (
        histories.length + business.length + files.length + folders.length >
        PERSONAL_SUBTREE_LIMIT
      )
        throw new AssetLibraryError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_EXPANSION_LIMIT');
      const result = {
        folders,
        files: await loadFiles(client, ownerId, [...histories, ...business, ...files]),
      };
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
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

interface LogicalFile {
  readonly source: DownloadSource;
  readonly assetId: string;
  readonly parentId: string | null;
  readonly name: string | null;
}
interface DownloadAsset {
  readonly id: string;
  readonly raw_key: string;
  readonly content_type: string;
  readonly filename: string;
  readonly size_bytes: string;
}

async function historyFiles(
  client: PoolClient,
  ownerId: string,
  items: readonly DownloadSelection[],
): Promise<LogicalFile[]> {
  const sources = items.filter((item) => item.kind === 'generation_history');
  if (sources.length === 0) return [];
  const { rows } = await client.query<{
    id: string;
    asset_id: string;
    display_name: string;
    state: HistoryState;
  }>(
    'SELECT id,asset_id,display_name,state FROM mio_asset_history WHERE owner_id=$1 AND id=ANY($2::uuid[])',
    [ownerId, sources.map((source) => source.historyId)],
  );
  if (rows.length !== sources.length || rows.some((row) => row.state === 'purged'))
    throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'HISTORY_NOT_FOUND');
  if (rows.some((row) => row.state === 'recycled'))
    throw new AssetLibraryError(HTTP_STATUS.CONFLICT, 'HISTORY_NOT_ACTIVE');
  const byId = new Map(rows.map((row) => [row.id, row]));
  return sources.map((source) => {
    const row = byId.get(source.historyId)!;
    return { source, assetId: row.asset_id, parentId: null, name: row.display_name };
  });
}

async function businessFiles(
  client: PoolClient,
  ownerId: string,
  sources: readonly BusinessDownloadSource[],
): Promise<LogicalFile[]> {
  if (sources.length === 0) return [];
  const {
    rows: [installed],
  } = await client.query<{ canvas: boolean; drama: boolean }>(
    `SELECT to_regclass('mio_canvases') IS NOT NULL AS canvas,
      to_regclass('mio_drama_projects') IS NOT NULL AS drama`,
  );
  const canvas = installed!.canvas
    ? 'EXISTS(SELECT 1 FROM mio_canvases c WHERE c.owner_id=$1 AND c.id=r.context_id)'
    : 'false';
  const drama = installed!.drama
    ? 'EXISTS(SELECT 1 FROM mio_drama_projects p WHERE p.owner_id=$1 AND p.id=r.context_id)'
    : 'false';
  const positions = sources.map((source, index) => ({
    index,
    asset_id: source.assetId,
    holder_type: businessHolderType(source.context),
    holder_id: source.positionId,
    context_id: source.context.id,
    drama: source.context.type === 'drama_project',
  }));
  const { rowCount } = await client.query(
    `SELECT r.index FROM jsonb_to_recordset($2::jsonb)
      r(index integer,asset_id uuid,holder_type text,holder_id text,context_id uuid,drama boolean)
    JOIN mio_asset_holders h ON h.owner_id=$1 AND h.asset_id=r.asset_id
      AND h.holder_type=r.holder_type AND h.holder_id=r.holder_id
    JOIN mio_assets a ON a.owner_id=h.owner_id AND a.id=h.asset_id
    WHERE (CASE WHEN r.drama THEN ${drama} ELSE ${canvas} END)
      AND h.holder_id NOT LIKE '%/task/%' AND (a.content_type ~* '^(image|audio|video)/'
      OR (r.drama AND ((lower(a.content_type)=ANY($3::text[]) AND h.holder_id ~ $4)
        OR (lower(a.content_type)=$5 AND h.holder_id ~ $6))))`,
    [
      ownerId,
      JSON.stringify(positions),
      dramaSourceMimeTypes,
      dramaSourceHolderPattern,
      dramaExportMimeType,
      dramaExportHolderPattern,
    ],
  );
  if (rowCount !== sources.length)
    throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  return sources.map((source) => ({ source, assetId: source.assetId, parentId: null, name: null }));
}

async function personalFiles(
  client: PoolClient,
  ownerId: string,
  items: readonly DownloadSelection[],
): Promise<{ folders: DownloadFolder[]; files: LogicalFile[] }> {
  const selection = items.filter((item) => item.kind === 'item' || item.kind === 'folder');
  if (selection.length === 0) return { folders: [], files: [] };
  const tree = await selectTree(client, ownerId, selection);
  const folderIds = new Set(tree.folders.map((f) => f.id));
  const parent = (id: string | null) => (id !== null && folderIds.has(id) ? id : null);
  return {
    folders: tree.folders.map((f) => ({
      folderId: f.id,
      parentId: parent(f.parent_id),
      name: f.name,
    })),
    files: tree.items.map((item) => ({
      source: { kind: 'item', libraryItemId: item.id },
      parentId: parent(item.folder_id),
      assetId: item.asset_id,
      name: item.name,
    })),
  };
}

async function loadFiles(
  client: PoolClient,
  ownerId: string,
  files: readonly LogicalFile[],
): Promise<DownloadFile[]> {
  if (files.length === 0) return [];
  const { rows } = await client.query<DownloadAsset>(
    `SELECT a.id,a.raw_key,a.content_type,a.filename,a.size_bytes FROM mio_assets a
      WHERE a.owner_id=$1 AND a.id=ANY($2::uuid[]) AND a.state='ready' AND a.raw_key IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key
        AND g.state IN ('pending','deleting','deleted'))`,
    [ownerId, files.map((file) => file.assetId)],
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  return files.map(({ source, parentId, assetId, name }) => {
    const asset = byId.get(assetId);
    if (!asset) throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
    return {
      source,
      parentId,
      assetId,
      name: name ?? asset.filename,
      key: asset.raw_key,
      contentType: asset.content_type,
      size: Number(asset.size_bytes),
    };
  });
}
