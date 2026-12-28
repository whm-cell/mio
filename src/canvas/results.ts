import type { Pool, PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import {
  businessHolderType,
  handoffAssetBootstrap,
  replaceAssetHolders,
  replaceBusinessAssetReference,
} from '../asset-library/references.ts';
import type { AppendResult, ResultBatch, SelectResult, UsedInput } from './contracts.ts';
import { CanvasError, invalidBody } from './contracts.ts';
import type { ExecutionOutput, ExecutionRow } from './execution-contracts.ts';
import { authorizeCanvasMedia, enqueueCanvasDerivatives } from './media-bindings.ts';
import type { NodeRow, ResultRow } from './rows.ts';
import { resultJsonSQL, resultView } from './rows.ts';
import { ownedCanvas, ownedNode, requireActive } from './store.ts';

export async function readNodeResults(pool: Pool, owner: string, canvasId: string, nodeId: string) {
  const row = (
    await pool.query<{
      node_id: string | null;
      output_version: number;
      current_result_id: string | null;
      batches: readonly ResultBatch[];
    }>(
      `SELECT n.node_id,n.output_version,n.current_result_id,COALESCE((
        SELECT jsonb_agg(jsonb_build_object('batchId',b.id,'usedInputs',b.used_inputs,
          'createdAt',to_char(b.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'outputs',COALESCE((
            SELECT jsonb_agg(${resultJsonSQL} ORDER BY r.output_index)
            FROM mio_canvas_results r WHERE r.owner_id=b.owner_id AND r.canvas_id=b.canvas_id
              AND r.node_id=b.node_id AND r.batch_id=b.id
          ),'[]'::jsonb)) ORDER BY b.list_order)
        FROM mio_canvas_result_batches b WHERE b.owner_id=c.owner_id AND b.canvas_id=c.id AND b.node_id=n.node_id
      ),'[]'::jsonb) AS batches
      FROM mio_canvases c LEFT JOIN mio_canvas_nodes n ON n.owner_id=c.owner_id AND n.canvas_id=c.id AND n.node_id=$3 AND NOT n.removed
      WHERE c.owner_id=$1 AND c.id=$2`,
      [owner, canvasId, nodeId],
    )
  ).rows[0];
  if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
  if (row.node_id === null) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'NODE_NOT_FOUND');
  return {
    nodeId: row.node_id,
    currentResultId: row.current_result_id,
    outputVersion: row.output_version,
    batches: row.batches,
  };
}

function requireResultTarget(
  node: NodeRow,
  expected: number,
): asserts node is NodeRow & { node_type: Exclude<NodeRow['node_type'], 'clip'> } {
  if (node.node_type === 'clip') invalidBody();
  if (node.output_version !== expected)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'OUTPUT_VERSION_CONFLICT');
}

async function setCurrent(
  client: PoolClient,
  owner: string,
  canvasId: string,
  node: NodeRow,
  result: ResultRow,
  source: 'manual' | 'generation',
) {
  const outputVersion =
    result.id === node.current_result_id
      ? node.output_version
      : (
          await client.query<{ output_version: number }>(
            `UPDATE mio_canvas_nodes SET current_result_id=$4,output_version=output_version+1
        WHERE owner_id=$1 AND canvas_id=$2 AND node_id=$3 RETURNING output_version`,
            [owner, canvasId, node.node_id, result.id],
          )
        ).rows[0]!.output_version;
  if (source === 'manual' && result.id !== node.current_result_id)
    await client.query(
      'UPDATE mio_canvases SET updated_at=clock_timestamp() WHERE owner_id=$1 AND id=$2',
      [owner, canvasId],
    );
  return {
    nodeId: node.node_id,
    currentResultId: result.id,
    currentResult: resultView(result),
    outputVersion,
    usedInputs: result.used_inputs,
  };
}

