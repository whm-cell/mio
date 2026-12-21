import type { Pool, PoolClient } from 'pg';
import { lockAssetOwner } from '../asset-library/references.ts';

type Query = Pick<Pool, 'query'>;

/** All cross-owner writers acquire accounting locks in the same order. Source owners of an
 * existing canvas's grants can only disappear. Newly imported canvases receive their grants once.
 */
export async function lockCanvasOwners(
  client: PoolClient,
  receiver: string,
  sources: readonly string[],
) {
  for (const owner of [...new Set([receiver, ...sources])].sort()) {
    if (owner === receiver) await lockAssetOwner(client, owner);
    else {
      await client.query(
        "SELECT pg_advisory_xact_lock_shared(hashtextextended('mio:closed-account:'||$1,0))",
        [owner],
      );
      await client.query('SELECT owner_id FROM mio_storage_usage WHERE owner_id=$1 FOR UPDATE', [
        owner,
      ]);
    }
  }
}

export async function grantedSourceOwners(
  database: Query,
  owner: string,
  canvasId?: string,
  projectId?: string,
) {
  const { rows } = await database.query<{ source_owner_id: string }>(
    `SELECT DISTINCT g.source_owner_id FROM mio_canvas_granted_assets g
      JOIN mio_canvases c ON c.owner_id=g.owner_id AND c.id=g.canvas_id
      WHERE g.owner_id=$1 AND ($2::uuid IS NULL OR g.canvas_id=$2)
        AND ($3::uuid IS NULL OR c.project_id=$3)`,
    [owner, canvasId ?? null, projectId ?? null],
  );
  return rows.map((row) => row.source_owner_id);
}

export interface GrantedAsset {
  readonly id: string;
  readonly source_owner_id: string;
  readonly raw_key: string;
  readonly content_type: string;
  readonly size_bytes: string;
  readonly thumbnail_key: string | null;
  readonly thumbnail_content_type: string | null;
}

export async function readGrantedAssets(
  database: Query,
  owner: string,
  canvasId: string,
  ids: readonly string[],
) {
  if (ids.length === 0) return [];
  const { rows } = await database.query<GrantedAsset>(
    `SELECT a.id,g.source_owner_id,a.raw_key,a.content_type,a.size_bytes,t.thumbnail_key,t.content_type AS thumbnail_content_type
      FROM mio_canvas_granted_assets g
      JOIN mio_assets a ON a.id=g.asset_id AND a.owner_id=g.source_owner_id
      LEFT JOIN mio_asset_thumbnails t ON t.asset_id=a.id AND t.owner_id=a.owner_id
        AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=t.thumbnail_key
          AND gc.state IN ('pending','deleting','deleted'))
      WHERE g.owner_id=$1 AND g.canvas_id=$2 AND g.asset_id=ANY($3::uuid[])
        AND a.state='ready' AND a.raw_key IS NOT NULL AND a.content_type~*'^(image|video|audio)/'
        AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=g.owner_id)
        AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
          AND gc.state IN ('pending','deleting','deleted'))`,
    [owner, canvasId, ids],
  );
  return rows;
}

/** Meter live source media once. After source closure the recipient grant alone holds the raw key. */
export async function holdGrantedAssets(
  client: PoolClient,
  owner: string,
  canvases: readonly string[],
) {
  await client.query(
    `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      SELECT source_owner_id,asset_id,'canvas-shared:'||canvas_id::text,asset_id::text
      FROM mio_canvas_granted_assets g WHERE owner_id=$1 AND canvas_id=ANY($2::uuid[])
        AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=g.source_owner_id)
      ORDER BY g.source_owner_id,g.asset_id,g.canvas_id ON CONFLICT DO NOTHING`,
    [owner, canvases],
  );
}

const unusedGrants = `SELECT g.ctid,g.source_owner_id FROM mio_canvas_granted_assets g WHERE g.owner_id=$1
  AND ($2::uuid IS NULL OR g.canvas_id=$2)
  AND NOT EXISTS(SELECT 1 FROM mio_canvas_inputs i WHERE i.owner_id=g.owner_id AND i.canvas_id=g.canvas_id AND i.granted_asset_id=g.asset_id)
  AND NOT EXISTS(SELECT 1 FROM mio_canvas_results r WHERE r.owner_id=g.owner_id AND r.canvas_id=g.canvas_id AND r.granted_asset_id=g.asset_id)
  ORDER BY g.canvas_id,g.asset_id LIMIT CASE WHEN $2 IS NULL THEN 100 ELSE NULL END`;

export async function pruneGrantedAssets(
  client: PoolClient,
  owner: string,
  canvasId: string | null,
) {
  if (canvasId === null) {
    // A closed receiving account has no new canvas writers. Lock only this cleanup slice.
    const { rows } = await client.query<{ source_owner_id: string }>(
      `SELECT DISTINCT source_owner_id FROM (${unusedGrants}) unused`,
      [owner, null],
    );
    if (rows.length === 0) return;
    await lockCanvasOwners(
      client,
      owner,
      rows.map((row) => row.source_owner_id),
    );
  }
  await client.query(
    `WITH unused AS (${unusedGrants}), removed AS (
      DELETE FROM mio_canvas_granted_assets g USING unused WHERE g.ctid=unused.ctid
      RETURNING g.source_owner_id,g.canvas_id,g.asset_id
    )
    DELETE FROM mio_asset_holders h USING removed g
    WHERE h.owner_id=g.source_owner_id AND h.asset_id=g.asset_id AND h.holder_id=g.asset_id::text
      AND h.holder_type='canvas-shared:'||g.canvas_id::text
      AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=g.source_owner_id)`,
    [owner, canvasId],
  );
}
