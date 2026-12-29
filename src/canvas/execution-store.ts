import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { utcISOString } from '@mio/foundation/time';
import { registerAssetHistory } from '../asset-library/history.ts';
import {
  handoffAssetBootstrap,
  lockAssetOwner,
  replaceAssetHolders,
} from '../asset-library/references.ts';
import { releaseReservedVideoMaterials } from '../materials/video-references.ts';
import type { ChatRuntimeSnapshot } from '../providers/contracts.ts';
import {
  ERASE_EDIT_INSTRUCTION,
  OUTPAINT_DEFAULT_INSTRUCTION,
} from '../generations/image/contracts.ts';
import { imageRecoverableSQL, queryDeadline } from '../generations/image/recovery.ts';
import { transaction } from '../generations/transaction.ts';
import { CanvasError, invalidBody } from './contracts.ts';
import type { PageInput, UsedInput } from './contracts.ts';
import type {
  CanvasExecutionStatus,
  CanvasOperation,
  ExecutionInput,
  ExecutionOutput,
  ExecutionRow,
  FrozenSource,
  ImageRecoveryCheckpoint,
  PreparedExecution,
  MediaOperation,
} from './execution-contracts.ts';
import {
  isVideoJobOperation,
  mediaOperations,
  remoteImageOperations,
} from './execution-contracts.ts';
import { nativeMediaCheckpoint } from './media-recovery.ts';
import { materializeMediaTarget } from './media-topology.ts';
import type { createVideoGenerationService } from '../generations/video/service.ts';
import { prepareClip, prepareMedia, prepareVideo } from './prepare-media.ts';
import { authorizeCanvasMedia, enqueueCanvasDerivatives } from './media-bindings.ts';
import {
  canvasGenerationHistory,
  canvasMediaPrompts,
  isExplicitMaskedImageEdit,
  prepareImage,
  readExecutionSources,
  visibleImagePrompt,
} from './prepare-execution.ts';
import { appendExecutionBatch } from './results.ts';
import { resultJsonSQL } from './rows.ts';
import { ownedCanvas, ownedNode, requireActive } from './store.ts';
import { prepareText } from './text-prompt.ts';
import { requestTextCancellation } from './text-state.ts';
import type { BrowserTransformProof } from '../assets/browser-image.ts';
import type { CanvasStore } from './store.ts';

const outputProjection = `COALESCE((
  SELECT jsonb_agg(${resultJsonSQL} ORDER BY r.output_index) FROM mio_canvas_results r
    WHERE r.owner_id=e.owner_id AND r.canvas_id=e.canvas_id AND r.node_id=COALESCE(e.result_node_id,e.node_id) AND r.batch_id=e.id
),'[]'::jsonb) AS outputs,
  (e.can_recover AND (e.recovery_until IS NULL OR e.recovery_until>statement_timestamp())) AS current_can_recover`;

type ExecutionSummaryRow = Pick<
  ExecutionRow,
  | 'id'
  | 'canvas_id'
  | 'node_id'
  | 'result_node_id'
  | 'operation'
  | 'status'
  | 'used_inputs'
  | 'error_code'
  | 'error_message'
  | 'cancel_requested'
  | 'text_abort_cause'
  | 'model_observation'
  | 'can_recover'
  | 'current_can_recover'
  | 'created_at'
  | 'updated_at'
  | 'list_order'
> & {
  readonly outputs?: readonly {
    readonly resultId: string;
    readonly index: number;
    readonly assetId?: string;
    readonly materialId?: string;
  }[];
};

