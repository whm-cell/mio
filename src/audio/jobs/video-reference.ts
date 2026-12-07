import { AUDIO_VIDEO_REFERENCE, audioVideoReferenceKey } from '@mio/compute-contracts';
import type { AudioInspection, AudioVideoReference } from '@mio/compute-contracts';
import { sha256Utf8 } from '@mio/foundation/hash';
import type { AssetStore } from '../../assets/store.ts';

export function voiceReferenceAssetId(previewAssetId: string): string {
  const hex = sha256Utf8('mio:voice-reference:v1:' + previewAssetId);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    '4' + hex.slice(13, 16),
    '8' + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join('-');
}

export function voiceReferenceForInspection(previewAssetId: string, inspection: AudioInspection) {
  const { minDurationMs, maxDurationMs } = AUDIO_VIDEO_REFERENCE;
  if (inspection.videoReference) return inspection.videoReference;
  if (
    inspection.format === 'mp3' &&
    inspection.codec === 'mp3' &&
    inspection.durationMs >= minDurationMs &&
    inspection.durationMs <= maxDurationMs
  )
    return { assetId: previewAssetId, durationMs: inspection.durationMs };
  return null;
}

export async function publishVoiceReference(
  assets: Pick<AssetStore, 'publishAudio'>,
  ownerId: string,
  reference: AudioVideoReference,
) {
  await assets.publishAudio({
    assetId: reference.assetId,
    ownerId,
    filename: AUDIO_VIDEO_REFERENCE.filename,
    contentType: 'audio/mpeg',
    sizeBytes: reference.sizeBytes,
    key: audioVideoReferenceKey(reference.assetId),
    etag: reference.etag,
    assetKind: 'derived',
    storageClass: 'internal',
  });
}
