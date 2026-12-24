import type { Recording } from '../voices/contracts.ts';
import { createAudioCreationOutbox, enqueueAudioCreationLog } from './creation-outbox.ts';
import {
  createAudioAssetOutbox,
  enqueueAudioAssetEvent,
  enqueueAudioVoiceAssets,
  failCloneVoice,
} from './asset-outbox.ts';
import { voiceReferenceAssetId, voiceReferenceForInspection } from './video-reference.ts';
import { audioVideoReferenceKey } from '@mio/compute-contracts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { eligibleOfficialVoices } from '../voices/store.ts';
import { VoiceError } from '../voices/contracts.ts';
import { createId } from '@mio/foundation/identifiers';
import { AudioError, audioRuns } from '../contracts.ts';
import type {
  AudioAdmission,
  AudioCapabilities,
  AudioJobStatus,
  AudioOperation,
  AudioParameters,
  AudioSegment,
} from '../contracts.ts';
import type { AudioInspection } from '@mio/compute-contracts';
import type { CloneMetadata } from '../workbench.ts';
import type {
  AudioAssetEvent,
  HistoryContext,
  HistoryRegistration,
} from '../../asset-library/contracts.ts';

type AudioQuery = <Row extends object>(
  sql: string,
  values?: unknown[],
) => Promise<{ rows: Row[]; rowCount: number | null }>;

type Transaction = <T>(action: (query: AudioQuery) => Promise<T>) => Promise<T>;

export interface AudioSample {
  key: string;
  sizeBytes: number;
  etag: string;
  filename: string;
  contentType: string;
  sha256?: string;
}

export type AudioBusinessHistory = Pick<HistoryRegistration, 'sourceLabel' | 'sourceSnapshot'> & {
  readonly context: HistoryContext;
};

export type TtsSource = 'workbench' | 'tool' | 'canvas';
export interface AudioInput {
  modelRef: string;
  voiceRef?: string;
  upstreamVoiceId?: string;
  voiceName?: string;
  voiceSource?: string;
  text: string;
  segments?: readonly AudioSegment[];
  mode?: 'standard';
  parameters?: AudioParameters;
  sampleAssetId?: string;
  name?: string;
  sampleAuthorization?: true;
  sample?: AudioSample;
  cloneMetadata?: CloneMetadata;
  source?: TtsSource;
  creationTurnId?: string;
  history?: AudioBusinessHistory;
}

export interface AudioJobViewRow {
  id: string;
  kind: AudioOperation;
  status: AudioJobStatus;
  input: Omit<AudioInput, 'sample' | 'upstreamVoiceId'>;
  voice_ref: string | null;
  output_asset_id: string;
  inspection: AudioInspection | null;
  record_id: string | null;
  error_code: string | null;
  error_message: string | null;
  cancel_requested: boolean;
  lease_id: string | null;
  has_output: boolean;
  upstream_confirmed: boolean;
}

export interface AudioRequestRow extends AudioJobViewRow {
  digest: string;
  capabilities: AudioCapabilities;
}

export const AUDIO_LEASE_MS = 30 * 60 * 1000;
export const SEGMENT_POST_MS = 180_000;
export const SEGMENT_DOWNLOAD_MS = 90_000;
export const SEGMENT_PUT_MS = 60_000;
const renewSegmentLease =
  "GREATEST(lease_until, clock_timestamp()+$4::integer*interval '1 millisecond')";
const noIntent = "(segment_progress IS NOT NULL AND segment_progress->>'intent' IS NULL)";
const segmentLease = `id=$1 AND lease_id=$2 AND lease_until>clock_timestamp()
  AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=mio_audio_jobs.owner_id)`;

export interface SegmentProgress {
  confirmed: number;
  intent: number | null;
  parts: { assetId: string; key: string }[];
  outputKey: string | null;
  manifestKey?: string | null;
}
function newProgress(parts: readonly AudioSegment[]): SegmentProgress {
  const runs = audioRuns(parts);
  const ref = () => {
    const assetId = createId();
    return { assetId, key: `mio/raw/${assetId}/${createId()}` };
  };
  return {
    confirmed: 0,
    intent: null,
    parts: runs.map(ref),
    outputKey: runs.length > 1 ? ref().key : null,
    manifestKey: runs.length > 1 ? ref().key : null,
  };
}

export interface AudioJobRow {
  segment_progress: SegmentProgress | null;
  id: string;
  owner_id: string;
  kind: AudioOperation;
  status: AudioJobStatus;
  input: AudioInput;
  admission: AudioAdmission;
  output_bytes: Buffer | null;
  output_url: string | null;
  output_asset_id: string;
  output_key: string;
  inspection: AudioInspection | null;
  lease_id: string;
}

const viewColumns = `id,kind,status,input-'sample'-'upstreamVoiceId' AS input,
  voice_ref,output_asset_id,inspection,record_id,error_code,error_message,cancel_requested,lease_id,
  (output_bytes IS NOT NULL OR output_url IS NOT NULL) AS has_output,
  (upstream_voice_id IS NOT NULL) AS upstream_confirmed`;
const requestColumns = `${viewColumns},digest,admission->'capabilities' AS capabilities`;
const executionColumns = `id,owner_id,kind,status,input,admission,output_bytes,output_url,
  output_asset_id,output_key,inspection,lease_id,segment_progress`;
const recordColumns = `id AS "recordId",job_id AS "jobId",asset_id AS "assetId",kind,text,
  parameters,voice_ref AS "voiceRef",voice_snapshot AS "voiceSnapshot",
  model_ref AS "modelRef",duration_ms AS "durationMs",format,created_at AS "createdAt"`;
export interface AudioRecordRow {
  recordId: string;
  jobId: string;
  assetId: string;
  kind: AudioOperation;
  text: string;
  parameters: AudioParameters | null;
  voiceRef: string | null;
  voiceSnapshot: { name: string; source: string };
  modelRef: string;
  durationMs: number;
  format: string;
  createdAt: Date;
}

export type VoiceReferenceAsset =
  | { state: 'ready'; assetId: string; durationMs: number; pending?: true }
  | { state: 'missing_sample' };

function releaseCloneReference(previewAssetId: string) {
  const assetId = voiceReferenceAssetId(previewAssetId);
  return { bootstrapAssetIds: [assetId], retireUnpublishedKeys: [audioVideoReferenceKey(assetId)] };
}