export async function appendManualResult(
  client: PoolClient,
  owner: string,
  canvasId: string,
  nodeId: string,
  input: AppendResult,
  materialsInstalled: boolean,
) {
  requireActive(await ownedCanvas(client, owner, canvasId));
  const node = await ownedNode(client, owner, canvasId, nodeId);
  requireResultTarget(node, input.expectedOutputVersion);
  const value = input.value;
  const resultId = createId();
  let grantedAssetId: string | null = null;
  if ('text' in value) {
    if (node.node_type !== 'text') invalidBody();
  } else {
    if (node.node_type === 'text') invalidBody();
    const [media] = await authorizeCanvasMedia(
      client,
      owner,
      canvasId,
      [{ selection: value, mediaType: node.node_type }],
      materialsInstalled,
      'save',
    );
    grantedAssetId = media!.grantedAssetId ?? null;
    if (media!.assetIds.length > 0)
      await replaceBusinessAssetReference(client, owner, {
        context: { type: 'canvas', id: canvasId },
        positionId: 'result:' + resultId,
        assetIds: media!.assetIds,
      });
    if (media!.bootstrapAssetId !== null)
      await handoffAssetBootstrap(client, owner, [media!.bootstrapAssetId], { ownerLocked: true });
    if (media!.uploadedVideoId !== null)
      await enqueueCanvasDerivatives(client, owner, [media!.uploadedVideoId]);
  }

  const batchId = createId();
  const usedInputs: readonly UsedInput[] = [];
  const createdAt = (
    await client.query<{ created_at: Date }>(
      `INSERT INTO mio_canvas_result_batches(id,owner_id,canvas_id,node_id)
        VALUES($1,$2,$3,$4) RETURNING created_at`,
      [batchId, owner, canvasId, nodeId],
    )
  ).rows[0]!.created_at.toISOString();
  const result = (
    await client.query<Omit<ResultRow, 'used_inputs'>>(
      `INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,text_body,asset_id,material_id,granted_asset_id,transcript)
        VALUES($1,$2,$3,$4,$5,0,$6,$7,$8,$9,
          CASE WHEN $10::boolean AND ($7::uuid IS NOT NULL OR $9::uuid IS NOT NULL) THEN COALESCE(
            (SELECT r.transcript FROM mio_canvas_results r
              JOIN mio_canvases src ON src.owner_id=r.owner_id AND src.id=r.canvas_id
              JOIN mio_canvases dst ON dst.owner_id=src.owner_id AND dst.project_id=src.project_id
              WHERE r.owner_id=$2 AND dst.id=$3 AND dst.archived_at IS NULL AND src.archived_at IS NULL
                AND (r.asset_id=$7 OR (r.canvas_id=$3 AND r.granted_asset_id=$9))
                AND r.transcript IS NOT NULL ORDER BY r.id LIMIT 1),
            (SELECT transcript FROM mio_asset_history
              WHERE owner_id=$2 AND asset_id=$7 AND state='active' AND transcript IS NOT NULL
              ORDER BY completed_at DESC NULLS LAST,history_seq DESC LIMIT 1),
            (SELECT transcript FROM mio_personal_items
              WHERE owner_id=$2 AND asset_id=$7 AND state='active' AND transcript IS NOT NULL
              ORDER BY id DESC LIMIT 1)
          ) END)
        RETURNING id,output_index,text_body,COALESCE(asset_id,granted_asset_id) AS asset_id,material_id,transcript`,
      [
        resultId,
        owner,
        canvasId,
        nodeId,
        batchId,
        'text' in value ? value.text : null,
        'text' in value || grantedAssetId !== null ? null : (value.assetId ?? null),
        'text' in value ? null : (value.materialId ?? null),
        grantedAssetId,
        node.node_type === 'audio',
      ],
    )
  ).rows[0]!;
  const state = await setCurrent(
    client,
    owner,
    canvasId,
    node,
    {
      ...result,
      used_inputs: usedInputs,
    },
    'manual',
  );
  return {
    ...state,
    batch: {
      batchId,
      usedInputs,
      createdAt,
      outputs: [state.currentResult],
    },
  };
}

