import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { CanvasError } from './contracts.ts';
import type { CopyContents } from './copy-store.ts';
import { parseCanvasDocument } from './document.ts';
import { holdGrantedAssets } from './granted-assets.ts';
import { insertCanvas, insertProject } from './project-store.ts';
import { holdCanvasResultAssets } from './result-holders.ts';
import { readShareSnapshot } from './share-view.ts';

export interface ShareImport {
  readonly kind: 'shareImport';
  readonly token: string;
  readonly sourceOwnerId: string;
  readonly sourceCanvasId: string;
}

type Snapshot = Awaited<ReturnType<typeof readShareSnapshot>>['snapshot'];

async function importNodes(
  client: PoolClient,
  owner: string,
  canvasId: string,
  snapshot: Snapshot,
  sourceOwner: string,
) {
  const compiled = parseCanvasDocument(snapshot.document);
  const foreign = sourceOwner !== owner;
  const resultAssets = snapshot.nodeStates.flatMap((node) =>
    node.outputs.flatMap((result) => ('assetId' in result ? [result.assetId] : [])),
  );
  const inputAssets = compiled.inputs.map((input) => input.selection.assetId!);
  const assets = [...new Set([...resultAssets, ...inputAssets])];
  if (foreign && assets.length > 0) {
    await client.query(
      `INSERT INTO mio_canvas_granted_assets(owner_id,canvas_id,asset_id,source_owner_id)
        SELECT $1,$2,id,$4 FROM unnest($3::uuid[]) id`,
      [owner, canvasId, assets, sourceOwner],
    );
    await holdGrantedAssets(client, owner, [canvasId]);
  }

  const nodes = snapshot.nodeStates.map((node) => ({
    node_id: node.nodeId,
    node_type: compiled.nodes.get(node.nodeId)!,
    batch_id: node.outputs.length > 0 ? createId() : null,
  }));
  const outputs = snapshot.nodeStates.flatMap((node) =>
    node.outputs.map((result) => ({
      node_id: node.nodeId,
      id: createId(),
      output_index: result.index,
      text_body: 'text' in result ? result.text : null,
      asset_id: 'assetId' in result ? result.assetId : null,
      selected: result.resultId === node.currentResultId,
    })),
  );
  await client.query(
    `WITH data AS (
        SELECT * FROM jsonb_to_recordset($3::jsonb) AS n(node_id text,node_type text,batch_id uuid)
      ), outputs AS (
        SELECT * FROM jsonb_to_recordset($4::jsonb)
          AS r(node_id text,id uuid,output_index integer,text_body text,asset_id uuid,selected boolean)
      ), nodes AS (
        INSERT INTO mio_canvas_nodes(owner_id,canvas_id,node_id,node_type,output_version,current_result_id)
        SELECT $1,$2,n.node_id,n.node_type,(r.id IS NOT NULL)::int,r.id
        FROM data n LEFT JOIN outputs r ON r.node_id=n.node_id AND r.selected RETURNING node_id
      ), batches AS (
        INSERT INTO mio_canvas_result_batches(id,owner_id,canvas_id,node_id)
        SELECT n.batch_id,$1,$2,n.node_id FROM data n JOIN nodes USING(node_id)
        WHERE n.batch_id IS NOT NULL RETURNING id,node_id
      )
      INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,text_body,asset_id,granted_asset_id)
      SELECT r.id,$1,$2,r.node_id,b.id,r.output_index,r.text_body,
        CASE WHEN NOT $5 THEN r.asset_id END,CASE WHEN $5 THEN r.asset_id END
      FROM batches b JOIN outputs r USING(node_id)`,
    [owner, canvasId, JSON.stringify(nodes), JSON.stringify(outputs), foreign],
  );
  if (compiled.inputs.length > 0) {
    await client.query(
      `WITH inserted AS (
        INSERT INTO mio_canvas_inputs(owner_id,canvas_id,node_id,position_id,asset_id,granted_asset_id,position_order)
        SELECT $1,$2,node_id,position_id,CASE WHEN NOT $6 THEN id END,
          CASE WHEN $6 THEN id END,ordinal-1
        FROM unnest($3::text[],$4::text[],$5::uuid[]) WITH ORDINALITY AS i(node_id,position_id,id,ordinal)
        RETURNING asset_id,position_id
      )
      INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      SELECT $1,asset_id,'canvas:'||$2::uuid::text,position_id FROM inserted
      WHERE asset_id IS NOT NULL ORDER BY asset_id,position_id ON CONFLICT DO NOTHING`,
      [
        owner,
        canvasId,
        compiled.inputs.map((input) => input.nodeId),
        compiled.inputs.map((input) => input.positionId),
        inputAssets,
        foreign,
      ],
    );
  }
  if (!foreign) await holdCanvasResultAssets(client, owner, [canvasId]);
}

export async function importSharedCanvas(
  client: PoolClient,
  owner: string,
  input: ShareImport,
): Promise<CopyContents> {
  // All source mutations use the same owner lock. A rotated/closed share can no longer publish.
  const { sourceCanvasId, sourceOwnerId, snapshot } = await readShareSnapshot(client, input.token);
  if (sourceCanvasId !== input.sourceCanvasId || sourceOwnerId !== input.sourceOwnerId)
    throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'SHARE_NOT_FOUND');
  const projectId = await insertProject(client, owner, snapshot.title);
  const { canvasId } = await insertCanvas(
    client,
    owner,
    projectId,
    snapshot.title,
    snapshot.document,
  );
  await importNodes(client, owner, canvasId, snapshot, sourceOwnerId);
  return { projectId, canvasId };
}
