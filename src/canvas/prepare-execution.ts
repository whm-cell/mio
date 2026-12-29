import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { formatDataBlock } from '../prompts/envelope.ts';
import type { UsedInput } from './contracts.ts';
import { CanvasError, invalidBody, requireProcessableCanvasMedia } from './contracts.ts';
import { topLevelInputPositionId } from './document.ts';
import type {
  ExecutionInput,
  FrozenSource,
  PreparedExecution,
  RemoteImageOperation,
} from './execution-contracts.ts';
import { authorizeCanvasMedia } from './media-bindings.ts';
import type { CanvasRow } from './rows.ts';
import type { ImageRouteTarget } from '../generations/image/execution.ts';

// Bound the aggregate before materializing potentially hundreds of large results in the app.
export function executionTextSQL(includeText: boolean) {
  const limit = 2 * 1024 * 1024;
  return `${includeText ? `CASE WHEN COALESCE(sum(octet_length(r.text_body)) OVER (),0)<=${limit} THEN r.text_body END` : 'NULL::text'} AS text,
      COALESCE(sum(octet_length(r.text_body)) OVER (),0)>${limit} AS oversized`;
}

export function executionSnapshotTooLarge(): never {
  throw new CanvasError(
    HTTP_STATUS.PAYLOAD_TOO_LARGE,
    'CANVAS_EXECUTION_SNAPSHOT_TOO_LARGE',
    undefined,
    {
      publicMessage: '关联的上游文本总大小超出 2MB 上限，请减少连线或精简文本',
    },
  );
}

export async function readExecutionSources(
  client: Pick<PoolClient, 'query'>,
  owner: string,
  canvasId: string,
  nodeId: string,
  videoOrder: boolean,
  includeText = true,
  textOnly = false,
): Promise<readonly FrozenSource[]> {
  // Video source arrays use field-local binding orders. Preserve the editor's ordering across fields.
  const { rows } = await client.query<
    Omit<FrozenSource, 'resultId'> & {
      resultId: string | null;
      oversized: boolean;
      granted: boolean;
    }
  >(
    `SELECT n.node_id AS "nodeId",n.current_result_id AS "resultId",n.output_version AS "outputVersion",
      ${executionTextSQL(includeText)},
      r.asset_id AS "assetId",r.material_id AS "materialId",n.node_type AS "nodeType",
      r.granted_asset_id IS NOT NULL AS granted
      FROM mio_canvases c
      LEFT JOIN LATERAL (
        SELECT jsonb_object_agg(i.source_id,jsonb_build_array(i.rank,i.position) ORDER BY i.rank DESC) AS sources
        FROM (
          SELECT value->'props' AS props FROM jsonb_array_elements(c.document->'records')
          WHERE $4 AND value->>'id'=$3 LIMIT 1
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
        AND (NOT $5 OR n.node_type='text')
      ORDER BY (s.position->>0)::integer,(s.position->>1)::bigint,(b.edge->>'order')::integer,b.ord`,
    [owner, canvasId, nodeId, videoOrder, textOnly],
  );
  requireProcessableCanvasMedia(rows.some((source) => source.granted));
  return rows.map(
    ({ resultId, oversized, nodeId, nodeType, outputVersion, text, assetId, materialId }) => {
      if (oversized) executionSnapshotTooLarge();
      if (resultId === null)
        throw new CanvasError(HTTP_STATUS.CONFLICT, 'UPSTREAM_RESULT_REQUIRED');
      return { resultId, nodeId, nodeType, outputVersion, text, assetId, materialId };
    },
  );
}

export function visibleImagePrompt(
  prepared: Extract<PreparedExecution, { selectedSlots: readonly unknown[] }>,
): string {
  return [
    ...(prepared.displayPrompt === null ? [] : [prepared.displayPrompt]),
    ...prepared.sources.flatMap((source) => (source.text === null ? [] : [source.text])),
  ].join('\n\n');
}

