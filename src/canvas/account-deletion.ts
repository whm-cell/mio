import type { PoolClient } from 'pg';
import { pruneGrantedAssets } from './granted-assets.ts';
import { canvasTables } from './tables.ts';

const childChecks = {
  mio_canvas_results: '',
  mio_canvas_inputs: '',
  mio_canvas_derivatives: '',
  mio_canvas_executions: '',
  mio_canvas_clip_exports: '',
  mio_canvas_requests: '',
  mio_canvas_operations: '',
  mio_canvas_shares: '',
  mio_canvas_result_batches: `AND NOT EXISTS(SELECT 1 FROM mio_canvas_results r
    WHERE r.owner_id=t.owner_id AND r.canvas_id=t.canvas_id AND r.node_id=t.node_id AND r.batch_id=t.id)`,
  mio_canvas_nodes: `AND NOT EXISTS(SELECT 1 FROM mio_canvas_result_batches b
    WHERE b.owner_id=t.owner_id AND b.canvas_id=t.canvas_id AND b.node_id=t.node_id)
    AND NOT EXISTS(SELECT 1 FROM mio_canvas_inputs i
      WHERE i.owner_id=t.owner_id AND i.canvas_id=t.canvas_id AND i.node_id=t.node_id)`,
  mio_canvases: `AND NOT EXISTS(SELECT 1 FROM mio_canvas_nodes n WHERE n.owner_id=t.owner_id AND n.canvas_id=t.id)
    AND NOT EXISTS(SELECT 1 FROM mio_canvas_executions e WHERE e.owner_id=t.owner_id AND e.canvas_id=t.id)
    AND NOT EXISTS(SELECT 1 FROM mio_canvas_shares s WHERE s.owner_id=t.owner_id AND s.canvas_id=t.id)
    AND NOT EXISTS(SELECT 1 FROM mio_canvas_granted_assets g WHERE g.owner_id=t.owner_id AND g.canvas_id=t.id)`,
  mio_canvas_projects: `AND NOT EXISTS(SELECT 1 FROM mio_canvases c WHERE c.owner_id=t.owner_id AND c.project_id=t.id)`,
} satisfies Record<Exclude<(typeof canvasTables)[number], 'mio_canvas_granted_assets'>, string>;

export async function releaseCanvasAccountRows(client: PoolClient, owner: string): Promise<number> {
  const installed = (
    await client.query<{ installed: boolean }>(
      "SELECT to_regclass('mio_canvas_projects') IS NOT NULL AS installed",
    )
  ).rows[0]!.installed;
  if (!installed) return 0;
  for (const [table, check] of Object.entries(childChecks)) {
    await client.query(
      `DELETE FROM ${table} WHERE ctid IN(SELECT t.ctid FROM ${table} t WHERE t.owner_id=$1 ${check} LIMIT 100)`,
      [owner],
    );
  }
  await pruneGrantedAssets(client, owner, null);
  const counts = canvasTables.map((table) => `(SELECT count(*) FROM ${table} WHERE owner_id=$1)`);
  return Number(
    (await client.query<{ count: string }>(`SELECT ${counts.join('+')} AS count`, [owner])).rows[0]!
      .count,
  );
}
