import type { PoolClient } from 'pg';
import { handoffAssetBootstrap, lockAssetBinding } from '../../../src/asset-library/references.ts';
import type { ExpectedReferenceMedia } from '../../../src/asset-library/references.ts';
import { parseCanvasDocument, MAX_DOCUMENT_REQUEST_BYTES } from '../../../src/canvas/document.ts';
import { authorizeCanvasMedia } from '../../../src/canvas/media-bindings.ts';
import { replaceCanvasPositionHolders } from '../../../src/canvas/result-holders.ts';
import type { MediaSelection, NodeKind } from '../../../src/canvas/contracts.ts';
import type { MediaType } from '../../../src/asset-library/contracts.ts';
import type { MigrationPlan } from './load-model.ts';
import { digest } from './transform-core.ts';
import { inMediaTransaction, MigrationError, writeDomainRow, writeMapping } from './ledger.ts';

type Project = MigrationPlan['canvasProjects'][number];
type Canvas = MigrationPlan['canvases'][number];
interface Position {
  readonly id: string;
  readonly selection: MediaSelection;
  readonly mediaType: MediaType | null;
}

export function importCanvasProject(client: PoolClient, project: Project, ownerId: string) {
  return inMediaTransaction(client, () =>
    writeDomainRow(client, 'canvas_project', project, () =>
      client.query(
        `INSERT INTO mio_canvas_projects(id,owner_id,name,created_at,updated_at,archived_at)
         VALUES($1,$2,$3,COALESCE($4,now()),COALESCE($5,now()),$6)`,
        [
          project.id,
          ownerId,
          project.name,
          project.createdAt,
          project.updatedAt,
          project.archivedAt,
        ],
      ),
    ),
  );
}

function unavailable(canvas: Canvas): never {
  throw new MigrationError('MIGRATION_CANVAS_SHAPE_INVALID', 'canvas', canvas.sourceId);
}

function resultPositions(canvas: Canvas, nodes: ReadonlyMap<string, NodeKind>): Position[] {
  const positions: Position[] = [];
  const outputOwner = new Map<string, string>();
  for (const batch of canvas.batches) {
    const nodeType = nodes.get(batch.nodeId);
    if (nodeType === undefined || nodeType === 'clip') unavailable(canvas);
    for (const result of batch.outputs) {
      if (outputOwner.has(result.id)) unavailable(canvas);
      outputOwner.set(result.id, batch.nodeId);
      if (nodeType === 'text') {
        if (result.text === null || result.assetId !== null || result.materialId !== null)
          unavailable(canvas);
      } else {
        if (result.text !== null || (result.assetId === null) === (result.materialId === null))
          unavailable(canvas);
        positions.push({
          id: 'result:' + result.id,
          selection:
            result.assetId === null
              ? { materialId: result.materialId! }
              : { assetId: result.assetId },
          mediaType: nodeType,
        });
      }
    }
  }
  for (const node of canvas.nodes) {
    if (
      node.currentResultId !== null &&
      (outputOwner.get(node.currentResultId) !== node.nodeId || node.outputVersion < 1)
    )
      unavailable(canvas);
  }
  return positions;
}

async function bindCanvasPositions(
  client: PoolClient,
  ownerId: string,
  canvasId: string,
  positions: readonly Position[],
) {
  const assetIds = new Set<string>();
  const expected: ExpectedReferenceMedia[] = [];
  const materials: { id: string; selection: MediaSelection; mediaType: MediaType | null }[] = [];
  const holders: { id: string; assetIds: readonly string[] }[] = [];
  for (const position of positions) {
    const { assetId } = position.selection;
    if (assetId === undefined) {
      materials.push(position);
      continue;
    }
    assetIds.add(assetId);
    if (position.mediaType !== null) expected.push({ assetId, mediaType: position.mediaType });
    else expected.push({ assetId, mediaTypes: ['image', 'video', 'audio'] });
    holders.push({ id: position.id, assetIds: [assetId] });
  }
  await lockAssetBinding(client, ownerId, [...assetIds], expected);
  const bound = await authorizeCanvasMedia(client, ownerId, canvasId, materials, true, 'save');
  for (const [index, media] of bound.entries())
    holders.push({ id: materials[index]!.id, assetIds: media.assetIds });
  await replaceCanvasPositionHolders(client, ownerId, canvasId, holders);
  await handoffAssetBootstrap(client, ownerId, [...assetIds]);
}

