import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import type { MediaType } from '../asset-library/contracts.ts';
import { CanvasError } from './contracts.ts';
import type { CanvasDocument } from './contracts.ts';
import { emptyCanvasDocument } from './document.ts';
import { enqueueCanvasDerivatives } from './media-bindings.ts';
import type { CanvasStore } from './store.ts';
import { holdCanvasResultAssets } from './result-holders.ts';

export type ImportItem =
  | { readonly type: 'history'; readonly historyId: string }
  | { readonly type: 'libraryItem'; readonly libraryItemId: string };

export interface ProjectImport {
  readonly requestId: string;
  readonly projectName: string;
  readonly items: readonly ImportItem[];
}

async function importAssets(client: PoolClient, owner: string, items: readonly ImportItem[]) {
  const { rows } = await client.query<{
    state: 'active' | 'recycled' | 'purged' | null;
    asset_id: string | null;
    media_type: MediaType | null;
    available: boolean;
    transcript: string | null;
  }>(
    `SELECT COALESCE(h.state,i.state) AS state,COALESCE(h.asset_id,i.asset_id) AS asset_id,
      COALESCE(h.media_type,i.media_type) AS media_type,COALESCE(h.transcript,i.transcript) AS transcript,
      a.id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc
        WHERE gc.object_key=a.raw_key AND gc.state IN ('pending','deleting','deleted')) AS available
    FROM unnest($2::text[],$3::uuid[]) WITH ORDINALITY selection(kind,id,ordinal)
    LEFT JOIN mio_asset_history h ON selection.kind='history' AND h.owner_id=$1 AND h.id=selection.id
    LEFT JOIN mio_personal_items i ON selection.kind='libraryItem' AND i.owner_id=$1 AND i.id=selection.id
    LEFT JOIN mio_assets a ON a.owner_id=$1 AND a.id=COALESCE(h.asset_id,i.asset_id) AND a.state='ready'
      AND a.raw_key IS NOT NULL AND lower(a.content_type) LIKE COALESCE(h.media_type,i.media_type)||'/%'
    ORDER BY selection.ordinal`,
    [
      owner,
      items.map((item) => item.type),
      items.map((item) => (item.type === 'history' ? item.historyId : item.libraryItemId)),
    ],
  );
  return rows.map((row) => {
    if (row.state === 'recycled')
      throw new CanvasError(HTTP_STATUS.CONFLICT, 'IMPORT_ITEM_NOT_ACTIVE');
    if (
      row.state !== 'active' ||
      !row.available ||
      row.asset_id === null ||
      row.media_type === null
    )
      throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'IMPORT_ITEM_NOT_FOUND');
    return {
      node_id: createId(),
      batch_id: createId(),
      result_id: createId(),
      asset_id: row.asset_id,
      media_type: row.media_type,
      transcript: row.transcript,
    };
  });
}

export async function importCanvasProject(
  store: CanvasStore,
  client: PoolClient,
  owner: string,
  input: ProjectImport,
) {
  const nodes = await importAssets(client, owner, input.items);
  const document: CanvasDocument = {
    ...emptyCanvasDocument,
    records: nodes.map((row, index) => ({
      id: row.node_id,
      type: 'free-canvas-node',
      x: (index % 4) * 320,
      y: Math.floor(index / 4) * 240,
      props: { nodeType: row.media_type },
    })),
  };
  const { projectId, firstCanvasId: canvasId } = await store.createProject(
    client,
    owner,
    input.projectName,
    document,
  );
  await client.query(
    `WITH input AS (
      SELECT * FROM jsonb_to_recordset($3::jsonb)
        AS i(node_id text,batch_id uuid,result_id uuid,asset_id uuid,media_type text,transcript text)
    ), nodes AS (
      INSERT INTO mio_canvas_nodes(owner_id,canvas_id,node_id,node_type,output_version,current_result_id)
      SELECT $1,$2,node_id,media_type,1,result_id FROM input RETURNING node_id
    ), batches AS (
      INSERT INTO mio_canvas_result_batches(id,owner_id,canvas_id,node_id)
      SELECT input.batch_id,$1,$2,input.node_id FROM input JOIN nodes USING(node_id) RETURNING id
    )
    INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,asset_id,transcript)
    SELECT input.result_id,$1,$2,input.node_id,batches.id,0,input.asset_id,input.transcript
    FROM input JOIN batches ON batches.id=input.batch_id`,
    [owner, canvasId, JSON.stringify(nodes)],
  );
  try {
    await holdCanvasResultAssets(client, owner, [canvasId]);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      error.code === 'P0001' &&
      error.message === 'ASSET_GC_CLOSED'
    )
      throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'IMPORT_ITEM_NOT_FOUND');
    throw error;
  }
  await enqueueCanvasDerivatives(
    client,
    owner,
    nodes.filter((row) => row.media_type === 'video').map((row) => row.asset_id),
  );
  return {
    projectId,
    canvasId,
    inputToNode: input.items.map((item, index) => ({ ...item, nodeId: nodes[index]!.node_id })),
  };
}