function executionSummary(row: ExecutionSummaryRow) {
  return {
    executionId: row.id,
    canvasId: row.canvas_id,
    nodeId: row.node_id,
    ...(row.result_node_id === null ? {} : { targetNodeId: row.result_node_id }),
    operation: row.operation,
    status: row.status,
    usedInputs: row.used_inputs,
    outputs: row.outputs ?? [],
    errorCode: row.error_code,
    errorMessage: row.error_message,
    canCancel:
      row.operation === 'text.generate' &&
      row.text_abort_cause === null &&
      row.model_observation?.finish !== 'stop' &&
      (row.status === 'queued' || row.status === 'running'),
    canRecover: row.current_can_recover ?? row.can_recover,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function executionView(row: ExecutionRow) {
  const prepared = row.prepared;
  return {
    ...executionSummary(row),
    outputs: row.outputs ?? [],
    displayPrompt:
      prepared.operation === 'image.generate'
        ? (prepared.history?.displayPrompt ?? visibleImagePrompt(prepared))
        : prepared.operation === 'text.generate'
          ? prepared.prompt
          : prepared.operation === 'video.generate'
            ? prepared.displayPrompt
            : null,
    modelObservation: row.model_observation,
  };
}

async function executionTarget(
  client: Pick<PoolClient, 'query'>,
  owner: string,
  canvasId: string,
  input: ExecutionInput,
) {
  const canvas = await ownedCanvas(client, owner, canvasId);
  requireActive(canvas);
  if (canvas.revision !== input.baseRevision)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
  const node = await ownedNode(client, owner, canvasId, input.nodeId);
  if (node.output_version !== input.expectedOutputVersion)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'OUTPUT_VERSION_CONFLICT');
  const { operation } = input;
  const kind =
    operation === 'clip.render'
      ? 'clip'
      : operation === 'text.generate'
        ? 'text'
        : operation === 'audio.generate'
          ? 'audio'
          : operation.startsWith('video.')
            ? 'video'
            : 'image';
  if (node.node_type !== kind) invalidBody();
  return { canvas, node, kind };
}

function usedInput({ nodeId, resultId, outputVersion }: FrozenSource): UsedInput {
  return { nodeId, resultId, outputVersion };
}

export async function preflightVideoExecution(
  store: CanvasStore,
  owner: string,
  canvasId: string,
  input: Extract<ExecutionInput, { operation: 'video.generate' }>,
  video:
    | Pick<
        ReturnType<typeof createVideoGenerationService>,
        'preflightForBusiness' | 'reserveForBusiness'
      >
    | undefined,
) {
  const { canvas } = await executionTarget(store.pool, owner, canvasId, input);
  if (!video) throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_VIDEO_UNAVAILABLE');
  const sources = await readExecutionSources(store.pool, owner, canvasId, input.nodeId, true);
  const usedInputs = sources.map(usedInput);
  const history = canvasGenerationHistory(
    canvas,
    input,
    usedInputs,
    input.parameters.mode === 'video_edit' ? '画布视频编辑' : '画布生视频',
  );
  const { prepared, assets, hasMaterials } = await prepareVideo(
    store.pool,
    owner,
    canvasId,
    createId(),
    input,
    sources,
    history,
  );
  const actor = { userId: owner };
  const requests = [prepared.request];
  const verified = hasMaterials ? await video.preflightForBusiness(actor, requests) : undefined;
  if (verified) {
    const typeById = new Map(
      verified.materials.map(({ materialId, assetType }) => [materialId, assetType]),
    );
    if (
      sources.some(
        ({ materialId, nodeType }) => materialId !== null && typeById.get(materialId) !== nodeType,
      )
    )
      invalidBody();
  }
  return {
    prepared,
    usedInputs,
    assets,
    reserve:
      verified === undefined
        ? undefined
        : (client: PoolClient) => video.reserveForBusiness(client, actor, requests, verified),
  };
}

/** The CanvasStore.write transaction holds this owner's accounting lock through admission. */
export async function createExecution(
  store: CanvasStore,
  client: PoolClient,
  owner: string,
  canvasId: string,
  input: ExecutionInput,
  available: (operation: CanvasOperation) => boolean,
  transformProof?: BrowserTransformProof,
  textSnapshot?: ChatRuntimeSnapshot,
  video?: Awaited<ReturnType<typeof preflightVideoExecution>>,
) {
  const { canvas, node, kind } = await executionTarget(client, owner, canvasId, input);
  const { operation } = input;
  if (!available(operation)) {
    const code =
      kind === 'image'
        ? 'CANVAS_IMAGE_UNAVAILABLE'
        : kind === 'audio'
          ? 'CANVAS_AUDIO_UNAVAILABLE'
          : kind === 'text'
            ? 'CANVAS_TEXT_UNAVAILABLE'
            : isVideoJobOperation(operation)
              ? 'CANVAS_VIDEO_UNAVAILABLE'
              : 'CANVAS_MEDIA_UNAVAILABLE';
    throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, code);
  }

  const id = video?.prepared.request.requestId ?? createId();
  const mediaEdit =
    operation === 'video.extract_frame' || operation === 'video.trim' || 'sceneKey' in input;
  const sources =
    operation === 'image.transform' ||
    operation === 'image.outpaint' ||
    mediaEdit ||
    operation === 'clip.render' ||
    isExplicitMaskedImageEdit(input)
      ? []
      : await readExecutionSources(
          client,
          owner,
          canvasId,
          input.nodeId,
          operation === 'video.generate',
          operation !== 'video.generate',
          operation === 'image.smart_upscale',
        );
  let usedInputs = sources.map(usedInput);
  if (mediaEdit) {
    if (node.current_result_id === null)
      throw new CanvasError(HTTP_STATUS.CONFLICT, 'UPSTREAM_RESULT_REQUIRED');
    usedInputs.push({
      nodeId: node.node_id,
      resultId: node.current_result_id,
      outputVersion: node.output_version,
    });
  }
  let prepared: PreparedExecution;
  if (input.operation === 'image.transform') {
    prepared = { operation: input.operation, ...input.parameters };
  } else if (input.operation === 'text.generate') {
    prepared = prepareText(input, sources, textSnapshot!);
  } else if (input.operation === 'video.generate') {
    if (!video) throw new Error('CANVAS_VIDEO_PREFLIGHT_REQUIRED');
    if (
      sources.length !== video.usedInputs.length ||
      sources.some(({ nodeId, resultId, outputVersion }, index) => {
        const frozen = video.usedInputs[index]!;
        return (
          nodeId !== frozen.nodeId ||
          resultId !== frozen.resultId ||
          outputVersion !== frozen.outputVersion
        );
      })
    )
      throw new CanvasError(HTTP_STATUS.CONFLICT, 'UPSTREAM_RESULT_CHANGED');
    if (video.assets.length)
      await authorizeCanvasMedia(
        client,
        owner,
        canvasId,
        video.assets.map(({ assetId, mediaType }) => ({
          selection: { assetId },
          mediaType: mediaType ?? null,
        })),
        false,
      );
    await video.reserve?.(client);
    prepared = video.prepared;
  } else if (input.operation === 'clip.render') {
    ({ prepared, usedInputs } = await prepareClip(client, owner, canvas, id, input));
  } else if (input.operation === 'audio.generate' || mediaEdit) {
    prepared = await prepareMedia(client, owner, canvas, id, input, sources, usedInputs);
  } else {
    const image = await prepareImage(
      client,
      owner,
      canvasId,
      input,
      sources,
      store.materialsInstalled,
    );
    const generate = image.operation === 'image.generate';
    const prompts = canvasMediaPrompts(image.displayPrompt, sources);
    let providerPrompt = prompts.providerPrompt;
    if (image.operation === 'image.erase') providerPrompt = ERASE_EDIT_INSTRUCTION;
    else if (image.operation === 'image.outpaint') {
      providerPrompt = image.displayPrompt?.trim()
        ? image.displayPrompt
        : OUTPAINT_DEFAULT_INSTRUCTION;
    }
    prepared = {
      ...image,
      providerPrompt,
      history: {
        ...canvasGenerationHistory(
          canvas,
          input,
          usedInputs,
          generate ? '画布生图' : '画布图片编辑',
        ),
        displayPrompt: generate ? prompts.displayPrompt : null,
      },
    };
  }
  if ('inputAssetIds' in prepared && prepared.inputAssetIds.length > 0)
    await replaceAssetHolders(
      client,
      owner,
      [{ type: 'canvas_execution', id, assetIds: prepared.inputAssetIds }],
      undefined,
      { source: `canvas:${canvasId}`, ownerLocked: true },
    );
  const row = (
    await client.query<ExecutionRow>(
      `INSERT INTO mio_canvas_executions(id,owner_id,canvas_id,node_id,node_generation,
        expected_output_version,prepared,used_inputs,status,result_node_id)
        VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10) RETURNING *`,
      [
        id,
        owner,
        canvasId,
        input.nodeId,
        node.generation,
        node.output_version,
        JSON.stringify(prepared),
        JSON.stringify(usedInputs),
        operation === 'image.transform' ? 'succeeded' : 'queued',
        'destination' in prepared ? prepared.destination.nodeId : null,
      ],
    )
  ).rows[0]!;
  if (prepared.operation !== 'image.transform') return executionView(row);

  const [, output] = await authorizeCanvasMedia(
    client,
    owner,
    canvasId,
    [
      { selection: { assetId: prepared.sourceAssetId }, mediaType: 'image' },
      { selection: { assetId: prepared.assetId }, mediaType: 'image' },
    ],
    store.materialsInstalled,
  );
  if (output!.bootstrapAssetId === null)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'UPLOAD_ORIGIN_REQUIRED');
  if (
    !transformProof ||
    output!.uploadObject?.rawKey !== transformProof.rawKey ||
    output!.uploadObject.size !== transformProof.size ||
    output!.uploadObject.contentType !== 'image/png'
  )
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
  const outputs = await appendExecutionBatch(client, row, [
    { index: 0, assetId: prepared.assetId },
  ]);
  await registerAssetHistory(client, {
    ownerId: owner,
    producerKind: 'canvas.image.transform',
    businessTaskId: id,
    outputIndex: 0,
    assetId: prepared.assetId,
    mediaType: 'image',
    completedAt: utcISOString(),
    outputKind: 'edit',
    displayPrompt: null,
    transcript: null,
    sourceLabel: '画布图片编辑',
    sourceSnapshot: {
      name: canvas.title,
      nodeId: input.nodeId,
      sourceAssetId: prepared.sourceAssetId,
    },
    context: { projectId: canvas.project_id, contextType: 'canvas', contextId: canvasId },
    width: transformProof.width,
    height: transformProof.height,
    durationSeconds: null,
  });
  await handoffAssetBootstrap(client, owner, [prepared.assetId]);
  return executionView({ ...row, outputs });
}

