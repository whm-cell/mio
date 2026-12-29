import { imageRecoverableSQL, queryWindow, queryDeadline } from './recovery.ts';
import { releaseGenerationInputs } from '../../assets/storage-store.ts';
import type { AdmissionTransaction } from '../transaction.ts';
import { recordGenerationCreationLog } from '../creation-log.ts';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import { epochMs } from '@mio/foundation/time';
import {
  IMAGE_GLOBAL_QUOTA,
  IMAGE_USER_QUOTA,
  canonicalImageRouteConfig,
  imageOutputIndex,
  projectWorkbenchImageParameters,
} from './contracts.ts';
import type {
  AccountCredentialSnapshot,
  ImageAdmissionSnapshot,
  ModelObservation,
} from '../../providers/contracts.ts';
import { findDynamicSceneDefinition } from '../../providers/scene-routing.ts';
import {
  activateSceneCandidate,
  imageCandidateAdmission,
  imageInputsWithMask,
} from './execution.ts';
import type {
  CheckpointRef,
  GeneratedObject,
  FrozenSceneCandidate,
  GenerationExecution,
  GenerationRequest,
  ImageQueryOutcome,
} from './execution.ts';
import { GenerationError } from '../errors.ts';
import { checkGenerationSchema } from '../schema.ts';
import { VideoGenerationStore } from '../video/store.ts';
import { isAssetGcDeleted, isAssetGcUnavailable, rememberAssetObjects } from '../../assets/gc.ts';
import { registerAssetHistories } from '../../asset-library/history.ts';
import {
  addAssetHolders,
  handoffAssetBootstrap,
  lockAssetOwner,
  replaceAssetHolders,
} from '../../asset-library/references.ts';
import { transaction } from '../transaction.ts';
import { registerThumbnails, uploadThumbnail } from '../../assets/media-ready.ts';
import type { ImageThumbnail } from '../../assets/media-ready.ts';
import type { AssetObjectStore } from '../../assets/contracts.ts';

export type MaterializedImage = GeneratedObject & { assetId?: string; thumbnail?: ImageThumbnail };
export type ImageAdmissionResult = { id: string; created: boolean };

const log = createLogger('app', 'generation-store');
const QUOTA_LOCK = 672049924;
const EXECUTOR_LOCK = 672049925;

export interface ImageRequestRecord {
  id: string;
  input_hash: string;
  requiresAsync: boolean | null;
  supportsEdit: boolean | null;
  allowGenerateReferences: boolean | null;
}

export interface ImageInputAsset {
  id: string;
  raw_key: string;
  content_type: string;
  size_bytes: string;
  asset_kind: string;
}

async function findImageRequest(
  db: Pool | PoolClient,
  owner: string,
  requestId: string,
  includeToolDefaults: boolean,
): Promise<ImageRequestRecord | undefined> {
  return (
    await db.query<ImageRequestRecord>(
      `SELECT id,input_hash,
        route->'requiresAsync' AS "requiresAsync",
        (route#>'{paramSpec,supportedOperations}') ? 'edit' AS "supportsEdit",
        route#>'{paramSpec,allowGenerateReferences}' AS "allowGenerateReferences"
       FROM mio_image_jobs
       CROSS JOIN LATERAL (
         SELECT CASE WHEN $3::boolean THEN COALESCE(route_snapshot,command->'route') END AS route
       ) frozen
       WHERE owner_id=$1 AND request_id=$2`,
      [owner, requestId, includeToolDefaults],
    )
  ).rows[0];
}

async function capacity(client: PoolClient, owner: string): Promise<void> {
  const result = await client.query<{ all_count: string; owner_count: string }>(
    "SELECT count(*) AS all_count,count(*) FILTER (WHERE owner_id=$1) AS owner_count FROM mio_image_jobs WHERE state IN ('accepted','materializing')",
    [owner],
  );
  if (
    Number(result.rows[0]!.all_count) >= IMAGE_GLOBAL_QUOTA ||
    Number(result.rows[0]!.owner_count) >= IMAGE_USER_QUOTA
  )
    throw new GenerationError(HTTP_STATUS.TOO_MANY_REQUESTS, 'COMPUTE_QUOTA_EXCEEDED');
}

const selection = `SELECT j.id,j.owner_id,j.state,j.error_code,j.command,j.admitted,j.active_recovery_seq,
  j.upstream_task_id,j.query_attempt,j.async_max_queries,j.async_deadline,
  e.phase,e.claim_id,e.snapshot,e.checkpoint
  FROM mio_image_jobs j JOIN mio_image_executions e ON e.job_id=j.id`;

type MaterializationState = 'materializing' | 'materialization_failed' | 'completed' | 'partial';

