import { setInterval as ticks } from 'node:timers/promises';
import { HttpError } from '@mio/foundation/errors';
import { createId } from '@mio/foundation/identifiers';
import { waitForObjectHead, type AssetPrincipal } from '../assets/contracts.ts';
import type { MediaJobRow } from '../compute/media/model.ts';
import type { MediaPool } from './contracts.ts';

const POSTER_TIMEOUT_MS = 15_000;

interface PosterJob {
  jobId: string;
  status: MediaJobRow['state'];
}
export interface CoverMedia {
  create(
    actor: AssetPrincipal,
    request: {
      requestId: string;
      operation: 'video.derivatives';
      inputs: [{ assetId: string }];
      parameters: { profile: 'poster' };
    },
  ): Promise<{ job: PosterJob }>;
  get(actor: AssetPrincipal, id: string): Promise<PosterJob>;
}

/** Join an outstanding automatic request by its idempotency key. Never repeat admission on timeout. */
export async function requestPoster(
  pool: MediaPool,
  media: CoverMedia,
  ownerId: string,
  assetId: string,
) {
  const closed = await pool.query('SELECT 1 FROM mio_closed_accounts WHERE user_id=$1', [ownerId]);
  if (closed.rowCount) return false;
  const { rows } = await pool.query<{ request_id: string }>(
    `SELECT i.request_id FROM mio_asset_derivative_intents i
     WHERE i.owner_id=$1 AND i.asset_id=$2 AND i.profile='poster' AND i.error_code IS NULL
       AND NOT EXISTS(SELECT 1 FROM mio_media_jobs j WHERE j.owner_id=i.owner_id AND j.request_id=i.request_id
         AND j.state IN ('succeeded','failed','cancelled'))`,
    [ownerId, assetId],
  );
  const signal = AbortSignal.timeout(POSTER_TIMEOUT_MS);
  const actor = { userId: ownerId, sessionId: 'home-example-cover' };
  try {
    const { job } = await waitForObjectHead(
      () =>
        media.create(actor, {
          requestId: rows[0]?.request_id ?? createId(),
          operation: 'video.derivatives',
          inputs: [{ assetId }],
          parameters: { profile: 'poster' },
        }),
      signal,
    );
    if (!['accepted', 'queued', 'running'].includes(job.status)) return job.status === 'succeeded';
    for await (const jobId of ticks(500, job.jobId, { signal })) {
      const current = await waitForObjectHead(() => media.get(actor, jobId), signal);
      if (!['accepted', 'queued', 'running'].includes(current.status))
        return current.status === 'succeeded';
    }
  } catch (error) {
    if (!signal.aborted && !(error instanceof HttpError)) throw error;
  }
  return false;
}