export async function readExecution(
  store: CanvasStore,
  owner: string,
  canvasId: string,
  id: string,
) {
  const row = (
    await store.pool.query<ExecutionRow>(
      `SELECT e.*,${outputProjection} FROM mio_canvas_executions e
        WHERE e.owner_id=$1 AND e.canvas_id=$2 AND e.id=$3`,
      [owner, canvasId, id],
    )
  ).rows[0];
  if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'EXECUTION_NOT_FOUND');
  return executionView(row);
}

export async function listExecutions(
  store: CanvasStore,
  owner: string,
  canvasId: string,
  query: PageInput,
) {
  await ownedCanvas(store.pool, owner, canvasId);
  const { rows } = await store.pool.query<ExecutionSummaryRow & { more: boolean }>(
    `WITH candidates AS MATERIALIZED (
      SELECT id,list_order,used_input_count FROM mio_canvas_executions
      WHERE owner_id=$1 AND canvas_id=$2 AND ($3::bigint IS NULL OR list_order<$3)
      ORDER BY list_order DESC LIMIT ($4::integer + 1)
    ), sized AS MATERIALIZED (
      SELECT id,list_order,
        row_number() OVER (ORDER BY list_order DESC) AS ordinal,
        sum(used_input_count) OVER (ORDER BY list_order DESC) AS input_count
      FROM candidates
    ), boundaries AS (
      SELECT max(list_order) AS sentinel FROM sized WHERE ordinal>$4 OR input_count>4000
    )
    SELECT e.id,e.canvas_id,e.node_id,e.result_node_id,e.operation,e.status,e.used_inputs,e.error_code,e.error_message,
      e.cancel_requested,e.text_abort_cause,e.model_observation,e.can_recover,e.created_at,e.updated_at,e.list_order,
      b.sentinel IS NOT NULL AS more,
      COALESCE((
        SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
          'resultId',r.id,'index',r.output_index,'assetId',r.asset_id,'materialId',r.material_id
        )) ORDER BY r.output_index)
        FROM mio_canvas_results r WHERE r.owner_id=e.owner_id AND r.canvas_id=e.canvas_id
          AND r.node_id=COALESCE(e.result_node_id,e.node_id) AND r.batch_id=e.id
      ),'[]'::jsonb) AS outputs,
      (e.can_recover AND (e.recovery_until IS NULL OR e.recovery_until>statement_timestamp())) AS current_can_recover
    FROM sized s JOIN mio_canvas_executions e ON e.id=s.id CROSS JOIN boundaries b
    WHERE b.sentinel IS NULL OR s.list_order>b.sentinel
    ORDER BY s.list_order DESC`,
    [owner, canvasId, query.after, query.limit],
  );
  const last = rows.at(-1);
  return {
    items: rows.map(executionSummary),
    nextCursor: last?.more
      ? Buffer.from(
          JSON.stringify({ scope: query.scope, after: last.list_order }),
          'utf8',
        ).toString('base64url')
      : null,
  };
}

