import {
  AccountResultClosed,
  closedComputeJob,
  guardDeletedResult,
  readDeletedAttempt,
} from '../deleted-results.ts';
import { createLogger } from '@mio/foundation/logging';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { checkMediaSchema } from './schema.ts';
import { createId } from '@mio/foundation/identifiers';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { MEDIA_PROFILE, MEDIA_VERSION, parseMediaCommand } from '@mio/compute-contracts';
import type {
  MediaCommand,
  MediaControl,
  MediaInputSnapshot,
  MediaManifest,
  MediaProbe,
  MediaOperation,
  MediaRequest,
  MediaResult,
} from '@mio/compute-contracts';
import { checkComputeCapacity, lockComputeCapacity } from '../capacity.ts';
import { computeTransaction } from '../database.ts';
import { enqueueVideoDerivativeIntents } from '../../assets/media-ready.ts';
import { finishedDerivativeInputs } from '../../assets/storage-store.ts';
import { isAssetGcUnavailable } from '../../assets/gc.ts';
import { AssetLibraryError } from '../../asset-library/contracts.ts';
import { registerAssetHistory } from '../../asset-library/history.ts';
import {
  handoffAssetBootstrap,
  lockAssetBinding,
  lockAssetOwner,
  nativeInputTypesSQL,
  replaceAssetHolders,
} from '../../asset-library/references.ts';
import {
  businessOutput,
  canonicalMedia,
  MediaError,
  mediaCommand,
  mediaRequestHash,
  mediaTerminal,
} from './model.ts';
import type { MediaHlsPackage } from './hls.ts';
import type {
  MediaBusinessContext,
  MediaCommandLane,
  MediaInputRow,
  MediaJobViewRow,
  MediaJobRow,
} from './model.ts';

const log = createLogger('app', 'media-store');

