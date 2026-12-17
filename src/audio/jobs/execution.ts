import { epochMs } from '@mio/foundation/time';
import { sha256Bytes } from '@mio/foundation/hash';
import { setTimeout as delay } from 'node:timers/promises';
import { createLogger } from '@mio/foundation/logging';
import { isUuidV4 } from '@mio/foundation/identifiers';
import {
  AUDIO_INSPECTION_LIMITS,
  AUDIO_VIDEO_REFERENCE,
  audioVideoReferenceKey,
} from '@mio/compute-contracts';
import type { AudioInspection, AudioInspectionInput } from '@mio/compute-contracts';
import { isProviderDispatchPolicyError } from '../../providers/contracts.ts';
import type { CustomProviderEndpoint } from '../../providers/contracts.ts';
import {
  createCustomProviderFetch,
  singleUseSubmissionFetch,
} from '../../integrations/outbound/http.ts';
import type { AssetObjectStore } from '../../assets/contracts.ts';
import type { AssetStore } from '../../assets/store.ts';
import { downloadAudio, submitAudio } from '../../integrations/onelink/audio.ts';
import { AudioError, AUDIO_SUBMIT_RESPONSE_BYTES } from '../contracts.ts';
import type { AudioAdmission } from '../contracts.ts';
import { readCloneSample } from './sample.ts';
import { publishVoiceReference, voiceReferenceAssetId } from './video-reference.ts';
import type { AudioJobRow, AudioStore } from './store.ts';

const log = createLogger('app', 'audio-jobs');

export interface AudioExecutionProvider {
  openAudioSnapshot(owner: string, snapshot: AudioAdmission): string;
  recordAudioVerification(owner: string, snapshot: AudioAdmission, evidence: string): Promise<void>;
  assertImageDispatch?(endpoint: CustomProviderEndpoint): Promise<void>;
}

export interface AudioInspector {
  inspect(input: AudioInspectionInput, signal?: AbortSignal): Promise<AudioInspection>;
  close(): Promise<void>;
}

export type AudioAssets = Pick<
  AssetStore,
  | 'owned'
  | 'publishAudio'
  | 'checkAudioPublicationIdentity'
  | 'rememberObject'
  | 'applyAudioAssetEvent'
>;

