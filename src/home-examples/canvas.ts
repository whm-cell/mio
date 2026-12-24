import type { AssetTransaction } from './contracts.ts';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { CanvasError } from '../canvas/contracts.ts';
import type { CanvasDocument } from '../canvas/contracts.ts';
import { insertCanvas, insertProject, ownedProject } from '../canvas/project-store.ts';
import { holdCanvasResultAssets } from '../canvas/result-holders.ts';
import { freezeDisplay, type DisplaySource } from './canvas-display.ts';
import type { CanvasDisplayMeta, DisplayNames, ProjectSnapshot } from './contracts.ts';

interface Canvas {
  id: string;
  title: string;
  document: CanvasDocument;
}

interface Reference {
  asset_id: string | null;
  material_id: string | null;
  source_owner_id: string;
}

interface Input extends Reference {
  canvas_id: string;
  node_id: string;
  position_id: string;
  position_order: number;
}

interface Output extends Reference {
  selected: boolean;
  output_index: number;
  text_body: string | null;
  transcript: string | null;
}

interface Node extends DisplaySource {
  outputs: Output[];
}

type Ids = ReadonlyMap<string, string>;

async function readContents(client: AssetTransaction, ownerId: string, canvasIds: string[]) {
  const args = [ownerId, canvasIds];
  const { rows: inputs } = await client.query<Input>(
    `SELECT i.canvas_id,i.node_id,i.position_id,i.position_order,i.material_id,
        COALESCE(i.asset_id,i.granted_asset_id) AS asset_id,COALESCE(g.source_owner_id,$1) AS source_owner_id
      FROM mio_canvas_inputs i
      JOIN mio_canvas_nodes n USING(owner_id,canvas_id,node_id)
      LEFT JOIN mio_canvas_granted_assets g ON g.owner_id=i.owner_id AND g.canvas_id=i.canvas_id
        AND g.asset_id=i.granted_asset_id
      WHERE i.owner_id=$1 AND i.canvas_id=ANY($2::uuid[]) AND NOT n.removed`,
    args,
  );
  // Preserve the entire selected batch (including sparse output indexes), never execution history.
  const { rows: nodes } = await client.query<Node>(
    `SELECT n.canvas_id,n.node_id,n.node_type,
        jsonb_strip_nulls(jsonb_build_object(
          'prompt', CASE n.node_type WHEN 'audio' THEN COALESCE(
            e.prepared#>'{request,text}',
            (SELECT to_jsonb(string_agg(seg.val->>'text', '' ORDER BY seg.idx))
             FROM jsonb_array_elements(e.prepared#>'{request,segments}') WITH ORDINALITY AS seg(val,idx))
          )
            WHEN 'text' THEN e.prepared->'prompt' ELSE e.prepared->'displayPrompt' END,
          'modelRef',COALESCE(e.prepared#>'{routeTarget,modelRef}', e.prepared#>'{request,modelRef}',
            e.prepared#>'{binding,modelRef}',e.prepared->'modelRef'),
          'scene',e.prepared#>'{routeTarget,sceneKey}',
          'ratio',COALESCE(e.prepared#>'{parameters,aspect_ratio}',e.prepared#>'{request,parameters,ratio}'),
          'resolution',COALESCE(e.prepared#>'{parameters,size}',e.prepared#>'{request,parameters,resolution}'),
          'quality',e.prepared#>'{parameters,quality}',
          'mode',e.prepared#>'{request,parameters,mode}',
          'duration',e.prepared#>'{request,parameters,durationSeconds}',
          'voiceJob',h.business_task_id,
          'voiceName',h.source_snapshot#>'{voiceSnapshot,name}',
          'voiceRef',e.prepared#>'{request,voiceRef}',
          'speed',e.prepared#>'{request,parameters,speed}',
          'pitch',e.prepared#>'{request,parameters,pitch}'
        )) AS display,
        COALESCE(jsonb_agg(jsonb_build_object(
          'selected',r.id=n.current_result_id,'output_index',r.output_index,
          'text_body',r.text_body,'transcript',r.transcript,'material_id',r.material_id,
          'asset_id',COALESCE(r.asset_id,r.granted_asset_id),'source_owner_id',COALESCE(g.source_owner_id,$1)
        ) ORDER BY r.output_index) FILTER (WHERE r.id IS NOT NULL),'[]') AS outputs
      FROM mio_canvas_nodes n
      LEFT JOIN mio_canvas_results selected ON selected.owner_id=n.owner_id AND selected.canvas_id=n.canvas_id
        AND selected.node_id=n.node_id AND selected.id=n.current_result_id
      LEFT JOIN mio_canvas_executions e ON e.id=selected.batch_id AND e.owner_id=n.owner_id
        AND e.canvas_id=n.canvas_id AND e.node_id=n.node_id
      LEFT JOIN mio_asset_history h ON h.owner_id=n.owner_id AND h.producer_kind='audio'
        AND h.business_task_id=e.downstream_id::text AND h.output_index=selected.output_index
      LEFT JOIN mio_canvas_result_batches b ON b.id=selected.batch_id
      LEFT JOIN mio_canvas_results r ON r.owner_id=n.owner_id AND r.canvas_id=n.canvas_id
        AND r.node_id=n.node_id AND r.batch_id=b.id
      LEFT JOIN mio_canvas_granted_assets g ON g.owner_id=r.owner_id AND g.canvas_id=r.canvas_id
        AND g.asset_id=r.granted_asset_id
      WHERE n.owner_id=$1 AND n.canvas_id=ANY($2::uuid[]) AND NOT n.removed
      GROUP BY n.owner_id,n.canvas_id,n.node_id,b.list_order,e.id,h.id ORDER BY b.list_order`,
    args,
  );
  return { inputs, nodes };
}

