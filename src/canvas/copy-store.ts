import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { CanvasError } from './contracts.ts';
import type { CanvasProps } from './contracts.ts';
import {
  advanceCanvasOrder,
  insertProject,
  ownedProject,
  requireActiveProject,
} from './project-store.ts';
import { holdGrantedAssets } from './granted-assets.ts';
import { holdCanvasResultAssets } from './result-holders.ts';

export type OwnCopy = {
  readonly kind: 'projectCopy' | 'canvasCopy';
  readonly sourceId: string;
};

export interface CopyContents {
  readonly projectId: string;
  readonly canvasId: string;
}

const mapping = 'unnest($2::uuid[],$3::uuid[]) WITH ORDINALITY AS m(source_id,canvas_id,ordinal)';

/** Copy the selected batch as a unit with fresh result identity and empty execution provenance. */
async function copyActiveBatches(
  client: PoolClient,
  owner: string,
  sources: readonly string[],
  canvases: readonly string[],
  materialsInstalled: boolean,
) {
  const legalMaterial = materialsInstalled
    ? `o.material_id IS NOT NULL AND EXISTS(
        SELECT 1 FROM mio_materials material JOIN mio_material_groups g
          ON g.owner_id=material.owner_id AND g.id=material.group_id
        WHERE material.owner_id=o.owner_id AND material.id=o.material_id
          AND material.asset_type=cb.node_type AND material.state='active' AND g.state='ready')`
    : 'false';
  await client.query(
    `WITH current_batches AS (
      SELECT m.source_id,m.canvas_id,n.node_id,n.node_type,n.current_result_id,r.batch_id,
        gen_random_uuid() AS new_batch_id
      FROM ${mapping}
      JOIN mio_canvas_nodes n ON n.owner_id=$1 AND n.canvas_id=m.source_id AND NOT n.removed
      JOIN mio_canvas_results r ON r.owner_id=n.owner_id AND r.canvas_id=n.canvas_id
        AND r.node_id=n.node_id AND r.id=n.current_result_id
    ), admitted AS (
      SELECT cb.*,o.id AS old_result_id,gen_random_uuid() AS result_id,o.output_index,
        o.text_body,o.asset_id,o.material_id,o.transcript,o.granted_asset_id
      FROM current_batches cb
      JOIN mio_canvas_results o ON o.owner_id=$1 AND o.canvas_id=cb.source_id
        AND o.node_id=cb.node_id AND o.batch_id=cb.batch_id
      LEFT JOIN mio_assets a ON a.owner_id=o.owner_id AND a.id=o.asset_id
      WHERE (o.text_body IS NOT NULL AND cb.node_type='text')
        OR (a.state='ready' AND a.raw_key IS NOT NULL AND lower(a.content_type) LIKE cb.node_type||'/%'
          AND EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id
            AND h.holder_type='canvas:'||cb.source_id::text AND h.holder_id='result:'||o.id::text)
          AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
            AND gc.state IN ('pending','deleting','deleted')))
        OR (${legalMaterial})
        OR EXISTS(SELECT 1 FROM mio_canvas_granted_assets g WHERE g.owner_id=$1
          AND g.canvas_id=cb.canvas_id AND g.asset_id=o.granted_asset_id)
    ), batches AS (
      INSERT INTO mio_canvas_result_batches(id,owner_id,canvas_id,node_id)
      SELECT DISTINCT new_batch_id,$1,canvas_id,node_id FROM admitted RETURNING id
    ), results AS (
      INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,text_body,asset_id,material_id,transcript,granted_asset_id)
      SELECT a.result_id,$1,a.canvas_id,a.node_id,a.new_batch_id,a.output_index,a.text_body,a.asset_id,a.material_id,a.transcript,a.granted_asset_id
      FROM admitted a JOIN batches b ON b.id=a.new_batch_id RETURNING id
    ), material_holds AS (
      INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      SELECT $1,h.asset_id,'canvas:'||a.canvas_id::text,'result:'||a.result_id::text
      FROM admitted a JOIN results r ON r.id=a.result_id
      JOIN mio_asset_holders h ON h.owner_id=$1 AND h.holder_type='canvas:'||a.source_id::text
        AND h.holder_id='result:'||a.old_result_id::text
      WHERE a.material_id IS NOT NULL ORDER BY h.asset_id,a.canvas_id,a.result_id ON CONFLICT DO NOTHING
    )
    UPDATE mio_canvas_nodes n SET output_version=1,current_result_id=result.id
    FROM admitted a JOIN results result ON result.id=a.result_id
    WHERE n.owner_id=$1 AND n.canvas_id=a.canvas_id AND n.node_id=a.node_id
      AND a.old_result_id=a.current_result_id`,
    [owner, sources, canvases],
  );
  await holdCanvasResultAssets(client, owner, canvases);
}

