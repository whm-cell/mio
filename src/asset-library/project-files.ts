import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { AssetError, waitForObjectHead } from '../assets/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { enqueueAssetGc } from '../assets/gc.ts';
import { PERSONAL_SUBTREE_LIMIT } from '../personal-library/contracts.ts';
import type { BusinessDownloadSource } from './download-contracts.ts';
import { AssetLibraryError } from './contracts.ts';
import type { ResolveContext } from './contracts.ts';
import { businessHolderType, ordinaryUploadSQL, savedPositionSQL } from './references.ts';

const textTypes = ['text/plain', 'text/markdown', 'text/x-markdown'];
const pdfType = 'application/pdf';
const docType = 'application/msword';
const docxType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const xlsxType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const dramaSourceMimeTypes = [...textTypes, pdfType, docType, docxType, xlsxType];
export const dramaExportMimeType = 'application/zip';
export const dramaSourceHolderPattern = '^(episode/[^/]+/)?source/[^/]+$';
export const dramaExportHolderPattern = '^(episode/[^/]+/)?export/[^/]+$';

export function workPosition(source: Omit<BusinessDownloadSource, 'kind'>, index: number) {
  return {
    index,
    asset_id: source.assetId,
    holder_type: businessHolderType(source.context),
    holder_id: source.positionId,
    context_id: source.context.id,
    drama: source.context.type === 'drama_project',
  };
}

export const exactWorkFilesSQL = `FROM jsonb_to_recordset($2::jsonb)
  r(index integer,asset_id uuid,holder_type text,holder_id text,context_id uuid,drama boolean)
  JOIN mio_asset_holders h ON h.asset_id=r.asset_id AND h.holder_id=r.holder_id
  JOIN mio_assets a ON a.owner_id=h.owner_id AND a.id=h.asset_id`;

/** r is the requested work, h its actual holder. Missing optional domains confer no access. */
export async function workPositionSQL(db: Pick<PoolClient, 'query'>) {
  const {
    rows: [installed],
  } = await db.query<{ canvas: boolean; drama: boolean }>(
    `SELECT to_regclass('mio_canvases') IS NOT NULL AS canvas,
      to_regclass('mio_drama_projects') IS NOT NULL AS drama`,
  );
  const canvas = installed!.canvas
    ? 'EXISTS(SELECT 1 FROM mio_canvases c WHERE c.owner_id=$1 AND c.id=r.context_id)'
    : 'false';
  const drama = installed!.drama
    ? 'EXISTS(SELECT 1 FROM mio_drama_projects p WHERE p.owner_id=$1 AND p.id=r.context_id)'
    : 'false';
  return {
    dramaInstalled: installed!.drama,
    predicate: `h.owner_id=$1 AND h.holder_type=r.holder_type AND ${savedPositionSQL}
     AND (CASE WHEN r.drama THEN ${drama} ELSE ${canvas} END)`,
  };
}

export interface ReadyProjectMedia {
  readonly assetId: string;
  readonly key: string;
  readonly contentType: string;
  readonly sizeBytes: number;
}

/** Ready project content for private processing. A generated asset's raw object is also an original input. */
export async function loadProjectMedia(
  db: Pick<PoolClient, 'query'>,
  ownerId: string,
  context: ResolveContext,
  assetIds: readonly string[],
): Promise<ReadyProjectMedia[]> {
  if (assetIds.length === 0) return [];
  const { rows } = await db.query<ReadyProjectMedia>(
    `SELECT a.id AS "assetId",a.raw_key AS key,a.content_type AS "contentType",
      a.size_bytes::integer AS "sizeBytes"
    FROM mio_assets a
    WHERE a.owner_id=$1 AND a.id=ANY($2::uuid[]) AND a.state='ready' AND a.raw_key IS NOT NULL
      AND a.storage_class='content' AND a.content_type ~* '^(image|audio|video)/'
      AND EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id
        AND h.asset_id=a.id AND h.holder_type=$3 AND ${savedPositionSQL})
      AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
        AND gc.state IN ('pending','deleting','deleted'))`,
    [ownerId, assetIds, businessHolderType(context)],
  );
  if (rows.length !== new Set(assetIds).size)
    throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  const byId = new Map(rows.map((row) => [row.assetId, row]));
  return assetIds.map((id) => byId.get(id)!);
}

export type DramaImportKind = 'upload' | 'xlsx_import';
interface ImportFile {
  readonly rawKey: string;
  readonly filename: string;
  readonly contentType: string;
  readonly size: number;
}