async function resolveReferences(
  client: AssetTransaction,
  ownerId: string,
  references: Reference[],
) {
  const assets = new Map<string, string>();
  const materialIds = new Set<string>();
  for (const ref of references) {
    if (ref.asset_id !== null) assets.set(ref.asset_id, ref.source_owner_id);
    if (ref.material_id !== null) materialIds.add(ref.material_id);
  }
  const materials = new Map<string, string>();
  if (materialIds.size) {
    const { rows } = await client.query<{ id: string; source_asset_id: string }>(
      `SELECT m.id,m.source_asset_id FROM mio_materials m
       JOIN mio_material_groups g ON g.owner_id=m.owner_id AND g.id=m.group_id
       WHERE m.owner_id=$1 AND m.id=ANY($2::uuid[]) AND m.source_asset_id IS NOT NULL
         AND m.state='active' AND g.state='ready'`,
      [ownerId, [...materialIds]],
    );
    // A supplier-only binding has no local object to freeze. Never publish a dangling reference.
    if (rows.length !== materialIds.size)
      throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'MATERIAL_NOT_FOUND');
    for (const { id, source_asset_id } of rows) {
      materials.set(id, source_asset_id);
      assets.set(source_asset_id, ownerId);
    }
  }
  return { assets, materials };
}

function copiedId(ids: Ids, source: string): string {
  const id = ids.get(source);
  if (id === undefined) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  return id;
}

// Persisted media positions use the path to the containing object, independent of its media key.
// Replacing only these keys keeps position digests stable and preserves UUIDs in ordinary text.
function copyMedia(value: unknown, materials: Ids, ids: Ids): unknown {
  if (Array.isArray(value)) return value.map((item) => copyMedia(item, materials, ids));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, child]) => {
      if (key === 'materialId') return ['assetId', copiedId(ids, materials.get(child as string)!)];
      if (key === 'assetId') return [key, copiedId(ids, child as string)];
      return [key, copyMedia(child, materials, ids)];
    }),
  );
}

function copyAsset(ref: Reference, materials: Ids, ids: Ids) {
  return copiedId(ids, ref.asset_id ?? materials.get(ref.material_id!)!);
}