async function materialize(
  job: AudioJobRow,
  store: AudioStore,
  objects: AssetObjectStore,
  media: AudioInspector,
  assets: AudioAssets,
  download: typeof downloadAudio,
  signal: AbortSignal,
  freshSubmission: boolean,
) {
  const limit = AUDIO_INSPECTION_LIMITS.output;
  const keyPrefix = `mio/raw/${job.output_asset_id}/`;
  if (
    !isUuidV4(job.output_asset_id) ||
    !job.output_key.startsWith(keyPrefix) ||
    !isUuidV4(job.output_key.slice(keyPrefix.length))
  )
    throw new AudioError(409, 'AUDIO_OUTPUT_MISMATCH');
  let bytes: Uint8Array | null = job.output_bytes;
  if (!bytes && job.output_url) {
    bytes = await download(job.output_url, signal);
    if (!bytes.length || bytes.length > limit.maxBytes)
      throw new AudioError(400, 'AUDIO_OUTPUT_INVALID');
    await store.bytes(job, bytes);
  }
  if (!bytes?.length)
    throw new AudioError(
      503,
      job.kind === 'clone' ? 'AUDIO_AUDITION_MISSING' : 'AUDIO_OUTPUT_INVALID',
    );
  if (!objects.putAudio) throw new AudioError(503, 'AUDIO_STORAGE_UNAVAILABLE');
  const sizeBytes = bytes.byteLength;
  const sha256 = sha256Bytes(bytes);
  let head = freshSubmission
    ? undefined
    : await objects.head(job.output_key).catch((error: unknown) => {
        if ((error as { statusCode?: number } | null)?.statusCode === 404) return;
        throw new AudioError(503, 'AUDIO_STORAGE_UNAVAILABLE');
      });
  let reused = head !== undefined;
  let etag = head?.etag;
  if (!head) {
    const format = job.input.parameters?.format ?? 'mp3';
    await assets.rememberObject(job.owner_id, job.output_key);
    const uploaded = await objects
      .putAudio(job.output_key, bytes, format, sha256, signal)
      .catch((error: unknown) => {
        if (freshSubmission && (error as { statusCode?: number } | null)?.statusCode === 409)
          return;
        throw error;
      });
    if (freshSubmission && uploaded) etag = uploaded.etag;
    else {
      head = await objects.head(job.output_key);
      etag = head.etag;
      reused = uploaded === undefined;
    }
  }
  if (!etag || (head && (head.size !== sizeBytes || head.sha256 !== sha256)))
    throw new AudioError(409, 'AUDIO_OUTPUT_MISMATCH');

  signal.throwIfAborted();
  await store.stored(job, etag, sha256);
  const videoReferenceAssetId =
    job.kind === 'clone' ? voiceReferenceAssetId(job.output_asset_id) : undefined;
  const inspection =
    job.inspection ??
    (await inspectOutput(
      job,
      media,
      assets,
      videoReferenceAssetId,
      sizeBytes,
      etag,
      sha256,
      signal,
    ));
  if (
    inspection.sha256 !== sha256 ||
    inspection.sizeBytes !== sizeBytes ||
    inspection.durationMs < limit.minDurationMs ||
    inspection.durationMs > limit.maxDurationMs ||
    (job.kind === 'tts' && inspection.format !== job.input.parameters?.format) ||
    (job.kind === 'clone' && inspection.durationMs < AUDIO_VIDEO_REFERENCE.minDurationMs) ||
    inspection.format === 'm4a'
  )
    throw new AudioError(400, 'AUDIO_OUTPUT_INVALID');

  if (
    inspection.videoReference
      ? inspection.videoReference.assetId !== videoReferenceAssetId
      : videoReferenceAssetId !== undefined &&
        (inspection.format !== 'mp3' ||
          inspection.codec !== 'mp3' ||
          inspection.durationMs > AUDIO_VIDEO_REFERENCE.maxDurationMs)
  )
    throw new AudioError(503, 'AUDIO_PROCESSING_UNAVAILABLE');
  if (videoReferenceAssetId && !job.inspection) await store.inspected(job, inspection);

  // The two databases commit separately. After an interrupted publication,
  // registering the already verified file under its fixed ID is safe to repeat.
  signal.throwIfAborted();
  const publication = {
    assetId: job.output_asset_id,
    ownerId: job.owner_id,
    filename: `audio-${job.id}.${inspection.format}`,
    contentType: inspection.mimeType,
    sizeBytes,
    key: job.output_key,
    etag,
  };
  try {
    if (reused) {
      // A recovered object from before explicit ACLs may inherit its parent ACL.
      // Confirm ownership and inspected bytes before changing that exact key.
      await assets.checkAudioPublicationIdentity(publication);
      if (!objects.ensureAudioPrivate) throw new AudioError(503, 'AUDIO_STORAGE_UNAVAILABLE');
      await objects.ensureAudioPrivate(job.output_key, { sizeBytes, etag, sha256 }, signal);
    }
    await assets.publishAudio(publication);
    if (inspection.videoReference)
      await publishVoiceReference(assets, job.owner_id, inspection.videoReference);
  } catch (error) {
    if ((error as { statusCode?: number } | null)?.statusCode === 412)
      throw new AudioError(409, 'AUDIO_OUTPUT_MISMATCH');
    throw new AudioError(503, 'AUDIO_STORAGE_UNAVAILABLE');
  }
  await store.publish(job, inspection);
}

async function inspectOutput(
  job: AudioJobRow,
  media: AudioInspector,
  assets: AudioAssets,
  videoReferenceAssetId: string | undefined,
  sizeBytes: number,
  etag: string,
  sha256: string,
  signal: AbortSignal,
) {
  const expiresAt = epochMs() + AUDIO_VIDEO_REFERENCE.writeWindowMs;
  if (videoReferenceAssetId) {
    await assets.rememberObject(job.owner_id, audioVideoReferenceKey(videoReferenceAssetId));
  }
  return media.inspect(
    {
      jobId: job.id,
      assetId: job.output_asset_id,
      key: job.output_key,
      sizeBytes,
      etag,
      purpose: 'output',
      sha256,
      ...(videoReferenceAssetId
        ? { videoReferenceAssetId, videoReferenceExpiresAt: expiresAt }
        : {}),
    },
    signal,
  );
}

async function saveCheckpoint(
  store: AudioStore,
  job: AudioJobRow,
  result: Awaited<ReturnType<typeof submitAudio>>,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      await store.checkpoint(job, result);
      return;
    } catch (error) {
      if (attempt >= 2 || (error instanceof AudioError && error.code === 'AUDIO_LEASE_LOST'))
        throw error;
      // Retry only the same local checkpoint if its database acknowledgement was lost.
      await delay(50 * (attempt + 1));
    }
  }
}