async function copyGrants(
  client: PoolClient,
  owner: string,
  sources: readonly string[],
  canvases: readonly string[],
) {
  const copied = await client.query(
    `INSERT INTO mio_canvas_granted_assets(owner_id,canvas_id,asset_id,source_owner_id)
    SELECT $1,m.canvas_id,g.asset_id,g.source_owner_id FROM ${mapping}
    JOIN mio_canvas_granted_assets g ON g.owner_id=$1 AND g.canvas_id=m.source_id
    JOIN mio_assets a ON a.id=g.asset_id AND a.owner_id=g.source_owner_id
    JOIN mio_asset_holders holder ON holder.owner_id=a.owner_id AND holder.asset_id=a.id
      AND holder.holder_type='canvas-shared:'||m.source_id::text AND holder.holder_id=a.id::text
    WHERE a.state='ready' AND a.raw_key IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=g.source_owner_id)
      AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
        AND gc.state IN ('pending','deleting','deleted'))
      AND (EXISTS(SELECT 1 FROM mio_canvas_inputs i WHERE i.owner_id=$1 AND i.canvas_id=m.source_id
        AND i.granted_asset_id=a.id)
      OR EXISTS(
        SELECT 1 FROM mio_canvas_nodes n
        JOIN mio_canvas_results sel ON sel.id=n.current_result_id AND sel.owner_id=n.owner_id
          AND sel.canvas_id=n.canvas_id AND sel.node_id=n.node_id
        JOIN mio_canvas_results r ON r.owner_id=sel.owner_id AND r.canvas_id=sel.canvas_id
          AND r.node_id=sel.node_id AND r.batch_id=sel.batch_id AND r.granted_asset_id=a.id
        WHERE n.owner_id=$1 AND n.canvas_id=m.source_id AND NOT n.removed))`,
    [owner, sources, canvases],
  );
  if (copied.rowCount) await holdGrantedAssets(client, owner, canvases);
}

function withoutUnavailableMedia(value: unknown, assetIds: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) {
    let changed: unknown[] | undefined;
    for (const [index, child] of value.entries()) {
      const replacement = withoutUnavailableMedia(child, assetIds);
      if (replacement !== child) {
        changed ??= value.slice();
        changed[index] = replacement;
      }
    }
    return changed ?? value;
  }
  if (value === null || typeof value !== 'object') return value;
  const props = value as CanvasProps;
  let changed: Record<string, unknown> | undefined;
  for (const [key, child] of Object.entries(props)) {
    if (key === 'assetId' && typeof child === 'string' && assetIds.has(child)) {
      changed ??= { ...props };
      delete changed.assetId;
    } else {
      const replacement = withoutUnavailableMedia(child, assetIds);
      if (replacement !== child) {
        changed ??= { ...props };
        changed[key] = replacement;
      }
    }
  }
  return changed ?? value;
}

async function clearUnavailableGrantedInputs(
  client: PoolClient,
  owner: string,
  sources: readonly string[],
  canvases: readonly string[],
) {
  const { rows } = await client.query<{
    canvas_id: string;
    node_id: string;
    asset_ids: readonly string[];
    props: CanvasProps;
  }>(
    `WITH affected AS (
      SELECT m.canvas_id,i.node_id,array_agg(DISTINCT i.granted_asset_id) AS asset_ids
      FROM ${mapping} JOIN mio_canvas_inputs i ON i.owner_id=$1 AND i.canvas_id=m.source_id
      WHERE i.granted_asset_id IS NOT NULL AND NOT EXISTS(
        SELECT 1 FROM mio_canvas_granted_assets g WHERE g.owner_id=$1
          AND g.canvas_id=m.canvas_id AND g.asset_id=i.granted_asset_id)
      GROUP BY m.canvas_id,i.node_id
    ), affected_canvases AS (SELECT DISTINCT canvas_id FROM affected)
    SELECT a.*,rec.body->'props' AS props FROM affected_canvases ids
    JOIN mio_canvases c ON c.owner_id=$1 AND c.id=ids.canvas_id
    CROSS JOIN LATERAL jsonb_array_elements(c.document->'records') AS rec(body)
    JOIN affected a ON a.canvas_id=c.id AND a.node_id=rec.body->>'id'`,
    [owner, sources, canvases],
  );
  if (rows.length === 0) return;
  const patches = rows.map(({ canvas_id, node_id, asset_ids, props }) => ({
    canvas_id,
    node_id,
    props: withoutUnavailableMedia(props, new Set(asset_ids)),
  }));
  await client.query(
    `WITH patches AS (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS p(canvas_id uuid,node_id text,props jsonb)
    )
    UPDATE mio_canvases c SET document=jsonb_set(c.document,'{records}',(
      SELECT jsonb_agg(CASE WHEN p.node_id IS NULL THEN rec.body
        ELSE jsonb_set(rec.body,'{props}',p.props) END ORDER BY rec.ordinal)
      FROM jsonb_array_elements(c.document->'records') WITH ORDINALITY AS rec(body,ordinal)
      LEFT JOIN patches p ON p.canvas_id=c.id AND p.node_id=rec.body->>'id'
    )) WHERE c.owner_id=$1 AND c.id IN(SELECT canvas_id FROM patches)`,
    [owner, JSON.stringify(patches)],
  );
}

