import { crc32 } from 'node:zlib';
import { HttpError } from '@mio/foundation/errors';
import { matchesImageSignature } from '../integrations/onelink/shared/index.ts';
import { waitForObjectHead } from './contracts.ts';
import type { AssetObjectStore } from './contracts.ts';

export interface BrowserTransformProof {
  readonly rawKey: string;
  readonly size: number;
  readonly width: number;
  readonly height: number;
}

// Browser exports are private immutable uploads. Inspect the IHDR before any database write lock.
export async function inspectBrowserPng(
  objects: AssetObjectStore,
  object: { rawKey: string; size: number },
): Promise<BrowserTransformProof | null> {
  if (!objects.readPrefix) throw new HttpError(503, 'ASSET_STORAGE_UNAVAILABLE');
  const signal = AbortSignal.timeout(15_000);
  const head = await waitForObjectHead(() => objects.head(object.rawKey, signal), signal);
  if (head.size !== object.size || !head.etag) throw new HttpError(409, 'ASSET_SOURCE_CHANGED');
  const prefix = await waitForObjectHead(
    () => objects.readPrefix!(object.rawKey, head.etag, object.size, 33, signal),
    signal,
  );
  const header = Buffer.from(prefix.buffer, prefix.byteOffset, prefix.byteLength);
  if (
    header.length !== 33 ||
    !matchesImageSignature(header, 'image/png') ||
    header.readUInt32BE(8) !== 13 ||
    header.toString('ascii', 12, 16) !== 'IHDR' ||
    crc32(header.subarray(12, 29)) !== header.readUInt32BE(29)
  )
    return null;
  const width = header.readUInt32BE(16);
  const height = header.readUInt32BE(20);
  if (width < 1 || height < 1 || width > 2147483647 || height > 2147483647) return null;
  return { rawKey: object.rawKey, size: object.size, width, height };
}
