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
import { transaction } from '../generations/transaction.ts';
import { CanvasError, invalidBody } from './contracts.ts';
import type { PageInput, UsedInput } from './contracts.ts';
import type {
  CanvasExecutionStatus,
  ExecutionInput,
  ExecutionRow,
  ImageRecoveryCheckpoint,
  PreparedExecution,
} from './execution-contracts.ts';
import { authorizeCanvasMedia } from './media-bindings.ts';
import { prepareImage, readExecutionSources, visibleImagePrompt } from './prepare-execution.ts';
import { appendExecutionBatch } from './results.ts';
import { resultJsonSQL } from './rows.ts';
import { ownedCanvas, ownedNode, page, requireActive } from './store.ts';
import type { BrowserTransformProof } from './transform-image.ts';
import type { CanvasStore } from './store.ts';

const outputProjection = `COALESCE((
  SELECT jsonb_agg(${resultJsonSQL} ORDER BY r.output_index) FROM mio_canvas_results r
    WHERE r.owner_id=e.owner_id AND r.canvas_id=e.canvas_id AND r.node_id=e.node_id AND r.batch_id=e.id
),'[]'::jsonb) AS outputs,
  (e.can_recover AND (e.recovery_until IS NULL OR e.recovery_until>statement_timestamp())) AS current_can_recover`;

function executionView(row: ExecutionRow) {
  const prepared = row.prepared;
  return {
    executionId: row.id,
    canvasId: row.canvas_id,
    nodeId: row.node_id,
    operation: prepared.operation,
    status: row.status,
    usedInputs: row.used_inputs,
    displayPrompt: prepared.operation === 'image.generate' ? visibleImagePrompt(prepared) : null,
    outputs: row.outputs ?? [],
    errorCode: row.error_code,
    canCancel: false,
    canRecover: row.current_can_recover ?? row.can_recover,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function createExecution(
  store: CanvasStore,
  client: PoolClient,
  owner: string,
  canvasId: string,
  input: ExecutionInput,
  imageAvailable: boolean,
  transformProof?: BrowserTransformProof,
) {
  const canvas = await ownedCanvas(client, owner, canvasId);
  requireActive(canvas);
  if (canvas.revision !== input.baseRevision)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
  const node = await ownedNode(client, owner, canvasId, input.nodeId);
  if (node.output_version !== input.expectedOutputVersion)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'OUTPUT_VERSION_CONFLICT');
  if (node.node_type !== 'image') invalidBody();

  const id = createId();
  const { operation } = input;
  if (operation !== 'image.transform' && !imageAvailable)
    throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_IMAGE_UNAVAILABLE');
  const sources =
    operation === 'image.transform'
      ? []
      : await readExecutionSources(client, owner, canvasId, input.nodeId);
  const usedInputs: readonly UsedInput[] = sources.map(({ nodeId, resultId, outputVersion }) => ({
    nodeId,
    resultId,
    outputVersion,
  }));
  const prepared: PreparedExecution =
    operation === 'image.transform'
      ? { operation, ...input.parameters }
      : await prepareImage(client, owner, canvasId, id, input, sources, store.materialsInstalled);
  const row = (
    await client.query<ExecutionRow>(
      `INSERT INTO mio_canvas_executions(id,owner_id,canvas_id,node_id,node_generation,
        expected_output_version,prepared,used_inputs,status)
        VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9) RETURNING *`,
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
  const { rows } = await store.pool.query<ExecutionRow>(
    `SELECT e.*,${outputProjection} FROM mio_canvas_executions e
      WHERE e.owner_id=$1 AND e.canvas_id=$2 AND ($3::bigint IS NULL OR e.list_order<$3)
      ORDER BY e.list_order DESC LIMIT $4`,
    [owner, canvasId, query.after, query.limit + 1],
  );
  return page(rows, query, executionView);
}

export async function requestExecutionRecovery(
  client: PoolClient,
  owner: string,
  canvasId: string,
  id: string,
  imageAvailable: boolean,
) {
  const row = (
    await client.query<ExecutionRow>(
      `SELECT e.*,${outputProjection} FROM mio_canvas_executions e
        WHERE e.owner_id=$1 AND e.canvas_id=$2 AND e.id=$3`,
      [owner, canvasId, id],
    )
  ).rows[0];
  if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'EXECUTION_NOT_FOUND');
  if (row.recovery_checkpoint) return executionView(row);
  if (!row.current_can_recover)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'EXECUTION_NOT_RECOVERABLE');
  if (!imageAvailable)
    throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_IMAGE_UNAVAILABLE');
  const recovery = await readImageRecovery(client, owner, row.downstream_id!);
  if (!recovery.canRecover || !recovery.checkpoint)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'EXECUTION_NOT_RECOVERABLE');
  const next = (
    await client.query<ExecutionRow>(
      `UPDATE mio_canvas_executions SET status='running',can_recover=false,recovery_until=NULL,
        recovery_checkpoint=$2::jsonb,error_code=NULL,run_after=now(),updated_at=now() WHERE id=$1 RETURNING *`,
      [id, JSON.stringify(recovery.checkpoint)],
    )
  ).rows[0]!;
  return executionView({ ...next, ...(row.outputs === undefined ? {} : { outputs: row.outputs }) });
}

