import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';

export interface MediaDependencyFile {
  assetId: string;
  name: string;
  key: string;
  sizeBytes: number;
  etag: string;
  contentType: string;
}

/** Commit ancillary files with their source, without making provenance a permanent root hold. */
export async function bindMediaDerivatives(
  client: PoolClient,
  ownerId: string,
  jobId: string,
  source: { assetId: string; key: string; sizeBytes: number; etag: string },
  files: MediaDependencyFile[],
): Promise<void> {
  if (!files.length) return;
  if (files.some((file) => file.assetId === source.assetId))
    throw new Error('LIBRARY_DEPENDENCY_INVALID');
  const ids = [source.assetId, ...files.map((file) => file.assetId)].sort();
  const assets = await client.query<{
    id: string;
    raw_key: string;
    size_bytes: string;
    source_etag: string | null;
    content_type: string;
    filename: string;
    asset_kind: string;
  }>(
    `SELECT id,raw_key,size_bytes,source_etag,content_type,filename,asset_kind FROM mio_assets
     WHERE id=ANY($1::uuid[]) AND owner_id=$2 AND state='ready' AND raw_key IS NOT NULL AND raw_key<>''
     ORDER BY id FOR UPDATE`,
    [ids, ownerId],
  );
  const byId = new Map(assets.rows.map((asset) => [asset.id, asset]));
  const parent = byId.get(source.assetId);
  if (
    !parent ||
    parent.raw_key !== source.key ||
    Number(parent.size_bytes) !== source.sizeBytes ||
    (!source.key.startsWith('mio/raw/') && parent.source_etag && parent.source_etag !== source.etag)
  )
    throw new Error('LIBRARY_DEPENDENCY_SOURCE_INVALID');
  for (const file of files) {
    const asset = byId.get(file.assetId);
    if (
      !asset ||
      asset.asset_kind !== 'derived' ||
      asset.raw_key !== file.key ||
      Number(asset.size_bytes) !== file.sizeBytes ||
      asset.source_etag !== file.etag ||
      asset.content_type !== file.contentType ||
      asset.filename !== file.name
    )
      throw new Error('LIBRARY_DEPENDENCY_FILE_INVALID');
  }
  const bound = await client.query(
    `INSERT INTO mio_library_media_dependencies(id,owner_id,source_asset_id,asset_id,media_job_id,position_key)
     SELECT id,$1,$2,asset,$3,name FROM unnest($4::uuid[],$5::uuid[],$6::text[]) AS f(id,asset,name)
     ON CONFLICT(owner_id,media_job_id,position_key) DO NOTHING RETURNING id`,
    [
      ownerId,
      source.assetId,
      jobId,
      files.map(() => createId()),
      files.map((file) => file.assetId),
      files.map((file) => file.name),
    ],
  );
  if (bound.rowCount !== files.length) {
    const previous = await client.query<{
      position_key: string;
      source_asset_id: string;
      asset_id: string;
    }>(
      `SELECT position_key,source_asset_id,asset_id FROM mio_library_media_dependencies
       WHERE owner_id=$1 AND media_job_id=$2 AND position_key=ANY($3::text[]) FOR SHARE`,
      [ownerId, jobId, files.map((file) => file.name)],
    );
    const byName = new Map(previous.rows.map((row) => [row.position_key, row]));
    if (
      files.some((file) => {
        const row = byName.get(file.name);
        return !row || row.asset_id !== file.assetId || row.source_asset_id !== source.assetId;
      })
    )
      throw new Error('LIBRARY_DEPENDENCY_CONFLICT');
  }
}
