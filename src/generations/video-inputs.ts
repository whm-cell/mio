import { Pool } from 'pg';
import { MAX_ASSET_BYTES } from '../assets/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import type { VideoAssetReference } from './video-contracts.ts';
import type { VideoInputObject } from './video-execution.ts';

/** A signed reference is issued only after rechecking the persisted owner's ready asset. */
export function createVideoInputResolver(databaseURL: string, objects: AssetObjectStore) {
  const pool = new Pool({ connectionString: databaseURL, max: 2 });
  let closing: Promise<void> | undefined;
  const snapshot = async (
    ownerId: string,
    references: readonly VideoAssetReference[],
    signal: AbortSignal,
  ): Promise<VideoInputObject[]> => {
    signal.throwIfAborted();
    if (!references.length) return [];
    if (!objects.materialUrl) throw new Error('VIDEO_INPUT_UNAVAILABLE');
    const ids = [...new Set(references.map((input) => input.assetId))];
    const assets = (
      await pool.query<{
        id: string;
        raw_key: string;
        content_type: string;
        size_bytes: string;
      }>(
        `SELECT id,raw_key,content_type,size_bytes FROM mio_assets
          WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND state='ready' AND raw_key IS NOT NULL AND raw_key<>''`,
        [ownerId, ids],
      )
    ).rows;
    signal.throwIfAborted();
    const snapshots = new Map<string, VideoInputObject>();
    for (const reference of references) {
      signal.throwIfAborted();
      const asset = assets.find((item) => item.id === reference.assetId);
      if (!asset) throw new Error('VIDEO_INPUT_UNAVAILABLE');
      const type = asset.content_type.split('/')[0];
      if (!['image', 'audio', 'video'].includes(type!) || (reference.mediaType ?? 'image') !== type)
        throw new Error('VIDEO_INPUT_INVALID');
      if (snapshots.has(asset.id)) continue;
      const sizeBytes = Number(asset.size_bytes);
      if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > MAX_ASSET_BYTES)
        throw new Error('VIDEO_INPUT_INVALID');
      const actual = await objects.head(asset.raw_key);
      signal.throwIfAborted();
      if (
        actual.size !== sizeBytes ||
        typeof actual.etag !== 'string' ||
        !actual.etag ||
        actual.etag.length > 256 ||
        /[\u0000-\u001f\u007f]/.test(actual.etag)
      )
        throw new Error('VIDEO_INPUT_CHANGED');
      snapshots.set(asset.id, {
        assetId: asset.id,
        rawKey: asset.raw_key,
        contentType: asset.content_type,
        sizeBytes,
        etag: actual.etag,
      });
    }
    return [...snapshots.values()];
  };
  return {
    snapshot,
    async resolve(
      ownerId: string,
      references: readonly VideoAssetReference[],
      signal: AbortSignal,
      expected: readonly VideoInputObject[] | undefined,
    ) {
      signal.throwIfAborted();
      if (!references.length) return {};
      if (!expected || expected.length !== new Set(references.map((input) => input.assetId)).size)
        throw new Error('VIDEO_INPUT_CHANGED');
      const before = new Map(expected.map((input) => [input.assetId, input]));
      if (before.size !== expected.length) throw new Error('VIDEO_INPUT_CHANGED');
      const current = await snapshot(ownerId, references, signal);
      for (const input of current) {
        const previous = before.get(input.assetId);
        if (
          !previous ||
          previous.rawKey !== input.rawKey ||
          previous.contentType !== input.contentType ||
          previous.sizeBytes !== input.sizeBytes ||
          previous.etag !== input.etag
        )
          throw new Error('VIDEO_INPUT_CHANGED');
      }
      signal.throwIfAborted();
      return Object.fromEntries(
        current.map((input) => [input.assetId, objects.materialUrl!(input.rawKey)]),
      );
    },
    close() {
      return (closing ??= pool.end());
    },
  };
}
