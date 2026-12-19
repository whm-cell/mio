import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { lockAssetOwner } from '../asset-library/references.ts';
import { transaction } from '../generations/transaction.ts';
import { canvasDerivativeAdmission, releaseDerivativeInput } from '../compute/media/store.ts';
import { MediaError } from '../compute/media/model.ts';
import type { CanvasStore } from './store.ts';

const log = createLogger('app', 'canvas-derivatives');

interface DerivativeIntent {
  readonly owner_id: string;
  readonly asset_id: string;
  readonly request_id: string;
  readonly job_id: string | null;
  readonly known_request_id: string | null;
}
interface Admission {
  create(
    actor: AssetPrincipal,
    input: {
      readonly requestId: string;
      readonly operation: 'video.derivatives';
      readonly inputs: readonly [{ readonly assetId: string }];
      readonly parameters: { readonly profile: 'canvas' };
    },
  ): Promise<{ readonly job: { readonly jobId: string } }>;
}

/** The downstream request identity also joins playback metadata after a lost admission reply. */
export function startCanvasDerivatives(store: CanvasStore, media: Admission) {
  let stopping = false;
  let active: Promise<void> | undefined;
  const poll = () => {
    if (stopping || active) return;
    active = (async () => {
      for (let index = 0; index < 10 && !stopping; index++) {
        const intent = (
          await store.pool.query<DerivativeIntent>(
            `WITH due AS (
              SELECT d.owner_id,d.asset_id,d.request_id FROM mio_canvas_derivatives d
              WHERE d.job_id IS NULL AND d.error_code IS NULL AND d.next_attempt_at<=now()
                AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=d.owner_id)
                AND EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=d.owner_id AND h.asset_id=d.asset_id
                  AND h.holder_type LIKE 'canvas:%')
              ORDER BY d.next_attempt_at,d.asset_id LIMIT 1 FOR UPDATE SKIP LOCKED
            ), known AS (
              SELECT due.owner_id,due.asset_id,j.id AS job_id,j.request_id FROM due LEFT JOIN LATERAL (
                SELECT j.id,j.request_id FROM mio_media_jobs j
                WHERE j.owner_id=due.owner_id AND j.operation='video.derivatives'
                  AND j.inputs->0->>'assetId'=due.asset_id::text AND j.parameters->>'profile'='canvas'
                  AND (j.request_id=due.request_id OR j.state IN ('accepted','queued','running','reconciling','succeeded'))
                ORDER BY (j.request_id=due.request_id) DESC,(j.state='succeeded') DESC,j.created_at DESC,j.id DESC LIMIT 1
              ) j ON true
            ) UPDATE mio_canvas_derivatives d SET next_attempt_at=now()+interval '5 seconds'
              FROM known WHERE d.owner_id=known.owner_id AND d.asset_id=known.asset_id
              RETURNING d.owner_id,d.asset_id,d.request_id,known.job_id,known.request_id AS known_request_id`,
          )
        ).rows[0];
        if (!intent || stopping) return;
        try {
          const jobId =
            intent.job_id ??
            (
              await canvasDerivativeAdmission.run(intent.request_id, () =>
                media.create(
                  { userId: intent.owner_id, sessionId: 'canvas-derivatives' },
                  {
                    requestId: intent.request_id,
                    operation: 'video.derivatives',
                    inputs: [{ assetId: intent.asset_id }],
                    parameters: { profile: 'canvas' },
                  },
                ),
              )
            ).job.jobId;
          await transaction(store.pool, async (client) => {
            await lockAssetOwner(client, intent.owner_id);
            // The admission receipt (or the selected existing job) identifies playback.
            // Releasing a hold separately requires a matching, settled automatic job in storage.
            const linked = await client.query(
              `UPDATE mio_canvas_derivatives d SET job_id=$4,request_id=$5
              WHERE d.owner_id=$1 AND d.asset_id=$2 AND d.request_id=$3 AND d.job_id IS NULL
              AND ($5=d.request_id OR NOT EXISTS(
                SELECT 1 FROM mio_media_jobs admitted WHERE admitted.owner_id=d.owner_id AND admitted.request_id=d.request_id))
              AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=d.owner_id)`,
              [
                intent.owner_id,
                intent.asset_id,
                intent.request_id,
                jobId,
                intent.known_request_id ?? intent.request_id,
              ],
            );
            if (linked.rowCount && jobId === intent.request_id)
              await releaseDerivativeInput(client, intent.owner_id, jobId);
          });
        } catch (error) {
          // A later canvas can use the same source again. The due query requires a live position.
          if (
            error instanceof MediaError &&
            (error.code === 'CANVAS_POSITION_REMOVED' ||
              error.code === 'CANVAS_DERIVATIVE_SUPERSEDED')
          )
            continue;
          if (
            error instanceof MediaError &&
            (error.status === HTTP_STATUS.BAD_REQUEST ||
              error.status === HTTP_STATUS.NOT_FOUND ||
              error.status === HTTP_STATUS.CONFLICT)
          ) {
            await store.pool.query(
              `UPDATE mio_canvas_derivatives d SET error_code=$3 WHERE d.owner_id=$1 AND d.asset_id=$2 AND d.job_id IS NULL
                AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=d.owner_id)
                AND NOT EXISTS(SELECT 1 FROM mio_media_jobs j WHERE j.owner_id=d.owner_id AND j.request_id=d.request_id)`,
              [intent.owner_id, intent.asset_id, error.code],
            );
          } else log.warn('CANVAS_DERIVATIVE_ADMISSION_PENDING');
        }
      }
    })()
      .catch(() => log.warn('CANVAS_DERIVATIVE_POLL_FAILED'))
      .finally(() => {
        active = undefined;
      });
  };
  const timer = setInterval(poll, 5000);
  timer.unref();
  poll();
  return {
    async close() {
      stopping = true;
      clearInterval(timer);
      await active;
    },
  };
}
