import { isUuidV4 } from '@mio/foundation/identifiers';

export type AudioReferenceSnapshot = {
  key: string;
  etag: string | null;
  sizeBytes?: number;
  filename?: string;
  contentType?: string;
};
export function isAudioRawKey(assetId: string, key: string): boolean {
  const prefix = 'mio/raw/' + assetId + '/';
  return key.startsWith(prefix) && isUuidV4(key.slice(prefix.length));
}
export function readAudioCloneSample(
  value: unknown,
): { assetId: string; expected: AudioReferenceSnapshot } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const sample = input.sample as Record<string, unknown> | null;
  if (
    input.sampleAuthorization !== true ||
    typeof input.sampleAssetId !== 'string' ||
    !isUuidV4(input.sampleAssetId) ||
    !sample ||
    typeof sample !== 'object' ||
    Array.isArray(sample) ||
    typeof sample.key !== 'string' ||
    !isAudioRawKey(input.sampleAssetId, sample.key) ||
    typeof sample.etag !== 'string' ||
    !sample.etag.length ||
    sample.etag.length > 256 ||
    /[\x00-\x1f\x7f]/.test(sample.etag) ||
    typeof sample.sizeBytes !== 'number' ||
    !Number.isSafeInteger(sample.sizeBytes) ||
    sample.sizeBytes < 1 ||
    sample.sizeBytes > 20 * 1024 * 1024 ||
    typeof sample.filename !== 'string' ||
    typeof sample.contentType !== 'string'
  )
    return null;
  const format: Record<string, string> = {
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/m4a': 'm4a',
  };
  const contentType = sample.contentType.toLowerCase();
  if (
    !format[contentType] ||
    sample.filename.split('.').at(-1)?.toLowerCase() !== format[contentType]
  )
    return null;
  return {
    assetId: input.sampleAssetId,
    expected: {
      key: sample.key,
      etag: sample.etag,
      sizeBytes: sample.sizeBytes,
      filename: sample.filename,
      contentType,
    },
  };
}