async function settleImageQuery(
  client: PoolClient,
  row: GenerationExecution,
  outcome: ImageQueryOutcome,
  requested: number,
): Promise<{ state: string; code: string | null }> {
  if (outcome.state === 'failed' || outcome.state === 'unknown') return outcome;
  const needsOutputCount =
    outcome.state === 'returned' ||
    (outcome.state === 'retry' && outcome.code !== 'IMAGE_QUERY_UNKNOWN');
  const pending = (
    await client.query<{ can_query: boolean; output_count: number }>(
      `SELECT (j.query_attempt<j.async_max_queries AND ${queryWindow}) IS TRUE AS can_query,
        CASE WHEN $2 THEN (SELECT count(*)::integer FROM mio_image_outputs WHERE job_id=j.id)
          ELSE 0 END AS output_count
        FROM mio_image_jobs j WHERE j.id=$1`,
      [row.id, needsOutputCount],
    )
  ).rows[0]!;
  if (pending.output_count === requested) return { state: 'completed', code: null };
  if (outcome.state === 'returned')
    return pending.output_count
      ? { state: 'partial', code: null }
      : { state: 'failed', code: 'IMAGE_OUTPUT_INVALID' };
  if (outcome.state === 'processing')
    return pending.can_query
      ? { state: 'processing', code: null }
      : { state: 'failed', code: 'IMAGE_QUERY_LIMIT' };
  if (pending.can_query) return { state: 'processing', code: outcome.code };
  if (outcome.code === 'IMAGE_QUERY_UNKNOWN') return { state: 'unknown', code: outcome.code };
  return pending.output_count
    ? { state: 'partial', code: null }
    : { state: 'failed', code: outcome.code };
}

type NotifyImageSettled = (contextType: string | undefined) => void;
type WakeCanvas = (downstreamId: string) => Promise<void>;

export class GenerationStore {
  readonly pool: Pool;
  private readonly videos: VideoGenerationStore;
  private readonly notifySettled: NotifyImageSettled | undefined;
  private readonly wakeCanvas: WakeCanvas | undefined;
  private executor: PoolClient | undefined;
  private executorFailure: (() => void) | undefined;

  constructor(
    pool: Pool,
    notifySettled?: NotifyImageSettled,
    wakeCanvas?: { image: WakeCanvas; video: WakeCanvas },
    derivativesEnabled = false,
    onVideoReady?: () => void,
  ) {
    this.pool = pool;
    this.notifySettled = notifySettled;
    this.wakeCanvas = wakeCanvas?.image;
    this.videos = new VideoGenerationStore(
      pool,
      wakeCanvas?.video,
      derivativesEnabled,
      onVideoReady,
    );
  }

  videoStore() {
    return this.videos;
  }

  async accountClosed(owner: string): Promise<boolean> {
    return Boolean(
      (await this.pool.query('SELECT 1 FROM mio_closed_accounts WHERE user_id=$1', [owner]))
        .rowCount,
    );
  }