export function canvasMediaPrompts(authored: string | null, sources: readonly FrozenSource[]) {
  const userText = authored === null ? [] : [authored];
  const modelText = [...userText];
  for (const { text, nodeId } of sources) {
    if (text === null) continue;
    userText.push(text);
    modelText.push(formatDataBlock(nodeId, text));
  }
  return {
    displayPrompt: userText.join('\n\n'),
    providerPrompt: modelText.join('\n\n'),
  };
}

export function canvasGenerationHistory(
  canvas: CanvasRow,
  input: Pick<ExecutionInput, 'nodeId' | 'operation'> &
    ({ readonly modelRef: string } | { readonly routeTarget: ImageRouteTarget }),
  usedInputs: readonly UsedInput[],
  sourceLabel: string,
) {
  const route =
    'routeTarget' in input
      ? input.routeTarget
      : { kind: 'model' as const, modelRef: input.modelRef };
  return {
    context: { projectId: canvas.project_id, contextType: 'canvas', contextId: canvas.id },
    sourceLabel,
    sourceSnapshot: {
      canvasTitle: canvas.title,
      context: { type: 'canvas', id: canvas.id },
      projectId: canvas.project_id,
      nodeId: input.nodeId,
      operation: input.operation,
      ...(route.kind === 'model' ? { modelRef: route.modelRef } : { sceneKey: route.sceneKey }),
      usedInputs,
    },
  };
}

export function isExplicitMaskedImageEdit(input: ExecutionInput): boolean {
  return (
    input.operation === 'image.erase' ||
    (input.operation === 'image.edit' &&
      input.parameters.maskAssetId !== undefined &&
      (input.parameters.imageAssetId !== undefined ||
        (input.parameters.imageAssetIds?.length ?? 0) > 0))
  );
}

export async function prepareImage(
  client: PoolClient,
  owner: string,
  canvasId: string,
  input: Extract<ExecutionInput, { operation: RemoteImageOperation }>,
  sources: readonly FrozenSource[],
  materialsInstalled: boolean,
): Promise<Extract<PreparedExecution, { routeTarget: ImageRouteTarget }>> {
  if (sources.some((source) => source.materialId !== null))
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_IMAGE_REFERENCE_UNSUPPORTED');
  const erase = input.operation === 'image.erase';
  const outpaint = input.operation === 'image.outpaint';
  const operation = erase || input.operation === 'image.edit' ? 'edit' : 'generate';
  const { imageAssetId, imageAssetIds, maskAssetId, prompt, ...options } = input.parameters;
  const dedicatedScene = input.operation === 'image.smart_upscale' || outpaint;
  const explicitSourceOnly = dedicatedScene || isExplicitMaskedImageEdit(input);
  const savedInputs =
    input.operation === 'image.edit' && !explicitSourceOnly
      ? (
          await client.query<{
            position_id: string;
            asset_id: string | null;
            material_id: string | null;
            granted_asset_id: string | null;
          }>(
            `SELECT position_id,asset_id,material_id,granted_asset_id FROM mio_canvas_inputs
             WHERE owner_id=$1 AND canvas_id=$2 AND node_id=$3 AND position_id <> $4
             ORDER BY position_order`,
            [owner, canvasId, input.nodeId, topLevelInputPositionId(input.nodeId)],
          )
        ).rows
      : [];
  requireProcessableCanvasMedia(savedInputs.some((slot) => slot.granted_asset_id !== null));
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
  const references = explicitSourceOnly
    ? explicit
    : [
        ...new Set([
          ...sources.flatMap((source) => (source.assetId === null ? [] : [source.assetId])),
          ...savedInputs.flatMap(({ asset_id }) => (asset_id === null ? [] : [asset_id])),
          ...explicit,
        ]),
      ];
  if (!erase && !outpaint && !prompt?.trim() && !sources.some((source) => source.text?.trim()))
    invalidBody('请填写图片提示词或连接包含文本的上游节点');
  const inputAssetIds = maskAssetId === undefined ? references : [...references, maskAssetId];
  return {
    operation: input.operation,
    routeTarget: input.routeTarget,
    displayPrompt: prompt ?? null,
    parameters: {
      ...options,
      ...(dedicatedScene ? {} : { operation }),
      ...(erase ? { maskMode: 'erase' } : {}),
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
