import type { PoolClient } from 'pg';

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
