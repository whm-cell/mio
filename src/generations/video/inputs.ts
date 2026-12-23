import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AssetError, MAX_ASSET_BYTES, waitForObjectHead } from '../../assets/contracts.ts';
import type { AssetObjectStore } from '../../assets/contracts.ts';
import { canonicalStoredMime } from '../../assets/media-formats.ts';
import type { InputMediaFormats } from '../../assets/media-formats.ts';
import type { AssetStore } from '../../assets/store.ts';
import { GenerationError } from '../errors.ts';
import { readGenerationReferences } from '../reference-reads.ts';
import type { VideoAssetReference } from './contracts.ts';
import type { VideoJobCommand } from './execution.ts';
import { matchesVideoInputFormat } from './input-format.ts';

const MAX_SIGNATURE_BYTES = 1024;

async function objectReadFailure(
  error: unknown,
  signal: AbortSignal,
  stillAvailable: () => Promise<boolean>,
  conditional = false,
): Promise<never> {
  signal.throwIfAborted();
  const status = (error as { statusCode?: number } | null)?.statusCode;
  if (status === HTTP_STATUS.NOT_FOUND) {
    const available = await stillAvailable();
    signal.throwIfAborted();
    if (!available) throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  }
  // COS can lose the object, refuse If-Match or find the known range unsatisfiable.
  if (
    status === HTTP_STATUS.NOT_FOUND ||
    (conditional &&
      (status === 412 ||
        status === 416 ||
        (error instanceof AssetError && error.status === HTTP_STATUS.CONFLICT)))
  )
    throw new GenerationError(HTTP_STATUS.CONFLICT, 'VIDEO_INPUT_CHANGED');
  throw error;
}

/** Resolve only ready objects owned by the requesting user. Sign after all checks pass. */
export function createVideoInputResolver(
  store: Pick<AssetStore, 'readyOwned'>,
  objects: AssetObjectStore,
) {
  const inspect = async (
    ownerId: string,
    references: readonly VideoAssetReference[],
    signal: AbortSignal,
    allowedInputMedia: InputMediaFormats | null,
    expected?: VideoJobCommand['inputObjects'],
  ): Promise<NonNullable<VideoJobCommand['inputObjects']>> => {
    if (!references.length) return {};
    signal.throwIfAborted();
    const ids = new Set(references.map((input) => input.assetId));
    const assets = await store.readyOwned(ownerId, [...ids]);
    signal.throwIfAborted();
    const byId = new Map(
      assets.map((asset) => [
        asset.id,
        { ...asset, content_type: canonicalStoredMime(asset.content_type) },
      ]),
    );
    const reads: {
      id: string;
      key: string;
      contentType: string;
      mediaLabel: string;
      size: number;
      etag: string | null;
    }[] = [];
    // Complete local checks in request order before issuing any COS request.
    for (const reference of references) {
      const asset = byId.get(reference.assetId);
      if (!asset) throw new GenerationError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
      const mediaType = reference.mediaType ?? 'image';
      const mediaLabel = mediaType === 'image' ? '图片' : mediaType === 'video' ? '视频' : '音频';
      if (
        allowedInputMedia === null
          ? !asset.content_type.startsWith(`${mediaType}/`)
          : !allowedInputMedia[mediaType].includes(asset.content_type)
      )
        throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_INPUT_INVALID', undefined, {
          publicMessage: `参考${mediaLabel}格式（${asset.content_type}）不受当前模型支持`,
        });
      if (!ids.delete(asset.id)) continue;
      const frozen = expected?.[asset.id];
      const size = Number(asset.size_bytes);
      if (
        size < 1 ||
        size > MAX_ASSET_BYTES ||
        (expected &&
          (frozen?.key !== asset.raw_key || (asset.raw_etag && asset.raw_etag !== frozen.etag)))
      )
        throw new GenerationError(HTTP_STATUS.CONFLICT, 'VIDEO_INPUT_CHANGED');
      reads.push({
        id: asset.id,
        key: asset.raw_key,
        contentType: asset.content_type,
        mediaLabel,
        size,
        etag: expected ? frozen!.etag : asset.raw_etag,
      });
    }
    if (!objects.materialUrl || !objects.readPrefix)
      throw new GenerationError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'VIDEO_UNAVAILABLE');
    const identities = await readGenerationReferences(
      reads,
      async ({ id, key, size, etag: known, contentType, mediaLabel }) => {
        signal.throwIfAborted();
        let etag = known;
        const stillAvailable = async () => (await store.readyOwned(ownerId, [id])).length !== 0;
        if (!etag || size < 2) {
          const head = await waitForObjectHead(() => objects.head(key, signal), signal).catch(
            (error: unknown) => objectReadFailure(error, signal, stillAvailable),
          );
          signal.throwIfAborted();
          if (head.size !== size || !head.etag || (etag && etag !== head.etag))
            throw new GenerationError(HTTP_STATUS.CONFLICT, 'VIDEO_INPUT_CHANGED');
          etag = head.etag;
        }
        const bytes =
          size < 2
            ? undefined
            : await objects.readPrefix!(key, etag, size, MAX_SIGNATURE_BYTES, signal).catch(
                (error: unknown) => objectReadFailure(error, signal, stillAvailable, true),
              );
        signal.throwIfAborted();
        if (!bytes || !matchesVideoInputFormat(bytes, contentType))
          throw new GenerationError(HTTP_STATUS.BAD_REQUEST, 'VIDEO_INPUT_INVALID', undefined, {
            publicMessage: `参考${mediaLabel}文件内容与格式不匹配或已损坏，请重新上传`,
          });
        return [id, { key, etag }] as const;
      },
    );
    return Object.fromEntries(identities);
  };
  return {
    inspect,
    async resolve(
      ownerId: string,
      references: readonly VideoAssetReference[],
      signal: AbortSignal,
      expected?: VideoJobCommand['inputObjects'],
    ) {
      // Dispatch verifies frozen identities and signatures without re-applying live admission policy.
      const identities = await inspect(ownerId, references, signal, null, expected);
      signal.throwIfAborted();
      return Object.fromEntries(
        Object.entries(identities).map(([id, { key }]) => [id, objects.materialUrl!(key)]),
      );
    },
  };
}
