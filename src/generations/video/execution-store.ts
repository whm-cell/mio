import { releaseGenerationInputs } from '../../assets/storage-store.ts';
import { recordGenerationCreationLog } from '../creation-log.ts';
import type { Pool, PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { utcISOString } from '@mio/foundation/time';
import { GenerationError } from '../errors.ts';
import { MaterialError } from '../../materials/contracts.ts';
import { transaction } from '../transaction.ts';
import { enqueueVideoDerivativeIntents } from '../../assets/media-ready.ts';
import { canonicalStoredMime } from '../../assets/media-formats.ts';
import { isAssetGcDeleted } from '../../assets/gc.ts';
import { registerAssetHistory } from '../../asset-library/history.ts';
import {
  addAssetHolders,
  handoffAssetBootstrap,
  lockAssetOwner,
  replaceAssetHolders,
} from '../../asset-library/references.ts';
import type { VideoAdmissionSnapshot } from '../../providers/contracts.ts';
import { planVideoSceneRoute, selectUpscaleDuration, videoSceneRequest } from './upscale.ts';
import {
  subtitleTargetSeconds,
  type SubtitleChunk,
  type SubtitlePipeline,
} from './subtitle-chunks.ts';
import { videoRequestHash } from './contracts.ts';
import type { VideoJobCommand } from './execution.ts';
import { publicVideoParameters } from './business.ts';
import {
  assertAttachedVideoMaterials,
  releaseAttachedVideoMaterials,
} from '../../materials/video-references.ts';
import type { VideoJobState } from './contracts.ts';
import type {
  VideoExecution,
  VideoMaterializedOutput,
  VideoQueryRetryCode,
  VideoRecoveryQuery,
  VideoResultSource,
  VideoSubmissionDisposition,
  VideoSubmissionReceipt,
} from './execution.ts';
import {
  freezeVideoSnapshot,
  hasVideoQueryBudget,
  VIDEO_EXECUTOR_MAX_AGE_SECONDS,
  VIDEO_EXECUTOR_MAX_QUERIES,
  VIDEO_EXECUTOR_QUERY_INTERVAL_MS,
  VIDEO_INVALID_OUTPUT_ERRORS,
  VIDEO_MATERIALIZATION_MAX_ATTEMPTS,
  VIDEO_QUERY_RETRY_CODES,
  VIDEO_QUOTA_LOCK,
} from './execution.ts';

const EXECUTOR_LOCK = 672049927;
const CLAIM_SETTLEMENT_TIMEOUT_MS = 2000;
const CLEANUP_RETRY_INTERVAL_MS = 30_000;
const queryRetryCodes = new Set<string>(VIDEO_QUERY_RETRY_CODES);
const videoHistoryScalars = new Set([
  'mode',
  'ratio',
  'aspectRatio',
  'resolution',
  'durationSeconds',
  'generateAudio',
  'audioType',
  'audioSetting',
  'watermark',
  'offPeak',
  'multiShot',
  'cameraFixed',
  'seed',
]);
const executionSelection = `SELECT j.id,j.parent_job_id,j.owner_id,j.error_code,j.command,j.admitted,j.route_snapshot,
  e.phase,e.claim_id,e.snapshot,e.upstream_task_id,e.query_attempt,e.async_max_queries,
  e.async_deadline,e.material_prep,e.checkpoint FROM mio_video_jobs j`;
const runnable = `NOT EXISTS(SELECT 1 FROM mio_video_jobs closed_job JOIN mio_closed_accounts c ON c.user_id=closed_job.owner_id WHERE closed_job.id=e.job_id) AND e.claim_id IS NULL AND e.phase IN ('ready','submitting','waiting','materializing')
  AND (e.next_query_at IS NULL OR e.next_query_at<=statement_timestamp()
    OR (e.phase='waiting' AND (e.async_deadline<=statement_timestamp()
      OR e.query_attempt>=e.async_max_queries)))`;
const terminalExecutionSet = `phase='done',claim_id=NULL,
          snapshot='{}'::jsonb,next_query_at=NULL,updated_at=now()`;

export type VideoClaim = Pick<VideoExecution, 'id' | 'claim_id'>;

export class VideoClaimUnsettled extends Error {
  readonly claim: VideoClaim;

  constructor(claim: VideoClaim, cause: unknown) {
    super('VIDEO_CLAIM_OUTCOME_UNKNOWN', { cause });
    this.claim = claim;
  }
}

// The parent execution is locked and the global quota has been reserved. Persist
// the child and the parent's pointer in the same transaction, before any POST.
async function insertSubtitleChild(
  client: PoolClient,
  row: VideoExecution,
  chunk: Extract<SubtitleChunk, { state: 'child_running' }>,
) {
  const { sliceAssetId: assetId, childJobId, childRequestId } = chunk;
  const {
    rows: [input],
  } = await client.query<{ key: string; etag: string }>(
    `SELECT f.object_key AS key,f.etag FROM mio_media_files f JOIN mio_media_jobs j ON j.id=f.job_id
     WHERE j.owner_id=$1 AND j.request_id=$2 AND f.asset_id=$3 AND j.state='succeeded'
       AND j.operation='video.slice' AND j.business_context->>'subtitleParentId'=$4`,
    [row.owner_id, chunk.sliceRequestId, assetId, row.id],
  );
  if (!input) throw new Error('VIDEO_INPUT_CHANGED');
  const { request, upscale, providerPrompt } = row.command;
  const { fps } = row.checkpoint!.subtitlePipeline!.source;
  const references = [{ assetId, mediaType: 'video', role: 'reference_video' } as const];
  const command: VideoJobCommand = {
    request: {
      ...request,
      requestId: childRequestId,
      parameters: { ...request.parameters, references },
    },
    inputSnapshot: references,
    inputObjects: { [assetId]: input },
    providerPrompt: providerPrompt!,
    history: { publish: false },
    upscale: {
      ...upscale!,
      outputProbeId: createId(),
      postprocessId: createId(),
      source: {
        durationSeconds: Math.max(chunk.endSec - chunk.startSec, subtitleTargetSeconds(chunk, fps)),
        hasAudio: false,
      },
      fallbacks: [],
    },
  };
  await client.query(
    `INSERT INTO mio_video_jobs(id,parent_job_id,owner_id,request_id,input_hash,command,admitted,route_snapshot,state)
     SELECT $1,id,owner_id,$3,$4,$5,admitted,route_snapshot,'accepted' FROM mio_video_jobs WHERE id=$2`,
    [
      childJobId,
      row.id,
      childRequestId,
      videoRequestHash(command.request),
      JSON.stringify(command),
    ],
  );
  // Recheck the frozen account/version before dispatch, including after recovery.
  await client.query(
    "INSERT INTO mio_video_executions(job_id,phase,snapshot) VALUES($1,'ready','{}')",
    [childJobId],
  );
}

/** One session lock owns restart reconciliation; each operation also checks its claim. */
export class VideoExecutionStore {
  private executor: { client: PoolClient; onError: () => void; lost: boolean } | undefined;
  private readonly pool: Pool;
  private readonly capacity: (
    client: PoolClient,
    ownerId: string,
    kind: 'child' | 'job',
  ) => Promise<void>;
  private readonly wakeCanvas: ((downstreamId: string) => Promise<void>) | undefined;
  private readonly derivativesEnabled: boolean;
  private readonly onVideoReady: (() => void) | undefined;

  constructor(
    pool: Pool,
    capacity: (client: PoolClient, ownerId: string, kind: 'child' | 'job') => Promise<void>,
    wakeCanvas?: (downstreamId: string) => Promise<void>,
    derivativesEnabled = false,
    onVideoReady?: () => void,
  ) {
    this.pool = pool;
    this.capacity = capacity;
    this.wakeCanvas = wakeCanvas;
    this.derivativesEnabled = derivativesEnabled;
    this.onVideoReady = onVideoReady;
  }

  async accountClosed(owner: string): Promise<boolean> {
    return Boolean(
      (await this.pool.query('SELECT 1 FROM mio_closed_accounts WHERE user_id=$1', [owner]))
        .rowCount,
    );
  }

  async startExecutor(onLost: () => void): Promise<void> {
    const client = await this.pool.connect();
    const executor = {
      client,
      lost: false,
      onError: () => {
        if (executor.lost) return;
        executor.lost = true;
        onLost();
      },
    };
    client.on('error', executor.onError);
    try {
      const lock = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock(hashtext(current_schema()),$1) AS acquired',
        [EXECUTOR_LOCK],
      );
      if (!lock.rows[0]?.acquired) throw new Error('VIDEO_EXECUTOR_ALREADY_RUNNING');
      // A previous executor may not have seen the lost lease yet. Let its dispatch
      // window end before applying the interval. Legacy rows have no such window.
      await client.query(
        `UPDATE mio_video_executions SET claim_id=NULL,
        phase=CASE WHEN phase='querying' THEN 'waiting' ELSE phase END,
        next_query_at=CASE WHEN phase='querying'
          THEN GREATEST(next_query_at,clock_timestamp())+$1*interval '1 millisecond'
          ELSE next_query_at END,updated_at=now()
        WHERE phase<>'done' AND (claim_id IS NOT NULL OR phase='querying') AND NOT EXISTS(SELECT 1 FROM mio_video_jobs j JOIN mio_closed_accounts c ON c.user_id=j.owner_id WHERE j.id=mio_video_executions.job_id)`,
        [VIDEO_EXECUTOR_QUERY_INTERVAL_MS],
      );
      this.executor = executor;
    } catch (error) {
      client.removeListener('error', executor.onError);
      client.release(true);
      throw error;
    }
  }

  async close(): Promise<void> {
    const executor = this.executor;
    this.executor = undefined;
    if (!executor) return;
    try {
      if (!executor.lost) {
        const unlock = {
          text: 'SELECT pg_advisory_unlock(hashtext(current_schema()),$1)',
          values: [EXECUTOR_LOCK],
          query_timeout: CLAIM_SETTLEMENT_TIMEOUT_MS,
        };
        await executor.client.query(unlock);
      }
    } catch (error) {
      if (!executor.lost) throw error;
    } finally {
      executor.client.removeListener('error', executor.onError);
      executor.client.release(true);
    }
  }

  async claim(signal?: AbortSignal): Promise<VideoExecution | undefined> {
    signal?.throwIfAborted();
    const peek = await this.pool.query<{ due: boolean }>(
      `SELECT EXISTS (SELECT FROM mio_video_executions e WHERE ${runnable}) AS due`,
    );
    if (!peek.rows[0]?.due) return;
    signal?.throwIfAborted();
    let claim: VideoClaim | undefined;
    const claimId = createId();
    try {
      return await transaction(
        this.pool,
        async (client) => {
          const result = await client.query<VideoExecution>(
            `WITH claimed AS (
             UPDATE mio_video_executions SET claim_id=$1,updated_at=now()
             WHERE job_id=(SELECT e.job_id FROM mio_video_executions e
               JOIN mio_video_jobs j ON j.id=e.job_id
               WHERE ${runnable}
               ORDER BY j.created_at LIMIT 1 FOR UPDATE OF e SKIP LOCKED)
             RETURNING *
           ) ${executionSelection} JOIN claimed e ON e.job_id=j.id`,
            [claimId],
          );
          const row = result.rows[0];
          if (row) claim = { id: row.id, claim_id: claimId };
          return row;
        },
        signal,
      );
    } catch (error) {
      // PostgreSQL may have committed before the caller lost its COMMIT reply.
      if (claim) throw new VideoClaimUnsettled(claim, error);
      throw error;
    }
  }

  async completedCleanup(): Promise<VideoExecution[]> {
    return (
      await this.pool.query<VideoExecution>(
        `${executionSelection} JOIN mio_video_executions e ON e.job_id=j.id
      WHERE j.state='completed' AND e.phase='done' AND e.checkpoint IS NOT NULL
        AND e.checkpoint->'cleaned' IS DISTINCT FROM 'true'::jsonb
        AND COALESCE((e.checkpoint->>'cleanupRetryAt')::timestamptz,'-infinity')<=statement_timestamp()
      ORDER BY e.updated_at LIMIT 10`,
      )
    ).rows;
  }
  isOutputDeleted(owner: string, key: string): Promise<boolean> {
    return isAssetGcDeleted(this.pool, owner, key);
  }
  async cleanupResult(id: string, cleaned: boolean): Promise<void> {
    await this.pool.query(
      `UPDATE mio_video_executions SET
      checkpoint=CASE WHEN $2 THEN (checkpoint-'cleanupRetryAt')||'{"cleaned":true}'::jsonb
        ELSE checkpoint||jsonb_build_object('cleanupRetryAt',clock_timestamp()+$3*interval '1 millisecond') END,
      updated_at=now() WHERE job_id=$1 AND phase='done' AND checkpoint IS NOT NULL
        AND checkpoint->'cleaned' IS DISTINCT FROM 'true'::jsonb`,
      [id, cleaned, CLEANUP_RETRY_INTERVAL_MS],
    );
  }

  async release(row: VideoClaim, delayMs = 1000): Promise<void> {
    const release = {
      text: `UPDATE mio_video_executions SET claim_id=NULL,
      phase=CASE WHEN phase='querying' THEN 'waiting' ELSE phase END,
      next_query_at=GREATEST(COALESCE(next_query_at,'-infinity'::timestamptz),
        statement_timestamp()+GREATEST($3,CASE WHEN phase='querying' THEN 5000 ELSE 1 END)*interval '1 millisecond'),updated_at=now()
      WHERE job_id=$1 AND claim_id=$2`,
      values: [row.id, row.claim_id, Math.max(1, Math.floor(delayMs))],
      query_timeout: CLAIM_SETTLEMENT_TIMEOUT_MS,
    };
    await this.pool.query(release);
  }

  async saveMaterialPrep(
    row: VideoExecution,
    prep: VideoExecution['material_prep'],
  ): Promise<boolean> {
    if (!prep) throw new MaterialError(409, 'MATERIAL_PREP_INVALID');
    const result = await this.pool.query(
      `UPDATE mio_video_executions SET material_prep=$3::jsonb,updated_at=now()
       WHERE job_id=$1 AND claim_id=$2 AND phase='ready'
         AND (material_prep IS NULL OR
           ((material_prep->>'supplierId' IS NULL OR material_prep->>'supplierId'=$4::text)
            AND material_prep->>'deadlineAt'=$5))`,
      [row.id, row.claim_id, JSON.stringify(prep), prep.supplierId, prep.deadlineAt],
    );
    if (result.rowCount) row.material_prep = prep;
    return Boolean(result.rowCount);
  }

  async hasMediaRecovery(jobId: string) {
    const result = await this.pool.query(
      `SELECT 1 FROM mio_media_controls c JOIN mio_media_jobs j
       ON j.id=c.job_id AND j.attempt_id=c.attempt_id WHERE j.id=$1 AND c.action='recover'`,
      [jobId],
    );
    return result.rowCount !== 0;
  }

  async subtitleChildren(parentId: string, ids: string[]) {
    const { rows } = await this.pool.query<{
      id: string;
      state: VideoJobState;
      error_code: string | null;
      staged: string | null;
      awaiting_receipt: boolean;
    }>(
      `SELECT j.id,j.state,j.error_code,e.checkpoint#>>'{staged,assetId}' AS staged,
        (j.state='unknown' AND j.error_code='VIDEO_SUBMISSION_UNKNOWN'
         AND e.async_deadline>statement_timestamp()) AS awaiting_receipt
       FROM mio_video_jobs j JOIN mio_video_executions e ON e.job_id=j.id
       WHERE j.parent_job_id=$1 AND j.id=ANY($2::uuid[])`,
      [parentId, ids],
    );
    return new Map(rows.map((child) => [child.id, child]));
  }

  async saveSubtitle(
    row: VideoExecution,
    pipeline: SubtitlePipeline,
    child?: Extract<SubtitleChunk, { state: 'child_running' }>,
  ) {
    await transaction(this.pool, async (client) => {
      if (child) {
        await client.query('SELECT pg_advisory_xact_lock($1)', [VIDEO_QUOTA_LOCK]);
        try {
          await this.capacity(client, row.owner_id, 'child');
        } catch (error) {
          if (error instanceof GenerationError && error.code === 'VIDEO_QUOTA_EXCEEDED') return;
          throw error;
        }
      }
      const changed = await client.query(
        `UPDATE mio_video_executions SET phase='materializing',checkpoint=$3,updated_at=now()
         WHERE job_id=$1 AND claim_id=$2`,
        [
          row.id,
          row.claim_id,
          JSON.stringify({ videos: [], materializationAttempts: 0, subtitlePipeline: pipeline }),
        ],
      );
      if (!changed.rowCount) return;
      if (row.phase === 'ready')
        await client.query(
          "UPDATE mio_video_jobs SET state='materializing',command=$2,updated_at=now() WHERE id=$1",
          [row.id, JSON.stringify(row.command)],
        );
      if (child) await insertSubtitleChild(client, row, child);
    });
    await this.release(row);
  }

  async submitting(row: VideoExecution): Promise<boolean> {
    const persist = async (client: Pick<Pool, 'query'>, command?: unknown) => {
      const saved = Boolean(
        (
          await client.query(
            `UPDATE mio_video_executions
      SET phase='submitting',async_max_queries=$3,
      async_deadline=statement_timestamp()+$4*interval '1 second',updated_at=now()
      WHERE job_id=$1 AND claim_id=$2 AND phase='ready'`,
            [row.id, row.claim_id, VIDEO_EXECUTOR_MAX_QUERIES, VIDEO_EXECUTOR_MAX_AGE_SECONDS],
          )
        ).rowCount,
      );
      if (saved && command !== undefined)
        await client.query('UPDATE mio_video_jobs SET command=$2,updated_at=now() WHERE id=$1', [
          row.id,
          JSON.stringify(command),
        ]);
      return saved;
    };
    const materials = row.command.certifiedImages;
    if (row.command.upscale) {
      return transaction(this.pool, async (client) => {
        if (!(await persist(client))) return false;
        await client.query('UPDATE mio_video_jobs SET command=$2,updated_at=now() WHERE id=$1', [
          row.id,
          JSON.stringify(row.command),
        ]);
        return true;
      });
    }
    if (!materials?.length) return persist(this.pool);
    return transaction(this.pool, async (client) => {
      if (!(await persist(client))) return false;
      await assertAttachedVideoMaterials(client, row.owner_id, row.id, materials.length);
      const supplierId = row.material_prep?.supplierId;
      if (!supplierId) throw new MaterialError(409, 'MATERIAL_SUPPLIER_NOT_PINNED');
      const { rows } = await client.query<{
        index: number;
        materialId: string;
        assetType: 'image' | 'video';
        sourceAssetId: string | null;
        upstreamAssetId: string;
        upstreamGroupId: string;
      }>(
        `SELECT r.input_index AS index,r.material_id AS "materialId",r.asset_type AS "assetType",
          r.source_asset_id AS "sourceAssetId",ab.upstream_asset_id AS "upstreamAssetId",
          gb.upstream_group_id AS "upstreamGroupId"
         FROM mio_material_references r
         JOIN mio_materials m ON m.owner_id=r.owner_id AND m.id=r.material_id AND m.state='active'
         JOIN mio_material_asset_bindings ab ON ab.owner_id=r.owner_id AND ab.material_id=r.material_id
           AND ab.supplier_id=$3 AND ab.state='active' AND ab.upstream_asset_id IS NOT NULL
         JOIN mio_material_group_bindings gb ON gb.id=ab.group_binding_id
           AND gb.owner_id=r.owner_id AND gb.supplier_id=$3 AND gb.state='ready' AND gb.upstream_group_id IS NOT NULL
         WHERE r.owner_id=$1 AND r.video_job_id=$2 AND r.state='attached'
         ORDER BY r.input_index FOR UPDATE OF r,m,ab,gb`,
        [row.owner_id, row.id, supplierId],
      );
      if (rows.length !== materials.length) throw new MaterialError(409, 'MATERIAL_NOT_ACTIVE');
      const byIndex = new Map(rows.map((item) => [item.index, item]));
      const command = {
        ...row.command,
        certifiedImages: materials.map((material) => {
          const current = byIndex.get(material.index);
          if (!current || current.materialId !== material.materialId)
            throw new MaterialError(409, 'MATERIAL_NOT_ACTIVE');
          return {
            ...material,
            upstreamAssetId: current.upstreamAssetId,
          };
        }),
      };
      await client.query(
        `UPDATE mio_material_references r SET supplier_id=$3,upstream_asset_id=ab.upstream_asset_id,
          upstream_group_id=gb.upstream_group_id
         FROM mio_material_asset_bindings ab JOIN mio_material_group_bindings gb ON gb.id=ab.group_binding_id
         WHERE r.owner_id=$1 AND r.video_job_id=$2 AND r.state='attached'
           AND ab.owner_id=r.owner_id AND ab.material_id=r.material_id AND ab.supplier_id=$3
           AND ab.state='active' AND gb.state='ready'`,
        [row.owner_id, row.id, supplierId],
      );
      await client.query('UPDATE mio_video_jobs SET command=$2,updated_at=now() WHERE id=$1', [
        row.id,
        JSON.stringify(command),
      ]);
      row.command = command;
      return true;
    });
  }

  /** Only a definite model rejection can consume the next admitted candidate. */
  async advanceScene(row: VideoExecution, candidates: readonly VideoAdmissionSnapshot[]) {
    const upscale = row.command.upscale!;
    const sourceAssetId = row.command.inputSnapshot[0]!.assetId;
    const {
      rows: [asset],
    } = await this.pool.query<{ content_type: string }>(
      "SELECT content_type FROM mio_assets WHERE id=$1 AND owner_id=$2 AND state='ready'",
      [sourceAssetId, row.owner_id],
    );
    if (!asset) return false;
    const mime = canonicalStoredMime(asset.content_type);
    const { requestId, sceneKey } = row.command.request;
    const next = candidates.find(({ capabilitiesVersion, route }) => {
      if (!upscale.fallbacks.includes(capabilitiesVersion)) return false;
      const plan = planVideoSceneRoute(route, sceneKey!);
      if (!plan) return false;
      const { allowedInputMedia, durations, referenceDurations } = route.paramSpec.parameters!;
      if (!allowedInputMedia!.video.includes(mime)) return false;
      if (!plan.needsDuration || !upscale.source) return true;
      return (
        selectUpscaleDuration(durations, upscale.source.durationSeconds, referenceDurations) !==
        undefined
      );
    });
    if (!next) return false;
    const { admitted, routeSnapshot, executionSnapshot } = freezeVideoSnapshot(next);
    const request = videoSceneRequest(
      {
        requestId,
        sceneKey: sceneKey!,
        parameters: { sourceAssetId },
      },
      next,
    );
    const command = {
      ...row.command,
      request,
      upscale: {
        ...upscale,
        fallbacks: upscale.fallbacks.slice(upscale.fallbacks.indexOf(next.capabilitiesVersion) + 1),
      },
    };
    await transaction(this.pool, async (client) => {
      const changed = await client.query(
        `UPDATE mio_video_executions SET phase='ready',claim_id=NULL,snapshot=$3,
           async_max_queries=NULL,async_deadline=NULL,next_query_at=NULL,updated_at=now()
         WHERE job_id=$1 AND claim_id=$2 AND phase='submitting' AND upstream_task_id IS NULL`,
        [row.id, row.claim_id, JSON.stringify(executionSnapshot)],
      );
      if (!changed.rowCount) return;
      await client.query(
        'UPDATE mio_video_jobs SET command=$2,admitted=$3,route_snapshot=$4,updated_at=now() WHERE id=$1',
        [row.id, JSON.stringify(command), JSON.stringify(admitted), JSON.stringify(routeSnapshot)],
      );
    });
    return true;
  }

  async receive(
    receipt: VideoSubmissionReceipt,
    canReplay: boolean,
  ): Promise<VideoSubmissionDisposition> {
    let becameUnknown = false;
    const disposition = await transaction<VideoSubmissionDisposition>(this.pool, async (client) => {
      // Match the admission lock order before touching either job row.
      await client.query('SELECT pg_advisory_xact_lock($1)', [VIDEO_QUOTA_LOCK]);
      const execution = (
        await client.query<{
          phase: VideoExecution['phase'];
          upstream_task_id: string | null;
          has_intent: boolean;
          can_query: boolean | null;
        }>(
          `SELECT phase,upstream_task_id,
            (checkpoint IS NULL AND async_max_queries IS NOT NULL AND async_deadline IS NOT NULL)
              AS has_intent,
            (query_attempt<async_max_queries AND async_deadline>statement_timestamp()) AS can_query
           FROM mio_video_executions WHERE job_id=$1 FOR UPDATE`,
          [receipt.jobId],
        )
      ).rows[0];
      if (!execution) return 'ineligible';
      const job = (
        await client.query<{
          state: VideoJobState;
          error_code: string | null;
          parent_job_id: string | null;
        }>(
          `SELECT state,error_code,parent_job_id FROM mio_video_jobs
           WHERE id=$1 AND owner_id=$2 AND request_id=$3 FOR UPDATE`,
          [receipt.jobId, receipt.ownerId, receipt.requestId],
        )
      ).rows[0];
      if (!job) return 'ineligible';
      const submitting = execution.phase === 'submitting' && job.state === 'accepted';
      const submissionUnknown =
        execution.phase === 'done' &&
        job.state === 'unknown' &&
        job.error_code === 'VIDEO_SUBMISSION_UNKNOWN';
      let canQuery = execution.can_query === true;
      if (execution.upstream_task_id !== null) {
        if (execution.upstream_task_id !== receipt.upstreamTaskId) return 'ineligible';
        // A volatile fallback may have logged the ID while the published file was still unsynced.
        if (!(canReplay && submissionUnknown && execution.has_intent && canQuery))
          return 'confirmed';
      }
      if (!execution.has_intent || (!submitting && !submissionUnknown)) return 'ineligible';
      if (canQuery && submissionUnknown) {
        try {
          await this.capacity(client, receipt.ownerId, job.parent_job_id ? 'child' : 'job');
        } catch (error) {
          if (!(error instanceof GenerationError) || error.code !== 'VIDEO_QUOTA_EXCEEDED')
            throw error;
          if (canReplay) return 'deferred';
          canQuery = false;
        }
        if (canQuery) await lockAssetOwner(client, receipt.ownerId);
      }
      // Keep an expired ID or a volatile ID without quota for reconciliation only.
      const changed = await client.query<{ phase: 'waiting' | 'done' }>(
        `WITH recovery AS (
           SELECT ($4::boolean AND async_deadline>statement_timestamp()) AS can_query
           FROM mio_video_executions WHERE job_id=$1
         )
         UPDATE mio_video_executions e
         SET phase=CASE WHEN recovery.can_query THEN 'waiting' ELSE 'done' END,
           snapshot=CASE WHEN recovery.can_query THEN e.snapshot ELSE '{}'::jsonb END,
           claim_id=NULL,upstream_task_id=$2,
           next_query_at=CASE WHEN NOT recovery.can_query THEN NULL
             WHEN e.phase='done' THEN statement_timestamp()
             ELSE statement_timestamp()+$3*interval '1 millisecond' END,updated_at=now()
         FROM recovery WHERE e.job_id=$1 RETURNING e.phase`,
        [receipt.jobId, receipt.upstreamTaskId, VIDEO_EXECUTOR_QUERY_INTERVAL_MS, canQuery],
      );
      const waiting = changed.rows[0]!.phase === 'waiting';
      if (waiting || submitting)
        await client.query(
          `UPDATE mio_video_jobs SET state=$2,error_code=$3,error_message=NULL,
            completed_at=CASE WHEN $2='submitted' THEN NULL ELSE now() END,updated_at=now()
           WHERE id=$1`,
          [
            receipt.jobId,
            waiting ? 'submitted' : 'unknown',
            waiting ? null : 'VIDEO_SUBMISSION_UNKNOWN',
          ],
        );
      if (!waiting) await releaseGenerationInputs(client, receipt.ownerId, 'video', receipt.jobId);
      becameUnknown = !waiting && submitting;
      return 'confirmed';
    });
    if (becameUnknown) void this.wakeCanvas?.(receipt.jobId).catch(() => {});
    return disposition;
  }

  async beginQuery(row: VideoExecution) {
    const { rows } = await this.pool.query<
      Pick<VideoExecution, 'phase' | 'query_attempt' | 'async_max_queries' | 'async_deadline'> & {
        next_query_at: Date;
      }
    >(
      `UPDATE mio_video_executions SET phase='querying',query_attempt=query_attempt+1,
      next_query_at=GREATEST(next_query_at,clock_timestamp()+$3*interval '1 millisecond'),updated_at=now()
      WHERE job_id=$1 AND claim_id=$2 AND phase='waiting' AND upstream_task_id IS NOT NULL
      AND query_attempt<async_max_queries AND async_deadline>clock_timestamp()
      RETURNING phase,query_attempt,async_max_queries,async_deadline,next_query_at`,
      [row.id, row.claim_id, VIDEO_EXECUTOR_QUERY_INTERVAL_MS],
    );
    return rows[0] ? { ...row, ...rows[0] } : undefined;
  }

  async queryLimit(row: VideoExecution): Promise<void> {
    if (row.error_code && queryRetryCodes.has(row.error_code))
      await this.terminal(row, 'unknown', row.error_code, null);
    else await this.terminal(row, 'failed', 'VIDEO_QUERY_LIMIT', null);
  }

  async continueQuery(row: VideoExecution, code: VideoQueryRetryCode | null): Promise<void> {
    if (!hasVideoQueryBudget(row)) {
      await this.terminal(row, code ? 'unknown' : 'failed', code ?? 'VIDEO_QUERY_LIMIT', null);
      return;
    }
    await transaction(this.pool, async (client) => {
      const changed = await client.query(
        `UPDATE mio_video_executions SET phase='waiting',claim_id=NULL,
        next_query_at=GREATEST(next_query_at,clock_timestamp()+$3*interval '1 millisecond'),updated_at=now()
        WHERE job_id=$1 AND claim_id=$2 RETURNING job_id`,
        [row.id, row.claim_id, VIDEO_EXECUTOR_QUERY_INTERVAL_MS],
      );
      if (changed.rowCount)
        await client.query(
          `UPDATE mio_video_jobs
           SET state=$2,error_code=$3,error_message=NULL,updated_at=now() WHERE id=$1`,
          [row.id, code ? 'submitted' : 'processing', code],
        );
    });
  }

  async returned(row: VideoExecution, videos: VideoResultSource[]): Promise<boolean> {
    if (!videos.length || videos.length > 16) throw new Error('VIDEO_RESULT_INVALID');
    return transaction(this.pool, async (client) => {
      const changed = await client.query(
        `UPDATE mio_video_executions SET phase='materializing',
        checkpoint=$3::jsonb||jsonb_build_object(
          'refreshAt',clock_timestamp()+$4*interval '1 millisecond'),
        next_query_at=NULL,updated_at=now()
        WHERE job_id=$1 AND claim_id=$2 RETURNING job_id`,
        [
          row.id,
          row.claim_id,
          JSON.stringify({ videos, materializationAttempts: 0 }),
          VIDEO_EXECUTOR_QUERY_INTERVAL_MS,
        ],
      );
      if (changed.rowCount)
        await client.query(
          `UPDATE mio_video_jobs
        SET state='materializing',error_code=NULL,error_message=NULL,updated_at=now() WHERE id=$1`,
          [row.id],
        );
      return Boolean(changed.rowCount);
    });
  }

  async beginMaterialization(row: VideoExecution, needsAttempt: boolean) {
    const { rows } = await this.pool.query<{ attempts: number; reserved: boolean }>(
      `WITH current_attempt AS (
        SELECT COALESCE((checkpoint->>'materializationAttempts')::integer,0) AS attempts
        FROM mio_video_executions WHERE job_id=$1 AND claim_id=$2 AND phase='materializing'
        FOR UPDATE
      ), reservation AS (
        SELECT attempts,($3::boolean AND attempts<$4) AS reserved FROM current_attempt
      )
      UPDATE mio_video_executions e SET checkpoint=CASE WHEN reservation.reserved
        THEN jsonb_set(checkpoint,'{materializationAttempts}',to_jsonb(reservation.attempts+1))
        ELSE checkpoint END,updated_at=now()
      FROM reservation WHERE job_id=$1 AND claim_id=$2 AND phase='materializing'
      RETURNING reservation.attempts+reservation.reserved::integer AS attempts, reservation.reserved`,
      [row.id, row.claim_id, needsAttempt, VIDEO_MATERIALIZATION_MAX_ATTEMPTS],
    );
    return rows[0];
  }

  async reserveRecoveryQuery(row: VideoExecution, taskId: string): Promise<Date | undefined> {
    const { rows } = await this.pool.query<{ dispatch_before: Date }>(
      `WITH reservation AS (SELECT clock_timestamp() AS start_at)
      UPDATE mio_video_executions e SET checkpoint=checkpoint||jsonb_build_object(
        'recoveryQuery','{"state":"reserved"}'::jsonb,
        'refreshAt',reservation.start_at+2*$4*interval '1 millisecond'),updated_at=now()
      FROM reservation WHERE job_id=$1 AND claim_id=$2 AND phase='materializing'
        AND upstream_task_id=$3 AND checkpoint#>>'{recoveryQuery,state}'='available'
        AND COALESCE((checkpoint->>'refreshAt')::timestamptz,'-infinity')<=reservation.start_at
      RETURNING reservation.start_at+$4*interval '1 millisecond' AS dispatch_before`,
      [row.id, row.claim_id, taskId, VIDEO_EXECUTOR_QUERY_INTERVAL_MS],
    );
    return rows[0]?.dispatch_before;
  }

  async finishRecoveryQuery(
    row: VideoExecution,
    videos: VideoResultSource[],
    recoveryQuery: VideoRecoveryQuery,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE mio_video_executions SET checkpoint=checkpoint||$4::jsonb,updated_at=now()
      WHERE job_id=$1 AND claim_id=$2 AND phase='materializing'
        AND upstream_task_id=$3 AND checkpoint#>>'{recoveryQuery,state}'='reserved'`,
      [row.id, row.claim_id, row.upstream_task_id, JSON.stringify({ videos, recoveryQuery })],
    );
    return Boolean(result.rowCount);
  }

  async settleInvalidRoute(
    row: VideoClaim,
    state: 'rejected' | 'failed',
    code: string,
  ): Promise<void> {
    // Lock the execution before its job and fail immediately if either row is locked.
    const settlement = {
      text: `WITH claimed AS (
        SELECT job_id FROM mio_video_executions WHERE job_id=$1 AND claim_id=$2
        FOR NO KEY UPDATE NOWAIT
      ), locked_job AS (
        SELECT j.id FROM mio_video_jobs j JOIN claimed c ON c.job_id=j.id
        FOR NO KEY UPDATE OF j NOWAIT
      ), settled AS (
        UPDATE mio_video_executions e SET ${terminalExecutionSet}
        FROM locked_job j WHERE e.job_id=j.id RETURNING e.job_id
      ) UPDATE mio_video_jobs j SET state=$3,error_code=$4,error_message=NULL,completed_at=now(),updated_at=now()
        FROM settled e WHERE j.id=e.job_id
        RETURNING j.owner_id,j.parent_job_id,(j.command?'certifiedImages') AS has_materials`,
      values: [row.id, row.claim_id, state, code],
      query_timeout: CLAIM_SETTLEMENT_TIMEOUT_MS,
    };
    const saved = await transaction(this.pool, async (client) => {
      const changed = await client.query<{
        owner_id: string;
        parent_job_id: string | null;
        has_materials: boolean;
      }>(settlement);
      const job = changed.rows[0];
      if (job) await releaseGenerationInputs(client, job.owner_id, 'video', row.id);
      if (job?.has_materials && state === 'rejected')
        await releaseAttachedVideoMaterials(client, job.owner_id, row.id);
      if (job && !job.parent_job_id)
        await recordGenerationCreationLog(client.query.bind(client), 'video', row.id, state, code);
      return changed.rowCount;
    });
    if (saved) void this.wakeCanvas?.(row.id).catch(() => {});
  }

  async terminal(
    row: Pick<VideoExecution, 'id' | 'claim_id'>,
    state: VideoJobState,
    code: string | null,
    errorMessage: string | null,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const saved = await transaction(
      this.pool,
      async (client) => {
        const changed = await client.query<{ staged: string | null }>(
          `UPDATE mio_video_executions SET ${terminalExecutionSet}
          WHERE job_id=$1 AND claim_id=$2 RETURNING checkpoint#>>'{staged,assetId}' AS staged`,
          [row.id, row.claim_id],
        );
        if (!changed.rowCount) return false;
        const { rows } = await client.query<{
          owner_id: string;
          has_materials: boolean;
          postprocess_id: string | null;
          parent_job_id: string | null;
        }>(
          `UPDATE mio_video_jobs SET state=$2,error_code=$3,error_message=$4,completed_at=now(),updated_at=now()
            WHERE id=$1 RETURNING owner_id,parent_job_id,(command?'certifiedImages') AS has_materials,
              CASE WHEN command?'upscale' AND to_regclass('mio_media_jobs') IS NOT NULL
                THEN command#>>'{upscale,postprocessId}' END AS postprocess_id`,
          [row.id, state, code, errorMessage],
        );
        const job = rows[0]!;
        if (
          job.postprocess_id &&
          (code === 'VIDEO_UPSCALE_OUTPUT_INVALID' || code === 'VIDEO_UPSCALE_POSTPROCESS_FAILED')
        ) {
          const {
            rows: [media],
          } = await client.query<{ id: string }>(
            `SELECT id FROM mio_media_jobs WHERE owner_id=$1 AND request_id=$2
              AND business_context->>'publish'='false'`,
            [job.owner_id, job.postprocess_id],
          );
          if (media)
            await replaceAssetHolders(client, job.owner_id, [
              { type: 'media:result', id: media.id, assetIds: [] },
            ]);
        }
        const { staged } = changed.rows[0]!;
        if (job.parent_job_id) {
          // Transfer the verified file before the terminal child's private output
          // can be reclaimed. Child rows never publish outputs, history or logs.
          if (state === 'completed' && staged)
            await addAssetHolders(client, job.owner_id, [
              { type: 'video_input', id: job.parent_job_id, assetIds: [staged] },
            ]);
          await replaceAssetHolders(client, job.owner_id, [
            { type: 'video_output', id: row.id, assetIds: [] },
          ]);
          return true;
        }
        await releaseGenerationInputs(client, job.owner_id, 'video', row.id);
        if (job.has_materials && state !== 'unknown' && code !== 'VIDEO_QUERY_LIMIT')
          await releaseAttachedVideoMaterials(client, job.owner_id, row.id);
        await recordGenerationCreationLog(client.query.bind(client), 'video', row.id, state, code);
        return true;
      },
      signal,
    );
    if (saved) void this.wakeCanvas?.(row.id).catch(() => {});
    return saved;
  }

  async outputProgress(id: string) {
    const { rows } = await this.pool.query<{
      output_index: number;
      phase: 'registered' | 'failed';
    }>(
      `SELECT output_index,phase FROM mio_video_outputs
      WHERE job_id=$1 AND phase IN ('registered','failed')`,
      [id],
    );
    return new Map(rows.map((output) => [output.output_index, output.phase]));
  }

  async writeOutput(
    row: VideoExecution,
    index: number,
    result:
      | VideoMaterializedOutput
      | (Omit<VideoMaterializedOutput, 'key' | 'etag' | 'sha256'> & { mediaJobId: string })
      | string,
    signal: AbortSignal,
  ): Promise<'registered' | 'failed' | undefined> {
    if (
      !row.checkpoint?.videos[index] &&
      !(
        index === 0 &&
        row.checkpoint?.subtitlePipeline?.stage === 'verifying_final' &&
        typeof result !== 'string' &&
        'mediaJobId' in result
      )
    )
      throw new Error('VIDEO_RESULT_INVALID');
    const output = typeof result === 'string' ? null : result;
    if (output && output.index !== index) throw new Error('VIDEO_RESULT_INVALID');
    const phase = output ? 'registered' : 'failed';
    const errorCode = typeof result === 'string' ? result : null;
    const skipped =
      errorCode === 'VIDEO_RESULT_URL_EXPIRED'
        ? 'expired'
        : errorCode !== null && VIDEO_INVALID_OUTPUT_ERRORS.has(errorCode)
          ? 'invalidOutputs'
          : undefined;
    let intentCreated = false;
    const saved = await transaction<typeof phase | undefined>(
      this.pool,
      async (client) => {
        // Take the execution lock before an output FK can acquire a job row lock.
        const locked = await client.query(
          `SELECT job_id FROM mio_video_executions
        WHERE job_id=$1 AND claim_id=$2 AND phase='materializing' FOR UPDATE`,
          [row.id, row.claim_id],
        );
        if (!locked.rowCount) return;
        const registered = await client.query(
          `SELECT job_id FROM mio_video_outputs WHERE job_id=$1 AND output_index=$2
        AND phase='registered'`,
          [row.id, index],
        );
        if (registered.rowCount) return 'registered';
        const staged = row.checkpoint?.staged;
        if (output && !staged && 'key' in output) {
          await lockAssetOwner(client, row.owner_id);
          await client.query(
            `INSERT INTO mio_assets
          (id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,
           expires_at,staging_deleted_at,asset_kind,source_etag)
          VALUES($1,$2,$3,$4,$5,NULL,$6,'ready',now(),now(),'derived',$7)`,
            [
              output.assetId,
              row.owner_id,
              'video-' + index + '.mp4',
              output.contentType,
              output.sizeBytes,
              output.key,
              output.etag,
            ],
          );
          if (
            row.command.upscale &&
            (row.command.request.sceneKey === 'video.subtitle_remove' ||
              row.command.request.parameters.audioSetting !== 'origin')
          ) {
            await client.query(
              "INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id) VALUES($1,$2,'video_output',$3)",
              [row.owner_id, output.assetId, row.id],
            );
            await handoffAssetBootstrap(client, row.owner_id, [output.assetId]);
            await client.query(
              `UPDATE mio_video_executions SET checkpoint=jsonb_set(checkpoint,'{staged}',$2::jsonb),
                claim_id=NULL,next_query_at=NULL,updated_at=now() WHERE job_id=$1`,
              [row.id, JSON.stringify(output)],
            );
            return;
          }
        }
        let sha256: string | null = null;
        if (output) {
          if ('sha256' in output) sha256 = output.sha256;
          else {
            const files = await client.query<{ sha256: string }>(
              'SELECT sha256 FROM mio_media_files WHERE asset_id=$1 AND job_id=$2',
              [output.assetId, output.mediaJobId],
            );
            sha256 = files.rows[0]!.sha256;
          }
        }
        if (!row.parent_job_id)
          await client.query(
            `INSERT INTO mio_video_outputs
        (job_id,output_index,asset_id,phase,error_code,content_type,size_bytes,sha256,width,height,duration_ms,has_audio)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT(job_id,output_index) DO UPDATE SET asset_id=excluded.asset_id,
          phase=excluded.phase,error_code=excluded.error_code,content_type=excluded.content_type,
          size_bytes=excluded.size_bytes,sha256=excluded.sha256,width=excluded.width,
          height=excluded.height,duration_ms=excluded.duration_ms,has_audio=excluded.has_audio`,
            [
              row.id,
              index,
              output?.assetId ?? null,
              phase,
              errorCode,
              output?.contentType ?? null,
              output?.sizeBytes ?? null,
              sha256,
              output?.width ?? null,
              output?.height ?? null,
              output?.durationMs ?? null,
              output?.hasAudio ?? null,
            ],
          );
        if (output) {
          if (staged) {
            await replaceAssetHolders(
              client,
              row.owner_id,
              [{ type: 'video_output', id: row.id, assetIds: [output.assetId] }],
              'video',
            );
          } else
            await client.query(
              `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
             VALUES($1,$2,'video_output',$3)`,
              [row.owner_id, output.assetId, row.id],
            );
          if (!staged || staged.assetId === output.assetId)
            intentCreated = await enqueueVideoDerivativeIntents(
              client,
              row.owner_id,
              [output.assetId],
              this.derivativesEnabled,
            );
          const { request, history, certifiedImages } = row.command;
          const edit =
            request.sceneKey !== undefined ||
            request.parameters.mode === 'video_edit' ||
            (history && 'outputKind' in history && history.outputKind === 'edit');
          const workbench = row.command.source === 'workbench';
          const registered =
            history?.publish === false
              ? null
              : await registerAssetHistory(client, {
                  ownerId: row.owner_id,
                  producerKind: 'video',
                  businessTaskId: row.id,
                  outputIndex: index,
                  assetId: output.assetId,
                  mediaType: 'video',
                  completedAt: utcISOString(),
                  outputKind: edit ? 'edit' : 'generation',
                  displayPrompt: edit ? null : request.parameters.prompt,
                  transcript: null,
                  sourceLabel:
                    history?.sourceLabel ??
                    (request.sceneKey === 'video.subtitle_remove'
                      ? '视频去字幕'
                      : request.sceneKey
                        ? '视频智能超清'
                        : edit
                          ? '视频编辑'
                          : '生视频'),
                  sourceSnapshot: workbench
                    ? request.sceneKey
                      ? {
                          sceneKey: request.sceneKey,
                          parameters: {
                            sourceAssetId: row.command.inputSnapshot[0]!.assetId,
                            ...(row.command.upscale?.region
                              ? { region: row.command.upscale.region }
                              : {}),
                          },
                        }
                      : {
                          modelRef: request.modelRef,
                          parameters: publicVideoParameters(request.parameters, certifiedImages),
                        }
                    : {
                        ...history?.sourceSnapshot,
                        name: edit ? '视频编辑' : '视频生成',
                        modelId: row.route_snapshot.modelId,
                        parameters: Object.fromEntries(
                          Object.entries(request.parameters).filter(
                            ([key, value]) =>
                              videoHistoryScalars.has(key) &&
                              (typeof value === 'string' ||
                                typeof value === 'number' ||
                                typeof value === 'boolean'),
                          ),
                        ),
                      },
                  ...(workbench
                    ? { context: { contextType: 'workbench' } }
                    : history
                      ? { context: history.context }
                      : {}),
                  width: output.width,
                  height: output.height,
                  durationSeconds: output.durationMs / 1000,
                });
          const inputAssetIds =
            workbench && registered?.state === 'active'
              ? row.command.inputSnapshot.map(({ assetId }) => assetId)
              : [];
          if (registered && inputAssetIds.length)
            await addAssetHolders(client, row.owner_id, [
              { type: 'history_input', id: registered.historyId, assetIds: inputAssetIds },
            ]);
          await handoffAssetBootstrap(client, row.owner_id, [output.assetId, ...inputAssetIds]);
          if ('mediaJobId' in output)
            await replaceAssetHolders(
              client,
              row.owner_id,
              [{ type: 'media:result', id: output.mediaJobId, assetIds: [] }],
              undefined,
              { ownerLocked: true },
            );
        }
        if (row.checkpoint?.recoveryQuery?.refreshed?.[index] === 'pending')
          await client.query(
            `UPDATE mio_video_executions SET checkpoint=jsonb_set(checkpoint,
            ARRAY['recoveryQuery','refreshed',$2::text],'"finished"'::jsonb),updated_at=now()
          WHERE job_id=$1`,
            [row.id, index],
          );
        else if (skipped)
          await client.query(
            `UPDATE mio_video_executions SET checkpoint=jsonb_set(checkpoint,ARRAY[$3::text],
            COALESCE(checkpoint->$3::text,'{}'::jsonb)||jsonb_build_object($2::text,true)),updated_at=now()
          WHERE job_id=$1`,
            [row.id, index, skipped],
          );
        return phase;
      },
      signal,
    );
    if (intentCreated) this.onVideoReady?.();
    return saved;
  }
}
