import { createId } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AssetLibraryError } from '../../asset-library/contracts.ts';
import { AudioError } from '../contracts.ts';
import { enqueueAudioCreationLog } from './creation-outbox.ts';
import type { AudioJobStatus } from '../contracts.ts';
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

/** Called only in the transaction that settles the owning job. */
export async function failCloneVoice(query: CreationQuery, jobId: string, code: string | null) {
  return (
    await query<{ deleted_at: Date | null }>(
      `UPDATE mio_provider_voices SET clone_status='failed',error_code=$2,updated_at=now()
     WHERE local_clone_job_id=$1 RETURNING deleted_at`,
      [jobId, code],
    )
  ).rows[0];
}

/** Also used by the preview importer; retain a locally cloned voice's original sample. */
export async function enqueueAudioVoiceAssets(
  query: CreationQuery,
  voiceId: string,
  publication?: { event: AudioAssetEvent; eventId: string | undefined },
): Promise<string | undefined> {
  const voice = (
    await query<{ owner_id: string; published_ids: string[]; asset_ids: string[] }>(
      `SELECT p.owner_id,
        array_remove(ARRAY[v.preview_asset_id,v.video_reference_asset_id],NULL) AS published_ids,
        array_remove(ARRAY[v.preview_asset_id::text,v.video_reference_asset_id::text,j.input->>'sampleAssetId'],NULL) AS asset_ids
       FROM mio_provider_voices v JOIN mio_provider_configs p ON p.id=v.provider_id
       LEFT JOIN mio_audio_jobs j ON j.id=v.local_clone_job_id AND j.owner_id=p.owner_id
       WHERE v.id=$1 AND v.clone_status='ready' AND v.deleted_at IS NULL`,
      [voiceId],
    )
  ).rows[0];
  if (!voice) return;
  const event = publication?.event;
  return enqueueAudioAssetEvent(
    query,
    {
      ...event,
      ownerId: voice.owner_id,
      bootstrapAssetIds: [
        ...new Set([...(event?.bootstrapAssetIds ?? []), ...voice.published_ids]),
      ],
      holders: [
        ...(event?.holders ?? []),
        {
          holderType: 'provider_voice',
          holderId: voiceId,
          assetIds: [...new Set(voice.asset_ids)],
        },
      ],
    },
    publication?.eventId,
  );
}

/** Durable media protection has no notification TTL: transient failures remain retryable. */
export function createAudioAssetOutbox(
  query: CreationQuery,
  transaction: <T>(run: (query: CreationQuery) => Promise<T>) => Promise<T>,
) {
  let running: Promise<void> | undefined;
  // Settle only the admission identity of an unsent clone. Publication and uncertain
  // supplier events must keep retrying, even when their current assets are inaccessible.
  const rejectAdmission = (eventId: string) =>
    transaction(async (q) => {
      const job = (
        await q<{ id: string; owner_id: string; status: AudioJobStatus }>(
          `SELECT j.id,j.owner_id,j.status FROM mio_audio_jobs j JOIN mio_audio_asset_outbox o
         ON o.event_id=j.id AND o.owner_id=j.owner_id
         WHERE o.event_id=$1 AND j.kind='clone' AND j.upstream_voice_id IS NULL
           AND j.output_bytes IS NULL AND j.output_url IS NULL
           AND ((o.delivered_at IS NULL AND j.status IN ('queued','cancelled'))
             OR (j.status='failed' AND j.error_code='ASSET_NOT_FOUND'))
           AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=j.owner_id)
         FOR UPDATE OF j,o`,
          [eventId],
        )
      ).rows[0];
      if (!job) return false;
      if (job.status === 'queued') {
        await q(
          `UPDATE mio_audio_jobs SET status='failed',error_code='ASSET_NOT_FOUND',error_message=NULL,
         lease_id=NULL,lease_until=NULL,updated_at=clock_timestamp() WHERE id=$1`,
          [job.id],
        );
        await failCloneVoice(q, job.id, 'ASSET_NOT_FOUND');
        await enqueueAudioCreationLog(q, job.id, 'failed');
        // A concurrent retry can install the pin before this providers rejection commits.
        // Reuse the normal ordered release event rather than leaving that failed job pinned.
        await enqueueAudioAssetEvent(q, {
          ownerId: job.owner_id,
          holders: [{ holderType: 'audio_job', holderId: job.id, assetIds: [] }],
        });
      }
      await q(
        `UPDATE mio_audio_asset_outbox SET delivered_at=clock_timestamp(),lease_id=NULL,lease_until=NULL
       WHERE event_id=$1 AND delivered_at IS NULL`,
        [eventId],
      );
      return true;
    });
  const deliverRows = async (receive: Receive, eventIds?: readonly string[]) => {
    const lease = createId();
    const { rows } = await query<{ event_id: string; payload: AudioAssetEvent }>(
      `UPDATE mio_audio_asset_outbox SET lease_id=$1,lease_until=statement_timestamp()+interval '30 seconds'
       WHERE event_id IN (
         SELECT o.event_id FROM mio_audio_asset_outbox o
         WHERE o.delivered_at IS NULL AND o.next_attempt_at<=statement_timestamp()
         AND ($2::uuid[] IS NULL OR o.event_id=ANY($2::uuid[]))
         AND (o.lease_until IS NULL OR o.lease_until<=statement_timestamp())
         AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=o.owner_id)
         AND NOT EXISTS(SELECT 1 FROM mio_audio_asset_outbox prior
           WHERE prior.owner_id=o.owner_id AND prior.delivered_at IS NULL AND prior.event_seq<o.event_seq)
         ORDER BY o.event_seq LIMIT 20 FOR UPDATE SKIP LOCKED)
       RETURNING event_id,payload`,
      [lease, eventIds ?? null],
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
      } catch (error) {
        if (
          error instanceof AssetLibraryError &&
          error.code === 'ASSET_NOT_FOUND' &&
          (await rejectAdmission(row.event_id))
        )
          continue;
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
    async deliverVoiceImports(eventIds: readonly string[], receive: Receive) {
      if (eventIds.length) await deliverRows(receive, eventIds);
    },
    /** A clone is not runnable until its persisted sample pin has reached the media database. */
    async admit(jobId: string, receive: Receive): Promise<void> {
      const admission = (
        await query<{
          payload: AudioAssetEvent;
          delivered_at: Date | null;
          status: AudioJobStatus;
          error_code: string | null;
        }>(
          `SELECT o.payload,o.delivered_at,j.status,j.error_code FROM mio_audio_asset_outbox o
           JOIN mio_audio_jobs j ON j.id=o.event_id AND j.owner_id=o.owner_id
           WHERE o.event_id=$1
           AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=o.owner_id)`,
          [jobId],
        )
      ).rows[0];
      if (!admission) throw new Error('AUDIO_SAMPLE_HOLD_MISSING');
      if (admission.status === 'failed' && admission.error_code === 'ASSET_NOT_FOUND')
        throw new AudioError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
      if (admission.delivered_at) return;
      // This new job ID has no earlier replacement. A concurrent delivery of this same event
      // is safe through the media receipt; no queued clone can release its pin before this ack.
      try {
        await receive(jobId, admission.payload);
      } catch (error) {
        if (error instanceof AssetLibraryError && error.code === 'ASSET_NOT_FOUND') {
          await rejectAdmission(jobId);
          throw new AudioError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
        }
        throw error;
      }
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
