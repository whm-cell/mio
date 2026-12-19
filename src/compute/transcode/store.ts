import {
  AccountResultClosed,
  closedComputeJob,
  guardDeletedResult,
  readDeletedAttempt,
} from '../deleted-results.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import { createId } from '@mio/foundation/identifiers';
import { Pool } from 'pg';
import { COMPUTE_PROFILE, COMPUTE_VERSION } from '@mio/compute-contracts';
import type { ComputeAttempt, ComputeCommandV1, ComputeResultV1 } from '@mio/compute-contracts';
import { checkComputeSchema } from '../schema.ts';
import { ComputeError } from '../errors.ts';
import { checkComputeCapacity, lockComputeCapacity } from '../capacity.ts';
import { computeTransaction } from '../database.ts';
import { enqueueVideoDerivativeIntents } from '../../assets/media-ready.ts';
import { isAssetGcUnavailable } from '../../assets/gc.ts';
import { registerAssetHistory } from '../../asset-library/history.ts';
import {
  handoffAssetBootstrap,
  lockAssetOwner,
  replaceAssetHolders,
} from '../../asset-library/references.ts';
const log = createLogger('app', 'compute-store');

export interface JobRow {
  id: string;
  owner_id: string;
  request_id: string;
  input_asset_id: string;
  input_key: string;
  input_size: string;
  input_etag: string;
  state: 'accepted' | 'queued' | 'running' | 'succeeded' | 'failed';
  attempt: ComputeAttempt;
  attempt_id: string;
  command_id: string;
  result_asset_id: string | null;
  error_code: string | null;
  created_at: Date;
  updated_at: Date;
}

function command(job: JobRow): ComputeCommandV1 {
  return {
    version: COMPUTE_VERSION,
    type: 'transcode.request',
    messageId: job.command_id,
    jobId: job.id,
    attemptId: job.attempt_id,
    attempt: job.attempt,
    profile: COMPUTE_PROFILE,
    input: {
      assetId: job.input_asset_id,
      key: job.input_key,
      sizeBytes: Number(job.input_size),
      etag: job.input_etag,
    },
  };
}

const retryable = new Set([
  'TRANSCODE_FAILED',
  'EXECUTION_TIMEOUT',
  'STORAGE_FAILURE',
  'WORKER_INTERRUPTED',
  'OUTPUT_INVALID',
]);

export class ComputeStore {
  private readonly pool: Pool;
  private readonly derivativesEnabled: boolean;
  private readonly onVideoReady: (() => void) | undefined;
  constructor(pool: Pool, derivativesEnabled = false, onVideoReady?: () => void) {
    this.pool = pool;
    this.derivativesEnabled = derivativesEnabled;
    this.onVideoReady = onVideoReady;
  }

  async owned(id: string, owner: string): Promise<JobRow | undefined> {
    return (
      await this.pool.query<JobRow>('SELECT * FROM mio_compute_jobs WHERE id=$1 AND owner_id=$2', [
        id,
        owner,
      ])
    ).rows[0];
  }
  async request(owner: string, requestId: string): Promise<JobRow | undefined> {
    return (
      await this.pool.query<JobRow>(
        'SELECT * FROM mio_compute_jobs WHERE owner_id=$1 AND request_id=$2',
        [owner, requestId],
      )
    ).rows[0];
  }
  assetKeyUnavailable(owner: string, key: string): Promise<boolean> {
    return isAssetGcUnavailable(this.pool, owner, key);
  }

  async input(
    owner: string,
    id: string,
  ): Promise<{ raw_key: string; size_bytes: string } | undefined> {
    return (
      await this.pool.query<{ raw_key: string; size_bytes: string }>(
        "SELECT raw_key,size_bytes FROM mio_assets WHERE id=$1 AND owner_id=$2 AND state='ready' AND asset_kind='original' AND raw_key IS NOT NULL",
        [id, owner],
      )
    ).rows[0];
  }

