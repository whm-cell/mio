import type { MediaPool, AssetTransaction } from './contracts.ts';
import { lockAssetOwner } from '../asset-library/references.ts';
import { transaction } from '../generations/transaction.ts';
import { HOME_EXAMPLE_OWNER_ID as system } from './contracts.ts';
import type { Slot } from './contracts.ts';

async function dropCanvas(client: AssetTransaction, id: string) {
  const { rows } = await client.query<{ id: string }>(
    'SELECT id FROM mio_canvases WHERE owner_id=$1 AND project_id=$2',
    [system, id],
  );
  const canvases = rows.map((row) => row.id);
  // Only release this project's positions. Other users' canvas-shared holds stay until grant pruning.
  await client.query(
    `DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=ANY($2::text[])`,
    [system, canvases.map((canvas) => 'canvas:' + canvas)],
  );
  for (const table of [
    'mio_canvas_inputs',
    'mio_canvas_results',
    'mio_canvas_result_batches',
    'mio_canvas_nodes',
  ])
    await client.query(`DELETE FROM ${table} WHERE owner_id=$1 AND canvas_id=ANY($2::uuid[])`, [
      system,
      canvases,
    ]);
  await client.query('DELETE FROM mio_canvases WHERE owner_id=$1 AND project_id=$2', [system, id]);
  await client.query('DELETE FROM mio_canvas_projects WHERE owner_id=$1 AND id=$2', [system, id]);
  await client.query(
    `DELETE FROM mio_asset_holders h WHERE h.owner_id=$1
  AND h.holder_type IN ('canvas_video_poster','canvas_video_thumbnail','canvas_video_preview')
  AND NOT EXISTS(SELECT 1 FROM mio_asset_holders v WHERE v.owner_id=h.owner_id AND v.asset_id::text=h.holder_id AND v.holder_type LIKE 'canvas:%')
  AND NOT EXISTS(SELECT 1 FROM mio_canvas_granted_assets g WHERE g.source_owner_id=h.owner_id AND g.asset_id::text=h.holder_id
    AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=g.owner_id))`,
    [system],
  );
}

async function dropDrama(client: AssetTransaction, id: string) {
  await client.query('DELETE FROM mio_drama_storyboard_sets WHERE owner_id=$1 AND project_id=$2', [
    system,
    id,
  ]);
  await client.query(
    `WITH removed AS (DELETE FROM mio_drama_projects WHERE owner_id=$1 AND id=$2 RETURNING visual_style)
 DELETE FROM mio_visual_styles WHERE owner_id=$1 AND 'custom:'||id::text IN (SELECT visual_style FROM removed)`,
    [system, id],
  );
  await client.query('DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2', [
    system,
    'drama_project:' + id,
  ]);
}

export function cleanupRetired(pool: MediaPool) {
  return transaction(pool, async (client) => {
    const { rows } = await client.query<{
      id: string;
      slot: Slot;
      project_id: string;
    }>(`SELECT id,slot,project_id FROM mio_home_example_retired_projects r
   WHERE NOT EXISTS(SELECT 1 FROM mio_home_example_jobs j
     WHERE j.kind='claim_drama' AND j.source_project_id=r.project_id AND j.status IN ('pending','running'))
   ORDER BY retired_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`);
    const row = rows[0];
    if (!row) return false;
    await lockAssetOwner(client, system);
    if (row.slot === 'canvas') await dropCanvas(client, row.project_id);
    else await dropDrama(client, row.project_id);
    await client.query('DELETE FROM mio_home_example_retired_projects WHERE id=$1', [row.id]);
    return true;
  });
}
