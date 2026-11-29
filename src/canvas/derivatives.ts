import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import type { AssetPrincipal } from '../assets/contracts.ts';
import { MediaError } from '../compute/media/model.ts';
import type { CanvasStore } from './store.ts';

const log = createLogger('app', 'canvas-derivatives');

interface DerivativeIntent {
  readonly owner_id: string;
  readonly asset_id: string;
  readonly request_id: string;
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
  ): Promise<unknown>;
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
              SELECT d.owner_id,d.asset_id FROM mio_canvas_derivatives d
              WHERE d.error_code IS NULL AND d.next_attempt_at<=now()
                AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=d.owner_id)
                AND NOT EXISTS(SELECT 1 FROM mio_media_jobs j WHERE j.owner_id=d.owner_id AND j.request_id=d.request_id)
                AND EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=d.owner_id AND h.asset_id=d.asset_id
                  AND h.holder_type LIKE 'canvas:%')
              ORDER BY d.next_attempt_at,d.asset_id LIMIT 1 FOR UPDATE SKIP LOCKED
            ) UPDATE mio_canvas_derivatives d SET next_attempt_at=now()+interval '5 seconds'
              FROM due WHERE d.owner_id=due.owner_id AND d.asset_id=due.asset_id
              RETURNING d.owner_id,d.asset_id,d.request_id`,
          )
        ).rows[0];
        if (!intent || stopping) return;
        try {
          await media.create(
            { userId: intent.owner_id, sessionId: 'canvas-derivatives' },
            {
              requestId: intent.request_id,
              operation: 'video.derivatives',
              inputs: [{ assetId: intent.asset_id }],
              parameters: { profile: 'canvas' },
            },
          );
        } catch (error) {
          if (
            error instanceof MediaError &&
            (error.status === HTTP_STATUS.BAD_REQUEST ||
              error.status === HTTP_STATUS.NOT_FOUND ||
              error.status === HTTP_STATUS.CONFLICT)
          ) {
            await store.pool.query(
              `UPDATE mio_canvas_derivatives d SET error_code=$3 WHERE d.owner_id=$1 AND d.asset_id=$2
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
