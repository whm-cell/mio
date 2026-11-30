import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { MAX_ASSET_BYTES } from '../assets/contracts.ts';
import { DownloadError, downloadFilename } from './download-contracts.ts';
import type { DownloadSource, BusinessDownloadSource } from './download-contracts.ts';
import { readPersonalSaveSources } from './personal-save-sources.ts';
import { personalSaveSourceKey } from './personal-save-input.ts';

type Original = {
  logical_id: string;
  asset_id: string;
  logical_name: string;
  content_type: string;
  size_bytes: string;
  raw_key: string;
  folder_id: string | null;
  sha256: string | null;
  integrity_owner_id: string | null;
  integrity_key: string | null;
  integrity_type: string | null;
  integrity_size: string | null;
};
const originalColumns = `a.id AS asset_id,a.content_type,a.size_bytes,a.raw_key,
  d.sha256,d.owner_id AS integrity_owner_id,d.object_key AS integrity_key,
  d.content_type AS integrity_type,d.size_bytes AS integrity_size`;

export function downloadSourceKey(source: DownloadSource) {
  return source.kind === 'generation_history'
    ? 'history:' + source.historyId
    : 'personal:' + source.libraryItemId;
}

/** Batch exact logical positions, never asset-deduplicate independent copies. */
export async function readDownloadOriginals(
  client: PoolClient,
  owner: string,
  sources: readonly DownloadSource[],
) {
  const originals = new Map<string, Original>();
  const historyIds = sources.flatMap((s) => (s.kind === 'generation_history' ? [s.historyId] : []));
  const personalIds = sources.flatMap((s) =>
    s.kind === 'personal_library' ? [s.libraryItemId] : [],
  );
  if (historyIds.length) {
    const result = await client.query<Original>(
      `SELECT h.id AS logical_id,h.display_name AS logical_name,NULL::uuid AS folder_id,${originalColumns}
       FROM mio_library_history h JOIN mio_library_outputs o
         ON o.id=h.output_id AND o.owner_id=h.owner_id AND o.asset_id=h.asset_id
       JOIN mio_assets a ON a.id=h.asset_id AND a.owner_id=h.owner_id
       LEFT JOIN mio_library_asset_integrity d ON d.asset_id=a.id
       WHERE h.owner_id=$1 AND h.id=ANY($2::uuid[]) AND h.deleted_at IS NULL
         AND a.state='ready' AND a.raw_key IS NOT NULL AND a.raw_key<>''`,
      [owner, historyIds],
    );
    for (const row of result.rows) originals.set('history:' + row.logical_id, row);
  }
  if (personalIds.length) {
    const result = await client.query<Original>(
      `SELECT i.id AS logical_id,i.name AS logical_name,i.folder_id,${originalColumns}
       FROM mio_personal_items i JOIN mio_assets a ON a.id=i.asset_id AND a.owner_id=i.owner_id
       LEFT JOIN mio_library_asset_integrity d ON d.asset_id=a.id
       WHERE i.owner_id=$1 AND i.id=ANY($2::uuid[]) AND i.deleted_at IS NULL
         AND a.state='ready' AND a.raw_key IS NOT NULL AND a.raw_key<>''
         AND EXISTS (SELECT 1 FROM mio_library_references r WHERE r.owner_id=i.owner_id
           AND r.asset_id=i.asset_id AND r.resource_id=i.id::text
           AND r.consumer_kind='personal-library-item' AND r.position_key='source')`,
      [owner, personalIds],
    );
    for (const row of result.rows) originals.set('personal:' + row.logical_id, row);
  }
  // Expansion first collects ALL active item IDs; a missing original rejects the whole manifest.
  if (sources.some((s) => !originals.has(downloadSourceKey(s))))
    throw new DownloadError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_SOURCE_UNAVAILABLE');
  return originals;
}

/** Caller supplies the same read-only transaction snapshot for authority and registered object integrity. */
export async function readBusinessDownloadOriginal(
  client: PoolClient,
  owner: string,
  source: BusinessDownloadSource,
) {
  const selected = (await readPersonalSaveSources(client, owner, [source], false)).get(
    personalSaveSourceKey(source),
  );
  if (!selected) throw new DownloadError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_SOURCE_UNAVAILABLE');
  const row = (
    await client.query<Original>(
      `SELECT $3::uuid AS logical_id,$4::text AS logical_name,NULL::uuid AS folder_id,${originalColumns}
     FROM mio_assets a LEFT JOIN mio_library_asset_integrity d ON d.asset_id=a.id
     WHERE a.owner_id=$1 AND a.id=$2 AND a.state='ready' AND a.raw_key IS NOT NULL AND a.raw_key<>''`,
      [owner, selected.asset_id, selected.source_id, selected.display_name],
    )
  ).rows[0];
  if (!row) throw new DownloadError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_SOURCE_UNAVAILABLE');
  return row;
}

export function downloadOriginal(owner: string, row: Original, requireIntegrity: boolean) {
  const sizeBytes = Number(row.size_bytes);
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > MAX_ASSET_BYTES)
    throw new DownloadError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_SOURCE_UNAVAILABLE');
  const mismatch =
    row.sha256 !== null &&
    (row.integrity_owner_id !== owner ||
      row.integrity_key !== row.raw_key ||
      row.integrity_type !== row.content_type ||
      row.integrity_size !== row.size_bytes);
  if (mismatch || (requireIntegrity && !/^[a-f0-9]{64}$/.test(row.sha256 ?? '')))
    throw new DownloadError(
      HTTP_STATUS.CONFLICT,
      requireIntegrity ? 'DOWNLOAD_INTEGRITY_UNAVAILABLE' : 'DOWNLOAD_SOURCE_UNAVAILABLE',
    );
  return {
    assetId: row.asset_id,
    filename: downloadFilename(row.logical_name, row.content_type),
    contentType: row.content_type,
    sizeBytes,
    sha256: row.sha256,
  };
}