export async function requestExecutionRecovery(
  client: PoolClient,
  owner: string,
  canvasId: string,
  id: string,
  available: (operation: CanvasOperation) => boolean,
) {
  const row = (
    await client.query<ExecutionRow>(
      `SELECT e.*,${outputProjection} FROM mio_canvas_executions e
        WHERE e.owner_id=$1 AND e.canvas_id=$2 AND e.id=$3 FOR UPDATE OF e`,
      [owner, canvasId, id],
    )
  ).rows[0];
  if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'EXECUTION_NOT_FOUND');
  if (row.recovery_checkpoint) return executionView(row);
  if (!row.current_can_recover || !row.downstream_id)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'EXECUTION_NOT_RECOVERABLE');

  let checkpoint: ExecutionRow['recovery_checkpoint'] = null;
  if (remoteImageOperations.some((operation) => operation === row.operation)) {
    if (!available(row.operation))
      throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_IMAGE_UNAVAILABLE');
    const recovery = await readImageRecovery(client, owner, row.downstream_id);
    if (recovery.canRecover) checkpoint = recovery.checkpoint;
  } else if (mediaOperations.some((operation) => operation === row.operation)) {
    if (!available(row.operation)) {
      const operation = row.operation as MediaOperation;
      const code = isVideoJobOperation(operation)
        ? 'CANVAS_VIDEO_UNAVAILABLE'
        : operation === 'audio.generate'
          ? 'CANVAS_AUDIO_UNAVAILABLE'
          : 'CANVAS_MEDIA_UNAVAILABLE';
      throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, code);
    }
    const nativeRevision = await nativeMediaCheckpoint(client, row, row.downstream_id);
    if (nativeRevision !== null) checkpoint = { nativeRevision };
  }
  if (!checkpoint) throw new CanvasError(HTTP_STATUS.CONFLICT, 'EXECUTION_NOT_RECOVERABLE');
  const next = (
    await client.query<ExecutionRow>(
      `UPDATE mio_canvas_executions SET status='running',can_recover=false,recovery_until=NULL,
        recovery_checkpoint=$2::jsonb,error_code=NULL,error_message=NULL,lease_id=NULL,lease_until=NULL,run_after=now(),updated_at=now()
        WHERE id=$1 RETURNING *`,
      [id, JSON.stringify(checkpoint)],
    )
  ).rows[0]!;
  return executionView({ ...next, ...(row.outputs === undefined ? {} : { outputs: row.outputs }) });
}

