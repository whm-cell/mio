import { canonicalStoredMime, mediaFormat } from './media-formats.ts';
import { createAvatarOperations } from './avatar.ts';
import { createOwnerWork } from '../account-deletion/owner-work.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import { createId, isUuidV4 } from '@mio/foundation/identifiers';
import { sha256Bytes, sha256Utf8 } from '@mio/foundation/hash';
import { HLS_PLAYLIST_CONTENT_TYPE } from '../compute/media/hls.ts';
import { isValidImageAssetObjectKey } from '../generations/image/contracts.ts';
import { assertUploadedImageSignature } from './image-signature.ts';
import {
  AssetError,
  DIRECT_UPLOAD_HEADERS,
  isUploadRawKey,
  MAX_ASSET_BYTES,
  MAX_VISION_SOURCE_BYTES,
  MAX_MATERIAL_SOURCE_BYTES,
  MAX_MATERIAL_VIDEO_SOURCE_BYTES,
} from './contracts.ts';
import type {
  AssetObjectStore,
  AssetPrincipal,
  VisionSource,
  MaterialSource,
  MaterialSourceIdentity,
} from './contracts.ts';
import type { AssetRow, AssetStore } from './store.ts';

const log = createLogger('app', 'assets');

function view(row: AssetRow, objects: AssetObjectStore) {
  const rawKey = row.state === 'ready' ? row.raw_key : null;
  const hlsObject =
    rawKey?.startsWith('mio/media/') &&
    [HLS_PLAYLIST_CONTENT_TYPE, 'video/mp2t'].includes(row.content_type);
  return {
    assetId: row.id,
    status: row.state !== 'ready' && row.upload_expired ? 'expired' : row.state,
    filename: row.filename,
    contentType: row.content_type,
    size: Number(row.size_bytes),
    createdAt: row.created_at.toISOString(),
    ...(rawKey && !hlsObject ? { downloadUrl: objects.downloadUrl(rawKey) } : {}),
    ...(rawKey &&
    objects.audioPlaybackUrl &&
    mediaFormat(canonicalStoredMime(row.content_type))?.previewMode === 'audio-inline'
      ? { playbackUrl: objects.audioPlaybackUrl(rawKey, row.content_type) }
      : {}),
  };
}

function statusCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('statusCode' in error)) return;
  return typeof error.statusCode === 'number' ? error.statusCode : undefined;
}

