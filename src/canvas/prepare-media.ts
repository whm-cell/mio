import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { rejectInlineEmotions } from '../audio/workbench.ts';
import { decodeBusinessVideo } from '../generations/video/business.ts';
import type {
  VideoBusinessCreateRequest,
  VideoBusinessHistory,
} from '../generations/video/business.ts';
import type { VideoRequestParameters } from '../generations/video/contracts.ts';
import { CanvasError, invalidBody, requireProcessableCanvasMedia } from './contracts.ts';
import { clipRenderRequest } from './clip-composition.ts';
import type { CanvasRecord, ClipProject, UsedInput } from './contracts.ts';
import { topLevelInputPositionId } from './document.ts';
import type {
  FrozenSource,
  MediaEditOperation,
  VideoSceneEditOperation,
  MediaEditTarget,
  MediaExecutionInput,
  PreparedBusinessVideo,
  PreparedMediaExecution,
} from './execution-contracts.ts';
import { readGrantedAssets } from './granted-assets.ts';
import { parseMediaEditRequest } from './media-input.ts';
import {
  canvasGenerationHistory,
  canvasMediaPrompts,
  executionSnapshotTooLarge,
  executionTextSQL,
} from './prepare-execution.ts';
import type { CanvasRow } from './rows.ts';

function joinedText(authored: unknown, sources: readonly FrozenSource[]): string {
  return [
    ...(typeof authored === 'string' && authored.trim() ? [authored] : []),
    ...sources.flatMap(({ text }) => (text?.trim() ? [text] : [])),
  ].join('\n\n');
}

function materialUnsupported(): never {
  throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_VIDEO_MATERIAL_UNSUPPORTED');
}

function referenceId(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return;
  if ('materialId' in value) materialUnsupported();
  if ('assetId' in value && typeof value.assetId === 'string') return value.assetId;
}

type LinkedVideoReference =
  { assetId: string; mediaType: 'image' | 'video' | 'audio' } | { materialId: string };

function mergeVideoReferences(
  parameters: Readonly<Record<string, unknown>>,
  linked: readonly LinkedVideoReference[],
) {
  const explicit = parameters.references;
  if (explicit !== undefined && !Array.isArray(explicit)) invalidBody();
  const refs: unknown[] = explicit ?? [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const id = referenceId(ref);
    if (id !== undefined) {
      if (seen.has(id)) invalidBody();
      seen.add(id);
    }
  }
  const { mode } = parameters;
  const first = referenceId(parameters.firstFrame);
  const last = referenceId(parameters.lastFrame);
  if (first) seen.add(first);
  if (last) seen.add(last);
  const frames: { firstFrame?: unknown; lastFrame?: unknown } = {};
  const appended: LinkedVideoReference[] = [];
  const seenMaterials = new Set<string>();
  if (mode === 'reference_subjects' && Array.isArray(parameters.subjects))
    for (const value of parameters.subjects)
      if (Array.isArray(value?.images))
        for (const ref of value.images) {
          const id = referenceId(ref);
          if (id) seen.add(id);
        }
  if (mode === 'multiframe' && Array.isArray(parameters.multiframeSegments))
    for (const value of parameters.multiframeSegments) {
      const id = referenceId(value?.keyImage);
      if (id) seen.add(id);
    }

  const roles =
    mode === 'first_frame'
      ? (['firstFrame'] as const)
      : mode === 'last_frame'
        ? (['lastFrame'] as const)
        : mode === 'start_end'
          ? (['firstFrame', 'lastFrame'] as const)
          : [];
  const openRoles = roles.filter((key) => parameters[key] === undefined);
  const covered = roles.flatMap((key) => {
    const id = referenceId(parameters[key]);
    return id === undefined ? [] : [id];
  });
  for (const reference of linked) {
    if ('materialId' in reference) {
      if (!seenMaterials.has(reference.materialId)) {
        appended.push(reference);
        seenMaterials.add(reference.materialId);
      }
      continue;
    }
    const { assetId, mediaType } = reference;
    if (roles.length > 0 && mediaType === 'image') {
      const selected = covered.indexOf(assetId);
      if (selected >= 0) {
        covered.splice(selected, 1);
      } else {
        const key = openRoles.shift();
        if (key === undefined) invalidBody();
        frames[key] = { assetId };
      }
      continue;
    }
    if (!seen.has(assetId)) {
      appended.push({ assetId, mediaType });
      seen.add(assetId);
    }
  }
  return {
    ...parameters,
    ...frames,
    ...(appended.length > 0 ? { references: [...refs, ...appended] } : {}),
  };
}

