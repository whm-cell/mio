import { createId } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import type { AudioAssetEvent } from '../../asset-library/contracts.ts';
import type { CreationQuery } from '../../notifications/creation-contracts.ts';

export type { AudioAssetEvent } from '../../asset-library/contracts.ts';
const log = createLogger('app', 'audio-asset-outbox');
type Receive = (eventId: string, event: AudioAssetEvent) => Promise<void>;

/** Persist in the providers transaction that establishes/replaces the business holder. */
export async function enqueueAudioAssetEvent(
  query: CreationQuery,
  event: AudioAssetEvent,
  eventId = createId(),
): Promise<string> {
  // The providers transaction serializes each owner's replacement order before allocating a sequence.
  await query("SELECT pg_advisory_xact_lock(hashtextextended('mio:audio-assets:'||$1,0))", [
    event.ownerId,
  ]);
  await query(
    `INSERT INTO mio_audio_asset_outbox(event_id,owner_id,payload) VALUES($1,$2,$3::jsonb)`,
    [eventId, event.ownerId, JSON.stringify(event)],
  );
  return eventId;
}

/** Also used by the preview importer; retain a locally cloned voice's original sample. */
export async function enqueueAudioVoiceAssets(
  query: CreationQuery,
  voiceId: string,
): Promise<void> {
  const voice = (
    await query<{ owner_id: string; asset_ids: string[]; preview_asset_id: string | null }>(
      `SELECT p.owner_id,v.preview_asset_id,array_remove(ARRAY[v.preview_asset_id::text,j.input->>'sampleAssetId'],NULL) AS asset_ids
       FROM mio_provider_voices v JOIN mio_provider_configs p ON p.id=v.provider_id
       LEFT JOIN mio_audio_jobs j ON j.id=v.local_clone_job_id AND j.owner_id=p.owner_id
       WHERE v.id=$1`,
      [voiceId],
    )
  ).rows[0]!;
  await enqueueAudioAssetEvent(query, {
    ownerId: voice.owner_id,
    bootstrapAssetIds: voice.preview_asset_id ? [voice.preview_asset_id] : [],
    holders: [{ holderType: 'provider_voice', holderId: voiceId, assetIds: voice.asset_ids }],
  });
}

/** Durable media protection has no notification TTL: failures remain retryable until acknowledged. */
export function createAudioAssetOutbox(query: CreationQuery) {
  let running: Promise<void> | undefined;
  const deliverRows = async (receive: Receive) => {
    const lease = createId();
    const { rows } = await query<{ event_id: string; payload: AudioAssetEvent }>(
      `UPDATE mio_audio_asset_outbox SET lease_id=$1,lease_until=statement_timestamp()+interval '30 seconds'
       WHERE event_id IN (
         SELECT o.event_id FROM mio_audio_asset_outbox o
         WHERE o.delivered_at IS NULL AND o.next_attempt_at<=statement_timestamp()
         AND (o.lease_until IS NULL OR o.lease_until<=statement_timestamp())
         AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=o.owner_id)
         AND NOT EXISTS(SELECT 1 FROM mio_audio_asset_outbox prior
           WHERE prior.owner_id=o.owner_id AND prior.delivered_at IS NULL AND prior.event_seq<o.event_seq)
         ORDER BY o.event_seq LIMIT 20 FOR UPDATE SKIP LOCKED)
       RETURNING event_id,payload`,
      [lease],
    );
    for (const row of rows) {
      const eligible = await query(
        `SELECT 1 FROM mio_audio_asset_outbox o WHERE event_id=$1 AND lease_id=$2
         AND lease_until>statement_timestamp()
         AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=o.owner_id)`,
        [row.event_id, lease],
      );
      if (!eligible.rowCount) continue;
      try {
        await receive(row.event_id, row.payload);
        // Source closure may happen during media I/O. DELETE remains permitted by its fence.
        await query(
          `DELETE FROM mio_audio_asset_outbox o WHERE event_id=$1 AND lease_id=$2
           AND EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=o.owner_id)`,
          [row.event_id, lease],
        );
        await query(
          `UPDATE mio_audio_asset_outbox SET delivered_at=clock_timestamp(),lease_id=NULL,lease_until=NULL
           WHERE event_id=$1 AND lease_id=$2`,
          [row.event_id, lease],
        );
      } catch {
        await query(
          `UPDATE mio_audio_asset_outbox o SET next_attempt_at=now()+interval '1 minute',lease_id=NULL,lease_until=NULL
           WHERE event_id=$1 AND lease_id=$2
           AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=o.owner_id)`,
          [row.event_id, lease],
        );
        log.warn('AUDIO_ASSET_DELIVERY_DEFERRED', { messageId: row.event_id });
      }
    }
  };
  return {
    deliver(receive: Receive) {
      return (running ??= deliverRows(receive).finally(() => {
        running = undefined;
      }));
    },
    /** A clone is not runnable until its persisted sample pin has reached the media database. */
    async admit(jobId: string, receive: Receive): Promise<void> {
      const admission = (
        await query<{ payload: AudioAssetEvent; delivered_at: Date | null }>(
          `SELECT payload,delivered_at FROM mio_audio_asset_outbox o WHERE event_id=$1
           AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=o.owner_id)`,
          [jobId],
        )
      ).rows[0];
      if (!admission) throw new Error('AUDIO_SAMPLE_HOLD_MISSING');
      if (admission.delivered_at) return;
      // This new job ID has no earlier replacement. A concurrent delivery of this same event
      // is safe through the media receipt; no queued clone can release its pin before this ack.
      await receive(jobId, admission.payload);
      await query(
        `DELETE FROM mio_audio_asset_outbox o WHERE event_id=$1
         AND EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=o.owner_id)`,
        [jobId],
      );
      await query(
        `UPDATE mio_audio_asset_outbox SET delivered_at=clock_timestamp(),lease_id=NULL,lease_until=NULL
         WHERE event_id=$1 AND delivered_at IS NULL`,
        [jobId],
      );
    },
  };
}

export function startAudioAssetDelivery(
  outbox: ReturnType<typeof createAudioAssetOutbox>,
  receive: Receive,
) {
  let closing: Promise<void> | undefined;
  let active: Promise<void> | undefined;
  const tick = () => {
    if (!closing && !active)
      active = outbox
        .deliver(receive)
        .catch(() => log.warn('AUDIO_ASSET_DELIVERY_UNAVAILABLE'))
        .finally(() => {
          active = undefined;
        });
  };
  const timer = setInterval(tick, 1000);
  timer.unref();
  tick();
  return {
    close() {
      clearInterval(timer);
      return (closing ??= active ?? Promise.resolve());
    },
  };
}