/** Serial cleanup bounds each pass and deletes only stored, expired upload keys. */
export function createAssetService(
  store: AssetStore,
  objects: AssetObjectStore,
  onVideoReady?: () => void,
) {
  const present = async (
    row: AssetRow,
  ): Promise<
    ReturnType<typeof view> & {
      derivatives?: Awaited<ReturnType<AssetStore['derivativeView']>>;
    }
  > => {
    const base = view(row, objects);
    if (
      row.state !== 'ready' ||
      !row.raw_key?.startsWith(`mio/raw/${row.id}/`) ||
      !row.content_type.toLowerCase().startsWith('video/')
    )
      return base;
    return {
      ...base,
      ...(row.asset_kind === 'original' && objects.originalUrl
        ? { playbackUrl: objects.originalUrl(row.raw_key, row.content_type) }
        : {}),
      derivatives: await store.derivativeView(row.id, row.owner_id),
    };
  };
  const active = new Set<Promise<unknown>>();
  const ownerWork = createOwnerWork((owner) => store.accountClosed(owner));
  const stop = new AbortController();
  let cleanup: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let stopping = false;
  const admit = <T>(work: () => Promise<T>): Promise<T> => {
    if (stopping) throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
    const action = work();
    active.add(action);
    void action.then(
      () => active.delete(action),
      () => active.delete(action),
    );
    return action;
  };
  // Keep a bounded wait for object calls, including adapters that ignore cancellation.
  const waitObject = <T>(start: () => Promise<T>, signal = stop.signal): Promise<T> => {
    if (signal.aborted)
      return Promise.reject(new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE'));
    return new Promise<T>((resolve, reject) => {
      const finish = () => {
        clearTimeout(deadline);
        signal.removeEventListener('abort', abort);
      };
      const abort = () => {
        finish();
        reject(new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE'));
      };
      const deadline = setTimeout(() => {
        finish();
        reject(new Error('ASSET_OBJECT_TIMEOUT'));
      }, 180_000);
      signal.addEventListener('abort', abort, { once: true });
      Promise.resolve()
        .then(start)
        .then(
          (value) => {
            finish();
            resolve(value);
          },
          (error: unknown) => {
            finish();
            reject(error);
          },
        );
    });
  };
  const sourceSignal = (signal: AbortSignal) =>
    AbortSignal.any([signal, stop.signal, AbortSignal.timeout(60_000)]);
  const sourceSize = (row: AssetRow, maxBytes: number) => {
    const size = Number(row.size_bytes);
    if (!Number.isSafeInteger(size) || size < 1 || size > maxBytes)
      throw new AssetError(HTTP_STATUS.BAD_REQUEST, 'ASSET_INPUT_INVALID');
    return size;
  };
  const sourceHead = async (rawKey: string, size: number, signal: AbortSignal) => {
    const head = await waitObject(() => objects.head(rawKey), signal);
    signal.throwIfAborted();
    if (
      head.size !== size ||
      !head.etag ||
      head.etag.length > 256 ||
      /[\x00-\x1f\x7f]/.test(head.etag)
    )
      throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
    return head;
  };
  const sourceReadFailure = async (error: unknown, row: AssetRow): Promise<never> => {
    if (error instanceof AssetError) throw error;
    const status = statusCode(error);
    if (status === 412) throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
    if (status === 404) await store.owned(row.id, row.owner_id);
    throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
  };
  const readOwnedImage = async (
    row: AssetRow,
    maxBytes: number,
    expected: { etagDigest: string; sourceDigest: string } | undefined,
    signal: AbortSignal,
  ): Promise<MaterialSourceIdentity & VisionSource> => {
    const { id, owner_id, raw_key } = row;
    const contentType = row.content_type.toLowerCase();
    if (row.state !== 'ready' || !raw_key || !isValidImageAssetObjectKey(id, raw_key, contentType))
      throw new AssetError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
    const size = sourceSize(row, maxBytes);
    const { readImage } = objects;
    if (!readImage)
      throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
    try {
      const head = await sourceHead(raw_key, size, signal);
      const etagDigest = sha256Utf8(head.etag);
      if (expected && expected.etagDigest !== etagDigest)
        throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
      const data = await waitObject(
        () => readImage.call(objects, raw_key, head.etag, size, signal),
        signal,
      );
      signal.throwIfAborted();
      if (data.byteLength !== size)
        throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
      const sourceDigest = sha256Bytes(data);
      if (expected && expected.sourceDigest !== sourceDigest)
        throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
      const current = await store.owned(id, owner_id);
      if (
        current.state !== 'ready' ||
        current.raw_key !== raw_key ||
        current.size_bytes !== row.size_bytes ||
        current.content_type !== row.content_type
      )
        throw new AssetError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
      return {
        rawKey: raw_key,
        rawEtag: head.etag,
        size,
        assetId: id,
        contentType: contentType as VisionSource['contentType'],
        data,
        etagDigest,
        sourceDigest,
      };
    } catch (error) {
      return sourceReadFailure(error, row);
    }
  };
  const avatars = createAvatarOperations(store, objects, stop.signal);
  let cleanupCursor: { expires_at: string; id: string } | undefined;
  const clean = () => {
    if (stopping) return Promise.resolve();
    if (cleanup) return cleanup;
    cleanup = (async () => {
      const rows = await store.expiredStaging(cleanupCursor);
      if (!rows.length) cleanupCursor = undefined;
      for (const row of rows) {
        if (stopping) break;
        cleanupCursor = { expires_at: row.expires_at, id: row.id };
        try {
          const parts = row.staging_key.split('/');
          const retiredVideo =
            row.owner_closed &&
            parts.length === 6 &&
            parts[0] === 'mio' &&
            parts[1] === 'staging' &&
            parts[2] === 'video' &&
            isUuidV4(parts[3]!) &&
            /^(?:[0-9]|1[0-5])$/.test(parts[4]!) &&
            parts[5]!.endsWith('.media') &&
            isUuidV4(parts[5]!.slice(0, -6));
          const directUpload = row.raw_key === null && isUploadRawKey(row.id, row.staging_key);
          const legacyStaging =
            row.staging_key === `mio/staging/${row.id}` && row.raw_key !== row.staging_key;
          if (!directUpload && !legacyStaging && !retiredVideo) {
            log.error('ASSET_STAGING_KEY_INVALID');
            continue;
          }
          await waitObject(() => objects.delete(row.staging_key, stop.signal));
          stop.signal.throwIfAborted();
          await store.stagingDeleted(row.id, row.staging_key);
        } catch {
          log.error('ASSET_STAGING_CLEANUP_FAILED');
        }
      }
    })().finally(() => {
      cleanup = undefined;
    });
    return cleanup;
  };
  const timer = setInterval(
    () => void clean().catch(() => log.error('ASSET_CLEANUP_FAILED')),
    60_000,
  );
  timer.unref();
  void clean().catch(() => log.error('ASSET_CLEANUP_FAILED'));

  async function publicAsset(ownerId: string, id: string) {
    const row = await store.owned(id, ownerId);
    if (row.asset_kind === 'derived' && row.content_type === 'application/zip')
      throw new AssetError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
    return row;
  }

  return {
    drainAccount: (owner: string) => ownerWork.drain(owner),
    cleanup: clean,
    async verifyAvatar(actor: AssetPrincipal, id: string) {
      try {
        return await admit(() => avatars.verifyAvatar(actor, id));
      } catch {
        return 'unavailable' as const;
      }
    },
    async avatarUrl(actor: AssetPrincipal, id: string) {
      return admit(() => avatars.avatarUrl(actor, id));
    },
    normalizeAvatar(actor: AssetPrincipal, sourceId: string) {
      return admit(() =>
        ownerWork.run(actor.userId, () => avatars.normalizeAvatar(actor, sourceId)),
      );
    },
    create(
      actor: AssetPrincipal,
      filename: string,
      contentType: string,
      size: number,
      uploadLease?: string,
    ) {
      return admit(async () => {
        if (
          !filename.trim() ||
          Buffer.byteLength(filename) > 255 ||
          /[\x00-\x1f\x7f]/.test(filename) ||
          !/^[\w.+-]+\/[\w.+-]+$/.test(contentType) ||
          contentType.length > 127 ||
          !Number.isSafeInteger(size) ||
          size < 1 ||
          size > MAX_ASSET_BYTES
        )
          throw new AssetError(HTTP_STATUS.BAD_REQUEST, 'ASSET_INPUT_INVALID');
        const id = createId();
        const row = await store.create(id, actor.userId, filename, contentType, size, uploadLease);
        if (!isUploadRawKey(id, row.staging_key))
          throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
        if (stop.signal.aborted)
          throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
        return {
          assetId: id,
          uploadUrl: objects.uploadUrl(row.staging_key, size),
          expiresIn: 300,
          uploadHeaders: { ...DIRECT_UPLOAD_HEADERS },
        };
      });
    },
    get(actor: AssetPrincipal, id: string) {
      return admit(async () => {
        const row = await publicAsset(actor.userId, id);
        if (stop.signal.aborted)
          throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
        return present(row);
      });
    },
    readVisionSource(
      ownerId: string,
      id: string,
      expected: { etagDigest: string; sourceDigest: string } | undefined,
      signal: AbortSignal,
      allowedInputImageTypes?: readonly string[],
    ): Promise<VisionSource> {
      return admit(async () => {
        const combined = sourceSignal(signal);
        combined.throwIfAborted();
        const row = await store.owned(id, ownerId);
        // Check the original MIME before object I/O and preview normalization.
        if (
          row.state === 'ready' &&
          allowedInputImageTypes &&
          !allowedInputImageTypes.includes(row.content_type.toLowerCase())
        )
          throw new AssetError(HTTP_STATUS.BAD_REQUEST, 'ASSET_INPUT_INVALID');
        const {
          rawKey: _key,
          rawEtag: _etag,
          size: _size,
          ...source
        } = await readOwnedImage(row, MAX_VISION_SOURCE_BYTES, expected, combined);
        void _key;
        void _etag;
        void _size;
        return source;
      });
    },
    readMaterialSource(ownerId: string, id: string, signal: AbortSignal): Promise<MaterialSource> {
      return admit(async () => {
        const combined = sourceSignal(signal);
        combined.throwIfAborted();
        const row = await store.owned(id, ownerId);
        const { raw_key: rawKey, content_type: contentType } = row;
        if (row.state !== 'ready' || !rawKey)
          throw new AssetError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
        if (
          contentType === 'image/jpeg' ||
          contentType === 'image/png' ||
          contentType === 'image/webp'
        )
          return readOwnedImage(row, MAX_MATERIAL_SOURCE_BYTES, undefined, combined);
        if (contentType !== 'video/mp4' && contentType !== 'video/quicktime')
          throw new AssetError(HTTP_STATUS.BAD_REQUEST, 'ASSET_INPUT_INVALID');
        const size = sourceSize(row, MAX_MATERIAL_VIDEO_SOURCE_BYTES);
        const { readPrefix } = objects;
        if (!readPrefix)
          throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
        try {
          const head = await sourceHead(rawKey, size, combined);
          // A one-byte object cannot contain a signature or serve a proper COS subrange.
          const prefix =
            size === 1
              ? new Uint8Array()
              : await waitObject(
                  () => readPrefix.call(objects, rawKey, head.etag, size, 1024, combined),
                  combined,
                );
          combined.throwIfAborted();
          return { assetId: id, rawKey, rawEtag: head.etag, size, contentType, prefix };
        } catch (error) {
          return sourceReadFailure(error, row);
        }
      });
    },
    materialUrl(
      ownerId: string,
      source: MaterialSourceIdentity,
      signal: AbortSignal,
    ): Promise<string> {
      return admit(async () => {
        signal.throwIfAborted();
        const row = await store.owned(source.assetId, ownerId);
        if (
          row.state !== 'ready' ||
          row.raw_key !== source.rawKey ||
          Number(row.size_bytes) !== source.size ||
          row.content_type !== source.contentType
        )
          throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
        if (!objects.materialUrl)
          throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
        const combined = sourceSignal(signal);
        const head = await waitObject(() => objects.head(source.rawKey), combined);
        if (head.etag !== source.rawEtag || head.size !== source.size)
          throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
        combined.throwIfAborted();
        return objects.materialUrl(source.rawKey);
      });
    },
    complete(actor: AssetPrincipal, id: string) {
      return admit(() =>
        ownerWork.run(actor.userId, async () => {
          let row = await publicAsset(actor.userId, id);
          if (stop.signal.aborted)
            throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
          if (row.state === 'ready') return present(row);
          if (row.personal_upload)
            throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_INPUT_INVALID');
          if (row.state === 'expired' || row.upload_expired)
            throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_EXPIRED');
          const objectKey = row.staging_key;
          if (!isUploadRawKey(id, objectKey))
            throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
          let head: { size: number; etag: string };
          try {
            head = await waitObject(() => objects.head(objectKey, stop.signal));
          } catch (error) {
            if (error instanceof AssetError) throw error;
            if (statusCode(error) === 404)
              throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_UPLOAD_NOT_FOUND');
            throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
          }
          if (head.size !== Number(row.size_bytes) || head.size > MAX_ASSET_BYTES)
            throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
          if (!head.etag || head.etag.length > 256 || /[\x00-\x1f\x7f]/.test(head.etag))
            throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
          if (row.source_etag && row.source_etag !== head.etag)
            throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
          await assertUploadedImageSignature(
            objects,
            objectKey,
            head.etag,
            head.size,
            row.content_type,
            stop.signal,
          );
          const lease = createId();
          const claimed = await store.claim(id, actor.userId, head.etag, lease);
          if (!claimed) {
            row = await store.owned(id, actor.userId);
            if (row.state === 'ready') return present(row);
            if (row.upload_expired || row.state === 'expired')
              throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_EXPIRED');
            if (row.source_etag && row.source_etag !== head.etag)
              throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
            throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_BUSY');
          }
          if (claimed.staging_key !== objectKey) {
            await store.release(id, lease).catch(() => {});
            throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
          }
          if (stop.signal.aborted) {
            await store.release(id, lease).catch(() => {});
            throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
          }
          const saved = await store.commit(id, actor.userId, lease, objectKey, onVideoReady);
          if (saved) {
            if (saved.content_type.toLowerCase().startsWith('image/'))
              await store.thumbnailForUpload(objects, saved, head, stop.signal);
            return present(saved);
          }
          row = await store.owned(id, actor.userId);
          if (row.state === 'ready') return present(row);
          if (row.state === 'expired' || row.upload_expired)
            throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_EXPIRED');
          throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_FINALIZE_SUPERSEDED');
        }),
      );
    },
    clean,
    close(): Promise<void> {
      if (closing) return closing;
      stopping = true;
      clearInterval(timer);
      closing = (async () => {
        const deadline = setTimeout(() => stop.abort(), 5000);
        try {
          await Promise.allSettled([...active, ...(cleanup ? [cleanup] : [])]);
        } finally {
          clearTimeout(deadline);
          await store.close();
        }
      })();
      return closing;
    },
  };
}