function videoAssets(parameters: VideoRequestParameters) {
  return [
    ...(parameters.firstFrame
      ? [{ assetId: parameters.firstFrame.assetId, mediaType: 'image' as const }]
      : []),
    ...(parameters.lastFrame
      ? [{ assetId: parameters.lastFrame.assetId, mediaType: 'image' as const }]
      : []),
    ...(parameters.references ?? []),
    ...(parameters.subjects ?? []).flatMap(({ images }) =>
      images.map(({ assetId }) => ({ assetId, mediaType: 'image' as const })),
    ),
    ...(parameters.multiframeSegments ?? []).map(({ keyImage }) => ({
      assetId: keyImage.assetId,
      mediaType: 'image' as const,
    })),
  ];
}

export async function prepareVideo(
  client: Pick<PoolClient, 'query'>,
  owner: string,
  canvasId: string,
  executionId: string,
  input: Extract<MediaExecutionInput, { operation: 'video.generate' }>,
  sources: readonly FrozenSource[],
  history: VideoBusinessHistory,
) {
  const saved = (
    await client.query<{
      asset_id: string | null;
      material_id: string | null;
      granted_asset_id: string | null;
      media_type: 'image' | 'video' | 'audio' | null;
    }>(
      `SELECT i.asset_id,i.material_id,i.granted_asset_id,split_part(lower(a.content_type),'/',1) AS media_type
      FROM mio_canvas_inputs i LEFT JOIN mio_assets a ON a.owner_id=i.owner_id AND a.id=i.asset_id
      WHERE i.owner_id=$1 AND i.canvas_id=$2 AND i.node_id=$3 AND i.position_id <> $4
      ORDER BY i.position_order`,
      [owner, canvasId, input.nodeId, topLevelInputPositionId(input.nodeId)],
    )
  ).rows;
  requireProcessableCanvasMedia(saved.some((slot) => slot.granted_asset_id !== null));
  if (saved.some(({ material_id }) => material_id !== null)) materialUnsupported();
  const bound: LinkedVideoReference[] = [];
  for (const { assetId, materialId, nodeType } of sources) {
    if (materialId !== null) bound.push({ materialId });
    else if (assetId !== null && nodeType !== 'text') bound.push({ assetId, mediaType: nodeType });
  }
  for (const { asset_id, media_type } of saved)
    if (asset_id !== null && media_type !== null)
      bound.push({ assetId: asset_id, mediaType: media_type });

  const authored = input.parameters.prompt;
  const { displayPrompt, providerPrompt } = canvasMediaPrompts(
    typeof authored === 'string' && authored.trim() ? authored : null,
    sources,
  );
  if (!displayPrompt.trim())
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID', undefined, {
      publicMessage: '请填写视频提示词或连接包含文本的上游节点',
    });
  const parameters = mergeVideoReferences(input.parameters, bound);
  const request: VideoBusinessCreateRequest = {
    requestId: executionId,
    modelRef: input.modelRef,
    expectedCapabilitiesVersion: input.expectedCapabilitiesVersion,
    parameters: {
      ...parameters,
      prompt: displayPrompt,
    } as VideoBusinessCreateRequest['parameters'],
    providerPrompt,
    history,
  };
  const decoded = decodeBusinessVideo(request);
  const assets = videoAssets(decoded.request.parameters);
  const inputAssetIds = [...new Set(assets.map(({ assetId }) => assetId))];
  const granted = await readGrantedAssets(client, owner, canvasId, inputAssetIds);
  requireProcessableCanvasMedia(granted.length > 0);
  const prepared: PreparedBusinessVideo = {
    operation: input.operation,
    request,
    displayPrompt: decoded.request.parameters.mode === 'video_edit' ? null : displayPrompt,
    inputAssetIds,
  };
  return { prepared, assets, hasMaterials: decoded.certified.length > 0 };
}