  async startExecutor(onLost: () => void): Promise<void> {
    const client = await this.pool.connect();
    try {
      const lock = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock(hashtext(current_schema()),$1) AS acquired',
        [EXECUTOR_LOCK],
      );
      if (!lock.rows[0]?.acquired) throw new Error('GENERATION_EXECUTOR_ALREADY_RUNNING');
      this.executorFailure = onLost;
      client.on('error', onLost);
      this.executor = client;
      await client.query(
        `UPDATE mio_image_executions
         SET claim_id=NULL,phase=CASE WHEN phase='querying' THEN 'waiting' ELSE phase END
         WHERE phase<>'done' AND (claim_id IS NOT NULL OR phase='querying') AND NOT EXISTS(SELECT 1 FROM mio_image_jobs j JOIN mio_closed_accounts c ON c.user_id=j.owner_id WHERE j.id=mio_image_executions.job_id)`,
      );
    } catch (error) {
      client.release(true);
      this.executor = undefined;
      throw error;
    }
  }

  async completedCleanup(after?: string): Promise<GenerationExecution[]> {
    return (
      await this.pool.query<GenerationExecution>(
        selection +
          ` WHERE j.state='completed' AND e.phase='done' AND e.checkpoint IS NOT NULL
            AND e.checkpoint->'cleaned' IS DISTINCT FROM 'true'::jsonb
            AND ($1::uuid IS NULL OR j.id>$1::uuid) ORDER BY j.id LIMIT 100`,
        [after ?? null],
      )
    ).rows;
  }

  isOutputDeleted(owner: string, key: string): Promise<boolean> {
    return isAssetGcDeleted(this.pool, owner, key);
  }

  async markFilesCleaned(id: string, ref: CheckpointRef): Promise<void> {
    await this.pool.query(
      `UPDATE mio_image_executions e SET checkpoint=checkpoint||'{"cleaned":true}'::jsonb
       FROM mio_image_jobs j WHERE e.job_id=$1 AND j.id=e.job_id AND j.state='completed'
       AND e.phase='done' AND e.checkpoint=$2::jsonb`,
      [id, JSON.stringify(ref)],
    );
  }

  imageRequest(owner: string, requestId: string, includeToolDefaults = false) {
    return findImageRequest(this.pool, owner, requestId, includeToolDefaults);
  }

  async imageCreate(
    owner: string,
    requestId: string,
    hash: string,
    command: GenerationRequest,
    admitted: Pick<
      ImageAdmissionSnapshot,
      | 'providerKind'
      | 'providerConfigId'
      | 'providerRevision'
      | 'credentialVersion'
      | 'catalogVersion'
      | 'endpoint'
    > &
      ReturnType<typeof imageCandidateAdmission>,
    snapshot: AccountCredentialSnapshot,
    existingRequest?: {
      includeToolDefaults: boolean;
      matches: (previous: ImageRequestRecord) => boolean;
    },
    persist: AdmissionTransaction<ImageAdmissionResult> = (write) => transaction(this.pool, write),
  ): Promise<ImageAdmissionResult> {
    if (command.ownerId !== owner || command.profile !== command.route?.driver)
      throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'IMAGE_INPUT_INVALID');
    return persist(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [QUOTA_LOCK]);
      const existing = await findImageRequest(
        client,
        owner,
        requestId,
        existingRequest?.includeToolDefaults ?? false,
      );
      if (existing) {
        const matches = existingRequest?.matches(existing) ?? existing.input_hash === hash;
        if (!matches) throw new GenerationError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
        return { id: existing.id, created: false };
      }
      await capacity(client, owner);
      const async = command.input.async
        ? (command.route.paramSpec.async ?? admitted.async)
        : undefined;
      await client.query(
        `INSERT INTO mio_image_jobs(id,owner_id,request_id,input_hash,command,admitted,route_snapshot,async_max_queries,async_deadline,state)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'accepted')`,
        [
          command.jobId,
          owner,
          requestId,
          hash,
          JSON.stringify(command),
          JSON.stringify(admitted),
          JSON.stringify(canonicalImageRouteConfig(command.route)),
          async?.maxQueries ?? null,
          async ? new Date(command.expiresAt) : null,
        ],
      );
      await client.query(
        "INSERT INTO mio_image_executions(job_id,phase,snapshot) VALUES($1,'ready',$2)",
        [command.jobId, JSON.stringify(snapshot)],
      );
      // Persisted commands retain their reference images and mask independently of history.
      const { image, images, mask } = imageInputsWithMask(command);
      const inputIds = [...(images ?? (image ? [image] : [])), ...(mask ? [mask] : [])].map(
        (input) => input.assetId,
      );
      if (inputIds.length) {
        await replaceAssetHolders(
          client,
          owner,
          [{ type: 'image_input', id: command.jobId, assetIds: inputIds }],
          undefined,
          command.history?.context.contextType === 'canvas'
            ? { source: `canvas_execution:${requestId}` }
            : undefined,
        );
      }
      return { id: command.jobId, created: true };
    });
  }

  async imageGet(owner: string, id: string) {
    const row = (
      await this.pool.query<{
        id: string;
        state: string;
        error_code: string | null;
        error_message: string | null;
        requested_count: number;
        recoverable: boolean;
        outputs: { index: number; assetId: string }[];
      }>(
        `SELECT j.id,j.state,CASE WHEN j.state<>'processing' THEN j.error_code END AS error_code,
          CASE WHEN j.state<>'processing' THEN j.error_message END AS error_message,
          COALESCE((j.command#>>'{input,n}')::integer,1) AS requested_count,
          ${imageRecoverableSQL} AS recoverable,
          COALESCE((
            SELECT jsonb_agg(jsonb_build_object('index',o.output_index,'assetId',o.asset_id)
              ORDER BY o.output_index)
            FROM mio_image_outputs o WHERE o.job_id=j.id
          ),'[]'::jsonb) AS outputs
         FROM mio_image_jobs j LEFT JOIN mio_image_executions e ON e.job_id=j.id
         WHERE j.owner_id=$1 AND j.id=$2`,
        [owner, id],
      )
    ).rows[0];
    if (!row) throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
    return {
      jobId: row.id,
      status: row.state,
      requestedCount: row.requested_count,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      recoverable: row.recoverable,
      assetIds: row.outputs.map((output) => output.assetId),
      outputs: row.outputs,
    };
  }

  /** Project only the active admission and the matching per-output receipt. */
  async getBusinessImage(owner: string, id: string) {
    const { rows } = await this.pool.query<{
      jobId: string;
      status: string;
      errorCode: string | null;
      errorMessage: string | null;
      execution: {
        modelRef: string;
        modelName: string;
        ratio: string | null;
        resolution: string | null;
      };
      outputs: { index: number; assetId: string; completedAt: string }[];
    }>(
      `SELECT j.id AS "jobId", j.state AS status,
        CASE WHEN j.state<>'processing' THEN j.error_code END AS "errorCode",
        CASE WHEN j.state<>'processing' THEN j.error_message END AS "errorMessage",
        jsonb_build_object('modelRef',j.admitted->>'modelRef','modelName',j.admitted->>'modelName',
          'ratio',j.command#>>'{input,aspect_ratio}','resolution',j.command#>>'{input,size}') AS execution,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object('index',o.output_index,'assetId',o.asset_id,
            'completedAt',to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
            ORDER BY o.output_index)
          FROM mio_image_outputs o JOIN mio_assets a ON a.id=o.asset_id WHERE o.job_id=j.id
        ),'[]'::jsonb) AS outputs
       FROM mio_image_jobs j WHERE j.owner_id=$1 AND j.id=$2`,
      [owner, id],
    );
    if (!rows[0]) throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
    return rows[0];
  }

  assetKeyUnavailable(owner: string, key: string): Promise<boolean> {
    return isAssetGcUnavailable(this.pool, owner, key);
  }

  async imageInputs(owner: string, assetIds: string[]): Promise<Map<string, ImageInputAsset>> {
    if (!assetIds.length) return new Map();
    const { rows } = await this.pool.query<ImageInputAsset>(
      `SELECT id,raw_key,content_type,size_bytes,asset_kind FROM mio_assets
       WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND state='ready'
       AND raw_key IS NOT NULL`,
      [owner, assetIds],
    );
    return new Map(rows.map((asset) => [asset.id, asset]));
  }

  async claim(): Promise<GenerationExecution | undefined> {
    return transaction(this.pool, async (client) => {
      const claimed = await client.query<{ job_id: string }>(
        `UPDATE mio_image_executions SET claim_id=$1,updated_at=now()
         WHERE job_id=(SELECT e.job_id FROM mio_image_executions e
           JOIN mio_image_jobs j ON j.id=e.job_id
           WHERE e.claim_id IS NULL AND e.phase IN ('ready','submitting','waiting','materializing') AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=j.owner_id)
           AND (e.phase<>'waiting' OR j.next_query_at IS NULL OR j.next_query_at<=statement_timestamp()
             OR ${queryDeadline}<=statement_timestamp() OR j.query_attempt>=j.async_max_queries)
           ORDER BY j.created_at LIMIT 1 FOR UPDATE OF e SKIP LOCKED)
         RETURNING job_id`,
        [createId()],
      );
      const id = claimed.rows[0]?.job_id;
      return id
        ? (await client.query<GenerationExecution>(selection + ' WHERE j.id=$1', [id])).rows[0]
        : undefined;
    });
  }

  async release(row: GenerationExecution): Promise<void> {
    await this.pool.query(
      "UPDATE mio_image_executions SET claim_id=NULL,phase=CASE WHEN phase='querying' THEN 'waiting' ELSE phase END WHERE job_id=$1 AND claim_id=$2",
      [row.id, row.claim_id],
    );
  }

  /** An empty observation list marks an in-flight attempt, even before a response arrives. */
  async beginMaskVision(row: GenerationExecution) {
    const { rowCount } = await this.pool.query(
      `UPDATE mio_image_jobs SET admitted=admitted || '{"eraseVisionObservations":[]}'::jsonb
       WHERE id=(SELECT job_id FROM mio_image_executions
         WHERE job_id=$1 AND claim_id=$2 AND phase='ready' FOR UPDATE)
         AND NOT (admitted ? 'eraseVisionObservations')`,
      [row.id, row.claim_id],
    );
    if (!rowCount) throw new Error('IMAGE_CLAIM_LOST');
  }

  async observeMaskVision(
    row: GenerationExecution,
    modelId: string,
    observation: ModelObservation,
  ) {
    const { rows } = await this.pool.query<{ admitted: GenerationExecution['admitted'] }>(
      `UPDATE mio_image_jobs j SET admitted=jsonb_set(admitted,'{eraseVisionObservations}',
         (admitted->'eraseVisionObservations') || $3::jsonb)
       WHERE id=(SELECT job_id FROM mio_image_executions
         WHERE job_id=$1 AND claim_id=$2 AND phase='ready' FOR UPDATE)
       RETURNING j.admitted`,
      [row.id, row.claim_id, JSON.stringify([{ modelId, ...observation }])],
    );
    if (!rows[0]) throw new Error('IMAGE_CLAIM_LOST');
    row.admitted = rows[0].admitted;
  }

  async saveMaskPrompt(row: GenerationExecution, prompt: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE mio_image_jobs SET command=jsonb_set(command,'{sceneRouting,resolvedErasePrompt}',to_jsonb($3::text))
       WHERE id=(SELECT job_id FROM mio_image_executions
         WHERE job_id=$1 AND claim_id=$2 AND phase='ready' FOR UPDATE)
         AND command#>'{sceneRouting,resolvedErasePrompt}' IS NULL`,
      [row.id, row.claim_id, prompt],
    );
    if (!rowCount) return false;
    row.command = {
      ...row.command,
      sceneRouting: { ...row.command.sceneRouting!, resolvedErasePrompt: prompt },
    };
    return true;
  }

  async submitting(row: GenerationExecution): Promise<boolean> {
    return Boolean(
      (
        await this.pool.query(
          "UPDATE mio_image_executions SET phase='submitting',updated_at=now() WHERE job_id=$1 AND claim_id=$2 AND phase='ready'",
          [row.id, row.claim_id],
        )
      ).rowCount,
    );
  }

  async advanceSceneCandidate(row: GenerationExecution): Promise<FrozenSceneCandidate | undefined> {
    const scene = row.command.sceneRouting;
    if (!scene) return;
    const candidateIndex = scene.candidateIndex + 1;
    const candidate = scene.candidates[candidateIndex];
    if (!candidate || candidate.expiresAt <= epochMs()) return;
    const command = activateSceneCandidate(row.command, scene, candidateIndex);
    const { route, input, expiresAt } = command;
    const { async: oldAsync, ...previous } = row.admitted;
    void oldAsync;
    const admitted = { ...previous, ...imageCandidateAdmission(candidate) };
    const async = input.async ? (route.paramSpec.async ?? candidate.async) : undefined;
    const projection = [
      row.id,
      JSON.stringify(command),
      JSON.stringify(admitted),
      JSON.stringify(route),
      async?.maxQueries ?? null,
      async ? new Date(expiresAt) : null,
    ];
    return transaction(this.pool, async (client) => {
      const advanced = await client.query(
        `UPDATE mio_image_executions SET phase='ready',claim_id=NULL,updated_at=now()
         WHERE job_id=$1 AND claim_id=$2 AND phase='submitting' RETURNING job_id`,
        [row.id, row.claim_id],
      );
      if (!advanced.rowCount) return undefined;
      await client.query(
        `UPDATE mio_image_jobs SET command=$2,admitted=$3,route_snapshot=$4,
         async_max_queries=$5,async_deadline=$6,state='accepted',error_code=NULL,error_message=NULL,next_query_at=NULL
         WHERE id=$1`,
        projection,
      );
      return candidate;
    });
  }

  async terminal(
    row: GenerationExecution,
    state: string,
    code: string | null,
    errorMessage: string | null,
  ): Promise<void> {
    const saved = await transaction(this.pool, async (client) => {
      const changed = await client.query(
        "UPDATE mio_image_executions SET phase='done',claim_id=NULL,snapshot=NULL,updated_at=now() WHERE job_id=$1 AND claim_id=$2 RETURNING job_id",
        [row.id, row.claim_id],
      );
      if (changed.rowCount) {
        await client.query(
          'UPDATE mio_image_jobs SET state=$2,error_code=$3,error_message=$4,next_query_at=NULL WHERE id=$1',
          [row.id, state, code, errorMessage],
        );
        await releaseGenerationInputs(client, row.owner_id, 'image', row.id);
        await recordGenerationCreationLog(client.query.bind(client), 'image', row.id, state, code);
      }
      return changed.rowCount;
    });
    if (saved) {
      void this.wakeCanvas?.(row.id).catch(() => {});
      this.notifySettled?.(row.command.history?.context.contextType);
    }
  }

  async submitted(row: GenerationExecution, taskId: string): Promise<void> {
    await transaction(this.pool, async (client) => {
      const changed = await client.query(
        "UPDATE mio_image_executions SET phase='waiting',claim_id=NULL,snapshot=NULL WHERE job_id=$1 AND claim_id=$2 RETURNING job_id",
        [row.id, row.claim_id],
      );
      if (changed.rowCount)
        await client.query(
          `UPDATE mio_image_jobs j SET state='submitted',upstream_task_id=$2,query_attempt=0,
          next_query_at=LEAST(${queryDeadline},statement_timestamp()+interval '3 seconds'),
          error_code=NULL,error_message=NULL WHERE id=$1`,
          [row.id, taskId],
        );
    });
  }

  async beginQuery(row: GenerationExecution): Promise<GenerationExecution | undefined> {
    return transaction(this.pool, async (client) => {
      // Transitions touching both rows always lock execution before job.
      const execution = await client.query(
        "SELECT job_id FROM mio_image_executions WHERE job_id=$1 AND claim_id=$2 AND phase='waiting' FOR UPDATE",
        [row.id, row.claim_id],
      );
      if (!execution.rowCount) return undefined;
      const changed = await client.query<Pick<GenerationExecution, 'phase' | 'query_attempt'>>(
        `WITH reserved AS (
         UPDATE mio_image_jobs j SET query_attempt=query_attempt+1,next_query_at=NULL
         FROM mio_image_executions e WHERE j.id=$1 AND e.job_id=j.id AND e.claim_id=$2
         AND e.phase='waiting' AND j.upstream_task_id IS NOT NULL
         AND j.query_attempt<j.async_max_queries AND ${queryWindow}
         RETURNING j.id,j.query_attempt
         ) UPDATE mio_image_executions e SET phase='querying'
         FROM reserved j WHERE e.job_id=j.id RETURNING e.phase,j.query_attempt`,
        [row.id, row.claim_id],
      );
      return changed.rows[0] ? { ...row, ...changed.rows[0] } : undefined;
    });
  }

  async queryInTime(row: GenerationExecution): Promise<boolean> {
    return Boolean(
      (
        await this.pool.query(
          `SELECT j.id FROM mio_image_jobs j JOIN mio_image_executions e ON e.job_id=j.id
       WHERE j.id=$1 AND e.claim_id=$2 AND e.phase='querying'
       AND j.query_attempt<=j.async_max_queries AND ${queryWindow}`,
          [row.id, row.claim_id],
        )
      ).rowCount,
    );
  }

  async outputIndices(id: string): Promise<Set<number>> {
    const { rows } = await this.pool.query<{ output_index: number }>(
      'SELECT output_index FROM mio_image_outputs WHERE job_id=$1',
      [id],
    );
    return new Set(rows.map(({ output_index }) => output_index));
  }

  rememberOutputKeys(row: GenerationExecution, keys: readonly string[], signal: AbortSignal) {
    return transaction(
      this.pool,
      (client) => rememberAssetObjects(client, row.owner_id, keys),
      signal,
    );
  }

  async checkpoint(row: GenerationExecution, ref: CheckpointRef): Promise<boolean> {
    return transaction(this.pool, async (client) => {
      const changed = await client.query(
        "UPDATE mio_image_executions SET phase='materializing',snapshot=NULL,checkpoint=$3 WHERE job_id=$1 AND claim_id=$2 RETURNING job_id",
        [row.id, row.claim_id, JSON.stringify(ref)],
      );
      if (changed.rowCount)
        await client.query(
          "UPDATE mio_image_jobs SET state='materializing',error_code=NULL,error_message=NULL,next_query_at=NULL WHERE id=$1",
          [row.id],
        );
      return Boolean(changed.rowCount);
    });
  }

  async prepareImageOutput(
    owner: string,
    objects: AssetObjectStore,
    output: GeneratedObject,
    bytes: Buffer,
    signal: AbortSignal,
  ): Promise<MaterializedImage> {
    const assetId = createId();
    const thumbnail = await uploadThumbnail(
      this.pool,
      objects,
      owner,
      assetId,
      output.contentType,
      bytes,
      signal,
    );
    return { ...output, assetId, ...(thumbnail ? { thumbnail } : {}) };
  }

  async acceptOutputs(
    row: GenerationExecution,
    outputs: MaterializedImage[],
    state: MaterializationState,
    ref: CheckpointRef,
  ): Promise<boolean> {
    return Boolean(await this.settleOutputs(row, outputs, { state, ref }));
  }

  acceptQueryOutputs(
    row: GenerationExecution,
    outputs: MaterializedImage[],
    outcome: ImageQueryOutcome,
  ) {
    return this.settleOutputs(row, outputs, outcome);
  }

  private async settleOutputs(
    row: GenerationExecution,
    outputs: MaterializedImage[],
    outcome: ImageQueryOutcome | { state: MaterializationState; ref: CheckpointRef },
  ): Promise<string | undefined> {
    const settled = await transaction(this.pool, async (client) => {
      const owned = await client.query(
        'SELECT job_id FROM mio_image_executions WHERE job_id=$1 AND claim_id=$2 FOR UPDATE',
        [row.id, row.claim_id],
      );
      if (!owned.rowCount) return;
      const requested = row.command.input.n ?? 1;
      if (
        outputs.length > requested ||
        (outcome.state === 'completed' && outputs.length !== requested) ||
        (outcome.state === 'partial' && outputs.length >= requested)
      )
        throw new GenerationError(HTTP_STATUS.CONFLICT, 'RESULT_CONFLICT');
      let previousIndex = -1;
      const indexed = outputs.map((output) => {
        const index = imageOutputIndex(row.id, output.key, output.contentType);
        if (index === null || index >= requested || index <= previousIndex)
          throw new GenerationError(HTTP_STATUS.CONFLICT, 'RESULT_CONFLICT');
        previousIndex = index;
        return { index, output };
      });
      const addedOutputs = await this.acceptOutputBatch(client, row, indexed);
      const ref = 'ref' in outcome ? outcome.ref : null;
      const { state, code } =
        'ref' in outcome
          ? { state: outcome.state, code: null }
          : await settleImageQuery(client, row, outcome, requested);
      await recordGenerationCreationLog(client.query.bind(client), 'image', row.id, state, code);
      const phase = state === 'processing' ? 'waiting' : state === 'materializing' ? state : 'done';
      await client.query(
        `UPDATE mio_image_jobs j SET state=$2,error_code=$3,error_message=$5,
          next_query_at=CASE WHEN $2='processing' THEN LEAST(${queryDeadline},statement_timestamp()+
            CASE WHEN $4 OR created_at+interval '60 seconds'>statement_timestamp()
              THEN interval '3 seconds' ELSE interval '5 seconds' END)
          END WHERE id=$1`,
        [
          row.id,
          state,
          code,
          code === 'IMAGE_DOWNLOAD_FAILED' || code === 'IMAGE_STORAGE_UNAVAILABLE',
          outcome.state === 'failed' ? (outcome.publicMessage ?? null) : null,
        ],
      );
      await client.query(
        'UPDATE mio_image_executions SET phase=$3,claim_id=NULL,checkpoint=$4,snapshot=NULL WHERE job_id=$1 AND claim_id=$2',
        [row.id, row.claim_id, phase, ref === null ? null : JSON.stringify(ref)],
      );
      // Keep output holds across batches. At settlement history owns each published image
      // and a newly installed batch already holds the owner lock.
      if (phase === 'done')
        await releaseGenerationInputs(client, row.owner_id, 'image', row.id, addedOutputs);
      return { state, phase, addedOutputs };
    });
    if (settled && (settled.phase === 'done' || settled.addedOutputs))
      void this.wakeCanvas?.(row.id).catch(() => {});
    if (settled?.phase === 'done') this.notifySettled?.(row.command.history?.context.contextType);
    return settled?.state;
  }

  private async acceptOutputBatch(
    client: PoolClient,
    row: GenerationExecution,
    outputs: { index: number; output: MaterializedImage }[],
  ) {
    if (!outputs.length) return false;
    const { rows } = await client.query<{
      output_index: number;
      raw_key: string;
      size_bytes: string;
      content_type: string;
    }>(
      `SELECT o.output_index,a.raw_key,a.size_bytes,a.content_type
       FROM mio_image_outputs o JOIN mio_assets a ON a.id=o.asset_id
       WHERE o.job_id=$1 AND o.output_index=ANY($2::integer[])`,
      [row.id, outputs.map(({ index }) => index)],
    );
    const byIndex = new Map(rows.map((asset) => [asset.output_index, asset]));
    const pending = outputs.filter(({ index, output }) => {
      const existing = byIndex.get(index);
      if (!existing) return true;
      if (
        existing.raw_key !== output.key ||
        Number(existing.size_bytes) !== output.sizeBytes ||
        existing.content_type !== output.contentType
      )
        throw new GenerationError(HTTP_STATUS.CONFLICT, 'RESULT_CONFLICT');
      return false;
    });
    if (!pending.length) return false;
    const ids = pending.map(({ output }) => output.assetId ?? createId());
    const indexes = pending.map(({ index }) => index);
    await lockAssetOwner(client, row.owner_id);
    const { rows: assets } = await client.query<{ completedAt: string }>(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,source_etag,state,expires_at,staging_deleted_at,asset_kind)
       SELECT a.id,$1,'image-'||a.output_index,a.content_type,a.size_bytes,NULL,a.raw_key,a.etag,'ready',now(),now(),'derived'
       FROM unnest($2::uuid[],$3::integer[],$4::text[],$5::bigint[],$6::text[],$7::text[])
       AS a(id,output_index,content_type,size_bytes,raw_key,etag)
       RETURNING to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "completedAt"`,
      [
        row.owner_id,
        ids,
        indexes,
        pending.map(({ output }) => output.contentType),
        pending.map(({ output }) => output.sizeBytes),
        pending.map(({ output }) => output.key),
        pending.map(({ output }) => output.etag),
      ],
    );
    await registerThumbnails(
      client,
      row.owner_id,
      pending.flatMap(({ output }) => output.thumbnail ?? []),
    );
    await client.query(
      `INSERT INTO mio_image_outputs(job_id,output_index,asset_id)
       SELECT $1,o.output_index,o.asset_id FROM unnest($2::integer[],$3::uuid[]) AS o(output_index,asset_id)`,
      [row.id, indexes, ids],
    );
    await client.query(
      `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
       SELECT $1,id,'image_output',$3 FROM unnest($2::uuid[]) id`,
      [row.owner_id, ids, row.id],
    );
    const { model, prompt, image, images, mask, size } = imageInputsWithMask(row.command);
    const operation = row.command.businessOperation ?? row.command.input.operation;
    const scene = row.command.sceneRouting;
    const edit = operation === 'edit' || operation === 'outpaint' || scene !== undefined;
    const workbench = row.command.source === 'workbench';
    const history = row.command.history;
    const imageAssetIds = workbench
      ? (images ?? (image ? [image] : [])).map(({ assetId }) => assetId)
      : [];
    const inputAssetIds = workbench && mask ? [...imageAssetIds, mask.assetId] : imageAssetIds;
    const aspectRatio =
      scene === undefined ? row.command.input.aspect_ratio : scene.requestedAspectRatio;
    const sourceSnapshot = workbench
      ? scene !== undefined
        ? {
            sceneKey: scene.sceneKey,
            parameters: {
              prompt: scene.editPrompt ?? prompt,
              size: row.command.input.size,
              imageAssetIds,
              ...(scene.requestedAspectRatio === undefined
                ? {}
                : { aspect_ratio: scene.requestedAspectRatio }),
            },
          }
        : {
            modelRef: row.admitted.modelRef,
            parameters: projectWorkbenchImageParameters(row.command.input, imageAssetIds),
          }
      : {
          ...(scene === undefined
            ? { modelRef: row.admitted.modelRef }
            : { sceneKey: scene.sceneKey }),
          ...(history?.sourceSnapshot ?? { name: edit ? '图片编辑' : '图片生成', modelId: model }),
          parameters: {
            ...(scene === undefined ? { n: row.command.input.n ?? 1 } : {}),
            ...(scene?.sceneKey === 'image.inpaint' && scene.maskMode !== 'erase'
              ? { prompt }
              : {}),
            ...(aspectRatio === undefined ? {} : { aspect_ratio: aspectRatio }),
            ...(size === undefined ? {} : { size }),
          },
        };
    const ownerLock = { ownerLocked: true };
    const histories = await registerAssetHistories(
      client,
      {
        ownerId: row.owner_id,
        producerKind: 'image',
        businessTaskId: row.id,
        mediaType: 'image',
        outputKind: edit ? 'edit' : 'generation',
        displayPrompt: edit ? null : history === undefined ? prompt : history.displayPrompt,
        transcript: null,
        sourceLabel:
          history?.sourceLabel ??
          (scene
            ? (findDynamicSceneDefinition(scene.sceneKey)?.label ?? '图片编辑')
            : edit
              ? '图片编辑'
              : '生图'),
        sourceSnapshot,
        ...(workbench
          ? { context: { contextType: 'workbench' } }
          : history
            ? { context: history.context }
            : {}),
        width: null,
        height: null,
        durationSeconds: null,
      },
      pending.map(({ index, output }, position) => ({
        outputIndex: index,
        assetId: ids[position]!,
        // All assets in this batch share the transaction's now().
        completedAt: assets[0]!.completedAt,
        width: output.width ?? null,
        height: output.height ?? null,
      })),
      ownerLock,
    );
    const holders = inputAssetIds.length
      ? histories.flatMap(({ historyId, state }) =>
          state === 'active'
            ? [{ type: 'history_input', id: historyId, assetIds: inputAssetIds }]
            : [],
        )
      : [];
    if (holders.length) await addAssetHolders(client, row.owner_id, holders, undefined, ownerLock);
    await handoffAssetBootstrap(
      client,
      row.owner_id,
      holders.length ? [...ids, ...inputAssetIds] : ids,
      ownerLock,
    );
    return true;
  }

  async imageRecover(owner: string, id: string): Promise<void> {
    await transaction(this.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [QUOTA_LOCK]);
      // Take the execution lock first, then reread both rows after any wait.
      await client.query(
        `SELECT e.job_id FROM mio_image_executions e JOIN mio_image_jobs j ON j.id=e.job_id
         WHERE e.job_id=$1 AND j.owner_id=$2 FOR UPDATE OF e`,
        [id, owner],
      );
      const row = (
        await client.query<
          Pick<GenerationExecution, 'state' | 'upstream_task_id' | 'active_recovery_seq'>
        >(
          `SELECT j.state,j.upstream_task_id,j.active_recovery_seq
           FROM mio_image_jobs j JOIN mio_image_executions e ON e.job_id=j.id
           WHERE j.id=$1 AND j.owner_id=$2 FOR UPDATE OF j,e`,
          [id, owner],
        )
      ).rows[0];
      if (!row) {
        const historical = await client.query(
          'SELECT id FROM mio_image_jobs WHERE id=$1 AND owner_id=$2',
          [id, owner],
        );
        if (!historical.rowCount) throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
        throw new GenerationError(HTTP_STATUS.CONFLICT, 'RESULT_CONFLICT');
      }
      if (row.state === 'materializing' || row.state === 'submitted' || row.state === 'processing')
        return;
      if (row.upstream_task_id && ['failed', 'unknown'].includes(row.state)) {
        // Hold the owner's media while the recovery moves across its query deadline.
        await lockAssetOwner(client, owner);
        const allowed = await client.query(
          `UPDATE mio_image_jobs j SET state='processing',error_code=NULL,error_message=NULL,next_query_at=statement_timestamp()
           WHERE id=$1 AND query_attempt<async_max_queries AND ${queryWindow} RETURNING id`,
          [id],
        );
        if (!allowed.rowCount) throw new GenerationError(HTTP_STATUS.CONFLICT, 'RESULT_CONFLICT');
        await client.query(
          "UPDATE mio_image_executions SET phase='waiting',claim_id=NULL WHERE job_id=$1",
          [id],
        );
        return;
      }
      if (row.state !== 'materialization_failed' || row.active_recovery_seq >= 2147483647)
        throw new GenerationError(HTTP_STATUS.CONFLICT, 'RESULT_CONFLICT');
      await capacity(client, owner);
      await client.query(
        "UPDATE mio_image_jobs SET state='materializing',error_code=NULL,error_message=NULL,active_recovery_seq=active_recovery_seq+1,active_recovery_id=$2 WHERE id=$1",
        [id, createId()],
      );
      await client.query(
        "UPDATE mio_image_executions SET phase='materializing',claim_id=NULL WHERE job_id=$1",
        [id],
      );
    });
  }

  async close(): Promise<void> {
    const errors: unknown[] = [];
    if (this.executor) {
      if (this.executorFailure) this.executor.off('error', this.executorFailure);
      const client = this.executor;
      this.executor = undefined;
      try {
        await client.query('SELECT pg_advisory_unlock(hashtext(current_schema()),$1)', [
          EXECUTOR_LOCK,
        ]);
      } catch (error) {
        errors.push(error);
      }
      try {
        client.release();
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      await this.pool.end();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'GENERATION_CLOSE_FAILED');
  }
}

export async function createGenerationStore(
  databaseURL: string,
  notifySettled?: NotifyImageSettled,
  wakeCanvas?: { image: WakeCanvas; video: WakeCanvas },
  derivativesEnabled = false,
  onVideoReady?: () => void,
): Promise<GenerationStore> {
  const pool = new Pool({ connectionString: databaseURL, max: 10, connectionTimeoutMillis: 5000 });
  pool.on('error', () => log.error('GENERATION_DATABASE_CONNECTION_ERROR'));
  try {
    await checkGenerationSchema(pool);
    return new GenerationStore(pool, notifySettled, wakeCanvas, derivativesEnabled, onVideoReady);
  } catch (error) {
    await pool.end();
    throw error;
  }
}
