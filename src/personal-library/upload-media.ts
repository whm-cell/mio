import sharp from 'sharp';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AssetError } from '../assets/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { PERSONAL_UPLOAD_MAX_BYTES } from './contracts.ts';

/** Upload confirmation validates content, not codec tracks; audio/video never use a full read. */
export async function inspectPersonalUpload(
  objects: AssetObjectStore,
  key: string,
  contentType: string,
  declaredSize: number,
  signal: AbortSignal,
): Promise<{ etag: string; width: number | null; height: number | null }> {
  const head = await objects.head(key, signal);
  if (head.size < 1 || head.size > PERSONAL_UPLOAD_MAX_BYTES || head.size !== declaredSize)
    throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
  if (contentType === 'video/mp4' || contentType === 'audio/mpeg') {
    if (!objects.readPrefix)
      throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
    const prefix = await objects.readPrefix(key, head.etag, head.size, 4096, signal);
    const bytes = Buffer.from(prefix.buffer, prefix.byteOffset, prefix.byteLength);
    // Latin-1 preserves every byte; ASCII would mask high bits and accept forged magic.
    const valid =
      contentType === 'video/mp4'
        ? bytes.length >= 12 &&
          bytes.toString('latin1', 4, 8) === 'ftyp' &&
          bytes.readUInt32BE(0) >= 12
        : (bytes.length >= 10 && bytes.toString('latin1', 0, 3) === 'ID3') ||
          (bytes.length >= 4 &&
            bytes[0] === 0xff &&
            (bytes[1]! & 0xe0) === 0xe0 &&
            (bytes[1]! & 0x18) !== 0x08 &&
            (bytes[1]! & 0x06) !== 0 &&
            (bytes[2]! & 0xf0) !== 0 &&
            (bytes[2]! & 0xf0) !== 0xf0 &&
            (bytes[2]! & 0x0c) !== 0x0c);
    if (!valid) throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_INPUT_INVALID');
    return { etag: head.etag, width: null, height: null };
  }
  if (!objects.readImage)
    throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
  const data = await objects.readImage(key, head.etag, head.size, signal);
  if (data.byteLength !== head.size)
    throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
  // Bound both compressed input (above) and decoded pixels. A 1x1 output still forces decoding.
  const image = sharp(data, {
    failOn: 'warning',
    limitInputPixels: 40_000_000,
    sequentialRead: true,
  });
  try {
    const metadata = await image.metadata();
    if (metadata.format !== (contentType === 'image/jpeg' ? 'jpeg' : 'png'))
      throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_INPUT_INVALID');
    await image.resize(1, 1).raw().toBuffer();
    signal.throwIfAborted();
    return { etag: head.etag, width: metadata.width!, height: metadata.height! };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof AssetError) throw error;
    throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_INPUT_INVALID');
  } finally {
    image.destroy();
  }
}
