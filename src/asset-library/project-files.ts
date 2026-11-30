import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { AssetError, waitForObjectHead } from '../assets/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { enqueueAssetGc } from '../assets/gc.ts';
import { AssetLibraryError } from './contracts.ts';
import { businessHolderType } from './references.ts';

const textTypes = ['text/plain', 'text/markdown', 'text/x-markdown'];
const pdfType = 'application/pdf';
const docxType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const xlsxType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const dramaSourceMimeTypes = [...textTypes, pdfType, docxType, xlsxType];
export const dramaExportMimeType = 'application/zip';
export const dramaSourceHolderPattern = '^(episode/[^/]+/)?source/[^/]+$';
export const dramaExportHolderPattern = '^(episode/[^/]+/)?export/[^/]+$';

export interface ReadyProjectMedia {
  readonly assetId: string;
  readonly key: string;
  readonly contentType: string;
  readonly sizeBytes: number;
}

/** Ready project content for private processing. A generated asset's raw object is also an original input. */
export async function loadDramaProjectMedia(
  db: Pick<PoolClient, 'query'>,
  ownerId: string,
  projectId: string,
  assetIds: readonly string[],
): Promise<ReadyProjectMedia[]> {
  if (assetIds.length === 0) return [];
  const { rows } = await db.query<ReadyProjectMedia>(
    `SELECT a.id AS "assetId",a.raw_key AS key,a.content_type AS "contentType",
      a.size_bytes::integer AS "sizeBytes"
    FROM mio_assets a
    WHERE a.owner_id=$1 AND a.id=ANY($2::uuid[]) AND a.state='ready' AND a.raw_key IS NOT NULL
      AND a.storage_class='content' AND a.content_type ~* '^(image|audio|video)/'
      AND EXISTS(SELECT 1 FROM mio_asset_holders r WHERE r.owner_id=a.owner_id
        AND r.asset_id=a.id AND r.holder_type=$3 AND r.holder_id NOT LIKE '%/task/%')
      AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
        AND gc.state IN ('pending','deleting','deleted'))`,
    [ownerId, assetIds, businessHolderType({ type: 'drama_project', id: projectId })],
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
        AND a.raw_key IS NOT NULL AND a.staging_key='mio/staging/'||a.id::text
        AND a.source_etag IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM mio_personal_uploads u WHERE u.asset_id=a.id)
        AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key
          AND g.state IN ('pending','deleting','deleted'))
        AND (EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id
          AND h.holder_type=$3 AND h.holder_id ~ $4)
          OR (EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id
            AND h.holder_type='asset' AND h.holder_id=a.id::text)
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
  )
    throw new AssetLibraryError(HTTP_STATUS.BAD_REQUEST, 'IMPORT_INVALID');
  if (file.size > maxBytes)
    throw new AssetLibraryError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'IMPORT_TOO_LARGE');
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
): Promise<void> {
  await client.query(
    `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,raw_key,state,asset_kind,
      expires_at,staging_deleted_at) VALUES($1,$2,$3,$4,$5,$6,'pending','derived',now(),now())`,
    [id, ownerId, archive.filename, dramaExportMimeType, archive.sizeBytes, key],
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
