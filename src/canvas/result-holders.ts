import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { businessHolderType, releaseDeletedWorkBootstraps } from '../asset-library/references.ts';
import type { StorageHolder } from '../assets/storage.ts';
import { CanvasError } from './contracts.ts';

/** New bulk results already refer to the verified owner and positions. The asset holder triggers
 * enforce the GC fence and account for the physical object once regardless of result count.
 */
export async function holdCanvasResultAssets(
  client: PoolClient,
  owner: string,
  canvasIds: readonly string[],
): Promise<void> {
  await client.query(
    `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      SELECT owner_id,asset_id,'canvas:'||canvas_id::text,'result:'||id::text
      FROM mio_canvas_results WHERE owner_id=$1 AND canvas_id=ANY($2::uuid[]) AND asset_id IS NOT NULL
      ORDER BY asset_id,canvas_id,id ON CONFLICT DO NOTHING`,
    [owner, canvasIds],
  );
}

/** CanvasStore.write already holds the owner accounting lock. This batch covers only edited
 * positions and deleted results, so the other holders of the canvas remain independent.
 */
export async function replaceCanvasPositionHolders(
  client: PoolClient,
  owner: string,
  canvasId: string,
  positions: readonly Pick<StorageHolder, 'id' | 'assetIds'>[],
): Promise<void> {
  const desired = positions.flatMap(({ id, assetIds }) =>
    assetIds.map((assetId) => ({ positionId: id, assetId })),
  );
  const ids = [...new Set(desired.map(({ assetId }) => assetId))];
  const holderType = businessHolderType({ type: 'canvas', id: canvasId });
  const positionIds = desired.map(({ positionId }) => positionId);
  const assetIds = desired.map(({ assetId }) => assetId);
  if (ids.length > 0) {
    const { rows: assets } = await client.query<{ raw_key: string }>(
      `SELECT raw_key FROM mio_assets WHERE owner_id=$1 AND id=ANY($2::uuid[])
        AND state='ready' AND raw_key IS NOT NULL ORDER BY id FOR UPDATE`,
      [owner, ids],
    );
    if (assets.length !== ids.length)
      throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
    const keys = assets.map(({ raw_key }) => raw_key);
    // Use the GC journal's exact-key lock order and check journal state under the held locks.
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('mio:asset-gc:'||k,0)) FROM unnest($1::text[]) k ORDER BY k",
      [keys],
    );
    const claimed = await client.query(
      `SELECT 1 FROM mio_asset_gc_objects WHERE object_key=ANY($1::text[])
        AND state IN ('pending','deleting','deleted') LIMIT 1`,
      [keys],
    );
    if (claimed.rowCount) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
    await client.query(
      `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
        SELECT $1,d.asset_id,$2,d.position_id FROM unnest($3::text[],$4::uuid[]) d(position_id,asset_id)
        ORDER BY d.asset_id,d.position_id ON CONFLICT DO NOTHING`,
      [owner, holderType, positionIds, assetIds],
    );
  }
  // Install every new hold before releasing a position's previous asset.
  const { rows } = await client.query<{ asset_id: string; holder_id: string }>(
    `DELETE FROM mio_asset_holders h WHERE h.owner_id=$1 AND h.holder_type=$2 AND h.holder_id=ANY($3::text[])
      AND NOT EXISTS(SELECT 1 FROM unnest($4::text[],$5::uuid[]) d(position_id,asset_id)
        WHERE d.position_id=h.holder_id AND d.asset_id=h.asset_id)
      RETURNING h.holder_id,h.asset_id`,
    [owner, holderType, positions.map(({ id }) => id), positionIds, assetIds],
  );
  await releaseDeletedWorkBootstraps(client, owner, rows);
}
