import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { bindLibraryReference } from '../asset-library/store.ts';
import {
  IMAGE_MAX_MESSAGE_BYTES,
  IMAGE_MAX_REFERENCE_BYTES,
  IMAGE_MAX_TOTAL_REFERENCE_BYTES,
} from '../generations/contracts.ts';
import type { ImageRequestParameters } from '../generations/contracts.ts';
import { CanvasError } from './contracts.ts';
import type { canvasExecutionInput } from './execution-input.ts';

type Record = {
  id: string;
  type: string;
  props: {
    nodeType?: string;
    prompt?: string;
    textSourceIds?: string[];
    imageSourceIds?: string[];
    videoSourceIds?: string[];
    audioSourceIds?: string[];
    referenceInputs?: { sourceId: string; slot: number }[];
  };
};
type Position = {
  nodeId: string;
  role: 'prompt' | 'material' | 'reference';
  slot?: number;
  wireIndex?: number;
};
type Source = {
  node_id: string;
  instance_id: string;
  node_type: string;
  output_version: string;
  active: boolean;
  result_id: string | null;
  result_type: string | null;
  asset_id: string | null;
  text_bytes: number | null;
  held: boolean;
  content_type: string | null;
  size_bytes: string | null;
  ready: boolean;
  raw_key: string | null;
};
const unavailable = () => new CanvasError(HTTP_STATUS.CONFLICT, 'EXECUTION_INPUT_UNAVAILABLE');