async function copyStoredCanvases(
  client: PoolClient,
  owner: string,
  projectId: string,
  sources: readonly string[],
  materialsInstalled: boolean,
): Promise<CopyContents> {
  const canvases = sources.map(() => createId());
  const identities = [owner, sources, canvases];
  await client.query(
    `INSERT INTO mio_canvases(id,owner_id,project_id,title,document)
      SELECT m.canvas_id,$1,$4,c.title,c.document FROM ${mapping}
      JOIN mio_canvases c ON c.owner_id=$1 AND c.id=m.source_id ORDER BY m.ordinal`,
    [...identities, projectId],
  );
  await client.query(
    `INSERT INTO mio_canvas_nodes(owner_id,canvas_id,node_id,node_type)
      SELECT $1,m.canvas_id,n.node_id,n.node_type FROM ${mapping}
      JOIN mio_canvas_nodes n ON n.owner_id=$1 AND n.canvas_id=m.source_id AND NOT n.removed`,
    identities,
  );
  await copyGrants(client, owner, sources, canvases);
  // Project copies can contain an unavailable grant after the physical owner's closure.
  // Drop only its saved assetId slots so the new document matches the positions that can be retained.
  await clearUnavailableGrantedInputs(client, owner, sources, canvases);
  await client.query(
    `WITH copied AS (
      INSERT INTO mio_canvas_inputs(owner_id,canvas_id,node_id,position_id,asset_id,material_id,position_order,granted_asset_id)
      SELECT $1,m.canvas_id,i.node_id,i.position_id,i.asset_id,i.material_id,i.position_order,i.granted_asset_id
      FROM ${mapping} JOIN mio_canvas_inputs i ON i.owner_id=$1 AND i.canvas_id=m.source_id
      WHERE i.granted_asset_id IS NULL OR EXISTS(SELECT 1 FROM mio_canvas_granted_assets g
        WHERE g.owner_id=$1 AND g.canvas_id=m.canvas_id AND g.asset_id=i.granted_asset_id)
      RETURNING canvas_id,position_id
    )
    INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
    SELECT $1,h.asset_id,'canvas:'||i.canvas_id::text,i.position_id FROM copied i
    JOIN ${mapping} ON m.canvas_id=i.canvas_id
    JOIN mio_asset_holders h ON h.owner_id=$1 AND h.holder_type='canvas:'||m.source_id::text
      AND h.holder_id=i.position_id ORDER BY h.asset_id,i.canvas_id,i.position_id ON CONFLICT DO NOTHING`,
    identities,
  );
  await copyActiveBatches(client, owner, sources, canvases, materialsInstalled);
  return { projectId, canvasId: canvases[0]! };
}

export async function copyOwnCanvas(
  client: PoolClient,
  owner: string,
  input: OwnCopy,
  materialsInstalled: boolean,
): Promise<CopyContents> {
  if (input.kind === 'canvasCopy') {
    const { rows } = await client.query<{ project_id: string; archived_at: Date | null }>(
      'SELECT project_id,archived_at FROM mio_canvases WHERE owner_id=$1 AND id=$2',
      [owner, input.sourceId],
    );
    const canvas = rows[0];
    if (!canvas) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
    const project = await ownedProject(client, owner, canvas.project_id);
    requireActiveProject(project);
    if (canvas.archived_at !== null) throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_ARCHIVED');
    const result = await copyStoredCanvases(
      client,
      owner,
      project.id,
      [input.sourceId],
      materialsInstalled,
    );
    await advanceCanvasOrder(client, owner, project.id);
    return result;
  }
  const project = await ownedProject(client, owner, input.sourceId);
  requireActiveProject(project);
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM mio_canvases WHERE owner_id=$1 AND project_id=$2 AND archived_at IS NULL
      ORDER BY COALESCE(sort_order,list_order)`,
    [owner, project.id],
  );
  const projectId = await insertProject(client, owner, project.name);
  return copyStoredCanvases(
    client,
    owner,
    projectId,
    rows.map(({ id }) => id),
    materialsInstalled,
  );
}