export function createAudioStore(
  query: AudioQuery,
  transaction: Transaction,
  whitelist = false,
  wakeCanvas?: (downstreamId: string) => Promise<void>,
) {
  const owned = async (owner: string, id: string, q = query) => {
    const row = (
      await q<AudioJobViewRow>(
        `SELECT ${viewColumns} FROM mio_audio_jobs WHERE id=$1 AND owner_id=$2`,
        [id, owner],
      )
    ).rows[0];
    if (!row) throw new AudioError(404, 'AUDIO_JOB_NOT_FOUND');
    return row;
  };
  const request = async (owner: string, requestId: string, q = query) =>
    (
      await q<AudioRequestRow>(
        `SELECT ${requestColumns} FROM mio_audio_jobs WHERE owner_id=$1 AND request_id=$2`,
        [owner, requestId],
      )
    ).rows[0];
  const atCapacity = async (owner: string, q = query) => {
    const { rows } = await q(
      `SELECT 1 FROM mio_audio_jobs
       WHERE owner_id=$1 AND status IN ('queued','submitted','materializing') LIMIT 2`,
      [owner],
    );
    return rows.length === 2;
  };

  return {
    atCapacity,
    async workbenchJobs(owner: string, requestIds: readonly string[] | 'active') {
      const active = requestIds === 'active';
      const pending = `(j.status IN ('queued','submitted','materializing','unknown')
        OR (j.status='ready' AND EXISTS (
          SELECT 1 FROM mio_audio_asset_outbox o
          WHERE o.event_id=j.id AND o.owner_id=j.owner_id AND o.delivered_at IS NULL)))`;
      const result = await query<AudioJobViewRow & { request_id: string }>(
        `SELECT request_id,${viewColumns} FROM mio_audio_jobs j
         WHERE owner_id=$1 AND kind='tts' AND input->>'source'='workbench' AND input ? 'creationTurnId'
           AND ${active ? pending : 'request_id=ANY($2::uuid[])'}`,
        active ? [owner] : [owner, requestIds],
      );
      return result.rows;
    },
    async accountClosed(owner: string) {
      return Boolean(
        (await query('SELECT 1 FROM mio_closed_accounts WHERE user_id=$1', [owner])).rowCount,
      );
    },
    creationOutbox: createAudioCreationOutbox(query),
    assetOutbox: createAudioAssetOutbox(query, transaction),
    owned,
    request,
    async voiceSnapshotsByJobIds(owner: string, jobIds: readonly string[]) {
      const { rows } = await query<{
        jobId: string;
        assetId: string;
        voiceSnapshot: { name: string | null; source: string | null };
      }>(
        `SELECT job_id AS "jobId",asset_id AS "assetId",
          jsonb_build_object('name',voice_snapshot->'name','source',voice_snapshot->'source') AS "voiceSnapshot"
         FROM mio_audio_records WHERE owner_id=$1 AND job_id=ANY($2::uuid[])`,
        [owner, jobIds],
      );
      return new Map(
        rows.map(({ jobId, assetId, voiceSnapshot }) => [jobId, { assetId, voiceSnapshot }]),
      );
    },
    async speechRecords(owner: string, recordIds: readonly string[]) {
      const { rows } = await query<
        Pick<AudioRecordRow, 'recordId' | 'assetId' | 'voiceRef' | 'voiceSnapshot' | 'modelRef'> & {
          parameters: Pick<AudioParameters, 'pitch' | 'volume'> | null;
          completedAt: Date | null;
        }
      >(
        `SELECT id AS "recordId",asset_id AS "assetId",voice_ref AS "voiceRef",model_ref AS "modelRef",
          jsonb_build_object('name',voice_snapshot->'name','source',voice_snapshot->'source') AS "voiceSnapshot",
          CASE WHEN parameters IS NOT NULL THEN jsonb_build_object('pitch',parameters->'pitch','volume',parameters->'volume') END AS parameters,
          completed_at AS "completedAt"
        FROM mio_audio_records WHERE owner_id=$1 AND kind='tts' AND id=ANY($2::uuid[])`,
        [owner, recordIds],
      );
      return new Map(rows.map((row) => [row.recordId, row]));
    },
    // One statement is the admission point for the entire set, including voices
    // that changed between individual model checks. Preserve first-use order.
    async firstUnavailableOfficial(owner: string, refs: string[], modelKey: string) {
      const { rows } = await query<{ id: string }>(
        `${eligibleOfficialVoices(whitelist, true)}
         SELECT v.id FROM unnest($2::uuid[]) WITH ORDINALITY AS wanted(id,position)
         JOIN mio_provider_voices v ON v.id=wanted.id JOIN owned_provider p ON p.id=v.provider_id
         WHERE v.official_voice_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM eligible_official e WHERE e.id=v.id)
         ORDER BY wanted.position LIMIT 1`,
        [owner, refs, modelKey],
      );
      return rows[0]?.id ?? null;
    },
    async officialSamples(owner: string, refs: readonly string[]) {
      if (!refs.length) return [];
      return (
        await query<Recording & { id: string; version: string; duration_ms: number }>(
          `${eligibleOfficialVoices(whitelist)}
         SELECT v.id,o.preview_version AS version,o.sample_key AS key,o.sample_etag AS etag,o.sample_sha256 AS sha256,o.sample_size AS "sizeBytes",o.sample_duration_ms AS duration_ms
         FROM eligible_official e JOIN mio_provider_voices v ON v.id=e.id
         JOIN mio_official_voices o ON o.id=e.official_voice_id
         WHERE o.sample_key IS NOT NULL AND v.sample_preview_version IS DISTINCT FROM o.preview_version`,
          [owner, refs],
        )
      ).rows;
    },
    async bindOfficialSample(owner: string, voiceId: string, version: string, assetId: string) {
      return transaction(async (q) => {
        const changed = await q(
          `${eligibleOfficialVoices(whitelist)}, current_sample AS (
            SELECT o.id, o.sample_duration_ms FROM mio_official_voices o JOIN eligible_official e ON e.official_voice_id=o.id
            WHERE o.published AND o.preview_version=$3 AND o.sample_key IS NOT NULL FOR SHARE OF o
          )
          UPDATE mio_provider_voices v SET video_reference_asset_id=$4,
            video_reference_duration_ms=o.sample_duration_ms,sample_preview_version=$3,updated_at=now()
          FROM current_sample o,mio_provider_configs c
          WHERE v.id=ANY($2::uuid[]) AND c.id=v.provider_id AND c.owner_id=$1 AND v.official_voice_id=o.id
            AND v.present AND v.deleted_at IS NULL AND v.clone_status='ready' AND v.sample_preview_version IS DISTINCT FROM $3`,
          [owner, [voiceId], version, assetId],
        );
        if (changed.rowCount) return enqueueAudioVoiceAssets(q, voiceId);
        // A concurrent upload or withdrawal invalidated this copy. If another
        // writer already bound it, its own outbox event owns the handoff.
        const bound = await q(
          'SELECT 1 FROM mio_provider_voices WHERE id=$1 AND video_reference_asset_id=$2',
          [voiceId, assetId],
        );
        if (!bound.rowCount)
          return enqueueAudioAssetEvent(q, {
            ownerId: owner,
            bootstrapAssetIds: [assetId],
            holders: [],
          });
        return undefined;
      });
    },
    async voiceReferenceAssets(
      owner: string,
      voiceRefs: readonly string[],
      mode?: 'plan' | 'read',
    ) {
      const voices = new Map<string, VoiceReferenceAsset>();
      if (voiceRefs.length === 0) return voices;
      const { rows } = await query<{
        id: string;
        asset_id: string | null;
        duration_ms: number | null;
        next_version: string | null;
        next_duration: number | null;
      }>(
        `${eligibleOfficialVoices(whitelist)}
         SELECT v.id,
         CASE WHEN o.sample_key IS NOT NULL AND v.sample_preview_version IS DISTINCT FROM o.preview_version THEN o.preview_version END AS next_version,
         o.sample_duration_ms AS next_duration,
         CASE WHEN o.preview_version IS NULL OR (o.sample_key IS NOT NULL AND v.sample_preview_version=o.preview_version)
           THEN v.video_reference_asset_id END AS asset_id,
         v.video_reference_duration_ms AS duration_ms
         FROM mio_provider_voices v JOIN mio_provider_configs p ON p.id=v.provider_id
         LEFT JOIN mio_official_voices o ON o.id=v.official_voice_id
         WHERE p.owner_id=$1 AND v.id=ANY($2::uuid[]) AND v.clone_status='ready'
           AND v.present AND v.deleted_at IS NULL AND (v.official_voice_id IS NULL OR EXISTS(SELECT 1 FROM eligible_official e WHERE e.id=v.id))`,
        [owner, voiceRefs],
      );
      for (const {
        id,
        asset_id: assetId,
        duration_ms: durationMs,
        next_version,
        next_duration,
      } of rows) {
        if (mode === 'plan' && next_version && next_duration) {
          voices.set(id, {
            state: 'ready',
            assetId: voiceReferenceAssetId(id + '/' + next_version),
            durationMs: next_duration,
            pending: true,
          });
          continue;
        }
        voices.set(
          id,
          assetId !== null && durationMs !== null
            ? { state: 'ready', assetId, durationMs }
            : { state: 'missing_sample' },
        );
      }
      return voices;
    },
    /** One provider snapshot spans publication, the voice/record commit and delayed media delivery. */
    async gcAssetIds(owner: string): Promise<string[]> {
      const { rows } = await query<{ asset_id: string; derived: boolean }>(
        `WITH jobs AS MATERIALIZED (
          SELECT id,kind,status,input,output_asset_id,upstream_voice_id FROM mio_audio_jobs WHERE owner_id=$1
        ), owned_voices AS MATERIALIZED (
          SELECT v.preview_asset_id,v.video_reference_asset_id,v.local_clone_job_id,v.clone_status,v.deleted_at
          FROM mio_provider_voices v JOIN mio_provider_configs p ON p.id=v.provider_id
          WHERE p.owner_id=$1
        ), protected_assets AS (
        SELECT output_asset_id::text AS asset_id FROM jobs WHERE status IN ('queued','submitted','unknown','materializing')
        UNION SELECT j.input->>'sampleAssetId' FROM jobs j
          WHERE j.kind='clone' AND j.input->>'sampleAssetId' IS NOT NULL
            AND (j.status IN ('queued','submitted','unknown','materializing')
              OR j.status IN ('failed','cancelled') AND j.upstream_voice_id IS NOT NULL)
            AND (j.status IN ('queued','submitted','materializing') OR NOT EXISTS(
              SELECT 1 FROM owned_voices v WHERE v.local_clone_job_id=j.id AND v.deleted_at IS NOT NULL))
            AND EXISTS(SELECT 1 FROM mio_audio_asset_outbox o WHERE o.event_id=j.id AND o.delivered_at IS NOT NULL)
        UNION SELECT asset_id::text FROM mio_audio_records WHERE owner_id=$1
        UNION SELECT preview_asset_id::text FROM owned_voices
          WHERE preview_asset_id IS NOT NULL AND clone_status='ready' AND deleted_at IS NULL
        UNION SELECT video_reference_asset_id::text FROM owned_voices
          WHERE video_reference_asset_id IS NOT NULL AND clone_status='ready' AND deleted_at IS NULL
        UNION SELECT j.input->>'sampleAssetId' FROM jobs j JOIN owned_voices v ON v.local_clone_job_id=j.id
          WHERE j.input->>'sampleAssetId' IS NOT NULL AND v.clone_status='ready' AND v.deleted_at IS NULL
        )
        SELECT asset_id,false AS derived FROM protected_assets
        UNION ALL SELECT output_asset_id::text,true FROM jobs WHERE kind='clone' AND status='materializing'`,
        [owner],
      );
      return rows.map(({ asset_id, derived }) =>
        derived ? voiceReferenceAssetId(asset_id) : asset_id,
      );
    },
    async businessHistoryPublished(owner: string, id: string): Promise<boolean> {
      return Boolean(
        (
          await query(
            `SELECT 1 FROM mio_audio_asset_outbox
           WHERE event_id=$1 AND owner_id=$2 AND delivered_at IS NOT NULL`,
            [id, owner],
          )
        ).rowCount,
      );
    },
    create(
      owner: string,
      requestId: string,
      digest: string,
      kind: AudioOperation,
      input: AudioInput,
      admission: AudioAdmission,
    ) {
      return transaction(async (q) => {
        await q("SELECT pg_advisory_xact_lock(hashtextextended('mio:audio:intake:'||$1,0))", [
          owner,
        ]);
        const config =
          admission.providerKind === 'custom'
            ? undefined
            : (
                await q<{
                  id: string;
                  credential_version: number;
                  catalog_version: number;
                  catalog_credential_version: number;
                  enabled: boolean;
                  credential_auth_state: string;
                }>(
                  `SELECT id,credential_version,catalog_version,catalog_credential_version,enabled,credential_auth_state
             FROM mio_provider_configs WHERE owner_id=$1 FOR NO KEY UPDATE`,
                  [owner],
                )
              ).rows[0];
        const prior = await request(owner, requestId, q);
        if (prior) return { created: false, job: prior };
        if (admission.providerKind !== 'custom') {
          if (
            !config?.enabled ||
            config.credential_auth_state === 'rejected' ||
            config.id !== admission.providerConfigId ||
            config.credential_version !== admission.credentialVersion ||
            config.catalog_credential_version !== admission.credentialVersion ||
            config.catalog_version !== admission.catalogVersion
          )
            throw new AudioError(409, 'AUDIO_PROVIDER_CHANGED');
          // Serialize new intake against updates to the selected route. Existing
          // receipts do not depend on a route that was changed after acceptance.
          const route = await q(
            `SELECT r.raw_model_id FROM mio_provider_models m
           JOIN mio_provider_model_routes r ON r.provider_type='onelink' AND r.raw_model_id=m.raw_model_id
           WHERE m.provider_id=$1 AND m.model_key=$2 AND m.raw_model_id=$3
             AND m.membership_state='current' AND m.unavailable_reason IS NULL
             AND m.credential_version=$4 AND m.catalog_version=$5
             AND r.vendor='minimax' AND r.operation=$6 AND r.enabled AND r.declaration_version=$7 AND r.submit_path=$8
             AND COALESCE((
               SELECT cat.user_visible FROM mio_provider_catalog_models cat
               WHERE cat.provider_type=r.provider_type AND cat.raw_model_id=r.raw_model_id FOR SHARE
             ),NOT $9)
             AND NOT EXISTS (
               SELECT 1 FROM mio_provider_model_preferences p
               WHERE p.provider_id=m.provider_id AND p.raw_model_id=m.raw_model_id
                 AND p.usage='voice' AND NOT p.enabled
             )
           FOR SHARE OF m,r`,
            [
              admission.providerConfigId,
              admission.modelKey,
              admission.modelId,
              admission.credentialVersion,
              admission.catalogVersion,
              kind === 'tts' ? 'audio.tts' : 'audio.clone',
              admission.adaptationVersion,
              admission.submitPath,
              whitelist,
            ],
          );
          if (!route.rows.length) throw new AudioError(409, 'AUDIO_OPERATION_UNAVAILABLE');
          // A shot's frozen lines were already admitted together before this per-line job.
          const admittedShot = input.source === undefined && input.history !== undefined;
          if (kind === 'tts' && input.voiceSource === 'system' && !admittedShot) {
            const voice = await q<{ published: boolean }>(
              `SELECT o.published FROM mio_provider_voices v JOIN mio_official_voices o ON o.id=v.official_voice_id
               WHERE v.provider_id=$1 AND v.id=$2 FOR SHARE OF o`,
              [admission.providerConfigId, input.voiceRef],
            );
            if (voice.rows[0]?.published === false) throw new AudioError(409, 'VOICE_UNAVAILABLE');
          }
        }
        if (await atCapacity(owner, q)) throw new AudioError(429, 'AUDIO_CONCURRENCY_LIMIT');
        const id = createId();
        const voiceRef = kind === 'clone' ? createId() : null;
        const metadata = input.cloneMetadata;
        if (voiceRef) {
          await q(
            `INSERT INTO mio_provider_voices(id,provider_id,source,name,descriptions,seen_seq,
              local_clone_job_id,clone_status,tags,notes)
             VALUES($1,$2,'voice_cloning',$3,'[]',1,$4,'pending',$5,$6)`,
            [
              voiceRef,
              admission.providerConfigId,
              input.name,
              id,
              JSON.stringify(metadata?.tags ?? []),
              metadata?.notes ?? null,
            ],
          );
        }
        const assetId = createId();
        const key = `mio/raw/${assetId}/${createId()}`;
        const row = (
          await q<AudioRequestRow>(
            `INSERT INTO mio_audio_jobs(id,owner_id,request_id,digest,kind,status,input,admission,output_asset_id,output_key,voice_ref,segment_progress)
             VALUES($1,$2,$3,$4,$5,'queued',$6::jsonb,$7::jsonb,$8,$9,$10,$11::jsonb) RETURNING ${requestColumns}`,
            [
              id,
              owner,
              requestId,
              digest,
              kind,
              JSON.stringify(input),
              JSON.stringify(admission),
              assetId,
              key,
              voiceRef,
              input.segments ? JSON.stringify(newProgress(input.segments)) : null,
            ],
          )
        ).rows[0]!;
        if (kind === 'clone')
          await enqueueAudioAssetEvent(
            q,
            {
              ownerId: owner,
              holders: [
                { holderType: 'audio_job', holderId: id, assetIds: [input.sampleAssetId!] },
              ],
            },
            id,
          );
        return { created: true, job: row };
      });
    },
    async claim() {
      const expiredIds: string[] = [];
      const job = await transaction(async (q) => {
        const locked = await q<{ acquired: boolean }>(
          `SELECT pg_try_advisory_xact_lock(hashtext(current_schema()), hashtext('mio-audio-execution')) AS acquired`,
        );
        if (!locked.rows[0]?.acquired) return;
        const expired = await q<{
          id: string;
          owner_id: string;
          deleted: boolean;
          status: AudioJobStatus;
        }>(
          `WITH expired AS (
             UPDATE mio_audio_jobs SET
               status=CASE WHEN ${noIntent} THEN CASE WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END ELSE 'unknown' END,
               error_code=CASE WHEN ${noIntent} THEN CASE WHEN cancel_requested THEN 'AUDIO_CANCELLED' ELSE 'AUDIO_PROCESSING_UNAVAILABLE' END ELSE 'AUDIO_SUBMIT_UNKNOWN' END,
               error_message=NULL,
               lease_id=NULL,lease_until=NULL,updated_at=now()
             WHERE status='submitted' AND (lease_until IS NULL OR lease_until<=now())
               AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=mio_audio_jobs.owner_id)
             RETURNING id,owner_id,kind,status
           ), updated_voices AS (
             UPDATE mio_provider_voices v SET clone_status='failed',error_code='AUDIO_SUBMIT_UNKNOWN',updated_at=now()
             FROM expired j WHERE j.kind='clone' AND v.local_clone_job_id=j.id
             RETURNING j.id,(v.deleted_at IS NOT NULL) AS deleted
           )
           SELECT j.id,j.owner_id,j.status,COALESCE(v.deleted,false) AS deleted
           FROM expired j LEFT JOIN updated_voices v USING (id)`,
        );
        for (const row of expired.rows) {
          expiredIds.push(row.id);
          if (row.status === 'failed') await enqueueAudioCreationLog(q, row.id, 'failed');
          if (row.deleted)
            await enqueueAudioAssetEvent(q, {
              ownerId: row.owner_id,
              holders: [{ holderType: 'audio_job', holderId: row.id, assetIds: [] }],
            });
        }
        const active = await q(
          `SELECT id FROM mio_audio_jobs WHERE status IN ('queued','submitted','materializing')
           AND lease_until>now() AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=mio_audio_jobs.owner_id) LIMIT 2`,
        );
        if (active.rows.length >= 2) return;
        return (
          await q<AudioJobRow>(
            `UPDATE mio_audio_jobs SET lease_id=$1,lease_until=now()+$2::integer*interval '1 millisecond',
             segment_progress=CASE WHEN status='queued' AND segment_progress->>'outputKey' IS NOT NULL
                 AND NOT (segment_progress ? 'manifestKey')
               THEN segment_progress || jsonb_build_object('manifestKey','mio/raw/'||gen_random_uuid()||'/'||gen_random_uuid())
               ELSE segment_progress END,
             updated_at=now() WHERE id=(
               SELECT id FROM mio_audio_jobs WHERE status IN ('queued','materializing')
               AND (lease_until IS NULL OR lease_until<=now())
               AND (NOT cancel_requested OR status='materializing') AND error_code IS NULL AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=mio_audio_jobs.owner_id)
               AND (kind<>'clone' OR EXISTS(
                 SELECT 1 FROM mio_audio_asset_outbox admission
                 WHERE admission.event_id=mio_audio_jobs.id AND admission.delivered_at IS NOT NULL))
               ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
             ) RETURNING ${executionColumns}`,
            [createId(), AUDIO_LEASE_MS],
          )
        ).rows[0];
      });
      for (const id of expiredIds) void wakeCanvas?.(id).catch(() => {});
      return job;
    },
    async beginSegment(job: AudioJobRow, index: number) {
      const count = job.segment_progress!.parts.length;
      if (index < 0 || index >= count) throw new AudioError(409, 'AUDIO_LEASE_LOST');
      const updated = await query(
        `UPDATE mio_audio_jobs
           SET status='submitted',segment_progress=jsonb_set(segment_progress,'{intent}',to_jsonb($3::integer)),
               lease_until=${renewSegmentLease},updated_at=clock_timestamp()
         WHERE ${segmentLease} AND NOT cancel_requested AND ${noIntent}
           AND (segment_progress->>'confirmed')::integer=$3
           AND status=CASE WHEN $3=0 THEN 'queued' ELSE 'submitted' END`,
        [job.id, job.lease_id, index, AUDIO_LEASE_MS],
      );
      if (!updated.rowCount) throw new AudioError(409, 'AUDIO_LEASE_LOST');
    },
    async confirmSegment(job: AudioJobRow, index: number) {
      const updated = await query<{ cancel_requested: boolean }>(
        `UPDATE mio_audio_jobs
           SET segment_progress=segment_progress||jsonb_build_object('intent',NULL,'confirmed',$3::integer+1),
               lease_until=${renewSegmentLease},updated_at=clock_timestamp()
         WHERE ${segmentLease} AND status='submitted' AND (segment_progress->>'intent')::integer=$3
         RETURNING cancel_requested`,
        [job.id, job.lease_id, index, AUDIO_LEASE_MS],
      );
      if (!updated.rowCount) throw new AudioError(409, 'AUDIO_LEASE_LOST');
      return updated.rows[0]!.cancel_requested;
    },
    async beginSubmission(job: AudioJobRow) {
      const updated = await query(
        `UPDATE mio_audio_jobs SET status='submitted',error_code=NULL,error_message=NULL,updated_at=now()
         WHERE id=$1 AND lease_id=$2 AND lease_until>now()
         AND status='queued' AND segment_progress IS NULL AND NOT cancel_requested`,
        [job.id, job.lease_id],
      );
      if (!updated.rowCount) throw new AudioError(409, 'AUDIO_LEASE_LOST');
    },
    async checkpoint(
      job: AudioJobRow,
      value: { bytes?: Uint8Array; url?: string; voiceId?: string },
    ) {
      const updated = await query(
        `UPDATE mio_audio_jobs SET status='materializing',error_code=NULL,error_message=NULL,output_bytes=$3,output_url=$4,
         upstream_voice_id=COALESCE($5,upstream_voice_id),updated_at=now()
         WHERE id=$1 AND lease_id=$2 AND lease_until>clock_timestamp() AND status IN ('submitted','materializing')
           AND (segment_progress IS NULL OR (${noIntent} AND NOT cancel_requested AND $3::bytea IS NOT NULL AND $4::text IS NULL
             AND (segment_progress->>'confirmed')::integer=jsonb_array_length(segment_progress->'parts')))`,
        [job.id, job.lease_id, value.bytes ?? null, value.url ?? null, value.voiceId ?? null],
      );
      if (!updated.rowCount) throw new AudioError(409, 'AUDIO_LEASE_LOST');
    },
    async bytes(job: AudioJobRow, bytes: Uint8Array) {
      const updated = await query(
        `UPDATE mio_audio_jobs SET output_bytes=$3,output_url=NULL,updated_at=now()
         WHERE id=$1 AND lease_id=$2 AND lease_until>now() AND status='materializing'`,
        [job.id, job.lease_id, bytes],
      );
      if (!updated.rowCount) throw new AudioError(409, 'AUDIO_LEASE_LOST');
    },
    async stored(job: AudioJobRow, etag: string, sha256: string) {
      const updated = await query(
        `UPDATE mio_audio_jobs SET output_etag=$3,output_sha256=$4,updated_at=now()
         WHERE id=$1 AND lease_id=$2 AND lease_until>now() AND status='materializing'
           AND (output_etag IS NULL OR output_etag=$3) AND (output_sha256 IS NULL OR output_sha256=$4)`,
        [job.id, job.lease_id, etag, sha256],
      );
      if (!updated.rowCount) throw new AudioError(409, 'AUDIO_CHECKPOINT_CHANGED');
    },
    async defer(
      job: AudioJobRow,
      status: 'queued' | 'failed' | 'unknown' | 'materializing',
      code: string | null,
      errorMessage: string | null,
    ) {
      const settled = await transaction(async (q) => {
        // A missing HTTP reply and a local failure after a confirmed POST have different recovery rules.
        // Read the durable intent, including the case where a checkpoint COMMIT lost its acknowledgement.
        let outcome: AudioJobStatus = status;
        if (job.segment_progress && job.status === 'submitted') {
          const { rows } = await q<{
            status: AudioJobStatus;
            cancel_requested: boolean;
            confirmed: boolean;
          }>(
            `SELECT status,cancel_requested,${noIntent} AS confirmed FROM mio_audio_jobs
              WHERE ${segmentLease} FOR UPDATE`,
            [job.id, job.lease_id],
          );
          const row = rows[0];
          if (!row) return false;
          if (row.status === 'materializing') outcome = 'unknown';
          else if (row.confirmed) {
            outcome = row.cancel_requested ? 'cancelled' : 'failed';
            if (row.cancel_requested) code = 'AUDIO_CANCELLED';
            else if (code === 'AUDIO_SUBMIT_UNKNOWN' || code === 'AUDIO_LEASE_LOST')
              code = 'AUDIO_PROCESSING_UNAVAILABLE';
          } else if (code !== 'AUDIO_UPSTREAM_REJECTED') {
            outcome = 'unknown';
            code = 'AUDIO_SUBMIT_UNKNOWN';
          }
        }
        const changed = await q<{
          kind: AudioOperation;
          status: string;
          upstream_voice_id: string | null;
          recoverable: boolean;
        }>(
          `UPDATE mio_audio_jobs SET status=CASE WHEN status='materializing' AND $3='unknown'
             THEN 'materializing' ELSE $3 END,
           error_code=CASE WHEN status='materializing' AND $3='unknown'
             THEN 'AUDIO_CHECKPOINT_UNAVAILABLE' ELSE $4 END,error_message=$5,
           output_bytes=CASE WHEN $3='failed' THEN NULL ELSE output_bytes END,
            output_url=CASE WHEN $3='failed' THEN NULL ELSE output_url END,
            segment_progress=CASE WHEN segment_progress IS NOT NULL AND $3='failed'
              THEN jsonb_set(segment_progress,'{intent}','null') ELSE segment_progress END,
            lease_id=NULL,lease_until=NULL,updated_at=now()
           WHERE id=$1 AND lease_id=$2 AND (segment_progress IS NULL OR lease_until>clock_timestamp()) AND status NOT IN ('ready','failed','cancelled','unknown')
           RETURNING kind,status,upstream_voice_id,
             (status='materializing' AND error_code IS NOT NULL AND
              (output_bytes IS NOT NULL OR output_url IS NOT NULL)) AS recoverable`,
          [job.id, job.lease_id, outcome, code, errorMessage],
        );
        const final = changed.rows[0];
        if (final?.kind === 'clone' && (final.status === 'failed' || final.status === 'unknown')) {
          const voice = await failCloneVoice(q, job.id, code);
          const release =
            voice?.deleted_at || (final.status === 'failed' && !final.upstream_voice_id);
          const discard = job.status === 'materializing' && final.status === 'failed';
          if (release || discard)
            await enqueueAudioAssetEvent(q, {
              ownerId: job.owner_id,
              holders: release ? [{ holderType: 'audio_job', holderId: job.id, assetIds: [] }] : [],
              ...(discard ? releaseCloneReference(job.output_asset_id) : {}),
            });
        }
        // The failed update above clears both output checkpoint columns atomically.
        if (final?.status === 'failed' && !final.upstream_voice_id)
          await enqueueAudioCreationLog(q, job.id, 'failed');
        return (
          final && (final.status === 'failed' || final.status === 'unknown' || final.recoverable)
        );
      });
      if (settled) void wakeCanvas?.(job.id).catch(() => {});
    },
    async recover(owner: string, id: string) {
      const job = await owned(owner, id);
      if (job.status === 'unknown') throw new AudioError(409, 'AUDIO_SUBMIT_UNKNOWN');
      if (
        job.upstream_confirmed &&
        !job.has_output &&
        job.status !== 'ready' &&
        ((job.status !== 'failed' && job.status !== 'cancelled') ||
          job.error_code === 'AUDIO_AUDITION_MISSING')
      )
        throw new AudioError(409, 'AUDIO_AUDITION_MISSING');
      const updated = await query<AudioJobViewRow>(
        `UPDATE mio_audio_jobs SET error_code=NULL,error_message=NULL,lease_until=NULL,updated_at=now()
         WHERE id=$1 AND owner_id=$2 AND status='materializing' AND lease_id IS NULL
         AND (output_bytes IS NOT NULL OR output_url IS NOT NULL) RETURNING ${viewColumns}`,
        [id, owner],
      );
      return updated.rows[0] ?? owned(owner, id);
    },
    async cancel(owner: string, id: string) {
      const cancelled = await transaction(async (q) => {
        const finish = `(status='queued' OR
          (status='materializing' AND lease_id IS NULL AND error_code IS NOT NULL))`;
        const updated = await q<AudioJobViewRow>(
          `UPDATE mio_audio_jobs SET cancel_requested=true,error_message=NULL,
           status=CASE WHEN ${finish} THEN 'cancelled' ELSE status END,
           output_bytes=CASE WHEN ${finish} THEN NULL ELSE output_bytes END,
           output_url=CASE WHEN ${finish} THEN NULL ELSE output_url END,
           lease_id=CASE WHEN ${finish} THEN NULL ELSE lease_id END,
           lease_until=CASE WHEN ${finish} THEN NULL ELSE lease_until END,updated_at=now()
           WHERE id=$1 AND owner_id=$2 AND status NOT IN ('ready','failed','cancelled')
           AND (NOT cancel_requested OR
             (status='materializing' AND lease_id IS NULL AND error_code IS NOT NULL))
           RETURNING ${viewColumns}`,
          [id, owner],
        );
        const cancelled = updated.rows[0];
        if (cancelled?.kind === 'clone' && cancelled.status === 'cancelled') {
          const voice = await failCloneVoice(q, id, cancelled.error_code ?? 'AUDIO_CANCELLED');
          const release = voice?.deleted_at || !cancelled.upstream_confirmed;
          await enqueueAudioAssetEvent(q, {
            ownerId: owner,
            holders: release ? [{ holderType: 'audio_job', holderId: id, assetIds: [] }] : [],
            ...(cancelled.upstream_confirmed
              ? releaseCloneReference(cancelled.output_asset_id)
              : {}),
          });
        }
        return { job: cancelled ?? (await owned(owner, id, q)), changed: Boolean(cancelled) };
      });
      if (cancelled.changed) void wakeCanvas?.(id).catch(() => {});
      return cancelled.job;
    },
    deleteVoice(owner: string, id: string) {
      return transaction(async (q) => {
        const voice = (
          await q<{ local_clone_job_id: string | null }>(
            `UPDATE mio_provider_voices v SET deleted_at=now(),present=false,updated_at=now()
           FROM mio_provider_configs p WHERE v.id=$2 AND v.provider_id=p.id AND p.owner_id=$1
            AND v.source<>'system' AND v.deleted_at IS NULL
           RETURNING v.local_clone_job_id`,
            [owner, id],
          )
        ).rows[0];
        if (!voice) throw new VoiceError(HTTP_STATUS.NOT_FOUND, 'VOICE_NOT_FOUND');
        const terminal =
          voice.local_clone_job_id &&
          (
            await q(
              `SELECT 1 FROM mio_audio_jobs WHERE owner_id=$1 AND id=$2
              AND status IN ('failed','cancelled','unknown')`,
              [owner, voice.local_clone_job_id],
            )
          ).rowCount;
        await enqueueAudioAssetEvent(q, {
          ownerId: owner,
          holders: [
            { holderType: 'provider_voice', holderId: id, assetIds: [] },
            ...(terminal
              ? [
                  {
                    holderType: 'audio_job' as const,
                    holderId: voice.local_clone_job_id!,
                    assetIds: [],
                  },
                ]
              : []),
          ],
        });
      });
    },
    async inspected(job: AudioJobRow, inspection: AudioInspection) {
      const update = await query(
        `UPDATE mio_audio_jobs SET inspection=$3::jsonb,updated_at=now()
         WHERE id=$1 AND lease_id=$2 AND lease_until>now() AND status='materializing'
           AND output_sha256=$4`,
        [job.id, job.lease_id, JSON.stringify(inspection), inspection.sha256],
      );
      if (!update.rowCount) throw new AudioError(409, 'AUDIO_LEASE_LOST');
    },
    async publish(job: AudioJobRow, inspection: AudioInspection) {
      await transaction((q) => publish(q, job, inspection));
      void wakeCanvas?.(job.id).catch(() => {});
    },
    async records(owner: string, before: string | null, limit: number) {
      return (
        await query<AudioRecordRow>(
          `SELECT ${recordColumns} FROM mio_audio_records WHERE owner_id=$1
           AND ($2::uuid IS NULL OR (created_at,id)<(
             SELECT created_at,id FROM mio_audio_records WHERE id=$2 AND owner_id=$1
           )) ORDER BY created_at DESC,id DESC LIMIT $3`,
          [owner, before, limit + 1],
        )
      ).rows;
    },
    async record(owner: string, id: string) {
      const row = (
        await query<AudioRecordRow>(
          `SELECT ${recordColumns} FROM mio_audio_records WHERE id=$1 AND owner_id=$2`,
          [id, owner],
        )
      ).rows[0];
      if (!row) throw new AudioError(404, 'AUDIO_RECORD_NOT_FOUND');
      return row;
    },
  };
}
export type AudioStore = ReturnType<typeof createAudioStore>;