const scriptMimeTypes = new Map<string, readonly string[]>([
  ['txt', ['text/plain']],
  ['md', textTypes],
  ['markdown', textTypes],
  ['docx', [docxType]],
  ['pdf', [pdfType]],
]);

/** Initial adoption uses the ordinary upload hold. A bound upload is local to its project copies. */
export async function loadDramaImportFile(
  db: Pick<PoolClient, 'query'>,
  ownerId: string,
  projectId: string,
  assetId: string,
): Promise<ImportFile> {
  const file = (
    await db.query<ImportFile>(
      `SELECT a.raw_key AS "rawKey",a.filename,a.content_type AS "contentType",a.size_bytes::integer AS size
      FROM mio_assets a WHERE a.owner_id=$1 AND a.id=$2 AND a.state='ready'
        AND a.asset_kind='original' AND a.storage_class='content'
        AND a.raw_key IS NOT NULL
        AND (a.staging_key='mio/staging/'||a.id::text
          OR (a.staging_key=a.raw_key AND a.raw_key LIKE 'mio/raw/'||a.id::text||'/%'
            AND a.expires_at>a.created_at))
        AND a.source_etag IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM mio_personal_uploads u WHERE u.asset_id=a.id)
        AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key
          AND g.state IN ('pending','deleting','deleted'))
        AND (EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id
          AND h.holder_type=$3 AND h.holder_id ~ $4)
          OR (EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id
            AND ${ordinaryUploadSQL})
            AND NOT EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id
              AND h.holder_type LIKE 'drama_project:%' AND h.holder_type<>$3)))`,
      [
        ownerId,
        assetId,
        businessHolderType({ type: 'drama_project', id: projectId }),
        dramaSourceHolderPattern,
      ],
    )
  ).rows[0];
  const prefix = `mio/raw/${assetId}/`;
  if (!file || !file.rawKey.startsWith(prefix) || !isUuidV4(file.rawKey.slice(prefix.length)))
    throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  return file;
}

export async function verifyDramaImportFile(
  db: Pick<PoolClient, 'query'>,
  ownerId: string,
  projectId: string,
  assetId: string,
  snapshot: ImportFile,
): Promise<void> {
  const current = await loadDramaImportFile(db, ownerId, projectId, assetId);
  if (
    current.rawKey !== snapshot.rawKey ||
    current.filename !== snapshot.filename ||
    current.contentType !== snapshot.contentType ||
    current.size !== snapshot.size
  )
    throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
}

export async function readDramaImportFile(
  objects: AssetObjectStore,
  file: ImportFile,
  kind: DramaImportKind,
  maxBytes: number,
) {
  const extension = file.filename.slice(file.filename.lastIndexOf('.') + 1).toLowerCase();
  const mime = file.contentType.toLowerCase();
  if (
    file.filename.lastIndexOf('.') < 0 ||
    (kind === 'xlsx_import'
      ? extension !== 'xlsx' || mime !== xlsxType
      : !scriptMimeTypes.get(extension)?.includes(mime))
  ) {
    const publicMessage =
      kind === 'upload' && extension === 'doc'
        ? '不支持 .doc 格式，请先转换为 .docx 再上传'
        : undefined;
    throw new AssetLibraryError(
      HTTP_STATUS.BAD_REQUEST,
      'IMPORT_INVALID',
      publicMessage,
      publicMessage ? { publicMessage } : undefined,
    );
  }
  if (file.size > maxBytes) {
    const publicMessage =
      kind === 'upload'
        ? '剧本文件超过 10 MB，请减小文件后重新上传。'
        : `导入文件超过 ${maxBytes / 1024 / 1024} MiB`;
    throw new AssetLibraryError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'IMPORT_TOO_LARGE', publicMessage, {
      publicMessage,
    });
  }
  if (!objects.readMedia)
    throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
  const read = objects.readMedia.bind(objects);
  const signal = AbortSignal.timeout(60_000);
  try {
    const { size, etag } = await waitForObjectHead(() => objects.head(file.rawKey, signal), signal);
    if (size !== file.size || !etag || etag.length > 256 || /[\x00-\x1f\x7f]/.test(etag))
      throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
    const bytes = await read(file.rawKey, etag, size, signal);
    signal.throwIfAborted();
    if (bytes.byteLength !== size)
      throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
    return {
      ...file,
      bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    };
  } catch (error) {
    if (error instanceof AssetError) throw error;
    if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 412)
      throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
    throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
  }
}