  async create(
    owner: string,
    requestId: string,
    assetId: string,
    key: string,
    size: number,
    etag: string,
  ): Promise<{ job: JobRow; created: boolean }> {
    return computeTransaction(this.pool, async (client) => {
      await lockComputeCapacity(client);
      const existing = (
        await client.query<JobRow>(
          'SELECT * FROM mio_compute_jobs WHERE owner_id=$1 AND request_id=$2',
          [owner, requestId],
        )
      ).rows[0];
      if (existing) {
        if (existing.input_asset_id !== assetId)
          throw new ComputeError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
        return { job: existing, created: false };
      }
      await checkComputeCapacity(client, owner);
      await lockAssetOwner(client, owner);
      const asset = (
        await client.query<{ raw_key: string; size_bytes: string }>(
          "SELECT raw_key,size_bytes FROM mio_assets WHERE id=$1 AND owner_id=$2 AND state='ready' AND asset_kind='original' FOR SHARE",
          [assetId, owner],
        )
      ).rows[0];
      if (!asset || asset.raw_key !== key || Number(asset.size_bytes) !== size)
        throw new ComputeError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
      const id = createId(),
        attemptId = createId(),
        commandId = createId();
      const job = (
        await client.query<JobRow>(
          `INSERT INTO mio_compute_jobs(id,owner_id,request_id,input_asset_id,input_key,input_size,input_etag,state,attempt,attempt_id,command_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,'accepted',1,$8,$9) RETURNING *`,
          [id, owner, requestId, assetId, key, size, etag, attemptId, commandId],
        )
      ).rows[0]!;
      await replaceAssetHolders(client, owner, [
        { type: 'compute:input', id, assetIds: [assetId] },
      ]);
      await client.query('INSERT INTO mio_compute_outbox(id,job_id,command) VALUES($1,$2,$3)', [
        commandId,
        id,
        JSON.stringify(command(job)),
      ]);
      return { job, created: true };
    });
  }

  async claim(): Promise<{ command: ComputeCommandV1; lease: string } | undefined> {
    const lease = createId();
    return computeTransaction(this.pool, async (client) => {
      // Take capacity before outbox/owner trigger locks, as ACK and result transactions do.
      await lockComputeCapacity(client);
      const row = (
        await client.query<{ command: ComputeCommandV1 }>(
          `UPDATE mio_compute_outbox SET lease_id=$1,lease_until=now()+interval '2 minutes'
       WHERE id=(SELECT id FROM mio_compute_outbox WHERE sent_at IS NULL AND (lease_until IS NULL OR lease_until<=now()) AND NOT EXISTS(SELECT 1 FROM mio_compute_jobs j JOIN mio_closed_accounts c ON c.user_id=j.owner_id WHERE j.id=mio_compute_outbox.job_id)
         ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING command`,
          [lease],
        )
      ).rows[0];
      return row ? { command: row.command, lease } : undefined;
    });
  }

  async sent(message: ComputeCommandV1, lease: string): Promise<void> {
    await computeTransaction(this.pool, async (client) => {
      if (await guardDeletedResult(client, 'transcode', message.jobId)) return;
      const sent = await client.query(
        'UPDATE mio_compute_outbox SET sent_at=now(),lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2 AND sent_at IS NULL RETURNING id',
        [message.messageId, lease],
      );
      if (sent.rowCount)
        await client.query(
          "UPDATE mio_compute_jobs SET state='queued',updated_at=now() WHERE id=$1 AND command_id=$2 AND state='accepted'",
          [message.jobId, message.messageId],
        );
    });
  }
  async release(messageId: string, lease: string): Promise<void> {
    await computeTransaction(this.pool, async (client) => {
      await lockComputeCapacity(client);
      await client.query(
        'UPDATE mio_compute_outbox SET lease_id=NULL,lease_until=NULL WHERE id=$1 AND lease_id=$2 AND sent_at IS NULL',
        [messageId, lease],
      );
    });
  }

  deletedAttempt(result: { jobId: string; attemptId: string; commandId: string }) {
    return readDeletedAttempt(this.pool, 'transcode', result);
  }
  commandClosed(jobId: string) {
    return closedComputeJob(this.pool, 'transcode', jobId);
  }
  async current(result: ComputeResultV1): Promise<boolean> {
    const row = (
      await this.pool.query<JobRow>('SELECT * FROM mio_compute_jobs WHERE id=$1', [result.jobId])
    ).rows[0];
    return Boolean(
      row &&
      row.command_id === result.commandId &&
      row.attempt_id === result.attemptId &&
      row.attempt === result.attempt &&
      !['succeeded', 'failed'].includes(row.state),
    );
  }