async function insertCanvasBatches(client: PoolClient, canvas: Canvas, ownerId: string) {
  for (const batch of canvas.batches) {
    await client.query(
      `INSERT INTO mio_canvas_result_batches(id,owner_id,canvas_id,node_id,used_inputs,created_at)
       VALUES($1,$2,$3,$4,$5::jsonb,COALESCE($6,now()))`,
      [
        batch.id,
        ownerId,
        canvas.id,
        batch.nodeId,
        JSON.stringify(batch.usedInputs),
        batch.createdAt,
      ],
    );
    await client.query(
      `INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,
         text_body,asset_id,material_id,transcript)
       SELECT id,$1,$2,$3,$4,"outputIndex",text,"assetId","materialId",transcript
       FROM jsonb_to_recordset($5::jsonb)
         AS r(id uuid,"outputIndex" integer,text text,"assetId" uuid,"materialId" uuid,transcript text)`,
      [ownerId, canvas.id, batch.nodeId, batch.id, JSON.stringify(batch.outputs)],
    );
    await writeMapping(client, 'canvas_batch', batch, batch.id);
    for (const result of batch.outputs)
      await writeMapping(client, 'canvas_result', result, result.id);
  }
}

async function insertCanvas(client: PoolClient, canvas: Canvas, ownerId: string) {
  const parsed = parseCanvasDocument(canvas.document);
  if (
    Buffer.byteLength(JSON.stringify(parsed.document)) > MAX_DOCUMENT_REQUEST_BYTES ||
    parsed.nodes.size !== canvas.nodes.length ||
    canvas.nodes.some((node) => parsed.nodes.get(node.nodeId) !== node.nodeType)
  )
    unavailable(canvas);
  const positions = parsed.inputs.map(({ positionId, selection, mediaType }) => ({
    id: positionId,
    selection,
    mediaType,
  }));
  positions.push(...resultPositions(canvas, parsed.nodes));

  await client.query(
    `INSERT INTO mio_canvases(id,owner_id,project_id,title,revision,document,
      sort_order,created_at,updated_at,archived_at)
      VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,COALESCE($8,now()),COALESCE($9,now()),$10)`,
    [
      canvas.id,
      ownerId,
      canvas.projectId,
      canvas.title,
      canvas.revision,
      JSON.stringify(parsed.document),
      canvas.sortOrder,
      canvas.createdAt,
      canvas.updatedAt,
      canvas.archivedAt,
    ],
  );
  await bindCanvasPositions(client, ownerId, canvas.id, positions);
  await client.query(
    `INSERT INTO mio_canvas_nodes(owner_id,canvas_id,node_id,node_type,output_version,current_result_id)
     SELECT $1,$2,"nodeId","nodeType","outputVersion","currentResultId" FROM jsonb_to_recordset($3::jsonb)
       AS n("nodeId" text,"nodeType" text,"outputVersion" integer,"currentResultId" uuid)`,
    [ownerId, canvas.id, JSON.stringify(canvas.nodes)],
  );
  const inputs = parsed.inputs.map((input, order) => ({
    nodeId: input.nodeId,
    positionId: input.positionId,
    order,
    ...input.selection,
  }));
  await client.query(
    `INSERT INTO mio_canvas_inputs(owner_id,canvas_id,node_id,position_id,position_order,asset_id,material_id)
     SELECT $1,$2,"nodeId","positionId","order","assetId","materialId" FROM jsonb_to_recordset($3::jsonb)
       AS i("nodeId" text,"positionId" text,"order" integer,"assetId" uuid,"materialId" uuid)`,
    [ownerId, canvas.id, JSON.stringify(inputs)],
  );
  await insertCanvasBatches(client, canvas, ownerId);
}

export function importCanvas(client: PoolClient, canvas: Canvas, ownerId: string) {
  return inMediaTransaction(client, () =>
    writeDomainRow(client, 'canvas', { ...canvas, sourceDigest: digest(canvas) }, () =>
      insertCanvas(client, canvas, ownerId),
    ),
  );
}