export interface PreparedDramaExport {
  readonly filename: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

/** Record the exact incoming key before any private object write so account erasure can reclaim it. */
export async function reserveDramaExportAsset(
  client: PoolClient,
  ownerId: string,
  id: string,
  key: string,
  archive: PreparedDramaExport,
  storageClass: 'content' | 'internal' = 'content',
): Promise<void> {
  await client.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,raw_key,state,asset_kind,
      expires_at,staging_deleted_at,storage_class) VALUES($1,$2,$3,$4,$5,$6,'pending','derived',now(),now(),$7)`,
    [id, ownerId, archive.filename, dramaExportMimeType, archive.sizeBytes, key, storageClass],
  );
}

export async function readyDramaExportAsset(
  client: PoolClient,
  ownerId: string,
  id: string,
  etag: string,
): Promise<void> {
  const result = await client.query(
    `UPDATE mio_assets SET state='ready',source_etag=$3
    WHERE id=$1 AND owner_id=$2 AND state='pending' AND content_type=$4`,
    [id, ownerId, etag, dramaExportMimeType],
  );
  if (!result.rowCount) throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_NOT_READY');
}

export async function discardDramaExportAsset(
  client: PoolClient,
  ownerId: string,
  id: string,
): Promise<void> {
  const { rows } = await client.query<{ key: string }>(
    `DELETE FROM mio_assets WHERE id=$1 AND owner_id=$2 AND state='pending' AND content_type=$3
      RETURNING raw_key AS key`,
    [id, ownerId, dramaExportMimeType],
  );
  if (rows.length) await enqueueAssetGc(client, ownerId, [rows[0]!.key]);
}

/** The project overview's adopted media, retaining each logical position, including archives. */
export async function adoptedProjectDownloads(
  client: PoolClient,
  ownerId: string,
  projectId: string,
): Promise<BusinessDownloadSource[]> {
  if (
    !(
      await client.query('SELECT 1 FROM mio_drama_projects WHERE owner_id=$1 AND id=$2', [
        ownerId,
        projectId,
      ])
    ).rowCount
  )
    throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
  const { rows } = await client.query<{ asset_id: string; position_id: string }>(
    `WITH current_shots AS (
        SELECT s.id,v.episode_id,s.final_image_candidate_id,s.final_video_candidate_id
        FROM mio_drama_storyboard_sets v JOIN mio_drama_shots s ON s.set_id=v.id
        WHERE v.owner_id=$1 AND v.project_id=$2 AND v.is_current
      )
      SELECT p.cover_asset_id AS asset_id,'cover' AS position_id
      FROM mio_drama_projects p JOIN mio_assets a ON a.owner_id=p.owner_id AND a.id=p.cover_asset_id
      WHERE p.owner_id=$1 AND p.id=$2 AND a.content_type ~* '^(image|audio|video)/'
      UNION ALL
      SELECT c.asset_id,'subject/'||s.id FROM mio_drama_subjects s
      JOIN mio_drama_subject_candidates c ON c.id=s.primary_candidate_id
      WHERE s.owner_id=$1 AND s.project_id=$2
      UNION ALL
      SELECT c.asset_id,'episode/'||s.episode_id||'/shot-candidate/'||s.id FROM current_shots s
      JOIN mio_drama_shot_candidates c ON c.id IN(s.final_image_candidate_id,s.final_video_candidate_id)
      UNION ALL
      SELECT a.asset_id,'episode/'||s.episode_id||'/shot-audio/'||s.id FROM current_shots s
      JOIN mio_drama_shot_audio_clips a ON a.shot_id=s.id
      UNION ALL
      SELECT r.asset_id,'episode/'||r.episode_id||'/render/'||r.id FROM mio_drama_composition_renders r
      JOIN mio_drama_episodes e ON e.id=r.episode_id AND e.owner_id=r.owner_id AND e.project_id=r.project_id
      WHERE r.owner_id=$1 AND r.project_id=$2 AND r.state='succeeded'
      LIMIT $3`,
    [ownerId, projectId, PERSONAL_SUBTREE_LIMIT + 1],
  );
  if (rows.length > PERSONAL_SUBTREE_LIMIT)
    throw new AssetLibraryError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_EXPANSION_LIMIT');
  return rows.map((row) => ({
    kind: 'business_reference',
    context: { type: 'drama_project', id: projectId },
    positionId: row.position_id,
    assetId: row.asset_id,
  }));
}