async function restoreNodes(
  client: AssetTransaction,
  ownerId: string,
  canvases: Ids,
  nodes: Node[],
  materials: Ids,
  ids: Ids,
) {
  const rows = nodes.map((node, ordinal) => ({
    canvas_id: canvases.get(node.canvas_id)!,
    node_id: node.node_id,
    node_type: node.node_type,
    ordinal,
    batch_id: node.outputs.length ? createId() : null,
    outputs: node.outputs.map((output) => ({
      id: createId(),
      selected: output.selected,
      output_index: output.output_index,
      text_body: output.text_body,
      transcript: output.transcript,
      asset_id: output.text_body === null ? copyAsset(output, materials, ids) : null,
    })),
  }));
  await client.query(
    `WITH data AS (
       SELECT * FROM jsonb_to_recordset($2::jsonb)
         AS n(canvas_id uuid,node_id text,node_type text,ordinal int,batch_id uuid,outputs jsonb)
     ), outputs AS (
       SELECT n.batch_id,r.* FROM data n CROSS JOIN LATERAL jsonb_to_recordset(n.outputs)
         AS r(id uuid,selected boolean,output_index int,text_body text,transcript text,asset_id uuid)
     ), nodes AS (
       INSERT INTO mio_canvas_nodes(owner_id,canvas_id,node_id,node_type,output_version,current_result_id)
       SELECT $1,n.canvas_id,n.node_id,n.node_type,(r.id IS NOT NULL)::int,r.id
       FROM data n LEFT JOIN outputs r ON r.batch_id=n.batch_id AND r.selected
       RETURNING canvas_id,node_id
     ), batches AS (
       INSERT INTO mio_canvas_result_batches(id,owner_id,canvas_id,node_id)
       SELECT n.batch_id,$1,n.canvas_id,n.node_id FROM data n JOIN nodes USING(canvas_id,node_id)
       WHERE n.batch_id IS NOT NULL ORDER BY n.ordinal RETURNING id,canvas_id,node_id
     )
     INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,text_body,transcript,asset_id)
     SELECT r.id,$1,b.canvas_id,b.node_id,b.id,r.output_index,r.text_body,r.transcript,r.asset_id
     FROM outputs r JOIN batches b ON b.id=r.batch_id`,
    [ownerId, JSON.stringify(rows)],
  );
  await holdCanvasResultAssets(client, ownerId, [...canvases.values()]);
}

async function restoreInputs(
  client: AssetTransaction,
  ownerId: string,
  canvases: Ids,
  inputs: Input[],
  materials: Ids,
  ids: Ids,
) {
  if (!inputs.length) return;
  await client.query(
    `WITH inserted AS (
       INSERT INTO mio_canvas_inputs(owner_id,canvas_id,node_id,position_id,position_order,asset_id)
       SELECT $1,canvas_id,node_id,position_id,position_order,asset_id
       FROM unnest($2::uuid[],$3::text[],$4::text[],$5::int[],$6::uuid[])
         AS i(canvas_id,node_id,position_id,position_order,asset_id)
       RETURNING canvas_id,position_id,asset_id
     )
     INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
     SELECT $1,asset_id,'canvas:'||canvas_id::text,position_id FROM inserted
     ORDER BY asset_id,canvas_id,position_id`,
    [
      ownerId,
      inputs.map((input) => canvases.get(input.canvas_id)),
      inputs.map((input) => input.node_id),
      inputs.map((input) => input.position_id),
      inputs.map((input) => input.position_order),
      inputs.map((input) => copyAsset(input, materials, ids)),
    ],
  );
}

/** The caller holds a consistent source transaction. Restore uses only the captured rows. */
export async function snapshotCanvas(
  client: AssetTransaction,
  ownerId: string,
  projectId: string,
  names: DisplayNames = {},
): Promise<ProjectSnapshot> {
  const { name } = await ownedProject(client, ownerId, projectId);
  const { rows } = await client.query<Canvas>(
    `SELECT id,title,document FROM mio_canvases
     WHERE owner_id=$1 AND project_id=$2 AND archived_at IS NULL ORDER BY COALESCE(sort_order,list_order)`,
    [ownerId, projectId],
  );
  const { inputs, nodes } = await readContents(
    client,
    ownerId,
    rows.map(({ id }) => id),
  );
  const display = await freezeDisplay(ownerId, rows, nodes, names);
  const { assets, materials } = await resolveReferences(client, ownerId, [
    ...inputs,
    ...nodes.flatMap((node) => node.outputs),
  ]);
  return {
    name,
    assets,
    coverId: null,
    voiceBindings: {},
    async restore(target, owner, ids) {
      const project = await insertProject(target, owner, name);
      const canvases = new Map<string, string>();
      const canvasDisplayMeta: CanvasDisplayMeta = {};
      for (const row of rows) {
        const document = copyMedia(row.document, materials, ids) as CanvasDocument;
        const { canvasId } = await insertCanvas(target, owner, project, row.title, document);
        canvases.set(row.id, canvasId);
        const meta = display[row.id];
        if (meta) canvasDisplayMeta[canvasId] = meta;
      }
      await restoreNodes(target, owner, canvases, nodes, materials, ids);
      await restoreInputs(target, owner, canvases, inputs, materials, ids);
      return { projectId: project, canvasDisplayMeta };
    },
  };
}