async function settleCloneVoice(
  q: AudioQuery,
  job: AudioJobRow,
  upstreamId: string,
  inspection: AudioInspection,
) {
  type Clone = { id: string; deleted_at: Date | null };
  const conflict = () => new AudioError(HTTP_STATUS.CONFLICT, 'AUDIO_VOICE_CONFLICT');
  const reference = voiceReferenceForInspection(job.output_asset_id, inspection);
  const providerId = job.admission.providerConfigId;
  const outputs = [job.output_asset_id, reference?.assetId ?? null, reference?.durationMs ?? null];
  try {
    const reserved = (
      await q<Clone>(
        `UPDATE mio_provider_voices SET upstream_id=$2,
         clone_status=CASE WHEN deleted_at IS NULL THEN 'ready' ELSE clone_status END,
         preview_asset_id=CASE WHEN deleted_at IS NULL THEN $4 ELSE preview_asset_id END,
         video_reference_asset_id=CASE WHEN deleted_at IS NULL THEN $5 ELSE video_reference_asset_id END,
         video_reference_duration_ms=CASE WHEN deleted_at IS NULL THEN $6 ELSE video_reference_duration_ms END,
         error_code=CASE WHEN deleted_at IS NULL THEN NULL ELSE error_code END,updated_at=now()
       WHERE provider_id=$1 AND local_clone_job_id=$3 AND (upstream_id IS NULL OR upstream_id=$2)
       RETURNING id,deleted_at`,
        [providerId, upstreamId, job.id, ...outputs],
      )
    ).rows[0];
    if (reserved) return reserved;
    // Jobs accepted before placeholders were introduced can already hold a checkpoint.
    const legacy = (
      await q<Clone>(
        `INSERT INTO mio_provider_voices(provider_id,source,upstream_id,name,descriptions,seen_seq,local_clone_job_id,preview_asset_id,video_reference_asset_id,video_reference_duration_ms)
       VALUES($1,'voice_cloning',$2,$3,'[]',1,$4,$5,$6,$7)
       ON CONFLICT(provider_id,source,upstream_id) DO UPDATE
       SET present=true,local_clone_job_id=EXCLUDED.local_clone_job_id,preview_asset_id=EXCLUDED.preview_asset_id,
         video_reference_asset_id=EXCLUDED.video_reference_asset_id,
         video_reference_duration_ms=EXCLUDED.video_reference_duration_ms
       WHERE mio_provider_voices.deleted_at IS NULL AND
         (mio_provider_voices.local_clone_job_id IS NULL OR mio_provider_voices.local_clone_job_id=EXCLUDED.local_clone_job_id)
       RETURNING id,deleted_at`,
        [providerId, upstreamId, job.input.name, job.id, ...outputs],
      )
    ).rows[0];
    if (!legacy) throw conflict();
    return legacy;
  } catch (error) {
    if ((error as { code?: string } | null)?.code === '23505') throw conflict();
    throw error;
  }
}

