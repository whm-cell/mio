import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { CanvasError } from './contracts.ts';

/** Shared lock order for graph edits and output mutations; archive must wait for project SHARE. */
export async function lockCanvas(client: PoolClient, owner: string, id: string) {
  const identity = (
    await client.query<{ project_id: string }>(
      'SELECT project_id FROM mio_canvases WHERE id=$1 AND owner_id=$2',
      [id, owner],
    )
  ).rows[0];
  if (!identity) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
  const project = await client.query(
    'SELECT id FROM mio_canvas_projects WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL FOR SHARE',
    [identity.project_id, owner],
  );
  if (!project.rowCount) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
  const row = (
    await client.query<{ revision: string }>(
      `SELECT revision FROM mio_canvases WHERE id=$1 AND owner_id=$2 AND project_id=$3
     AND archived_at IS NULL FOR UPDATE`,
      [id, owner, identity.project_id],
    )
  ).rows[0];
  if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
  return row;
}

/** Saved JSON has already passed canvasDocument. A title-only save never calls this. */
export async function synchronizeCanvasNodes(
  client: PoolClient,
  owner: string,
  canvas: string,
  documentJSON: string,
) {
  // Bounded by20k records. Pass only record identities, not an additional8MiB document copy to PG.
  const document = JSON.parse(documentJSON) as {
    records: { id: string; type: string; props: { nodeType?: string } }[];
  };
  const nodes = document.records
    .filter((r) => r.type === 'free-canvas-node')
    .map((r) => ({ node_id: r.id, node_type: r.props.nodeType }));
  const input = JSON.stringify(nodes);
  const changed = (
    await client.query<{ instance_id: string; output_version: string }>(
      `SELECT n.instance_id,n.output_version FROM mio_canvas_nodes n
     LEFT JOIN jsonb_to_recordset($3::jsonb) AS x(node_id text,node_type text) ON x.node_id=n.node_id
     WHERE n.canvas_id=$1 AND n.owner_id=$2 AND n.active
       AND (x.node_id IS NULL OR x.node_type<>n.node_type)`,
      [canvas, owner, input],
    )
  ).rows;
  if (changed.some((n) => n.output_version === '9223372036854775807'))
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'OUTPUT_VERSION_EXHAUSTED');
  const instances = changed.map((n) => n.instance_id);
  const media = instances.length
    ? (
        await client.query(
          'SELECT 1 FROM mio_canvas_results WHERE node_instance_id=ANY($1::uuid[]) AND asset_id IS NOT NULL LIMIT 1',
          [instances],
        )
      ).rowCount
    : 0;
  if (media)
    await client.query(
      `DELETE FROM mio_library_references h USING mio_canvas_results r
     WHERE r.node_instance_id=ANY($3::uuid[]) AND r.canvas_id=$1 AND r.owner_id=$2
       AND h.owner_id=r.owner_id AND h.asset_id=r.asset_id
       AND h.consumer_kind='canvas-result' AND h.resource_id=r.canvas_id::text
       AND h.position_key=r.id::text`,
      [canvas, owner, instances],
    );
  if (instances.length)
    await client.query('DELETE FROM mio_canvas_results WHERE node_instance_id=ANY($1::uuid[])', [
      instances,
    ]);
  await client.query(
    `UPDATE mio_canvas_nodes SET active=false,current_result_id=NULL,output_version=output_version+1
     WHERE instance_id=ANY($1::uuid[])`,
    [instances],
  );
  const exhausted = await client.query(
    `SELECT 1 FROM mio_canvas_nodes n JOIN jsonb_to_recordset($3::jsonb) AS x(node_id text,node_type text)
      ON x.node_id=n.node_id WHERE n.canvas_id=$1 AND n.owner_id=$2 AND NOT n.active
      AND n.output_version=9223372036854775807`,
    [canvas, owner, input],
  );
  if (exhausted.rowCount) throw new CanvasError(HTTP_STATUS.CONFLICT, 'OUTPUT_VERSION_EXHAUSTED');
  await client.query(
    `INSERT INTO mio_canvas_nodes(canvas_id,owner_id,node_id,node_type)
     SELECT $1,$2,x.node_id,x.node_type FROM jsonb_to_recordset($3::jsonb) AS x(node_id text,node_type text)
     ON CONFLICT(canvas_id,node_id) DO UPDATE SET active=true,node_type=EXCLUDED.node_type,
       instance_id=gen_random_uuid(),current_result_id=NULL,output_version=mio_canvas_nodes.output_version+1
     WHERE NOT mio_canvas_nodes.active`,
    [canvas, owner, input],
  );
}