export async function cancelExecution(
  client: PoolClient,
  owner: string,
  canvasId: string,
  id: string,
) {
  const row = (
    await client.query<ExecutionRow>(
      `SELECT e.*,${outputProjection} FROM mio_canvas_executions e
        WHERE e.owner_id=$1 AND e.canvas_id=$2 AND e.id=$3 FOR UPDATE OF e`,
      [owner, canvasId, id],
    )
  ).rows[0];
  if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'EXECUTION_NOT_FOUND');
  if (row.operation !== 'text.generate')
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'EXECUTION_CANCEL_UNSUPPORTED');
  const [changed] = await requestTextCancellation(client, owner, canvasId, { executionId: id });
  return {
    view: executionView(changed ? { ...row, ...changed } : row),
    signal: changed !== undefined,
  };
}

export async function claimExecution(store: CanvasStore, operations: readonly CanvasOperation[]) {
  return (
    await store.pool.query<ExecutionRow>(
      `WITH due AS (
        SELECT id FROM mio_canvas_executions e
        WHERE operation=ANY($2::text[]) AND status IN ('queued','running') AND run_after<=now()
          AND (lease_until IS NULL OR lease_until<=now())
          AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=e.owner_id)
        ORDER BY run_after,list_order LIMIT 1 FOR UPDATE SKIP LOCKED
      ) UPDATE mio_canvas_executions e SET lease_id=$1,lease_until=now()+interval '5 minutes'
        FROM due WHERE e.id=due.id RETURNING e.*`,
      [createId(), operations],
    )
  ).rows[0];
}

export async function deferExecution(store: CanvasStore, row: ExecutionRow, seconds: number) {
  await store.pool.query(
    `UPDATE mio_canvas_executions e SET lease_id=NULL,lease_until=NULL,run_after=now()+$3*interval '1 second'
      WHERE id=$1 AND lease_id=$2
        AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=e.owner_id)`,
    [row.id, row.lease_id, seconds],
  );
}

export async function wakeCanvasExecutionsByDownstream(
  store: CanvasStore,
  operations: readonly CanvasOperation[],
  downstreamId: string,
): Promise<boolean> {
  const updated = await store.pool.query(
    `UPDATE mio_canvas_executions e SET run_after=now()
      WHERE operation=ANY($1::text[]) AND status IN ('queued','running') AND downstream_id=$2
        AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=e.owner_id)`,
    [operations, downstreamId],
  );
  return Boolean(updated.rowCount);
}