export async function claimExecution(store: CanvasStore) {
  return (
    await store.pool.query<ExecutionRow>(
      `WITH due AS (
        SELECT id FROM mio_canvas_executions e
        WHERE status IN ('queued','running') AND run_after<=now()
          AND (lease_until IS NULL OR lease_until<=now())
          AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=e.owner_id)
        ORDER BY run_after,list_order LIMIT 1 FOR UPDATE SKIP LOCKED
      ) UPDATE mio_canvas_executions e SET lease_id=$1,lease_until=now()+interval '5 minutes'
        FROM due WHERE e.id=due.id RETURNING e.*`,
      [createId()],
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

export interface ExecutionOutcome {
  readonly status: CanvasExecutionStatus;
  readonly downstreamId: string | null;
  readonly outputs: readonly { index: number; assetId: string }[];
  readonly errorCode: string | null;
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
      `SELECT (j.state='materialization_failed' AND j.active_recovery_seq<2147483647
          OR j.state IN ('failed','unknown') AND j.upstream_task_id IS NOT NULL
            AND j.query_attempt<j.async_max_queries AND j.async_deadline>statement_timestamp()
            AND to_timestamp((j.command->>'expiresAt')::double precision/1000)>statement_timestamp()) IS TRUE AS "canRecover",
        CASE WHEN j.state IN ('failed','unknown') THEN
          LEAST(j.async_deadline,to_timestamp((j.command->>'expiresAt')::double precision/1000))
        END AS "recoveryUntil",
        jsonb_build_object('sequence',j.active_recovery_seq,'queryAttempt',j.query_attempt) AS checkpoint
        FROM mio_image_jobs j JOIN mio_image_executions x ON x.job_id=j.id
        WHERE j.owner_id=$1 AND j.id=$2`,
      [owner, id],
    )
  ).rows[0];
  return row ?? { canRecover: false, recoveryUntil: null, checkpoint: null };
}

export function settleExecution(store: CanvasStore, row: ExecutionRow, outcome: ExecutionOutcome) {
  return transaction(store.pool, async (client) => {
    await lockAssetOwner(client, row.owner_id);
    const live = await client.query(
      `SELECT 1 FROM mio_canvas_executions WHERE id=$1 AND owner_id=$2 AND lease_id=$3 FOR UPDATE`,
      [row.id, row.owner_id, row.lease_id],
    );
    if (!live.rowCount) return;
    if (outcome.outputs.length > 0) await appendExecutionBatch(client, row, outcome.outputs);
    await client.query(
      `UPDATE mio_canvas_executions SET status=$2,downstream_id=$3,error_code=$4,can_recover=$5,recovery_until=$6,
        recovery_checkpoint=NULL,lease_id=NULL,lease_until=NULL,run_after=now()+interval '1 second',updated_at=now()
        WHERE id=$1`,
      [
        row.id,
        outcome.status,
        outcome.downstreamId,
        outcome.errorCode,
        outcome.canRecover,
        outcome.recoveryUntil,
      ],
    );
    if (
      row.downstream_id === null &&
      (outcome.downstreamId !== null || (!outcome.canRecover && outcome.status !== 'running')) &&
      row.prepared.operation !== 'image.transform' &&
      row.prepared.inputAssetIds.length > 0
    )
      await replaceAssetHolders(client, row.owner_id, [
        { type: 'canvas_execution', id: row.id, assetIds: [] },
      ]);
  });
}

export type ExecutionView = ReturnType<typeof executionView>;