export async function prepareMedia(
  client: PoolClient,
  owner: string,
  canvas: CanvasRow,
  executionId: string,
  input: Exclude<MediaExecutionInput, { operation: 'video.generate' | 'clip.render' }>,
  sources: readonly FrozenSource[],
  usedInputs: readonly UsedInput[],
): Promise<PreparedMediaExecution> {
  if (input.operation === 'audio.generate') {
    const { voiceRef, text, segments, parameters } = input.parameters;
    const joined = joinedText(text, sources);
    const speech = segments
      ? { segments: joined ? [...segments, { text: joined }] : segments }
      : { text: joined };
    const transcript = speech.segments ? speech.segments.map((part) => part.text).join('') : joined;
    rejectInlineEmotions(transcript);
    if (!transcript.trim())
      throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID', undefined, {
        publicMessage: '请输入配音文案或连接包含文本的上游节点',
      });
    return {
      operation: 'audio.generate',
      origin: { source: 'canvas' },
      history: canvasGenerationHistory(canvas, input, usedInputs, '画布配音'),
      request: {
        requestId: executionId,
        modelRef: input.modelRef,
        voiceRef,
        mode: 'standard',
        ...speech,
        ...(parameters === undefined ? {} : { parameters }),
      },
    };
  }
  return prepareMediaEdit(client, owner, canvas, executionId, input, usedInputs);
}

async function prepareMediaEdit(
  client: PoolClient,
  owner: string,
  canvas: CanvasRow,
  executionId: string,
  input: Extract<MediaExecutionInput, { operation: MediaEditOperation | VideoSceneEditOperation }>,
  usedInputs: readonly UsedInput[],
): Promise<PreparedMediaExecution> {
  const { targetNodeId, expectedTargetOutputVersion, ...parameters } = input.parameters;
  const rows = await client.query<{
    asset_id: string | null;
    granted_asset_id: string | null;
    target_kind: string | null;
    target_removed: boolean | null;
    target_generation: number | null;
    target_version: number | null;
    record_type: string | null;
  }>(
    `SELECT r.asset_id,r.granted_asset_id,t.node_type AS target_kind,t.removed AS target_removed,
      t.generation AS target_generation,t.output_version AS target_version,
      record.value->>'type' AS record_type
    FROM mio_canvases c
    LEFT JOIN mio_canvas_results r ON r.owner_id=c.owner_id AND r.canvas_id=c.id AND r.id=$3
    LEFT JOIN mio_canvas_nodes t ON t.owner_id=c.owner_id AND t.canvas_id=c.id AND t.node_id=$4
    LEFT JOIN LATERAL (
      SELECT value FROM jsonb_array_elements(c.document->'records') WHERE value->>'id'=$4
    ) record ON true
    WHERE c.owner_id=$1 AND c.id=$2`,
    [owner, canvas.id, usedInputs[0]!.resultId, targetNodeId],
  );
  const target = rows.rows[0]!;
  requireProcessableCanvasMedia(target.granted_asset_id !== null);
  if (target.asset_id === null)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'UPSTREAM_RESULT_REQUIRED');
  const frame = input.operation === 'video.extract_frame';
  const nodeType = frame ? 'image' : 'video';
  const existing = target.target_removed === false;
  if (target.record_type === 'canvasGroup' || (existing && target.target_kind !== nodeType))
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'NODE_TYPE_CONFLICT');
  if (
    existing
      ? expectedTargetOutputVersion !== target.target_version
      : expectedTargetOutputVersion !== undefined && expectedTargetOutputVersion !== 0
  )
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'OUTPUT_VERSION_CONFLICT');

  const assetId = target.asset_id;
  const destination: MediaEditTarget = {
    nodeId: targetNodeId,
    nodeType,
    generation: target.target_generation,
    expectedOutputVersion: existing ? target.target_version : null,
  };
  const history = mediaHistory(canvas, input, usedInputs, parameters);
  if ('sceneKey' in input) {
    return {
      operation: input.operation,
      inputAssetIds: [assetId],
      destination,
      request: {
        requestId: executionId,
        sceneKey: input.sceneKey,
        parameters: {
          sourceAssetId: assetId,
          ...('region' in parameters ? { region: parameters.region } : {}),
        },
      },
      history: {
        ...history,
        outputKind: 'edit',
        sourceLabel:
          input.operation === 'video.subtitle_remove' ? '画布视频去字幕' : '画布视频智能超清',
      },
    };
  }
  return {
    operation: input.operation,
    inputAssetIds: [assetId],
    business: {
      ...history,
      output: frame ? { role: 'frame', name: 'frame-0.jpg' as const } : { role: 'primary' },
      sourceLabel: frame ? '画布视频抽帧' : '画布视频裁剪',
    },
    destination,
    request: parseMediaEditRequest(
      frame
        ? {
            requestId: executionId,
            operation: 'frames.extract',
            inputs: [{ assetId }],
            parameters: { mode: 'single', timestamp: input.parameters.timestampSeconds },
          }
        : {
            requestId: executionId,
            operation: 'video.trim',
            inputs: [{ assetId }],
            parameters: {
              startSeconds: input.parameters.startSeconds,
              endSeconds: input.parameters.endSeconds,
            },
          },
    ),
  };
}

