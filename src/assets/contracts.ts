import type { Readable } from 'node:stream';
import { HttpError } from '@mio/foundation/errors';
import { isUuidV4 } from '@mio/foundation/identifiers';

export const MAX_ASSET_BYTES = 1024 * 1024 * 1024;
export const MAX_VISION_SOURCE_BYTES = 10 * 1024 * 1024;
export const MAX_MATERIAL_SOURCE_BYTES = 20 * 1024 * 1024;
export const MAX_MATERIAL_VIDEO_SOURCE_BYTES = 50 * 1024 * 1024;

export const DIRECT_UPLOAD_HEADERS = {
  'x-cos-acl': 'private',
  'x-cos-forbid-overwrite': 'true',
} as const;

export function isUploadRawKey(id: string, key: string | null): key is string {
  const prefix = `mio/raw/${id}/`;
  return key !== null && key.startsWith(prefix) && isUuidV4(key.slice(prefix.length));
}

/** Known original file extensions, independent of a user-supplied filename. */
const extensions = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
  ['video/mp4', 'mp4'],
  ['video/webm', 'webm'],
  ['video/quicktime', 'mov'],
  ['audio/mpeg', 'mp3'],
  ['audio/mp3', 'mp3'],
  ['audio/wav', 'wav'],
  ['audio/x-wav', 'wav'],
  ['audio/flac', 'flac'],
  ['audio/mp4', 'm4a'],
  ['audio/x-m4a', 'm4a'],
  ['audio/m4a', 'm4a'],
  ['audio/aac', 'aac'],
  ['audio/ogg', 'ogg'],
]);

export function mediaExtension(contentType: string): string | undefined {
  return extensions.get(contentType.toLowerCase());
}

export interface AssetPrincipal {
  userId: string;
  sessionId: string;
}

export function validObjectETag(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !/[\x00-\x20\x7f]/.test(value)
  );
}

export interface AssetObjectStore {
  hasPendingWrites?(key: string): boolean;
  archiveAccountDeletion?(
    value: { userId: string; finalizedAt: string },
    signal: AbortSignal,
  ): Promise<void>;
  accountDeletionTombstones?(
    signal: AbortSignal,
  ): AsyncIterable<{ userId: string; finalizedAt: string }>;
  uploadUrl(key: string, size: number): string;
  downloadUrl(key: string, filename?: string): string;
  originalUrl?(key: string, contentType: string): string;
  avatarInlineUrl?(key: string, contentType: string): string;
  audioPlaybackUrl?(key: string, contentType: string): string;
  hlsSegmentUrl?(key: string, expiresIn: number): string;
  materialUrl?(key: string): string;
  head(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ size: number; etag: string; sha256?: string; crc64?: string; contentType?: string }>;
  readImage?(key: string, etag: string, size: number, signal: AbortSignal): Promise<Uint8Array>;
  readMedia?(key: string, etag: string, size: number, signal: AbortSignal): Promise<Uint8Array>;
  /** Read at most maxBytes under the given ETag and verify the range against the object size. */
  readPrefix?(
    key: string,
    etag: string,
    size: number,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<Uint8Array>;
  putImage?(
    key: string,
    bytes: Uint8Array,
    format: string,
    sha256: string,
    signal: AbortSignal,
    acl?: 'private',
  ): Promise<{ key: string; sizeBytes: number; sha256: string; etag: string; contentType: string }>;
  putVideo?(
    key: string,
    stream: Readable,
    sizeBytes: number,
    sha256: string,
    contentMd5: string,
    signal: AbortSignal,
  ): Promise<{ key: string; sizeBytes: number; sha256: string; etag: string; contentType: string }>;
  readAudio?(key: string, etag: string, size: number, signal: AbortSignal): Promise<Uint8Array>;
  putAudio?(
    key: string,
    bytes: Uint8Array,
    format: string,
    sha256: string,
    signal: AbortSignal,
  ): Promise<{ key: string; sizeBytes: number; sha256: string; etag: string; contentType: string }>;
  putArchive?(
    key: string,
    bytes: Uint8Array,
    sha256: string,
    signal: AbortSignal,
  ): Promise<{ key: string; sizeBytes: number; sha256: string; etag: string; contentType: string }>;
  ensureAudioPrivate?(
    key: string,
    expected: { sizeBytes: number; etag: string; sha256?: string },
    signal: AbortSignal,
  ): Promise<void>;
  copy(
    source: string,
    target: string,
    etag: string,
    acl: 'private' | undefined,
    options: { signal: AbortSignal } & (
      | { contentType: string; sha256: string }
      | { contentType: string; sha256?: never }
      | { contentType?: never; sha256?: never }
    ),
  ): Promise<{ etag: string } | void>;
  delete(key: string, signal: AbortSignal): Promise<void>;
}

/** Bound caller wait even when a HEAD implementation ignores the optional signal. */
export async function waitForObjectHead<T>(
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return read();
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    const pending = Promise.resolve().then(() => {
      signal.throwIfAborted();
      return read();
    });
    const result = await Promise.race([pending, aborted.promise]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export type AssetErrorCode =
  | 'ASSET_NOT_FOUND'
  | 'ASSET_NOT_READY'
  | 'ASSET_UNAVAILABLE'
  | 'ASSET_INPUT_INVALID'
  | 'ASSET_EXPIRED'
  | 'ASSET_UPLOAD_NOT_FOUND'
  | 'ASSET_STORAGE_UNAVAILABLE'
  | 'ASSET_SIZE_MISMATCH'
  | 'ASSET_SOURCE_CHANGED'
  | 'ASSET_BUSY'
  | 'ASSET_FINALIZE_SUPERSEDED'
  | 'ASSET_CANCELLED';

export interface VisionSource {
  readonly assetId: string;
  readonly contentType: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly data: Uint8Array;
  readonly etagDigest: string;
  readonly sourceDigest: string;
}

export interface MaterialSourceIdentity {
  readonly assetId: string;
  readonly rawKey: string;
  readonly rawEtag: string;
  readonly size: number;
  readonly contentType: string;
}

export type MaterialSource =
  | (MaterialSourceIdentity & VisionSource)
  | (MaterialSourceIdentity & {
      readonly contentType: 'video/mp4' | 'video/quicktime';
      readonly prefix: Uint8Array;
    });

export class AssetError extends HttpError<AssetErrorCode> {}