/** Caller holds the actual canvas UPDATE lock; all selected outputs are frozen before admission. */
export async function freezeCanvasImageInput(
  client: PoolClient,
  owner: string,
  canvas: string,
  execution: string,
  document: { records: Record[] },
  input: ReturnType<typeof canvasExecutionInput>,
) {
  const target = document.records.find(
    (r) => r.id === input.nodeId && r.type === 'free-canvas-node' && r.props.nodeType === 'image',
  );
  if (!target) throw unavailable();
  if (target.props.videoSourceIds?.length || target.props.audioSourceIds?.length)
    throw unavailable();
  const positions: Position[] = [
    ...(target.props.textSourceIds ?? []).map((nodeId) => ({ nodeId, role: 'prompt' as const })),
    ...(target.props.imageSourceIds ?? []).map((nodeId) => ({ nodeId, role: 'material' as const })),
    ...(target.props.referenceInputs ?? []).map((r) => ({
      nodeId: r.sourceId,
      role: 'reference' as const,
      slot: r.slot,
    })),
  ];
  const ids = [...new Set(positions.map((p) => p.nodeId))];
  const select = async () =>
    ids.length
      ? (
          await client.query<Source>(
            `SELECT n.node_id,n.instance_id,n.node_type,n.output_version,n.active,
    r.id AS result_id,r.node_type AS result_type,r.asset_id,octet_length(r.text_content) AS text_bytes,
    a.content_type,a.size_bytes,a.raw_key,coalesce(a.state='ready' AND a.raw_key IS NOT NULL,false) AS ready,
    EXISTS(SELECT 1 FROM mio_library_references h WHERE h.owner_id=$1 AND h.asset_id=r.asset_id
      AND h.consumer_kind='canvas-result' AND h.resource_id=$2::text AND h.position_key=r.id::text) AS held
    FROM mio_canvas_nodes n LEFT JOIN mio_canvas_results r ON r.id=n.current_result_id
      AND r.node_instance_id=n.instance_id AND r.canvas_id=n.canvas_id AND r.owner_id=n.owner_id
    LEFT JOIN mio_assets a ON a.id=r.asset_id AND a.owner_id=n.owner_id
    WHERE n.owner_id=$1 AND n.canvas_id=$2::uuid AND n.node_id=ANY($3::text[])`,
            [owner, canvas, ids],
          )
        ).rows
      : [];
  function verify(rows: Source[]) {
    const byId = new Map(rows.map((r) => [r.node_id, r]));
    for (const p of positions) {
      const r = byId.get(p.nodeId),
        expected = p.role === 'prompt' ? 'text' : 'image';
      if (!r?.active || !r.result_id || r.node_type !== expected || r.result_type !== expected)
        throw unavailable();
      if (expected === 'text') {
        if (r.text_bytes === null || r.asset_id !== null) throw unavailable();
      } else if (
        !r.asset_id ||
        !r.held ||
        !r.ready ||
        !['image/png', 'image/jpeg', 'image/webp'].includes(r.content_type ?? '')
      )
        throw unavailable();
    }
    return byId;
  }
  const first = verify(await select());
  const wireIds = [
    ...new Set(
      positions.filter((p) => p.role !== 'prompt').map((p) => first.get(p.nodeId)!.asset_id!),
    ),
  ];
  if (wireIds.length > 16)
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'EXECUTION_INPUT_INVALID');
  // Bind in physical asset order: bindLibraryReference takes UPDATE, so no SHARE-to-UPDATE conversion.
  for (const assetId of [...wireIds].sort()) {
    try {
      await bindLibraryReference(client, {
        ownerId: owner,
        assetId,
        consumerKind: 'canvas-image-execution-input',
        resourceId: execution,
        positionKey: 'image:' + wireIds.indexOf(assetId),
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'LIBRARY_ASSET_NOT_FOUND')
        throw unavailable();
      throw error;
    }
  }
  // Metadata may have changed while the asset locks were pending; validate the final locked originals.
  const selected = verify(await select());
  if (
    wireIds.some(
      (id) =>
        !positions.some((p) => p.role !== 'prompt' && selected.get(p.nodeId)!.asset_id === id),
    )
  )
    throw unavailable();
  let total = 0;
  for (const id of wireIds) {
    const r = [...selected.values()].find((r) => r.asset_id === id)!;
    const size = Number(r.size_bytes);
    if (!Number.isSafeInteger(size) || size < 1 || size > IMAGE_MAX_REFERENCE_BYTES)
      throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'EXECUTION_INPUT_INVALID');
    total += size;
  }
  if (total > IMAGE_MAX_TOTAL_REFERENCE_BYTES)
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'EXECUTION_INPUT_INVALID');
  const textRows = positions.filter((p) => p.role === 'prompt').map((p) => selected.get(p.nodeId)!);
  const instruction = input.parameters.prompt ?? target.props.prompt ?? '';
  // Bound text transfer before reading any potentially8MiB selected text result.
  if (textRows.reduce((sum, r) => sum + r.text_bytes!, Buffer.byteLength(instruction)) > 128000)
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'EXECUTION_INPUT_INVALID');
  const texts = textRows.length
    ? (
        await client.query<{ id: string; text_content: string }>(
          'SELECT id,text_content FROM mio_canvas_results WHERE owner_id=$1 AND id=ANY($2::uuid[])',
          [owner, textRows.map((r) => r.result_id)],
        )
      ).rows
    : [];
  const byResult = new Map(texts.map((r) => [r.id, r.text_content]));
  const prompt = [instruction, ...textRows.map((r) => byResult.get(r.result_id!)!)]
    .filter(Boolean)
    .join('\n\n');
  if (
    !prompt.trim() ||
    !prompt.isWellFormed() ||
    prompt.includes('\u0000') ||
    prompt.length > 32000
  )
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'EXECUTION_INPUT_INVALID');
  for (const p of positions)
    if (p.role !== 'prompt') {
      p.wireIndex = wireIds.indexOf(selected.get(p.nodeId)!.asset_id!);
      if (p.wireIndex < 0) throw unavailable();
    }
  // Scalar shape is frozen here; real image admission validates the route enums.
  const parameters = {
    ...input.parameters,
    prompt,
    operation: 'generate',
    ...(wireIds.length ? { imageAssetIds: wireIds } : {}),
  } as ImageRequestParameters;
  if (
    Buffer.byteLength(
      JSON.stringify({ requestId: input.requestId, modelRef: input.modelRef, parameters }),
    ) > IMAGE_MAX_MESSAGE_BYTES
  )
    throw new CanvasError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'BODY_TOO_LARGE');
  return {
    parameters,
    inputSnapshot: {
      instruction,
      positions,
      // Private identity freezes are excluded from every public execution projection.
      originals: wireIds.map((assetId) => {
        const r = [...selected.values()].find((r) => r.asset_id === assetId)!;
        return {
          assetId,
          key: r.raw_key!,
          contentType: r.content_type!,
          sizeBytes: Number(r.size_bytes),
        };
      }),
      inputs: ids.map((id) => {
        const r = selected.get(id)!;
        return {
          nodeId: id,
          nodeType: r.node_type,
          nodeInstanceId: r.instance_id,
          resultId: r.result_id!,
          outputVersion: r.output_version,
          ...(r.asset_id ? { assetId: r.asset_id } : { text: byResult.get(r.result_id!)! }),
        };
      }),
    },
  };
}