  async accept(result: ComputeResultV1): Promise<void> {
    const intentCreated = await computeTransaction(this.pool, async (client) => {
      if (await guardDeletedResult(client, 'transcode', result.jobId))
        throw new AccountResultClosed();
      const recorded = await client.query(
        'INSERT INTO mio_compute_inbox(id,payload) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING id',
        [result.messageId, JSON.stringify(result)],
      );
      if (!recorded.rowCount) {
        const same = await client.query(
          'SELECT id FROM mio_compute_inbox WHERE id=$1 AND payload=$2::jsonb',
          [result.messageId, JSON.stringify(result)],
        );
        if (!same.rowCount) throw new ComputeError(HTTP_STATUS.CONFLICT, 'RESULT_CONFLICT');
        return;
      }
      const job = (
        await client.query<JobRow>('SELECT * FROM mio_compute_jobs WHERE id=$1 FOR UPDATE', [
          result.jobId,
        ])
      ).rows[0];
      if (
        !job ||
        job.command_id !== result.commandId ||
        job.attempt_id !== result.attemptId ||
        job.attempt !== result.attempt ||
        ['succeeded', 'failed'].includes(job.state)
      )
        return;
      if (result.state === 'succeeded') {
        await lockAssetOwner(client, job.owner_id);
        const asset = createId();
        await client.query(
          `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,raw_key,state,expires_at,staging_deleted_at,asset_kind)
          VALUES($1,$2,'transcoded.mp4','video/mp4',$3,NULL,$4,'ready',now(),now(),'derived')`,
          [asset, job.owner_id, result.output.sizeBytes, result.output.key],
        );
        const completed = (
          await client.query<{ completed_at: string }>(
            `UPDATE mio_compute_jobs SET state='succeeded',result_asset_id=$2,error_code=NULL,
              updated_at=clock_timestamp() WHERE id=$1 RETURNING updated_at::text AS completed_at`,
            [job.id, asset],
          )
        ).rows[0]!;
        await client.query(
          `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
            VALUES($1,$2,'compute:result',$3)`,
          [job.owner_id, asset, job.id],
        );
        await registerAssetHistory(client, {
          ownerId: job.owner_id,
          producerKind: 'compute.transcode',
          businessTaskId: job.id,
          outputIndex: 0,
          assetId: asset,
          mediaType: 'video',
          // The worker has no completion timestamp; persist the verified A-side confirmation.
          completedAt: completed.completed_at,
          outputKind: 'edit',
          displayPrompt: null,
          transcript: null,
          sourceLabel: '转码',
          sourceSnapshot: { name: '视频转码', jobId: job.id },
          width: null,
          height: null,
          durationSeconds: null,
        });
        await handoffAssetBootstrap(client, job.owner_id, [asset]);
        await replaceAssetHolders(client, job.owner_id, [
          { type: 'compute:input', id: job.id, assetIds: [] },
        ]);
        return enqueueVideoDerivativeIntents(
          client,
          job.owner_id,
          [asset],
          this.derivativesEnabled,
        );
      } else if (result.state === 'failed' && retryable.has(result.errorCode) && job.attempt < 3) {
        const next = (
          await client.query<JobRow>(
            `UPDATE mio_compute_jobs SET attempt=attempt+1,attempt_id=$2,command_id=$3,error_code=$4,updated_at=now() WHERE id=$1 RETURNING *`,
            [job.id, createId(), createId(), result.errorCode],
          )
        ).rows[0]!;
        await client.query('INSERT INTO mio_compute_outbox(id,job_id,command) VALUES($1,$2,$3)', [
          next.command_id,
          next.id,
          JSON.stringify(command(next)),
        ]);
      } else if (result.state === 'failed') {
        await client.query(
          "UPDATE mio_compute_jobs SET state='failed',error_code=$2,updated_at=now() WHERE id=$1",
          [job.id, result.errorCode],
        );
        await replaceAssetHolders(client, job.owner_id, [
          { type: 'compute:input', id: job.id, assetIds: [] },
        ]);
      } else {
        await client.query(
          "UPDATE mio_compute_jobs SET state='running',error_code=$2,updated_at=now() WHERE id=$1",
          [job.id, result.state === 'unknown' ? result.errorCode : job.error_code],
        );
      }
    });
    if (intentCreated) this.onVideoReady?.();
  }
  close(): Promise<void> {
    return this.pool.end();
  }
}

export async function createComputeStore(
  databaseURL: string,
  derivativesEnabled = false,
  onVideoReady?: () => void,
) {
  const pool = new Pool({
    connectionString: databaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 8000,
    application_name: 'mio-compute',
  });
  pool.on('error', () => log.error('COMPUTE_DATABASE_CONNECTION_ERROR'));
  try {
    await checkComputeSchema(pool);
    return new ComputeStore(pool, derivativesEnabled, onVideoReady);
  } catch {
    await pool.end();
    throw new Error('COMPUTE_SCHEMA: run compute:migrate and check database access');
  }
}