function mediaHistory(
  canvas: CanvasRow,
  input: Extract<
    MediaExecutionInput,
    { operation: MediaEditOperation | VideoSceneEditOperation | 'clip.render' }
  >,
  usedInputs: readonly UsedInput[],
  parameters: Readonly<Record<string, unknown>>,
) {
  return {
    context: { projectId: canvas.project_id, contextType: 'canvas' as const, contextId: canvas.id },
    sourceSnapshot: {
      canvasTitle: canvas.title,
      context: { type: 'canvas', id: canvas.id },
      projectId: canvas.project_id,
      nodeId: input.nodeId,
      targetNodeId: input.parameters.targetNodeId,
      operation: input.operation,
      usedInputs,
      parameters,
    },
  };
}

// Match ClipProject.js over UTF-16 code units, including surrogate pairs.
function textVersion(text: unknown) {
  if (typeof text !== 'string' || !text) return null;
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++)
    hash = BigInt.asUintN(64, (hash ^ BigInt(text.charCodeAt(i))) * 0x100000001b3n);
  return hash.toString(16).padStart(16, '0');
}

async function clipBindings(
  client: PoolClient,
  owner: string,
  canvasId: string,
  clip: ClipProject,
  records: ReadonlyMap<string, CanvasRecord>,
) {
  const usedInputs: UsedInput[] = [];
  const assets = new Map<string, string>();
  // Let the compiler report COMPOSITION_MEDIA_REQUIRED without loading any stale caption sources.
  if (clip.segments.every((segment) => segment.type === 'subtitle')) return { assets, usedInputs };
  const referenced = new Set(clip.segments.map(({ sourceId }) => sourceId));
  const sources = clip.sources.filter(({ sourceId }) => referenced.has(sourceId));
  const ids = sources.map(({ sourceId }) => sourceId);
  // A current result shadows the whole top-level slot, even for grants and certified materials.
  const { rows } = await client.query<{
    node_id: string;
    node_type: string;
    current_result_id: string | null;
    output_version: number;
    text: string | null;
    oversized: boolean;
    asset_id: string | null;
    granted: boolean;
    certified: boolean;
  }>(
    `SELECT n.node_id, n.node_type, n.current_result_id, n.output_version, ${executionTextSQL(true)},
      COALESCE(r.asset_id,i.asset_id) AS asset_id,
      COALESCE(r.granted_asset_id,i.granted_asset_id) IS NOT NULL AS granted,
      COALESCE(r.material_id,i.material_id) IS NOT NULL AS certified
    FROM unnest($3::text[], $4::text[]) WITH ORDINALITY s(id,position_id,ord)
    JOIN mio_canvas_nodes n ON n.owner_id=$1 AND n.canvas_id=$2 AND n.node_id=s.id AND NOT n.removed
    LEFT JOIN mio_canvas_results r ON r.owner_id=n.owner_id AND r.canvas_id=n.canvas_id
      AND r.node_id=n.node_id AND r.id=n.current_result_id
    LEFT JOIN mio_canvas_inputs i ON n.current_result_id IS NULL AND i.owner_id=n.owner_id
      AND i.canvas_id=n.canvas_id AND i.node_id=n.node_id AND i.position_id=s.position_id
    ORDER BY s.ord`,
    [owner, canvasId, ids, ids.map(topLevelInputPositionId)],
  );
  if (rows.length !== sources.length)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'CLIP_SOURCE_UNAVAILABLE');
  for (const [index, row] of rows.entries()) {
    const { sourceId, key } = sources[index]!;
    requireProcessableCanvasMedia(row.granted);
    if (row.certified) materialUnsupported();
    if (row.oversized) executionSnapshotTooLarge();
    const current =
      row.node_type === 'text'
        ? textVersion(
            row.current_result_id === null ? records.get(sourceId)!.props.content : row.text,
          )
        : row.asset_id;
    if (key !== current) throw new CanvasError(HTTP_STATUS.CONFLICT, 'UPSTREAM_RESULT_CHANGED');
    if (row.asset_id !== null) assets.set(sourceId, row.asset_id);
    if (row.current_result_id !== null)
      usedInputs.push({
        nodeId: sourceId,
        resultId: row.current_result_id,
        outputVersion: row.output_version,
      });
  }
  return { assets, usedInputs };
}

