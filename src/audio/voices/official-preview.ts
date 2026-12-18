import { AUDIO_VIDEO_REFERENCE, audioVideoReferenceKey } from '@mio/compute-contracts';
import { createId } from '@mio/foundation/identifiers';
import { sha256Bytes } from '@mio/foundation/hash';
import { epochMs } from '@mio/foundation/time';
import type { AssetObjectStore } from '../../assets/contracts.ts';
import type { AudioAssets, AudioInspector } from '../jobs/execution.ts';
import type { AudioStore } from '../jobs/store.ts';
import { publishVoiceReference, voiceReferenceAssetId } from '../jobs/video-reference.ts';
import { AudioError } from '../contracts.ts';
import { VoiceError } from './contracts.ts';

/** Only private staging keys cross the existing compute boundary. Neither key is a user asset. */
export async function prepareOfficialPreview(
  objects: Pick<AssetObjectStore, 'putAudio' | 'readAudio' | 'delete'>,
  media: Pick<AudioInspector, 'inspect'>,
  mp3: Buffer,
  generationAuthorized: boolean,
) {
  if (!objects.putAudio || !objects.readAudio)
    throw new VoiceError(503, 'AUDIO_STORAGE_UNAVAILABLE');
  const assetId = createId();
  const key = `mio/raw/${assetId}/${createId()}`;
  const sampleId = voiceReferenceAssetId(assetId);
  const sha256 = sha256Bytes(mp3);
  const signal = AbortSignal.timeout(120_000);
  // Pre-register the derived key so a lost worker reply also gets cleaned up.
  const temporary = generationAuthorized ? [key, audioVideoReferenceKey(sampleId)] : [key];
  try {
    const { etag } = await objects.putAudio(key, mp3, 'mp3', sha256, signal);
    const inspection = await media.inspect(
      {
        jobId: createId(),
        assetId,
        key,
        etag,
        sha256,
        sizeBytes: mp3.length,
        purpose: 'output',
        ...(generationAuthorized
          ? {
              videoReferenceAssetId: sampleId,
              videoReferenceExpiresAt: epochMs() + AUDIO_VIDEO_REFERENCE.writeWindowMs,
            }
          : {}),
      },
      signal,
    );
    const { durationMs, videoReference } = inspection;
    if (inspection.format !== 'mp3' || inspection.codec !== 'mp3' || durationMs > 300_000)
      throw new VoiceError(400, 'VOICE_PREVIEW_AUDIO_INVALID');
    if (!generationAuthorized || durationMs < AUDIO_VIDEO_REFERENCE.minDurationMs)
      return { sample: null, durationMs: null };
    if (durationMs <= AUDIO_VIDEO_REFERENCE.maxDurationMs) return { sample: mp3, durationMs };
    if (videoReference?.assetId !== sampleId)
      throw new VoiceError(503, 'AUDIO_PROCESSING_UNAVAILABLE');
    const sample = Buffer.from(
      await objects.readAudio(
        audioVideoReferenceKey(sampleId),
        videoReference.etag,
        videoReference.sizeBytes,
        signal,
      ),
    );
    if (sha256Bytes(sample) !== videoReference.sha256)
      throw new VoiceError(503, 'AUDIO_INPUT_CHANGED');
    return { sample, durationMs: videoReference.durationMs };
  } catch (error) {
    if (error instanceof VoiceError) throw error;
    if (
      error instanceof AudioError &&
      ['AUDIO_INPUT_INVALID', 'AUDIO_DURATION_INVALID'].includes(error.code)
    )
      throw new VoiceError(400, 'VOICE_PREVIEW_AUDIO_INVALID');
    throw new VoiceError(503, 'AUDIO_PROCESSING_UNAVAILABLE');
  } finally {
    const removed = await Promise.allSettled(
      temporary.map((k) => objects.delete(k, AbortSignal.timeout(10000))),
    );
    if (removed.some((r) => r.status === 'rejected'))
      throw new VoiceError(503, 'AUDIO_STORAGE_UNAVAILABLE');
  }
}

/** A sample is copied under an owner-specific ID only when a shot needs it.
 * Retries reconcile the same private object; they never resubmit synthesis. */
export async function officialVoiceReferences(
  store: AudioStore,
  assets: AudioAssets,
  objects: Pick<AssetObjectStore, 'putAudio' | 'ensureAudioPrivate' | 'head'>,
  owner: string,
  refs: readonly string[],
  signal: AbortSignal,
) {
  // Each row carries MP3 bytes. An episode may contain many distinct speakers.
  for (let i = 0; i < refs.length; i += 8) {
    const missing = await store.officialSamples(owner, refs.slice(i, i + 8));
    for (const row of missing) {
      if (!objects.putAudio || !objects.ensureAudioPrivate)
        throw new AudioError(503, 'AUDIO_STORAGE_UNAVAILABLE');
      const assetId = voiceReferenceAssetId(row.id + '/' + row.version);
      const key = audioVideoReferenceKey(assetId);
      const sha256 = sha256Bytes(row.sample);
      const sizeBytes = row.sample.length;
      await assets.rememberObject(owner, key);
      let etag: string;
      try {
        etag = (await objects.putAudio(key, row.sample, 'mp3', sha256, signal)).etag;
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
  }
  return store.voiceReferenceAssets(owner, refs);
}