export async function selectCurrentResult(
  client: PoolClient,
  owner: string,
  canvasId: string,
  nodeId: string,
  input: SelectResult,
) {
  requireActive(await ownedCanvas(client, owner, canvasId));
  const node = await ownedNode(client, owner, canvasId, nodeId);
  requireResultTarget(node, input.expectedOutputVersion);
  const result = (
    await client.query<ResultRow>(
      `SELECT r.id,r.output_index,r.text_body,COALESCE(r.asset_id,r.granted_asset_id) AS asset_id,r.material_id,r.transcript,b.used_inputs
        FROM mio_canvas_results r JOIN mio_canvas_result_batches b ON b.id=r.batch_id
        WHERE r.owner_id=$1 AND r.canvas_id=$2 AND r.node_id=$3 AND r.id=$4`,
      [owner, canvasId, nodeId, input.resultId],
    )
  ).rows[0];
  if (!result) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'RESULT_NOT_FOUND');
  return setCurrent(client, owner, canvasId, node, result, 'manual');
}

/** A recovered image task can add missing original indexes without changing existing result IDs. */
export async function appendExecutionBatch(
  client: PoolClient,
  execution: ExecutionRow,
  outputs: readonly ExecutionOutput[],
  destination?: { node: NodeRow; expectedOutputVersion: number },
) {
  const { owner_id: owner, canvas_id: canvasId } = execution;
  const nodeId = destination?.node.node_id ?? execution.node_id;
  const node =
    destination?.node ??
    (
      await client.query<NodeRow>(
        `SELECT node_id,node_type,current_result_id,output_version,generation FROM mio_canvas_nodes
        WHERE owner_id=$1 AND canvas_id=$2 AND node_id=$3 AND NOT removed`,
        [owner, canvasId, nodeId],
      )
    ).rows[0];
  if (!node || (!destination && node.generation !== execution.node_generation)) return [];

  await client.query(
    `INSERT INTO mio_canvas_result_batches(id,owner_id,canvas_id,node_id,used_inputs)
      VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(id) DO NOTHING`,
    [execution.id, owner, canvasId, nodeId, JSON.stringify(execution.used_inputs)],
  );
  const added = (
    await client.query<Omit<ResultRow, 'used_inputs'>>(
      `INSERT INTO mio_canvas_results(id,owner_id,canvas_id,node_id,batch_id,output_index,asset_id,text_body,transcript)
        SELECT id,$1,$2,$3,$4,ordinal,asset,body,transcript
        FROM unnest($5::uuid[],$6::integer[],$7::uuid[],$8::text[],$9::text[]) o(id,ordinal,asset,body,transcript)
        ON CONFLICT(owner_id,canvas_id,node_id,batch_id,output_index) DO NOTHING
        RETURNING id,output_index,asset_id,text_body,material_id,transcript`,
      [
        owner,
        canvasId,
        nodeId,
        execution.id,
        outputs.map(() => createId()),
        outputs.map((output) => output.index),
        outputs.map((output) => ('assetId' in output ? output.assetId : null)),
        outputs.map((output) => ('text' in output ? output.text : null)),
        outputs.map((output) => ('assetId' in output ? (output.transcript ?? null) : null)),
      ],
    )
  ).rows;
  if (added.length === 0) return [];
  const work = { type: 'canvas', id: canvasId } as const;
  const holderType = businessHolderType(work);
  const holds = added.flatMap((row) =>
    row.asset_id === null
      ? []
      : [
          {
            type: holderType,
            id: 'result:' + row.id,
            assetIds: [row.asset_id],
          },
        ],
  );
  if (holds.length > 0)
    await replaceAssetHolders(client, owner, holds, undefined, { work, ownerLocked: true });
  const results = added
    .sort((left, right) => left.output_index - right.output_index)
    .map((row) => ({ ...row, used_inputs: execution.used_inputs }));
  if (
    node.output_version ===
    (destination?.expectedOutputVersion ?? execution.expected_output_version)
  )
    await setCurrent(client, owner, canvasId, node, results[0]!, 'generation');
  return results.map(resultView);
}