async function publish(q: AudioQuery, job: AudioJobRow, inspection: AudioInspection) {
  const current = (
    await q<{ output_etag: string; output_sha256: string; upstream_voice_id: string | null }>(
      `SELECT output_etag,output_sha256,upstream_voice_id FROM mio_audio_jobs
       WHERE id=$1 AND lease_id=$2 AND lease_until>now() AND status='materializing'
       AND output_bytes IS NOT NULL FOR UPDATE`,
      [job.id, job.lease_id],
    )
  ).rows[0];
  if (!current?.output_etag || current.output_sha256 !== inspection.sha256)
    throw new AudioError(409, 'AUDIO_CHECKPOINT_MISSING');

  let voiceRef = job.input.voiceRef ?? null;
  let cloneUsable = false;
  if (job.kind === 'clone') {
    if (!current.upstream_voice_id)
      throw new AudioError(HTTP_STATUS.CONFLICT, 'AUDIO_VOICE_MISSING');
    const voice = await settleCloneVoice(q, job, current.upstream_voice_id, inspection);
    voiceRef = voice.id;
    cloneUsable = voice.deleted_at === null;
  }
  const voiceSnapshot = {
    name: job.input.voiceName ?? job.input.name,
    source: job.kind === 'clone' ? 'voice_cloning' : (job.input.voiceSource ?? 'catalog'),
  };
  const record = (
    await q<{ id: string; completed_at: Date }>(
      `INSERT INTO mio_audio_records(id,job_id,owner_id,asset_id,kind,text,parameters,voice_ref,voice_snapshot,model_ref,duration_ms,format,completed_at)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb,$10,$11,$12,clock_timestamp())
       ON CONFLICT(job_id) DO UPDATE SET job_id=EXCLUDED.job_id
       WHERE mio_audio_records.owner_id=EXCLUDED.owner_id AND mio_audio_records.asset_id=EXCLUDED.asset_id
       RETURNING id,completed_at`,
      [
        createId(),
        job.id,
        job.owner_id,
        job.output_asset_id,
        job.kind,
        job.input.text,
        JSON.stringify(job.input.parameters ?? null),
        voiceRef,
        JSON.stringify(voiceSnapshot),
        job.input.modelRef,
        inspection.durationMs,
        inspection.format,
      ],
    )
  ).rows[0];
  if (!record) throw new AudioError(409, 'AUDIO_RECORD_CONFLICT');
  await q(
    `UPDATE mio_audio_jobs SET status='ready',record_id=$3,voice_ref=$4,inspection=$5::jsonb,
     output_bytes=NULL,output_url=NULL,error_code=NULL,error_message=NULL,lease_id=NULL,lease_until=NULL,updated_at=now()
     WHERE id=$1 AND lease_id=$2`,
    [job.id, job.lease_id, record.id, voiceRef, JSON.stringify(inspection)],
  );
  await enqueueAudioCreationLog(q, job.id, 'completed');
  const history = job.input.history;
  const workbench = job.kind === 'tts' && job.input.source === 'workbench';
  const event: AudioAssetEvent = {
    ownerId: job.owner_id,
    bootstrapAssetIds: [
      job.output_asset_id,
      ...(job.kind === 'clone' && !cloneUsable && inspection.videoReference
        ? [inspection.videoReference.assetId]
        : []),
    ],
    history: {
      ownerId: job.owner_id,
      producerKind: 'audio',
      businessTaskId: job.id,
      outputIndex: 0,
      assetId: job.output_asset_id,
      mediaType: 'audio',
      completedAt: record.completed_at.toISOString(),
      outputKind: 'generation',
      displayPrompt: job.input.text,
      transcript: job.input.text,
      sourceLabel: history?.sourceLabel ?? (job.kind === 'clone' ? '复刻试听' : '配音'),
      sourceSnapshot: {
        ...(workbench
          ? {
              text: job.input.text,
              ...(job.input.segments && { segments: job.input.segments }),
              mode: job.input.mode,
            }
          : { ...history?.sourceSnapshot, kind: job.kind }),
        modelRef: job.input.modelRef,
        voiceRef,
        ...(job.input.parameters === undefined ? {} : { parameters: job.input.parameters }),
        ...(typeof voiceSnapshot.name === 'string' &&
          voiceSnapshot.name.trim() && { voiceSnapshot }),
      },
      ...(workbench
        ? { context: { contextType: 'workbench' } }
        : history === undefined
          ? {}
          : { context: history.context }),
      width: null,
      height: null,
      durationSeconds: inspection.durationMs / 1000,
    },
    holders: [
      { holderType: 'audio_record', holderId: record.id, assetIds: [job.output_asset_id] },
      ...(job.kind === 'clone'
        ? [{ holderType: 'audio_job' as const, holderId: job.id, assetIds: [] }]
        : []),
    ],
  };
  const eventId = workbench || history !== undefined ? job.id : undefined;
  if (cloneUsable && voiceRef !== null)
    await enqueueAudioVoiceAssets(q, voiceRef, { event, eventId });
  else await enqueueAudioAssetEvent(q, event, eventId);
}
