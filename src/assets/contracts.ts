import type { Readable } from 'node:stream';
import { HttpError } from '@mio/foundation/errors';

export const MAX_ASSET_BYTES = 1024 * 1024 * 1024;
export const MAX_VISION_SOURCE_BYTES = 10 * 1024 * 1024;
export const MAX_MATERIAL_SOURCE_BYTES = 20 * 1024 * 1024;

export interface AssetPrincipal {
  userId: string;
  sessionId: string;
}

export interface AssetObjectStore {
  uploadUrl(key: string, size: number, acl?: 'private'): string;
  downloadUrl(key: string): string;
  downloadTicket?(
    key: string,
    filename: string,
    contentType: string,
  ): { downloadUrl: string; expiresAt: string };
  audioPlaybackUrl?(key: string, contentType: string): string;
  hlsSegmentUrl?(key: string, expiresIn: number): string;
  materialUrl?(key: string): string;
  head(key: string): Promise<{ size: number; etag: string; sha256?: string }>;
  readImage?(key: string, etag: string, size: number, signal: AbortSignal): Promise<Uint8Array>;
  readMedia?(key: string, etag: string, size: number, signal: AbortSignal): Promise<Uint8Array>;
  readSha256?(key: string, etag: string, size: number, signal: AbortSignal): Promise<string>;
  putImage?(
    key: string,
    bytes: Uint8Array,
    format: string,
    sha256: string,
    signal: AbortSignal,
  ): Promise<{ key: string; sizeBytes: number; sha256: string; etag: string; contentType: string }>;
  putVideo?(
    key: string,
    stream: Readable,
    sizeBytes: number,
    sha256: string,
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
  ensureAudioPrivate?(
    key: string,
    expected: { sizeBytes: number; etag: string; sha256?: string },
    signal: AbortSignal,
  ): Promise<void>;
  copy(source: string, target: string, etag: string, acl?: 'private'): Promise<void>;
  delete(key: string): Promise<void>;
}

export type AssetErrorCode =
  | 'ASSET_NOT_FOUND'
  | 'ASSET_UNAVAILABLE'
  | 'ASSET_INPUT_INVALID'
  | 'ASSET_EXPIRED'
  | 'ASSET_UPLOAD_NOT_FOUND'
  | 'ASSET_STORAGE_UNAVAILABLE'
  | 'ASSET_SIZE_MISMATCH'
  | 'ASSET_SOURCE_CHANGED'
  | 'ASSET_BUSY'
  | 'ASSET_FINALIZE_SUPERSEDED'
  | 'ASSET_UPLOAD_SCOPE_REQUIRED';

export interface VisionSource {
  readonly assetId: string;
  readonly contentType: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly data: Uint8Array;
  readonly etagDigest: string;
  readonly sourceDigest: string;
}

export interface MaterialImageSource extends VisionSource {
  readonly rawKey: string;
  readonly rawEtag: string;
  readonly size: number;
}

export class AssetError extends HttpError<AssetErrorCode> {}