/** Resolve the saved inputs once under the owner lock, independent of the export destination. */
export async function clipSnapshot(
  client: PoolClient,
  owner: string,
  canvas: CanvasRow,
  executionId: string,
  nodeId: string,
  targetNodeId?: string,
) {
  const { records: layouts, occupied } = (
    await client.query<{ records: CanvasRecord[]; occupied: boolean }>(
      `SELECT document->'records' AS records,
      EXISTS(SELECT FROM mio_canvas_nodes WHERE owner_id=$1 AND canvas_id=$2 AND node_id=$3)
      OR EXISTS(SELECT FROM mio_canvas_executions WHERE owner_id=$1 AND canvas_id=$2
        AND result_node_id=$3 AND (status IN ('queued','running') OR can_recover)) AS occupied
    FROM mio_canvases WHERE owner_id=$1 AND id=$2`,
      [owner, canvas.id, targetNodeId ?? null],
    )
  ).rows[0]!;
  const records = new Map(layouts.map((record) => [record.id, record]));
  if (targetNodeId && (occupied || records.has(targetNodeId)))
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_NODE_EXISTS');
  const source = records.get(nodeId);
  if (!source || source.props.nodeType !== 'clip' || !source.props.clip) invalidBody();
  const clip = source.props.clip as ClipProject;
  const { assets, usedInputs } = await clipBindings(client, owner, canvas.id, clip, records);
  const request = clipRenderRequest(clip, assets, executionId);
  return { records, source, request, usedInputs };
}

export async function prepareClip(
  client: PoolClient,
  owner: string,
  canvas: CanvasRow,
  executionId: string,
  input: Extract<MediaExecutionInput, { operation: 'clip.render' }>,
) {
  const { targetNodeId } = input.parameters;
  const { records, source, request, usedInputs } = await clipSnapshot(
    client,
    owner,
    canvas,
    executionId,
    input.nodeId,
    targetNodeId,
  );
  // Store a root-relative position so later deletion of the source or its group is immaterial.
  let { x, y } = source;
  let parent = source.props.parentId;
  while (parent !== undefined) {
    const group = records.get(parent as string)!;
    x += group.x;
    y += group.y;
    parent = group.props.parentId;
  }
  // A sum of finite offsets can overflow. JSON would silently turn it into a null coordinate.
  if (!Number.isFinite(x) || !Number.isFinite(y)) invalidBody();
  const prepared: PreparedMediaExecution = {
    operation: input.operation,
    business: {
      ...mediaHistory(canvas, input, usedInputs, { baseRevision: canvas.revision }),
      output: { role: 'primary' },
      sourceLabel: '画布剪辑',
    },
    request,
    inputAssetIds: request.inputs.map(({ assetId }) => assetId),
    destination: { nodeId: targetNodeId, nodeType: 'video', position: { x: x + 360, y } },
  };
  return { prepared, usedInputs };
}
