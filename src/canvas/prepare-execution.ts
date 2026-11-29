import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { replaceAssetHolders } from '../asset-library/references.ts';
import { CanvasError, invalidBody } from './contracts.ts';
import type { ExecutionInput, FrozenSource, PreparedExecution } from './execution-contracts.ts';
import { authorizeCanvasMedia } from './media-bindings.ts';

export async function readExecutionSources(
  client: PoolClient,
  owner: string,
  canvasId: string,
  nodeId: string,
  videoOrder: boolean,
): Promise<readonly FrozenSource[]> {
  // Video source arrays use field-local binding orders. Preserve the editor's ordering across fields.
  const { rows } = await client.query<
    Omit<FrozenSource, 'resultId'> & { resultId: string | null; oversized: boolean }
  >(
    `SELECT n.node_id AS "nodeId",n.current_result_id AS "resultId",n.output_version AS "outputVersion",
      CASE WHEN COALESCE(sum(octet_length(r.text_body)) OVER (),0)<=$4 THEN r.text_body END AS text,
      COALESCE(sum(octet_length(r.text_body)) OVER (),0)>$4 AS oversized,
      r.asset_id AS "assetId",r.material_id AS "materialId",n.node_type AS "nodeType"
      FROM mio_canvases c
      LEFT JOIN LATERAL (
        SELECT jsonb_object_agg(i.source_id,jsonb_build_array(i.rank,i.position) ORDER BY i.rank DESC) AS sources
        FROM (
          SELECT value->'props' AS props FROM jsonb_array_elements(c.document->'records')
          WHERE $5 AND value->>'id'=$3 LIMIT 1
        ) target CROSS JOIN LATERAL (
          SELECT source_id,0 AS rank,ordinal AS position
            FROM jsonb_array_elements_text(target.props->'videoSourceIds') WITH ORDINALITY v(source_id,ordinal)
          UNION ALL
          SELECT source_id,1,ordinal
            FROM jsonb_array_elements_text(target.props->'textSourceIds') WITH ORDINALITY t(source_id,ordinal)
          UNION ALL
          SELECT item->>'sourceId',2,(item->>'slot')::integer
            FROM jsonb_array_elements(target.props->'referenceInputs') item
        ) i
      ) target ON true
      CROSS JOIN LATERAL jsonb_array_elements(c.document->'businessBindings')
        WITH ORDINALITY b(edge,ord)
      JOIN mio_canvas_nodes n ON n.owner_id=c.owner_id AND n.canvas_id=c.id AND n.node_id=b.edge->>'fromId' AND NOT n.removed
      LEFT JOIN mio_canvas_results r ON r.owner_id=n.owner_id AND r.canvas_id=n.canvas_id
        AND r.node_id=n.node_id AND r.id=n.current_result_id
      CROSS JOIN LATERAL (SELECT target.sources->n.node_id AS position) s
      WHERE c.owner_id=$1 AND c.id=$2 AND b.edge->>'toId'=$3 AND (b.edge->>'enabled')::boolean
      ORDER BY (s.position->>0)::integer,(s.position->>1)::bigint,(b.edge->>'order')::integer,b.ord`,
    [owner, canvasId, nodeId, 2 * 1024 * 1024, videoOrder],
  );
  return rows.map(({ resultId, oversized, ...source }) => {
    if (oversized)
      throw new CanvasError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'CANVAS_EXECUTION_SNAPSHOT_TOO_LARGE');
    if (resultId === null) throw new CanvasError(HTTP_STATUS.CONFLICT, 'UPSTREAM_RESULT_REQUIRED');
    return { resultId, ...source };
  });
}

export function visibleImagePrompt(
  prepared: Extract<PreparedExecution, { selectedSlots: readonly unknown[] }>,
): string {
  return [
    ...(prepared.displayPrompt === null ? [] : [prepared.displayPrompt]),
    ...prepared.sources.flatMap((source) => (source.text === null ? [] : [source.text])),
  ].join('\n\n');
}

export async function prepareImage(
  client: PoolClient,
  owner: string,
  canvasId: string,
  executionId: string,
  input: Extract<ExecutionInput, { operation: 'image.generate' | 'image.edit' | 'image.outpaint' }>,
  sources: readonly FrozenSource[],
  materialsInstalled: boolean,
): Promise<PreparedExecution> {
  if (sources.some((source) => source.materialId !== null))
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_IMAGE_REFERENCE_UNSUPPORTED');
  const operation =
    input.operation === 'image.outpaint'
      ? 'outpaint'
      : input.operation === 'image.edit'
        ? 'edit'
        : 'generate';
  const { imageAssetId, imageAssetIds, maskAssetId, prompt, ...options } = input.parameters;
  const savedInputs = (
    await client.query<{
      position_id: string;
      asset_id: string | null;
      material_id: string | null;
    }>(
      `SELECT position_id,asset_id,material_id FROM mio_canvas_inputs WHERE owner_id=$1 AND canvas_id=$2 AND node_id=$3
        ORDER BY position_order`,
      [owner, canvasId, input.nodeId],
    )
  ).rows;
  if (savedInputs.some((slot) => slot.material_id !== null))
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_IMAGE_REFERENCE_UNSUPPORTED');

  const explicit = imageAssetIds ?? (imageAssetId === undefined ? [] : [imageAssetId]);
  if (explicit.length > 0 || maskAssetId !== undefined) {
    const authored = maskAssetId === undefined ? explicit : [...explicit, maskAssetId];
    await authorizeCanvasMedia(
      client,
      owner,
      canvasId,
      authored.map((assetId) => ({
        selection: { assetId },
        mediaType: 'image',
      })),
      materialsInstalled,
    );
  }

  // The source positions stay distinct. The image admission API accepts each underlying ID once.
  const references = [
    ...new Set([
      ...sources.flatMap((source) => (source.assetId === null ? [] : [source.assetId])),
      ...savedInputs.flatMap(({ asset_id }) => (asset_id === null ? [] : [asset_id])),
      ...explicit,
    ]),
  ];
  if (!prompt?.trim() && !sources.some((source) => source.text?.trim())) invalidBody();
  const inputAssetIds = maskAssetId === undefined ? references : [...references, maskAssetId];
  if (inputAssetIds.length > 0)
    await replaceAssetHolders(client, owner, [
      { type: 'canvas_execution', id: executionId, assetIds: inputAssetIds },
    ]);
  return {
    operation: input.operation,
    modelRef: input.modelRef,
    displayPrompt: prompt ?? null,
    parameters: {
      ...options,
      operation,
      ...(references.length === 0 ? {} : { imageAssetIds: references }),
      ...(maskAssetId === undefined ? {} : { maskAssetId }),
    },
    sources,
    selectedSlots: savedInputs.flatMap(({ position_id, asset_id }) =>
      asset_id === null ? [] : [{ positionId: position_id, assetId: asset_id }],
    ),
    inputAssetIds,
  };
}