// Inspect the server intent under the owner lock after HEAD. A superseded scheduler
// request must not fall through to a public admission.
async function automaticDerivative(
  client: PoolClient,
  owner: string,
  request: Extract<MediaRequest, { operation: 'video.derivatives' }>,
  fromCanvas: boolean,
) {
  const canvas = request.parameters.profile === 'canvas';
  if (
    canvas &&
    !fromCanvas &&
    !(await client.query("SELECT to_regclass('mio_canvas_derivatives') IS NOT NULL AS installed"))
      .rows[0].installed
  )
    return false;
  const intent = await client.query<{ held: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM mio_asset_holders h JOIN mio_assets a ON a.id=h.asset_id AND a.owner_id=h.owner_id
        WHERE h.owner_id=$1 AND h.asset_id=$3
          AND (h.holder_type<>'upload_lease' OR a.expires_at>statement_timestamp())
          AND h.holder_type NOT IN (${nativeInputTypesSQL},'canvas_execution')
          ${canvas ? "AND h.holder_type LIKE 'canvas:%'" : ''}) AS held
      FROM ${canvas ? 'mio_canvas_derivatives' : 'mio_asset_derivative_intents'}
      WHERE owner_id=$1 AND request_id=$2 AND asset_id=$3 AND job_id IS NULL AND error_code IS NULL
      ${canvas ? '' : 'AND profile=$4'}`,
    [
      owner,
      request.requestId,
      request.inputs[0]!.assetId,
      ...(canvas ? [] : [request.parameters.profile]),
    ],
  );
  if (fromCanvas && !intent.rowCount)
    throw new MediaError(HTTP_STATUS.CONFLICT, 'CANVAS_DERIVATIVE_SUPERSEDED');
  // An upload can lose its last position while admission verifies the source in object storage.
  if (intent.rows[0]?.held === false) {
    if (canvas) throw new MediaError(HTTP_STATUS.CONFLICT, 'CANVAS_POSITION_REMOVED');
    throw new MediaError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  }
  return Boolean(intent.rowCount);
}

export async function releaseDerivativeInput(client: PoolClient, owner: string, jobId: string) {
  // Linkers lock the owner before the intent. Retry rebinds under that same owner lock.
  // Do not take the job lock after the owner fence (inbox and outbox use the opposite order).
  if ((await finishedDerivativeInputs(client, owner, [jobId])).length)
    await replaceAssetHolders(client, owner, [{ type: 'media:input', id: jobId, assetIds: [] }]);
}

const historySources: Readonly<Record<MediaOperation, string | null>> = {
  'video.trim': '剪辑',
  'video.slice': null,
  'video.concat': null,
  'frames.extract': '抽帧',
  'video.split': '视频分段',
  'audio.trim': null,
  'audio.speed': null,
  'audio.extract': '提取音频',
  'audio.remux': '音频封装',
  'audio.concat': '音频合成',
  'media.export': '导出',
  'subtitle.burn': '字幕合成',
  'composition.render': '合成',
  'video.mix': '混剪',
  'video.narration_render': '解说合成',
  'video.reference_prepare': '视频处理',
  'video.derivatives': null,
  'media.probe': null,
  'scenes.detect': null,
  'audio.waveform': null,
};
const ownerViewSQL = `
  WITH selected AS (SELECT * FROM mio_media_jobs WHERE id=$1 AND owner_id=$2), output_groups AS (
    SELECT f.job_id,jsonb_agg(jsonb_build_object(
      'assetId',f.asset_id,'name',f.name,'role',f.role,
      'contentType',f.content_type,'sizeBytes',f.size_bytes
    ) ORDER BY f.ordinal,f.name) AS outputs
    FROM mio_media_files f JOIN selected j ON j.id=f.job_id AND j.state='succeeded'
    GROUP BY f.job_id
  )
  SELECT j.*,COALESCE(g.outputs,'[]'::jsonb) AS outputs
  FROM selected j LEFT JOIN output_groups g ON g.job_id=j.id
  ORDER BY j.created_at DESC,j.id DESC`;

interface ReadyImage {
  ownerId: string;
  assetId: string;
  file: MediaManifest['files'][number];
}

export type MediaPersistence = (client: PoolClient, jobId: string) => Promise<void>;

export class MediaStore {
  private readonly pool: Pool;
  private readonly derivativesEnabled: boolean;
  private readonly onVideoReady: (() => void) | undefined;
  private readonly wakeCanvas: ((downstreamId: string) => Promise<void>) | undefined;
  constructor(
    pool: Pool,
    wakeCanvas?: (downstreamId: string) => Promise<void>,
    derivativesEnabled = false,
    onVideoReady?: () => void,
  ) {
    this.pool = pool;
    this.derivativesEnabled = derivativesEnabled;
    this.onVideoReady = onVideoReady;
    this.wakeCanvas = wakeCanvas;
  }
  async sourceProbes(
    ownerId: string,
    targets: readonly {
      assetId: string;
      key: string;
      requestId: string;
      subtitleRemoval?: boolean;
    }[],
  ) {
    const { rows } = await this.pool.query<{
      assetId: string;
      probe: MediaProbe | null;
      etag: string | null;
      state: MediaJobRow['state'] | null;
    }>(
      `SELECT i."assetId",
        CASE WHEN p.state='succeeded' THEN p.data->'probe' END AS probe,
        CASE WHEN p.state='succeeded' THEN p.inputs->0->>'etag' END AS etag,
        COALESCE(own.state,p.state) AS state
      FROM jsonb_to_recordset($2::jsonb) AS i("assetId" uuid,key text,"requestId" uuid,"subtitleRemoval" boolean)
      LEFT JOIN mio_media_jobs own ON own.owner_id=$1 AND own.request_id=i."requestId"
        AND own.operation='media.probe' AND own.business_context IS NOT NULL
        AND own.inputs->0->>'assetId'=i."assetId"::text AND own.inputs->0->>'key'=i.key
      LEFT JOIN LATERAL (
        SELECT j.state,j.data,j.inputs FROM mio_media_jobs j
        WHERE j.owner_id=$1 AND j.operation='media.probe' AND j.business_context IS NOT NULL
          AND j.parameters->>'sourceRanges'='true'
          AND j.state IN ('accepted','queued','running','succeeded')
          AND (j.state<>'succeeded' OR j.data->'probe' ? 'sourceRanges')
          AND (i."subtitleRemoval" OR j.state<>'succeeded' OR (j.data#>>'{probe,durationSeconds}')::float8<=3600)
          AND j.inputs->0->>'assetId'=i."assetId"::text AND j.inputs->0->>'key'=i.key
        ORDER BY (j.state='succeeded') DESC,j.created_at DESC,j.id DESC LIMIT 1
      ) p ON true`,
      [ownerId, JSON.stringify(targets)],
    );
    return rows;
  }

  async findSucceededWaveform(ownerId: string, assetId: string, key: string) {
    const { rows } = await this.pool.query<MediaJobRow>(
      `SELECT * FROM mio_media_jobs
       WHERE owner_id=$1 AND operation='audio.waveform' AND business_context IS NOT NULL
         AND state='succeeded' AND inputs->0->>'assetId'=$2 AND inputs->0->>'key'=$3
       ORDER BY created_at ASC,id ASC LIMIT 1`,
      [ownerId, assetId, key],
    );
    return rows[0];
  }

  async ownerView(id: string, owner: string): Promise<MediaJobViewRow | undefined> {
    return (await this.pool.query<MediaJobViewRow>(ownerViewSQL, [id, owner])).rows[0];
  }
  assetKeyUnavailable(owner: string, key: string): Promise<boolean> {
    return isAssetGcUnavailable(this.pool, owner, key);
  }

  async hlsPackage(
    id: string,
    owner: string,
    includeSegments = true,
  ): Promise<MediaHlsPackage | undefined> {
    return (
      await this.pool.query<MediaHlsPackage>(
        `SELECT j.attempt_id AS "attemptId",jsonb_agg(jsonb_build_object(
          'asset_id',f.asset_id,'name',f.name,'role',f.role,'content_type',f.content_type,
          'object_key',f.object_key,'size_bytes',f.size_bytes::text,'etag',f.etag,'sha256',f.sha256
        )) AS files
        FROM mio_media_jobs j JOIN mio_media_files f ON f.job_id=j.id
        JOIN mio_assets a ON a.id=f.asset_id
        WHERE j.id=$1 AND j.owner_id=$2 AND j.state='succeeded' AND j.operation='video.derivatives'
          AND (f.role='hls' OR ($3::boolean AND f.role='segment'))
        GROUP BY j.id HAVING bool_and(a.owner_id=$2 AND a.raw_key IS NOT DISTINCT FROM f.object_key
          AND (f.role<>'hls' OR (a.state='ready' AND NOT EXISTS(
            SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=f.object_key
              AND g.state IN ('pending','deleting','deleted')
          ))))`,
        [id, owner, includeSegments],
      )
    ).rows[0];
  }
  async withHlsFiles<T>(owner: string, assetIds: readonly string[], render: () => T): Promise<T> {
    return computeTransaction(this.pool, async (client) => {
      try {
        await lockAssetBinding(client, owner, assetIds);
      } catch (error) {
        if (error instanceof AssetLibraryError && error.code === 'ASSET_NOT_FOUND')
          throw new MediaError(HTTP_STATUS.NOT_FOUND, 'MEDIA_HLS_NOT_FOUND');
        throw error;
      }
      return render();
    });
  }
  async list(owner: string): Promise<MediaJobViewRow[]> {
    return computeTransaction(this.pool, async (client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const jobs = (
        await client.query<MediaJobRow>(
          'SELECT * FROM mio_media_jobs WHERE owner_id=$1 AND business_context IS NULL ORDER BY created_at DESC,id DESC LIMIT 100',
          [owner],
        )
      ).rows;
      // Keep the jobs and their full output inventory in the same database snapshot.
      const ids = jobs.filter((job) => job.state === 'succeeded').map((job) => job.id);
      const byJob = new Map<string, MediaJobViewRow['outputs']>();
      if (ids.length) {
        const files = (
          await client.query<{
            job_id: string;
            assetId: string;
            name: string;
            role: MediaJobViewRow['outputs'][number]['role'];
            contentType: string;
            size_bytes: string;
          }>(
            `SELECT job_id,asset_id AS "assetId",name,role,content_type AS "contentType",size_bytes
            FROM mio_media_files WHERE job_id=ANY($1::uuid[]) ORDER BY job_id,ordinal,name`,
            [ids],
          )
        ).rows;
        for (const file of files) {
          const outputs = byJob.get(file.job_id) ?? [];
          outputs.push({
            assetId: file.assetId,
            name: file.name,
            role: file.role,
            contentType: file.contentType,
            sizeBytes: Number(file.size_bytes),
          });
          byJob.set(file.job_id, outputs);
        }
      }
      return jobs.map((job) => ({ ...job, outputs: byJob.get(job.id) ?? [] }));
    });
  }
  async request(owner: string, requestId: string): Promise<MediaJobRow | undefined> {
    return (
      await this.pool.query<MediaJobRow>(
        'SELECT * FROM mio_media_jobs WHERE owner_id=$1 AND request_id=$2',
        [owner, requestId],
      )
    ).rows[0];
  }
  async inputs(owner: string, ids: string[]): Promise<MediaInputRow[]> {
    return (
      await this.pool.query<MediaInputRow>(
        "SELECT id,raw_key,size_bytes,source_etag FROM mio_assets WHERE id=ANY($1::uuid[]) AND owner_id=$2 AND state='ready' AND raw_key IS NOT NULL",
        [ids, owner],
      )
    ).rows;
  }
  async create(
    owner: string,
    request: MediaRequest,
    inputs: MediaInputSnapshot[],
    business?: MediaBusinessContext,
    persist?: MediaPersistence,
    origin?: 'canvas',
  ) {
    if (
      (request.operation === 'video.slice' || request.operation === 'video.concat') &&
      (!business || !('publish' in business))
    )
      throw new MediaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_INPUT_INVALID');
    const hash = mediaRequestHash(request, business);
    return computeTransaction(this.pool, async (client) => {
      await lockComputeCapacity(client);
      const previous = (
        await client.query<MediaJobRow>(
          'SELECT * FROM mio_media_jobs WHERE owner_id=$1 AND request_id=$2',
          [owner, request.requestId],
        )
      ).rows[0];
      if (previous) {
        if (previous.request_hash !== hash)
          throw new MediaError(
            HTTP_STATUS.CONFLICT,
            persist ? 'IDEMPOTENCY_CONFLICT' : 'REQUEST_CONFLICT',
          );
        return { created: false, job: previous };
      }
      await checkComputeCapacity(client, owner);
      if (
        inputs.length !== request.inputs.length ||
        inputs.some((input, index) => input.assetId !== request.inputs[index]!.assetId)
      )
        throw new MediaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_INPUT_INVALID');
      return {
        created: true,
        job: await insertMedia(client, owner, request, hash, inputs, business, persist, origin),
      };
    });
  }
  async control(owner: string, id: string, action: 'cancel' | 'recover', business = false) {
    const { updated, cancelled } = await computeTransaction(this.pool, async (client) => {
      const job = (
        await client.query<MediaJobRow>(
          `SELECT * FROM mio_media_jobs WHERE id=$1 AND owner_id=$2
             AND ${business ? 'business_context IS NOT NULL' : 'business_context IS NULL'} FOR UPDATE`,
          [id, owner],
        )
      ).rows[0];
      if (!job) throw new MediaError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
      // A rejected manifest still proves B reached a settled outcome. Once
      // cancelled, it cannot publish user assets and doesn't need a new B result.
      const settledResult =
        action === 'cancel' && job.state === 'reconciling'
          ? Boolean(await recoveryMediaResult(client, job))
          : false;
      const updated = await controlMedia(client, job, action, settledResult);
      if (updated !== job && updated.state === 'cancelled')
        await replaceAssetHolders(client, owner, [{ type: 'media:input', id, assetIds: [] }]);
      return { updated, cancelled: action === 'cancel' && updated !== job };
    });
    if (cancelled) void this.wakeCanvas?.(id).catch(() => {});
    return updated;
  }
  async retry(owner: string, id: string, requestId: string) {
    return computeTransaction(this.pool, async (client) => {
      // Order admission before the row lock, also serializing an independent retry request ID.
      await lockComputeCapacity(client);
      const job = (
        await client.query<MediaJobRow>(
          'SELECT * FROM mio_media_jobs WHERE id=$1 AND owner_id=$2 AND business_context IS NULL FOR UPDATE',
          [id, owner],
        )
      ).rows[0];
      if (!job) throw new MediaError(HTTP_STATUS.NOT_FOUND, 'JOB_NOT_FOUND');
      const previous = (
        await client.query<{ job_id: string }>(
          'SELECT job_id FROM mio_media_retries WHERE owner_id=$1 AND request_id=$2',
          [owner, requestId],
        )
      ).rows[0];
      if (previous) {
        if (previous.job_id !== id) throw new MediaError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
        return job;
      }
      if (job.state !== 'failed' || job.cancel_requested || job.attempt >= 3)
        throw new MediaError(HTTP_STATUS.CONFLICT, 'MEDIA_RETRY_NOT_ALLOWED');
      await checkComputeCapacity(client, owner);
      // A new manual attempt must reacquire the original inputs before publishing its command.
      await replaceAssetHolders(
        client,
        owner,
        [{ type: 'media:input', id, assetIds: job.inputs.map(({ assetId }) => assetId) }],
        undefined,
        { source: 'frozen-media' },
      );
      const next = await nextMediaAttempt(client, job);
      await client.query(
        'INSERT INTO mio_media_retries(owner_id,request_id,job_id,attempt_id) VALUES($1,$2,$3,$4)',
        [owner, requestId, id, next.attempt_id],
      );
      return next;
    });
  }
  deletedAttempt(result: { jobId: string; attemptId: string; commandId: string }) {
    return readDeletedAttempt(this.pool, 'media', result);
  }
  commandClosed(jobId: string) {
    return closedComputeJob(this.pool, 'media', jobId);
  }
  async current(result: MediaResult): Promise<MediaJobRow | undefined> {
    const job = (
      await this.pool.query<MediaJobRow>('SELECT * FROM mio_media_jobs WHERE id=$1', [result.jobId])
    ).rows[0];
    return currentMedia(job, result) ? job : undefined;
  }
  recoveryResult(job: MediaJobRow) {
    return recoveryMediaResult(this.pool, job);
  }
  async accept(
    result: MediaResult,
    manifest?: MediaManifest,
    verificationError?: string,
    onImagesReady?: (pool: Pool, images: ReadyImage[]) => void,
  ): Promise<void> {
    const settled = await computeTransaction(this.pool, (client) =>
      acceptMedia(client, result, this.derivativesEnabled, manifest, verificationError),
    );
    if (settled) void this.wakeCanvas?.(result.jobId).catch(() => {});
    if (typeof settled === 'object') {
      if (settled.intentCreated) this.onVideoReady?.();
      if (settled.images.length) onImagesReady?.(this.pool, settled.images);
    }
  }
  async claim(
    lane: MediaCommandLane,
  ): Promise<{ command: MediaCommand | MediaControl; lease: string } | undefined> {
    const lease = createId();
    return computeTransaction(this.pool, async (client) => {
      // Take capacity before outbox/owner trigger locks, as ACK and result transactions do.
      await lockComputeCapacity(client);
      const row = (
        await client.query<{ command: MediaCommand | MediaControl }>(
          `UPDATE mio_media_outbox SET lease_id=$1,lease_until=now()+interval '2 minutes'
       WHERE id=(SELECT id FROM mio_media_outbox WHERE sent_at IS NULL AND (lease_until IS NULL OR lease_until<=now()) AND NOT EXISTS(SELECT 1 FROM mio_media_jobs j JOIN mio_closed_accounts c ON c.user_id=j.owner_id WHERE j.id=mio_media_outbox.job_id)
       AND lane=$2
       ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING command`,
          [lease, lane],
        )
      ).rows[0];
      return row ? { command: row.command, lease } : undefined;
    });
  }
  async sent(command: MediaCommand | MediaControl, lease: string): Promise<void> {
    await computeTransaction(this.pool, async (client) => {
      if (await guardDeletedResult(client, 'media', command.jobId)) return;
      const sent = await client.query(
        'UPDATE mio_media_outbox SET sent_at=now(),lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2 AND sent_at IS NULL RETURNING id',
        [command.messageId, lease],
      );
      if (sent.rowCount && command.type === 'media.request')
        await client.query(
          "UPDATE mio_media_jobs SET state='queued',updated_at=now() WHERE id=$1 AND command_id=$2 AND state='accepted'",
          [command.jobId, command.messageId],
        );
    });
  }
  async release(id: string, lease: string): Promise<void> {
    await computeTransaction(this.pool, async (client) => {
      await lockComputeCapacity(client);
      await client.query(
        'UPDATE mio_media_outbox SET lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2 AND sent_at IS NULL',
        [id, lease],
      );
    });
  }
  close(): Promise<void> {
    return this.pool.end();
  }
}
export async function createMediaStore(
  databaseURL: string,
  wakeCanvas?: (downstreamId: string) => Promise<void>,
  derivativesEnabled = false,
  onVideoReady?: () => void,
): Promise<MediaStore> {
  const pool = new Pool({
    connectionString: databaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 8000,
    application_name: 'mio-media',
  });
  pool.on('error', () => log.error('MEDIA_DATABASE_CONNECTION_ERROR'));
  try {
    await checkMediaSchema(pool);
    return new MediaStore(pool, wakeCanvas, derivativesEnabled, onVideoReady);
  } catch {
    await pool.end();
    throw new Error('MEDIA_SCHEMA: run compute:migrate and check database access');
  }
}

async function enqueueMedia(client: PoolClient, job: MediaJobRow): Promise<void> {
  let command;
  try {
    command = parseMediaCommand(mediaCommand(job));
  } catch {
    throw new MediaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_INPUT_INVALID');
  }
  await client.query('INSERT INTO mio_media_outbox(id,job_id,command) VALUES($1,$2,$3)', [
    job.command_id,
    job.id,
    JSON.stringify(command),
  ]);
}
async function insertMedia(
  client: PoolClient,
  owner: string,
  request: MediaRequest,
  hash: string,
  inputs: MediaInputSnapshot[],
  business: MediaBusinessContext | undefined,
  persist: MediaPersistence | undefined,
  origin?: 'canvas',
) {
  // Capacity → creation owner → asset owner. Roll back the turn if any job write fails.
  const id = createId();
  if (persist) await persist(client, id);
  await lockAssetOwner(client, owner);
  const automatic =
    request.operation === 'video.derivatives' && !business && !persist
      ? await automaticDerivative(client, owner, request, origin === 'canvas')
      : false;
  // Lock assets in stable order without changing the order of the input snapshot.
  const ids = inputs.map((input) => input.assetId).sort();
  const assets = (
    await client.query<MediaInputRow>(
      "SELECT id,raw_key,size_bytes,source_etag FROM mio_assets WHERE id=ANY($1::uuid[]) AND owner_id=$2 AND state='ready' ORDER BY id FOR SHARE",
      [ids, owner],
    )
  ).rows;
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  for (const input of inputs) {
    const asset = byId.get(input.assetId);
    if (!asset || asset.raw_key !== input.key || Number(asset.size_bytes) !== input.sizeBytes)
      throw new MediaError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
    // For uploaded originals source_etag belongs to the staging object.
    if (!input.key.startsWith('mio/raw/') && asset.source_etag && asset.source_etag !== input.etag)
      throw new MediaError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
  }
  const job = (
    await client.query<MediaJobRow>(
      `INSERT INTO mio_media_jobs(id,owner_id,request_id,request_hash,operation,parameters,inputs,profile,state,attempt,attempt_id,command_id,business_context,automatic_derivative)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,'accepted',1,$9,$10,$11,$12) RETURNING *`,
      [
        id,
        owner,
        request.requestId,
        hash,
        request.operation,
        JSON.stringify(request.parameters),
        JSON.stringify(inputs),
        MEDIA_PROFILE,
        createId(),
        createId(),
        business === undefined ? null : JSON.stringify(business),
        automatic,
      ],
    )
  ).rows[0]!;
  await replaceAssetHolders(
    client,
    owner,
    [{ type: 'media:input', id: job.id, assetIds: ids }],
    undefined,
    {
      ownerLocked: true,
      source: automatic
        ? 'frozen-media'
        : business && 'clipExportId' in business && business.clipExportId
          ? `canvas_execution:${business.clipExportId}`
          : business?.context?.contextType === 'canvas'
            ? `canvas_execution:${request.requestId}`
            : undefined,
    },
  );
  await enqueueMedia(client, job);
  return job;
}
async function nextMediaAttempt(client: PoolClient, job: MediaJobRow): Promise<MediaJobRow> {
  const next = (
    await client.query<MediaJobRow>(
      `UPDATE mio_media_jobs SET attempt=attempt+1,attempt_id=$2,command_id=$3,state='accepted',error_code=NULL,stage=NULL,progress=0,updated_at=now() WHERE id=$1 RETURNING *`,
      [job.id, createId(), createId()],
    )
  ).rows[0]!;
  await enqueueMedia(client, next);
  return next;
}
async function controlMedia(
  client: PoolClient,
  job: MediaJobRow,
  action: 'cancel' | 'recover',
  settledResult = false,
): Promise<MediaJobRow> {
  if (mediaTerminal(job)) return job;
  if (action === 'recover' && job.state !== 'reconciling' && job.state !== 'cancel_requested')
    throw new MediaError(HTTP_STATUS.CONFLICT, 'MEDIA_RECOVER_NOT_ALLOWED');
  const id = createId();
  const added = await client.query(
    `INSERT INTO mio_media_controls(job_id,attempt_id,action,message_id) VALUES($1,$2,$3,$4)
     ON CONFLICT(job_id,attempt_id,action) DO UPDATE SET message_id=EXCLUDED.message_id
     WHERE EXCLUDED.action='recover' AND NOT EXISTS (
       SELECT 1 FROM mio_media_outbox WHERE id=mio_media_controls.message_id AND sent_at IS NULL
     ) RETURNING message_id`,
    [job.id, job.attempt_id, action, id],
  );
  if (added.rowCount) {
    const message: MediaControl = {
      version: MEDIA_VERSION,
      type: 'media.control',
      messageId: id,
      jobId: job.id,
      attemptId: job.attempt_id,
      action,
    };
    await client.query('INSERT INTO mio_media_outbox(id,job_id,command) VALUES($1,$2,$3)', [
      id,
      job.id,
      JSON.stringify(message),
    ]);
  }
  if (action === 'cancel')
    return (
      await client.query<MediaJobRow>(
        "UPDATE mio_media_jobs SET cancel_requested=true,state=$2,error_code=CASE WHEN $2='cancelled' THEN NULL ELSE error_code END,updated_at=now() WHERE id=$1 RETURNING *",
        [job.id, settledResult ? 'cancelled' : 'cancel_requested'],
      )
    ).rows[0]!;
  return job;
}

const retryable = new Set(['EXECUTION_TIMEOUT', 'STORAGE_FAILURE', 'WORKER_INTERRUPTED']);
function currentMedia(job: MediaJobRow | undefined, result: MediaResult): job is MediaJobRow {
  return Boolean(
    job &&
    !mediaTerminal(job) &&
    job.command_id === result.commandId &&
    job.attempt_id === result.attemptId &&
    job.attempt === result.attempt,
  );
}
/** Only A-side verification failures designate a result as the attempt's recovery authority. */
async function recoveryMediaResult(db: Pick<PoolClient, 'query'>, job: MediaJobRow) {
  return (
    await db.query<{ payload: Extract<MediaResult, { state: 'succeeded' }> }>(
      `SELECT payload-'_verificationErrors' AS payload FROM mio_media_inbox
       WHERE payload->>'jobId'=$1 AND payload->>'attemptId'=$2
       AND payload->>'commandId'=$3 AND payload->>'state'='succeeded'
       AND payload ? '_verificationErrors' ORDER BY created_at,id LIMIT 1`,
      [job.id, job.attempt_id, job.command_id],
    )
  ).rows[0]?.payload;
}
async function registerFiles(
  client: PoolClient,
  job: MediaJobRow,
  manifest: MediaManifest,
  derivativesEnabled: boolean,
) {
  await lockAssetOwner(client, job.owner_id);
  const ids = manifest.files.map(() => createId());
  const business = job.business_context;
  // A download owns every file in its manifest. Even the primary stays private on replay.
  const clipExportId = business && 'publish' in business && business.clipExportId;
  const published = business?.output && !('publish' in business) ? business : undefined;
  const sourceLabel =
    business === null ? historySources[job.operation] : (published?.sourceLabel ?? null);
  // Only the owning video job can publish a verified result and start its derivatives.
  const parent = business && 'publish' in business && business.subtitleParentId;
  const intermediate =
    job.operation === 'video.slice' || job.operation === 'video.concat' || parent;
  const historyIndexes: number[] = [];
  const retainedIds: string[] = [];
  const discardedIds: string[] = [];
  const videoIds: string[] = [];
  const images: ReadyImage[] = [];
  if (manifest.files.length) {
    const names = manifest.files.map((f) => f.name),
      keys = manifest.files.map((f) => f.key);
    const sizes = manifest.files.map((f) => f.sizeBytes),
      etags = manifest.files.map((f) => f.etag);
    const types = manifest.files.map((f) => f.contentType);
    const storageClasses = manifest.files.map((f) =>
      clipExportId ||
      ['preview', 'poster', 'hls'].includes(f.role) ||
      (f.role === 'segment' && job.operation !== 'video.split')
        ? 'internal'
        : 'content',
    );
    for (const [index, file] of manifest.files.entries()) {
      const assetId = ids[index]!;
      if (storageClasses[index] === 'internal') {
        retainedIds.push(assetId);
        continue;
      }
      const publish = business
        ? businessOutput(file, business)
        : ['primary', 'frame', 'audio'].includes(file.role) ||
          (job.operation === 'video.split' && file.role === 'segment');
      if (sourceLabel !== null && publish) historyIndexes.push(index);
      else if (published) {
        // A shot requesting only the last frame also produces an unused first frame.
        discardedIds.push(assetId);
        continue;
      } else retainedIds.push(assetId);
      if (!intermediate && file.contentType.startsWith('video/')) videoIds.push(assetId);
      if (file.contentType.startsWith('image/'))
        images.push({ ownerId: job.owner_id, assetId, file });
    }
    await client.query(
      `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,source_etag,expires_at,staging_deleted_at,asset_kind,storage_class)
       SELECT id,$1,name,type,size,NULL,key,'ready',etag,now(),now(),'derived',storage_class
       FROM unnest($2::uuid[],$3::text[],$4::text[],$5::bigint[],$6::text[],$7::text[],$8::text[]) AS f(id,name,type,size,key,etag,storage_class)`,
      [job.owner_id, ids, names, types, sizes, keys, etags, storageClasses],
    );
    await client.query(
      `INSERT INTO mio_media_files(asset_id,job_id,name,role,object_key,size_bytes,etag,sha256,content_type,ordinal)
       SELECT id,$1,name,role,key,size,etag,sha,type,ordinal-1
       FROM unnest($2::uuid[],$3::text[],$4::text[],$5::text[],$6::bigint[],$7::text[],$8::text[],$9::text[])
        WITH ORDINALITY AS f(id,name,role,key,size,etag,sha,type,ordinal)`,
      [
        job.id,
        ids,
        names,
        manifest.files.map((f) => f.role),
        keys,
        sizes,
        etags,
        manifest.files.map((f) => f.sha256),
        types,
      ],
    );
  }
  const completed = (
    await client.query<{ completed_at: string }>(
      `UPDATE mio_media_jobs SET state='succeeded',data=$2,error_code=NULL,progress=1,
        updated_at=clock_timestamp() WHERE id=$1 RETURNING updated_at::text AS completed_at`,
      [job.id, JSON.stringify(manifest.data)],
    )
  ).rows[0]!;
  if (sourceLabel !== null) {
    // One workbench card per turn. Other callers retain the manifest ordinal including gaps.
    for (const outputIndex of historyIndexes) {
      const file = manifest.files[outputIndex]!;
      const mediaType = file.contentType.split('/')[0];
      if (mediaType !== 'image' && mediaType !== 'video' && mediaType !== 'audio')
        throw new MediaError(HTTP_STATUS.CONFLICT, 'MEDIA_MANIFEST_MISMATCH');
      await registerAssetHistory(client, {
        ownerId: job.owner_id,
        producerKind: 'compute.media',
        businessTaskId: job.id,
        outputIndex: published?.context.contextType === 'workbench' ? 0 : outputIndex,
        assetId: ids[outputIndex]!,
        mediaType,
        completedAt: completed.completed_at,
        outputKind: job.operation === 'media.export' ? 'export' : 'edit',
        displayPrompt: null,
        transcript: null,
        sourceLabel,
        sourceSnapshot: published?.sourceSnapshot ?? {
          name: sourceLabel,
          operation: job.operation,
          jobId: job.id,
        },
        ...(published ? { context: published.context } : {}),
        // Manifest probe data describes the input, not each processed output.
        width: null,
        height: null,
        durationSeconds: null,
      });
    }
  }
  if (retainedIds.length) {
    // Storage reconciliation can drop ordinary media:result holds before the next video claim.
    // The parent owns these private inputs through verification and any manual recovery.
    await client.query(
      `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
        SELECT $1,id,$4,$2 FROM unnest($3::uuid[]) id`,
      [
        job.owner_id,
        clipExportId || parent || job.id,
        retainedIds,
        clipExportId ? 'clip_export_output' : parent ? 'video_input' : 'media:result',
      ],
    );
  }
  if (discardedIds.length)
    await replaceAssetHolders(
      client,
      job.owner_id,
      discardedIds.map((id) => ({ type: 'asset', id, assetIds: [] })),
      undefined,
      { ownerLocked: true },
    );
  await handoffAssetBootstrap(client, job.owner_id, ids);
  const hasCompanionPoster =
    job.operation !== 'video.derivatives' &&
    videoIds.length === 1 &&
    manifest.files.some(
      (file) => file.role === 'primary' && file.contentType.startsWith('video/'),
    ) &&
    manifest.files.some((file) => file.role === 'poster');
  const intentCreated = await enqueueVideoDerivativeIntents(
    client,
    job.owner_id,
    videoIds,
    derivativesEnabled,
    hasCompanionPoster ? ['ordinary'] : undefined,
  );
  return { intentCreated, images };
}
async function acceptMedia(
  client: PoolClient,
  result: MediaResult,
  derivativesEnabled: boolean,
  manifest?: MediaManifest,
  verificationError?: string,
) {
  if (await guardDeletedResult(client, 'media', result.jobId)) throw new AccountResultClosed();
  const inserted = await client.query(
    'INSERT INTO mio_media_inbox(id,payload) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id',
    [result.messageId, JSON.stringify(result)],
  );
  if (!inserted.rowCount) {
    const same = await client.query(
      "SELECT id FROM mio_media_inbox WHERE id=$1 AND payload-'_verificationErrors'=$2::jsonb",
      [result.messageId, JSON.stringify(result)],
    );
    if (!same.rowCount) throw new MediaError(HTTP_STATUS.CONFLICT, 'RESULT_CONFLICT');
    // A verified replay can resolve an earlier A-side conflict on the same result ID.
    if (result.state !== 'succeeded') return;
  }
  const job = (
    await client.query<MediaJobRow>('SELECT * FROM mio_media_jobs WHERE id=$1 FOR UPDATE', [
      result.jobId,
    ])
  ).rows[0];
  if (!currentMedia(job, result)) return;
  // Preserve the first successful result as the recovery authority for this attempt.
  // Later worker failures or a different manifest must not turn unknown publication into a retry.
  let verificationId = result.messageId;
  if (job.state === 'reconciling' && !job.cancel_requested && result.state !== 'running') {
    const original = await recoveryMediaResult(client, job);
    if (original) {
      verificationId = original.messageId;
      if (['failed', 'cancelled', 'reconciling'].includes(result.state)) return;
    }
    if (
      original &&
      result.state === 'succeeded' &&
      canonicalMedia(original.manifest) !== canonicalMedia(result.manifest)
    )
      verificationError = 'RESULT_CONFLICT';
  }
  if (job.cancel_requested && ['succeeded', 'failed', 'cancelled'].includes(result.state)) {
    await client.query(
      "UPDATE mio_media_jobs SET state='cancelled',error_code=NULL,updated_at=now() WHERE id=$1",
      [job.id],
    );
  } else if (result.state === 'succeeded') {
    // Manifests do not repeat private command parameters. Enforce the ordinary
    // duration ceiling here, where the original request is available.
    if (
      manifest &&
      !('subtitleRemoval' in job.parameters) &&
      ((manifest.data.probe && manifest.data.probe.durationSeconds > 3600) ||
        manifest.data.scenes?.some((time) => time > 3600))
    )
      verificationError = 'MEDIA_MANIFEST_MISMATCH';
    if (verificationError) {
      // Keep the immutable wire result and bounded distinct verification facts in the inbox.
      await client.query(
        `UPDATE mio_media_inbox SET payload=jsonb_set(payload,'{_verificationErrors}',
          COALESCE(payload->'_verificationErrors','[]'::jsonb) || to_jsonb($2::text))
         WHERE id=$1 AND NOT COALESCE(payload->'_verificationErrors','[]'::jsonb) @> to_jsonb(ARRAY[$2::text])`,
        [verificationId, verificationError],
      );
      // Reject a definitively invalid private result only when verification of
      // the original, settled attempt fails again on recovery. Storage outages,
      // competing manifests and unknown worker outcomes stay in reconciliation.
      const invalidSubtitleResult =
        job.business_context !== null &&
        ('subtitleRemoval' in job.parameters ||
          'subtitleParentId' in job.business_context ||
          ('settleInvalidManifest' in job.business_context &&
            job.business_context.settleInvalidManifest)) &&
        job.state === 'reconciling' &&
        !inserted.rowCount &&
        verificationId === result.messageId &&
        ['MEDIA_MANIFEST_INVALID', 'MEDIA_MANIFEST_MISMATCH', 'MEDIA_FILE_MISMATCH'].includes(
          verificationError,
        );
      const {
        rows: [updated],
      } = await client.query<{ state: MediaJobRow['state'] }>(
        `UPDATE mio_media_jobs j SET state=CASE WHEN $3 AND EXISTS(
           SELECT 1 FROM mio_media_controls c WHERE c.job_id=j.id
             AND c.attempt_id=j.attempt_id AND c.action='recover'
         ) THEN 'failed' ELSE 'reconciling' END,error_code=$2,updated_at=now() WHERE j.id=$1 RETURNING state`,
        [job.id, verificationError, invalidSubtitleResult],
      );
      if (updated!.state === 'failed')
        await replaceAssetHolders(client, job.owner_id, [
          { type: 'media:input', id: job.id, assetIds: [] },
        ]);
      return true;
    }
    if (
      !manifest ||
      manifest.jobId !== job.id ||
      manifest.attemptId !== job.attempt_id ||
      manifest.operation !== job.operation ||
      manifest.profile !== job.profile
    )
      throw new MediaError(HTTP_STATUS.CONFLICT, 'MEDIA_MANIFEST_MISMATCH');
    const published = await registerFiles(client, job, manifest, derivativesEnabled);
    await replaceAssetHolders(client, job.owner_id, [
      { type: 'media:input', id: job.id, assetIds: [] },
    ]);
    return published;
  } else if (result.state === 'failed') {
    if (job.attempt < 3 && retryable.has(result.errorCode)) {
      await nextMediaAttempt(client, job);
      return;
    }
    await client.query(
      "UPDATE mio_media_jobs SET state='failed',error_code=$2,updated_at=now() WHERE id=$1",
      [job.id, result.errorCode],
    );
  } else if (result.state === 'cancelled') {
    await client.query(
      "UPDATE mio_media_jobs SET state='cancelled',error_code=NULL,updated_at=now() WHERE id=$1",
      [job.id],
    );
  } else if (result.state === 'reconciling') {
    await client.query(
      "UPDATE mio_media_jobs SET state=CASE WHEN cancel_requested THEN 'cancel_requested' ELSE 'reconciling' END,error_code=$2,updated_at=now() WHERE id=$1",
      [job.id, result.errorCode],
    );
    return !job.cancel_requested;
  } else if (job.state !== 'reconciling' && !job.cancel_requested) {
    await client.query(
      "UPDATE mio_media_jobs SET state='running',stage=$2,progress=CASE WHEN stage=$2 THEN GREATEST(progress,$3) ELSE $3 END,updated_at=now() WHERE id=$1",
      [job.id, result.stage, result.progress],
    );
  }
  if (result.state !== 'running')
    await replaceAssetHolders(client, job.owner_id, [
      { type: 'media:input', id: job.id, assetIds: [] },
    ]);
  return result.state !== 'running';
}
