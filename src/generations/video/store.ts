import type { AdmissionTransaction } from '../transaction.ts';
import type { Pool, PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { GenerationError } from '../errors.ts';
import { transaction } from '../transaction.ts';
import { VideoExecutionStore } from './execution-store.ts';
import { replaceAssetHolders } from '../../asset-library/references.ts';
import {
  attachVideoMaterials,
  insertAttachedVideoMaterials,
} from '../../materials/video-references.ts';
import type { VideoMaterialReference } from '../../materials/video-references.ts';
import { publicVideoParameters } from './business.ts';
import {
  hasVideoResultUrl,
  VIDEO_EXECUTOR_QUERY_INTERVAL_MS,
  VIDEO_QUOTA_LOCK,
} from './execution.ts';
import type { VideoCheckpoint, VideoJobCommand } from './execution.ts';
import { VIDEO_GLOBAL_QUOTA, VIDEO_USER_QUOTA } from './contracts.ts';
import type { VideoCreateRequest, VideoJobView } from './contracts.ts';

const ACTIVE_STATES = "'accepted','submitted','processing','materializing'";

interface VideoJobRow {
  id: string;
  request_id: string;
  command: VideoJobCommand;
  state: VideoJobView['state'];
  error_code: string | null;
  error_message: string | null;
  cancellation_requested: boolean;
  cancellation_supported: boolean;
  cancellation_status: VideoJobView['cancellation']['status'];
  phase: VideoJobView['stage'];
  checkpoint: VideoCheckpoint | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
  outputs: {
    index: number;
    assetId: string | null;
    status: VideoJobView['outputs'][number]['status'];
    errorCode: string | null;
    sizeBytes: number | null;
    sha256: string | null;
    width: number | null;
    height: number | null;
    durationMs: number | null;
    hasAudio: boolean | null;
  }[];
}

export interface VideoJobCursor {
  createdAt: string;
  id: string;
}

export function canRecoverResult(
  { state, phase, checkpoint }: Pick<VideoJobRow, 'state' | 'phase' | 'checkpoint'>,
  registered: number[],
): boolean {
  return (
    phase === 'done' &&
    !checkpoint?.cleaned &&
    ((state === 'failed' &&
      checkpoint?.subtitlePipeline !== undefined &&
      checkpoint.subtitlePipeline.chunks.some(
        (chunk) =>
          chunk.state === 'staged_verified' ||
          (chunk.state === 'failed' &&
            chunk.errorCode === 'VIDEO_MATERIALIZATION_FAILED' &&
            Boolean(chunk.childJobId && chunk.sliceAssetId)),
      )) ||
      ((state === 'materialization_failed' || state === 'partial') &&
        Array.isArray(checkpoint?.videos) &&
        checkpoint.videos.length <= 16 &&
        checkpoint.videos.some(
          (video, index) => hasVideoResultUrl(video) && !registered.includes(index),
        )))
  );
}

async function activateResult(client: PoolClient, jobId: string) {
  await client.query(
    `UPDATE mio_video_jobs SET state='materializing',error_code=NULL,error_message=NULL,
          completed_at=NULL,updated_at=now() WHERE id=$1`,
    [jobId],
  );
}

async function resumeVideoResult(client: PoolClient, jobId: string) {
  // Legacy terminal rows did not keep the query window. Their last execution update
  // followed the automatic reply, so it is a conservative anchor for the first refresh.
  await client.query(
    `UPDATE mio_video_executions SET phase='materializing',claim_id=NULL,
          next_query_at=NULL,checkpoint=(checkpoint-ARRAY['expired','invalidOutputs'])||jsonb_build_object(
            'materializationAttempts',0,'recoveryQuery','{"state":"available"}'::jsonb,
            'refreshAt',COALESCE(checkpoint->'refreshAt',to_jsonb(updated_at+$2*interval '1 millisecond'))
          ),updated_at=now()
          WHERE job_id=$1`,
    [jobId, VIDEO_EXECUTOR_QUERY_INTERVAL_MS],
  );
}

// Even when every active parent needs slicing, one global slot must be
// available to make progress. Other video jobs can finish independently.
async function capacity(
  client: PoolClient,
  ownerId: string,
  kind: 'child' | 'subtitle' | 'job',
): Promise<void> {
  const counts = await client.query<{
    all_count: string;
    owner_count: string;
    subtitle_count: string;
  }>(
    `SELECT count(*) AS all_count,
       count(*) FILTER (WHERE owner_id=$1 AND parent_job_id IS NULL) AS owner_count,
       count(*) FILTER (WHERE parent_job_id IS NULL AND command#>>'{request,sceneKey}'='video.subtitle_remove') AS subtitle_count
     FROM mio_video_jobs WHERE state IN (${ACTIVE_STATES})`,
    [ownerId],
  );
  if (
    Number(counts.rows[0]!.all_count) >= VIDEO_GLOBAL_QUOTA ||
    (kind !== 'child' && Number(counts.rows[0]!.owner_count) >= VIDEO_USER_QUOTA) ||
    (kind === 'subtitle' && Number(counts.rows[0]!.subtitle_count) >= VIDEO_GLOBAL_QUOTA - 1)
  )
    throw new GenerationError(HTTP_STATUS.TOO_MANY_REQUESTS, 'VIDEO_QUOTA_EXCEEDED');
}

export class VideoGenerationStore {
  private readonly pool: Pool;
  private readonly execution: VideoExecutionStore;

  constructor(
    pool: Pool,
    wakeCanvas?: (downstreamId: string) => Promise<void>,
    derivativesEnabled = false,
    onVideoReady?: () => void,
  ) {
    this.pool = pool;
    this.execution = new VideoExecutionStore(
      pool,
      capacity,
      wakeCanvas,
      derivativesEnabled,
      onVideoReady,
    );
  }

  executorStore() {
    return this.execution;
  }

  async byRequest(ownerId: string, requestId: string) {
    const row = (
      await this.pool.query<{ id: string; input_hash: string }>(
        'SELECT id,input_hash FROM mio_video_jobs WHERE owner_id=$1 AND request_id=$2 AND parent_job_id IS NULL',
        [ownerId, requestId],
      )
    ).rows[0];
    return row ? { jobId: row.id, inputHash: row.input_hash } : undefined;
  }

  async recover(ownerId: string, jobId: string, signal?: AbortSignal): Promise<void> {
    await transaction(
      this.pool,
      async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [VIDEO_QUOTA_LOCK]);
        signal?.throwIfAborted();
        // Match completion's lock order and read both rows after any execution lock wait.
        const execution = await client.query(
          `SELECT e.job_id FROM mio_video_executions e
           JOIN mio_video_jobs j ON j.id=e.job_id
           WHERE e.job_id=$1 AND j.owner_id=$2 AND j.parent_job_id IS NULL FOR UPDATE OF e`,
          [jobId, ownerId],
        );
        signal?.throwIfAborted();
        if (!execution.rowCount) throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
        const result = await client.query<
          Pick<VideoJobRow, 'state' | 'phase' | 'checkpoint'> & { registered: number[] }
        >(
          `SELECT j.state,e.phase,e.checkpoint,ARRAY(
            SELECT output_index FROM mio_video_outputs WHERE job_id=j.id AND phase='registered'
           ) AS registered FROM mio_video_jobs j
           JOIN mio_video_executions e ON e.job_id=j.id
           WHERE j.id=$1 AND j.owner_id=$2 FOR UPDATE OF j`,
          [jobId, ownerId],
        );
        signal?.throwIfAborted();
        const row = result.rows[0];
        if (!row) throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
        if (
          row.state === 'completed' ||
          (row.state === 'materializing' && row.phase === 'materializing')
        )
          return;
        if (!canRecoverResult(row, row.registered))
          throw new GenerationError(HTTP_STATUS.CONFLICT, 'RESULT_CONFLICT');
        const pipeline = row.checkpoint?.subtitlePipeline;
        await capacity(client, ownerId, pipeline ? 'subtitle' : 'job');
        signal?.throwIfAborted();
        await activateResult(client, jobId);
        if (pipeline) {
          const chunks = [...pipeline.chunks];
          for (const chunk of pipeline.chunks) {
            if (chunk.state !== 'failed') continue;
            const { index, startSec, endSec, sliceRequestId, sliceAssetId } = chunk;
            // Generation already succeeded. Reopen the retained URL (or refresh
            // it via GET on the original upstream ID), never submit another job.
            if (
              chunk.errorCode === 'VIDEO_MATERIALIZATION_FAILED' &&
              chunk.childJobId &&
              chunk.sliceAssetId
            ) {
              await capacity(client, ownerId, 'child');
              await resumeVideoResult(client, chunk.childJobId);
              await activateResult(client, chunk.childJobId);
              chunks[chunk.index] = {
                index,
                startSec,
                endSec,
                sliceRequestId,
                childRequestId: chunk.childRequestId,
                state: 'child_running',
                childJobId: chunk.childJobId,
                sliceAssetId: chunk.sliceAssetId,
              };
              continue;
            }
            chunks[index] = {
              index,
              startSec,
              endSec,
              state: 'pending' as const,
              childRequestId: createId(),
              sliceRequestId: sliceAssetId ? sliceRequestId : createId(),
              ...(sliceAssetId ? { sliceAssetId } : {}),
            };
          }
          await client.query(
            `UPDATE mio_video_executions SET phase='materializing',claim_id=NULL,
               next_query_at=NULL,checkpoint=jsonb_set(checkpoint,'{subtitlePipeline}',$2),updated_at=now()
             WHERE job_id=$1`,
            [
              jobId,
              JSON.stringify({
                source: pipeline.source,
                stage: 'processing_chunks',
                chunks,
                requestId: createId(),
              }),
            ],
          );
        } else {
          await resumeVideoResult(client, jobId);
        }
        signal?.throwIfAborted();
      },
      signal,
    );
  }

  async create(
    ownerId: string,
    request: VideoCreateRequest,
    inputHash: string,
    command: VideoJobCommand,
    admitted: Record<string, unknown>,
    snapshot: Record<string, unknown>,
    routeSnapshot: Record<string, unknown>,
    signal?: AbortSignal,
    attached?: readonly VideoMaterialReference[],
    persist: AdmissionTransaction<{ jobId: string; created: boolean }> = (write, abort) =>
      transaction(this.pool, write, abort),
  ): Promise<{ jobId: string; created: boolean }> {
    return persist(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [VIDEO_QUOTA_LOCK]);
      signal?.throwIfAborted();
      const existing = await client.query<{ id: string; input_hash: string }>(
        'SELECT id,input_hash FROM mio_video_jobs WHERE owner_id=$1 AND request_id=$2',
        [ownerId, request.requestId],
      );
      signal?.throwIfAborted();
      if (existing.rows[0]) {
        if (existing.rows[0].input_hash !== inputHash)
          throw new GenerationError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
        return { jobId: existing.rows[0].id, created: false };
      }
      await capacity(
        client,
        ownerId,
        request.sceneKey === 'video.subtitle_remove' ? 'subtitle' : 'job',
      );
      signal?.throwIfAborted();
      const jobId = createId();
      if (attached)
        await insertAttachedVideoMaterials(client, ownerId, request.requestId, jobId, attached);
      else if (command.certifiedImages?.length)
        await attachVideoMaterials(
          client,
          ownerId,
          request.requestId,
          jobId,
          command.certifiedImages,
        );
      await client.query(
        `INSERT INTO mio_video_jobs
          (id,owner_id,request_id,input_hash,command,admitted,route_snapshot,state)
         VALUES($1,$2,$3,$4,$5,$6,$7,'accepted')`,
        [
          jobId,
          ownerId,
          request.requestId,
          inputHash,
          JSON.stringify(command),
          JSON.stringify(admitted),
          JSON.stringify(routeSnapshot),
        ],
      );
      signal?.throwIfAborted();
      await client.query(
        "INSERT INTO mio_video_executions(job_id,phase,snapshot) VALUES($1,'ready',$2)",
        [jobId, JSON.stringify(snapshot)],
      );
      const inputIds = command.inputSnapshot.map((input) => input.assetId);
      if (inputIds.length) {
        signal?.throwIfAborted();
        await replaceAssetHolders(
          client,
          ownerId,
          [{ type: 'video_input', id: jobId, assetIds: inputIds }],
          undefined,
          command.history &&
            'context' in command.history &&
            command.history.context.contextType === 'canvas'
            ? { source: `canvas_execution:${request.requestId}` }
            : undefined,
        );
      }
      return { jobId, created: true };
    }, signal);
  }

  async get(ownerId: string, jobId: string): Promise<VideoJobView> {
    const row = (
      await this.pool.query<VideoJobRow>(
        `SELECT j.id,j.request_id,j.command,j.state,j.error_code,j.error_message,
          j.cancellation_requested,j.cancellation_supported,j.cancellation_status,
          e.phase,e.checkpoint,
          j.created_at,j.updated_at,j.completed_at,
          COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
              'index',o.output_index,'assetId',o.asset_id,'status',o.phase,
              'errorCode',o.error_code,'sizeBytes',o.size_bytes,'sha256',o.sha256,
              'width',o.width,'height',o.height,'durationMs',o.duration_ms,'hasAudio',o.has_audio
            ) ORDER BY o.output_index)
            FROM mio_video_outputs o WHERE o.job_id=j.id
          ),'[]'::jsonb) AS outputs
         FROM mio_video_jobs j JOIN mio_video_executions e ON e.job_id=j.id
         WHERE j.owner_id=$1 AND j.id=$2 AND j.parent_job_id IS NULL`,
        [ownerId, jobId],
      )
    ).rows[0];
    if (!row) throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
    const request = row.command.request;
    const privateInput = row.command.providerPrompt !== undefined;
    const { references } = request.parameters;
    const recoverable = canRecoverResult(
      row,
      row.outputs.filter((output) => output.status === 'registered').map((output) => output.index),
    );
    return {
      id: row.id,
      requestId: row.request_id,
      modelRef: request.modelRef,
      mode: request.parameters.mode,
      state: row.state,
      stage: row.phase,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      completedAt: row.completed_at?.toISOString() ?? null,
      effectiveParameters:
        privateInput && references
          ? {
              ...request.parameters,
              references: references.filter((ref) => ref.mediaType !== 'audio'),
            }
          : publicVideoParameters(request.parameters, row.command.certifiedImages),
      inputSnapshot: privateInput
        ? row.command.inputSnapshot.filter((ref) => ref.mediaType !== 'audio')
        : row.command.inputSnapshot,
      outputs: row.outputs.map((output) => ({
        index: output.index,
        assetId: output.assetId,
        mediaType: 'video' as const,
        status: output.status,
        errorCode: output.errorCode,
        sizeBytes: output.sizeBytes,
        sha256: output.sha256,
        width: output.width,
        height: output.height,
        durationSeconds: output.durationMs === null ? null : output.durationMs / 1000,
        hasAudio: output.hasAudio,
      })),
      error: row.error_code ? { code: row.error_code, message: row.error_message } : null,
      cancellation: {
        requested: row.cancellation_requested,
        supported: row.cancellation_supported,
        status: row.cancellation_status,
      },
      recovery: {
        available: recoverable,
        reason: recoverable ? null : 'NO_RECOVERABLE_RESULT',
      },
    };
  }

  async list(ownerId: string, limit: number, cursor?: VideoJobCursor) {
    const cursorClause = cursor ? 'AND (j.created_at,j.id)<($2::timestamptz,$3::uuid)' : '';
    const limitParameter = cursor ? '$4' : '$2';
    const parameters = cursor
      ? [ownerId, cursor.createdAt, cursor.id, limit + 1]
      : [ownerId, limit + 1];
    const rows = (
      await this.pool.query<{
        id: string;
        request_id: string;
        model_ref: string;
        mode: string;
        state: VideoJobView['state'];
        phase: VideoJobView['stage'];
        error_code: string | null;
        created_at: Date;
        updated_at: Date;
        cursor_time: string;
      }>(
        `SELECT j.id,j.request_id,
          j.command#>>'{request,modelRef}' AS model_ref,
          j.command#>>'{request,parameters,mode}' AS mode,
          j.state,e.phase,j.error_code,j.created_at,j.updated_at,
          to_char(j.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
         FROM mio_video_jobs j JOIN mio_video_executions e ON e.job_id=j.id
         WHERE j.owner_id=$1 AND j.parent_job_id IS NULL ${cursorClause}
         ORDER BY j.created_at DESC,j.id DESC LIMIT ${limitParameter}`,
        parameters,
      )
    ).rows;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((row) => ({
        id: row.id,
        requestId: row.request_id,
        modelRef: row.model_ref,
        mode: row.mode,
        state: row.state,
        stage: row.phase,
        error: row.error_code ? { code: row.error_code } : null,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      })),
      nextCursor:
        rows.length > limit && last
          ? Buffer.from(JSON.stringify({ createdAt: last.cursor_time, id: last.id })).toString(
              'base64url',
            )
          : null,
    };
  }
}
