import { AUDIO_VIDEO_REFERENCE, audioVideoReferenceKey } from '@mio/compute-contracts';
import { createId } from '@mio/foundation/identifiers';
import { sha256Bytes } from '@mio/foundation/hash';
import { epochMs } from '@mio/foundation/time';
import { AssetError } from '../../assets/contracts.ts';
import type { AssetObjectStore } from '../../assets/contracts.ts';
import type { AudioAssets, AudioInspector } from '../jobs/execution.ts';
import type { AudioStore } from '../jobs/store.ts';
import { publishVoiceReference, voiceReferenceAssetId } from '../jobs/video-reference.ts';
import { AudioError } from '../contracts.ts';
import { VoiceError } from './contracts.ts';

import type { Recording, OfficialPreview } from './contracts.ts';

/** Object identity comes from an already authorized row, never from the request. */
export async function readOfficialAudio(
  objects: Pick<AssetObjectStore, 'readAudio'> | undefined,
  file: Recording,
  signal = AbortSignal.timeout(30000),
) {
  if (!objects?.readAudio) throw new VoiceError(503, 'AUDIO_STORAGE_UNAVAILABLE');
  const bytes = Buffer.from(
    await objects.readAudio(file.key, file.etag, file.sizeBytes, signal).catch((error: unknown) => {
      const status = (error as { statusCode?: number } | null)?.statusCode;
      if (status === 412 || (error instanceof AssetError && error.status === 409))
        throw new VoiceError(503, 'AUDIO_INPUT_CHANGED');
      throw new VoiceError(503, 'AUDIO_STORAGE_UNAVAILABLE');
    }),
  );
  if (bytes.length !== file.sizeBytes || sha256Bytes(bytes) !== file.sha256)
    throw new VoiceError(503, 'AUDIO_INPUT_CHANGED');
  return bytes;
}

export async function prepareOfficialPreview(
  objects: Pick<AssetObjectStore, 'putAudio' | 'readAudio' | 'delete'>,
  media: Pick<AudioInspector, 'inspect'>,
  mp3: Buffer,
): Promise<OfficialPreview> {
  if (!objects.putAudio || !objects.readAudio)
    throw new VoiceError(503, 'AUDIO_STORAGE_UNAVAILABLE');
  const assetId = createId();
  const key = `mio/raw/${assetId}/${createId()}`;
  const sampleId = voiceReferenceAssetId(assetId);
  const sha256 = sha256Bytes(mp3);
  const signal = AbortSignal.timeout(120_000);
  try {
    const { etag } = await objects.putAudio(key, mp3, 'mp3', sha256, signal);
    const file = { key, etag, sha256, sizeBytes: mp3.length };
    const inspection = await media.inspect(
      {
        jobId: createId(),
        assetId,
        ...file,
        purpose: 'output',
        videoReferenceAssetId: sampleId,
        videoReferenceExpiresAt: epochMs() + AUDIO_VIDEO_REFERENCE.writeWindowMs,
      },
      signal,
    );
    const { durationMs, videoReference } = inspection;
    if (inspection.format !== 'mp3' || inspection.codec !== 'mp3' || durationMs > 300_000)
      throw new VoiceError(400, 'VOICE_PREVIEW_AUDIO_INVALID');
    const preview = { ...file, durationMs };
    if (durationMs < AUDIO_VIDEO_REFERENCE.minDurationMs) return { preview, sample: null };
    if (durationMs <= AUDIO_VIDEO_REFERENCE.maxDurationMs) return { preview, sample: preview };
    if (videoReference?.assetId !== sampleId)
      throw new VoiceError(503, 'AUDIO_PROCESSING_UNAVAILABLE');
    const sample = {
      key: audioVideoReferenceKey(sampleId),
      etag: videoReference.etag,
      sha256: videoReference.sha256,
      sizeBytes: videoReference.sizeBytes,
      durationMs: videoReference.durationMs,
    };
    await readOfficialAudio(objects, sample, signal);
    return { preview, sample };
  } catch (error) {
    // Both keys are fresh and unbound. A lost worker reply may still have written the cut.
    await Promise.allSettled(
      [key, audioVideoReferenceKey(sampleId)].map((k) =>
        objects.delete(k, AbortSignal.timeout(10000)),
      ),
    );
    if (error instanceof VoiceError) throw error;
    if (
      error instanceof AudioError &&
      ['AUDIO_INPUT_INVALID', 'AUDIO_DURATION_INVALID'].includes(error.code)
    )
      throw new VoiceError(400, 'VOICE_PREVIEW_AUDIO_INVALID');
    throw new VoiceError(503, 'AUDIO_PROCESSING_UNAVAILABLE');
  }
}

/** A sample is copied under an owner-specific ID only when a shot needs it.
 * Retries reconcile the same private object; they never resubmit synthesis. */
export async function officialVoiceReferences(
  store: AudioStore,
  assets: AudioAssets,
  objects: Pick<AssetObjectStore, 'putAudio' | 'ensureAudioPrivate' | 'head' | 'readAudio'>,
  owner: string,
  refs: readonly string[],
  signal: AbortSignal,
) {
  const missing = await store.officialSamples(owner, refs);
  for (const row of missing) {
    if (!objects.putAudio || !objects.ensureAudioPrivate)
      throw new AudioError(503, 'AUDIO_STORAGE_UNAVAILABLE');
    const assetId = voiceReferenceAssetId(row.id + '/' + row.version);
    const key = audioVideoReferenceKey(assetId);
    const { sha256, sizeBytes } = row;
    const sample = await readOfficialAudio(objects, row, signal);
    await assets.rememberObject(owner, key);
    let etag: string;
    try {
      etag = (await objects.putAudio(key, sample, 'mp3', sha256, signal)).etag;
    } catch (error) {
      if ((error as { statusCode?: number })?.statusCode !== 409) throw error;
      const current = await objects.head(key, signal);
      if (current.size !== sizeBytes || current.sha256 !== sha256)
        throw new AudioError(409, 'AUDIO_OUTPUT_MISMATCH');
      etag = current.etag;
      await assets.checkAudioPublicationIdentity({
        assetId,
        ownerId: owner,
        filename: AUDIO_VIDEO_REFERENCE.filename,
        contentType: 'audio/mpeg',
        sizeBytes,
        key,
        etag,
      });
    }
    await objects.ensureAudioPrivate(key, { etag, sizeBytes, sha256 }, signal);
    await publishVoiceReference(assets, owner, {
      assetId,
      durationMs: row.duration_ms,
      sizeBytes,
      etag,
      sha256,
    });
    const eventId = await store.bindOfficialSample(owner, row.id, row.version, assetId);
    if (eventId)
      await store.assetOutbox.deliverVoiceImports([eventId], (id, event) =>
        assets.applyAudioAssetEvent(id, event),
      );
  }
  return store.voiceReferenceAssets(owner, refs);
}