export function createAudioExecution(
  store: AudioStore,
  providers: AudioExecutionProvider,
  objects: AssetObjectStore,
  media: AudioInspector,
  assets: AudioAssets,
  stop: AbortSignal,
  submit = submitAudio,
  download = downloadAudio,
) {
  return async (original: AudioJobRow) => {
    let job = original;
    const freshSubmission = original.status === 'queued';
    const signal = AbortSignal.any([stop, AbortSignal.timeout(30 * 60 * 1000)]);
    try {
      signal.throwIfAborted();
      if (freshSubmission) {
        const endpoint = job.admission.endpoint;
        if (endpoint) await providers.assertImageDispatch?.(endpoint);
        const sample =
          job.kind === 'clone'
            ? await readCloneSample(job, assets, objects, media, signal)
            : undefined;
        const apiKey = providers.openAudioSnapshot(job.owner_id, job.admission);
        signal.throwIfAborted();
        // This transition wins or loses against a cancellation atomically.
        // A reclaimed submitted row can never authorize another supplier POST.
        await store.beginSubmission(job);
        job = { ...job, status: 'submitted' };
        const outbound =
          endpoint &&
          createCustomProviderFetch({
            allowLoopback: endpoint.allowLoopback,
            timeoutMs: 180_000,
            ...(job.kind === 'tts' ? { maxResponseBytes: AUDIO_SUBMIT_RESPONSE_BYTES } : {}),
          });
        const result = await submit(
          job.admission,
          apiKey,
          {
            text: job.input.text,
            ...(job.input.parameters ? { parameters: job.input.parameters } : {}),
            ...(job.input.upstreamVoiceId ? { upstreamVoiceId: job.input.upstreamVoiceId } : {}),
            ...(sample ? { sample, voiceId: 'mio_' + job.id.replaceAll('-', '') } : {}),
          },
          AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
          outbound && job.kind === 'tts' ? singleUseSubmissionFetch(outbound) : outbound,
        );
        await saveCheckpoint(store, job, result);
        job = {
          ...job,
          status: 'materializing',
          output_bytes: result.bytes
            ? Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength)
            : null,
          output_url: result.url ?? null,
        };
        if (result.voiceId || result.bytes || result.url)
          await providers
            .recordAudioVerification(
              job.owner_id,
              job.admission,
              job.kind === 'clone'
                ? `OneLink confirmed clone (job ${job.id})`
                : `OneLink TTS returned output (job ${job.id})`,
            )
            .catch(() => {
              log.warn('AUDIO_VERIFICATION_WRITE_FAILED', { jobId: job.id });
            });
      }
      await materialize(job, store, objects, media, assets, download, signal, freshSubmission);
    } catch (error) {
      const policyError = isProviderDispatchPolicyError(error);
      const code = policyError
        ? error.code
        : error instanceof AudioError
          ? error.code
          : 'AUDIO_PROCESSING_UNAVAILABLE';
      const missingOutput = job.status === 'materializing' && !job.output_bytes && !job.output_url;
      const unknown = job.status === 'submitted' && code !== 'AUDIO_UPSTREAM_REJECTED';
      const invalidOutput =
        job.status === 'materializing' &&
        error instanceof AudioError &&
        ((error.status === 400 && code === 'AUDIO_OUTPUT_INVALID') ||
          (error.status === 409 &&
            (code === 'AUDIO_OUTPUT_MISMATCH' || code === 'AUDIO_VOICE_CONFLICT')));
      const resume =
        !policyError &&
        stop.aborted &&
        !unknown &&
        !missingOutput &&
        !invalidOutput &&
        code !== 'AUDIO_UPSTREAM_REJECTED';
      const status = unknown
        ? 'unknown'
        : job.status === 'materializing' && !missingOutput && !invalidOutput
          ? 'materializing'
          : resume && job.status === 'queued'
            ? 'queued'
            : 'failed';
      await store
        .defer(
          job,
          status,
          unknown ? 'AUDIO_SUBMIT_UNKNOWN' : resume ? null : code,
          status === 'failed' && error instanceof AudioError ? (error.publicMessage ?? null) : null,
        )
        .catch(() => {
          log.error('AUDIO_JOB_STATE_WRITE_FAILED', { jobId: job.id });
        });
    }
  };
}
