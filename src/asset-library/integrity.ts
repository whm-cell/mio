import type { PoolClient } from 'pg';
import { MAX_ASSET_BYTES } from '../assets/contracts.ts';

export interface AssetIntegrity {
  ownerId: string;
  assetId: string;
  objectKey: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}

/** Persist already verified bytes in the publisher's transaction; never replace a digest. */
export async function recordAssetIntegrities(
  client: PoolClient,
  entries: readonly AssetIntegrity[],
): Promise<void> {
  if (!entries.length) return;
  if (
    new Set(entries.map((entry) => entry.assetId)).size !== entries.length ||
    entries.some(
      (entry) =>
        !/^[0-9a-f]{64}$/.test(entry.sha256) ||
        !Number.isSafeInteger(entry.sizeBytes) ||
        entry.sizeBytes < 1 ||
        entry.sizeBytes > MAX_ASSET_BYTES,
    )
  )
    throw new Error('LIBRARY_INTEGRITY_INVALID');
  const ids = entries.map((entry) => entry.assetId);
  const owners = entries.map((entry) => entry.ownerId);
  const keys = entries.map((entry) => entry.objectKey);
  const types = entries.map((entry) => entry.contentType);
  const sizes = entries.map((entry) => entry.sizeBytes);
  const assets = await client.query(
    `SELECT a.id FROM mio_assets a
     JOIN unnest($1::uuid[],$2::text[],$3::text[],$4::text[],$5::bigint[])
       AS e(id,owner_id,object_key,content_type,size_bytes) ON e.id=a.id
     WHERE a.owner_id=e.owner_id AND a.state='ready' AND a.raw_key=e.object_key
       AND a.content_type=e.content_type AND a.size_bytes=e.size_bytes
     ORDER BY a.id FOR SHARE OF a`,
    [ids, owners, keys, types, sizes],
  );
  if (assets.rowCount !== entries.length) throw new Error('LIBRARY_ASSET_NOT_FOUND');
  await client.query(
    `INSERT INTO mio_library_asset_integrity(asset_id,owner_id,object_key,content_type,size_bytes,sha256)
     SELECT * FROM unnest($1::uuid[],$2::text[],$3::text[],$4::text[],$5::bigint[],$6::text[])
       AS e(asset_id,owner_id,object_key,content_type,size_bytes,sha256)
     ORDER BY e.asset_id
     ON CONFLICT(asset_id) DO NOTHING`,
    [ids, owners, keys, types, sizes, entries.map((entry) => entry.sha256)],
  );
  const stored = await client.query<{
    asset_id: string;
    owner_id: string;
    object_key: string;
    content_type: string;
    size_bytes: string;
    sha256: string;
  }>(
    'SELECT asset_id,owner_id,object_key,content_type,size_bytes,sha256 FROM mio_library_asset_integrity WHERE asset_id=ANY($1::uuid[])',
    [ids],
  );
  const byId = new Map(stored.rows.map((row) => [row.asset_id, row]));
  for (const entry of entries) {
    const row = byId.get(entry.assetId);
    if (
      !row ||
      row.owner_id !== entry.ownerId ||
      row.object_key !== entry.objectKey ||
      row.content_type !== entry.contentType ||
      Number(row.size_bytes) !== entry.sizeBytes ||
      row.sha256 !== entry.sha256
    )
      throw new Error('LIBRARY_INTEGRITY_CONFLICT');
  }
}
