import { HTTP_STATUS } from '@mio/foundation/http-status';
import { matchesImageSignature } from '../integrations/onelink/shared/index.ts';
import { AssetError } from './contracts.ts';
import type { AssetObjectStore } from './contracts.ts';

const SIGNED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
type SignedImageType = (typeof SIGNED_IMAGE_TYPES)[number];

function signedImageType(contentType: string): SignedImageType | undefined {
  const value = contentType.toLowerCase();
  return SIGNED_IMAGE_TYPES.find((type) => type === value);
}

/** Reject PNG/JPEG/WebP uploads whose stored bytes do not match the declared MIME. */
export async function assertUploadedImageSignature(
  objects: AssetObjectStore,
  key: string,
  etag: string,
  size: number,
  contentType: string,
  signal: AbortSignal,
): Promise<void> {
  const type = signedImageType(contentType);
  if (!type) return;
  const { readPrefix } = objects;
  if (!readPrefix)
    throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
  if (size < 2) throw new AssetError(HTTP_STATUS.BAD_REQUEST, 'ASSET_INPUT_INVALID');
  let prefix: Uint8Array;
  try {
    prefix = await readPrefix.call(objects, key, etag, size, 12, signal);
  } catch (error) {
    if (error instanceof AssetError) throw error;
    throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
  }
  if (!matchesImageSignature(prefix, type))
    throw new AssetError(HTTP_STATUS.BAD_REQUEST, 'ASSET_INPUT_INVALID');
}