export interface ExecutionOutcome {
  readonly status: CanvasExecutionStatus;
  readonly downstreamId: string | null;
  readonly outputs: readonly ExecutionOutput[];
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly canRecover: boolean;
  readonly recoveryUntil: Date | null;
}

/** Public image recovery owns the action. This metadata-only projection matches its durable eligibility. */
export async function readImageRecovery(
  database: Pick<PoolClient, 'query'>,
  owner: string,
  id: string,
): Promise<
  Pick<ExecutionOutcome, 'canRecover' | 'recoveryUntil'> & {
    checkpoint: ImageRecoveryCheckpoint | null;
  }
> {
  const row = (
    await database.query<{
      canRecover: boolean;
      recoveryUntil: Date | null;
      checkpoint: ImageRecoveryCheckpoint;
    }>(
      `SELECT ${imageRecoverableSQL} AS "canRecover",
        CASE WHEN j.state IN ('failed','unknown') THEN ${queryDeadline} END AS "recoveryUntil",
        jsonb_build_object('sequence',j.active_recovery_seq,'queryAttempt',j.query_attempt) AS checkpoint
        FROM mio_image_jobs j JOIN mio_image_executions e ON e.job_id=j.id
        WHERE j.owner_id=$1 AND j.id=$2`,
      [owner, id],
    )
  ).rows[0];
  return row ?? { canRecover: false, recoveryUntil: null, checkpoint: null };
}

export function settleExecution(store: CanvasStore, row: ExecutionRow, outcome: ExecutionOutcome) {
  return transaction(store.pool, async (client) => {
    await lockAssetOwner(client, row.owner_id);
    const live = (
      await client.query<{ cancel_requested: boolean; observed_finish: string | null }>(
        `SELECT cancel_requested,model_observation->>'finish' AS observed_finish FROM mio_canvas_executions WHERE id=$1 AND owner_id=$2 AND lease_id=$3 FOR UPDATE`,
        [row.id, row.owner_id, row.lease_id],
      )
    ).rows[0];
    if (!live) return;
    let status = outcome.status;
    let errorCode = outcome.errorCode;
    let errorMessage = outcome.errorMessage;
    let canRecover = outcome.canRecover;
    if (
      row.operation === 'text.generate' &&
      live.cancel_requested &&
      status === 'succeeded' &&
      live.observed_finish !== 'stop'
    ) {
      status = 'cancelled';
      errorCode = null;
      errorMessage = null;
    }
    if (status !== 'cancelled' && outcome.outputs.length > 0) {
      const destination =
        'destination' in row.prepared
          ? await materializeMediaTarget(client, row, row.prepared.destination)
          : undefined;
      if (typeof destination === 'string') {
        status = 'failed';
        errorCode = destination;
        errorMessage = null;
        canRecover = false;
      } else {
        const added = await appendExecutionBatch(client, row, outcome.outputs, destination);
        if (
          isVideoJobOperation(row.operation) ||
          row.operation === 'video.trim' ||
          row.operation === 'clip.render'
        ) {
          await enqueueCanvasDerivatives(
            client,
            row.owner_id,
            added.flatMap((output) =>
              'assetId' in output && output.assetId ? [output.assetId] : [],
            ),
          );
        }
      }
    }
    await client.query(
      `UPDATE mio_canvas_executions SET status=$2,downstream_id=$3,error_code=$4,error_message=$5,can_recover=$6,recovery_until=$7,
        recovery_checkpoint=NULL,lease_id=NULL,lease_until=NULL,run_after=now()+interval '1 second',updated_at=now()
        WHERE id=$1`,
      [
        row.id,
        status,
        outcome.downstreamId,
        errorCode,
        errorMessage,
        canRecover,
        outcome.recoveryUntil,
      ],
    );
    if (
      row.downstream_id === null &&
      (outcome.downstreamId !== null || (!outcome.canRecover && outcome.status !== 'running'))
    ) {
      const prepared = row.prepared;
      if ('inputAssetIds' in prepared && prepared.inputAssetIds.length > 0)
        await replaceAssetHolders(
          client,
          row.owner_id,
          [{ type: 'canvas_execution', id: row.id, assetIds: [] }],
          undefined,
          { ownerLocked: true },
        );
      if (
        outcome.downstreamId === null &&
        prepared.operation === 'video.generate' &&
        'request' in prepared &&
        prepared.request.parameters.references?.some((reference) => 'materialId' in reference)
      )
        await releaseReservedVideoMaterials(client, row.owner_id, [row.id]);
    }
  });
}

export type ExecutionView = ReturnType<typeof executionView>;
