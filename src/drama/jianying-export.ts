import sharp from 'sharp';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { sha256Bytes } from '@mio/foundation/hash';
import { AssetError, waitForObjectHead } from '../assets/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { DramaError } from './contracts.ts';
import {
  checkJianyingItemCount,
  jianyingDraftName,
  jianyingResourceName,
  planJianyingDraft,
  prepareJianyingDraft,
} from './jianying-export-draft.ts';
import type { JianyingDraft, JianyingAsset, JianyingIdentity } from './jianying-export-draft.ts';
import { jianyingZipLayout, readArchiveInOrder, writeJianyingZip } from './jianying-export-zip.ts';

export type { JianyingDraft, JianyingAsset } from './jianying-export-draft.ts';

const MAX_ZIP_BYTES = 128 * 1024 * 1024;
const ZIP_MIME = 'application/zip' as const;
type Objects = Pick<AssetObjectStore, 'head' | 'readMedia'>;
type Archive = { filename: string; bytes: Buffer; sha256: string };

export function jianyingExportKey(assetId: string): string {
  return `mio/raw/${assetId}/${assetId}`;
}

function checkLayout(name: string, files: readonly { path: string; sizeBytes: number }[]): void {
  jianyingZipLayout(
    [
      { path: `${name}/draft_content.json`, sizeBytes: 0 },
      { path: `${name}/draft_meta_info.json`, sizeBytes: 0 },
      ...files.map(({ path, sizeBytes }) => ({ path: `${name}/${path}`, sizeBytes })),
    ],
    MAX_ZIP_BYTES,
  );
}

/** The business snapshot already contains only the distinct files actually used by the draft. */
export function checkJianyingInputBudget(
  draftName: string,
  assets: readonly Pick<JianyingAsset, 'assetId' | 'contentType' | 'sizeBytes'>[],
  itemCount: number,
): void {
  checkJianyingItemCount(itemCount);
  checkLayout(
    jianyingDraftName(draftName),
    assets.map((asset) => ({
      path: `Resources/${jianyingResourceName(asset)}`,
      sizeBytes: asset.sizeBytes,
    })),
  );
}

async function readOriginal(
  objects: Objects,
  read: NonNullable<AssetObjectStore['readMedia']>,
  asset: JianyingAsset,
  signal: AbortSignal,
) {
  try {
    const { size, etag } = await waitForObjectHead(() => objects.head(asset.key, signal), signal);
    if (size !== asset.sizeBytes || !etag || (asset.etag !== undefined && asset.etag !== etag))
      throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ASSET_UNAVAILABLE');
    const bytes = await read(asset.key, etag, size, signal);
    signal.throwIfAborted();
    if (bytes.byteLength !== size)
      throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ASSET_UNAVAILABLE');
    return bytes;
  } catch (error) {
    if (error instanceof DramaError) throw error;
    const status =
      error instanceof AssetError
        ? error.status
        : error && typeof error === 'object' && 'statusCode' in error
          ? error.statusCode
          : undefined;
    if (status === 404 || status === 409 || status === 412)
      throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ASSET_UNAVAILABLE');
    throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
  }
}

async function imageSize(bytes: Uint8Array, contentType: string) {
  try {
    const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const limitInputPixels = 40_000_000;
    const { format, autoOrient } = await sharp(input, {
      pages: 1,
      limitInputPixels,
    }).metadata();
    if (
      `image/${format}` === contentType.toLowerCase() &&
      autoOrient.width > 0 &&
      autoOrient.height > 0 &&
      autoOrient.width * autoOrient.height <= limitInputPixels
    )
      return autoOrient;
  } catch {
    // Do not expose decoder payloads or file details.
  }
  throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ASSET_UNAVAILABLE');
}

/** Input asset descriptors come from the authorized project snapshot. ZIP paths use only asset IDs. */
export async function buildJianyingExport(
  draft: JianyingDraft,
  assets: readonly JianyingAsset[],
  objects: Objects,
  signal: AbortSignal,
  identity: JianyingIdentity,
): Promise<Archive> {
  const plan = planJianyingDraft(draft, assets);
  const { name, resources } = plan;
  const contentPath = `${name}/draft_content.json`;
  const metaPath = `${name}/draft_meta_info.json`;
  // Reject impossible archives before reading any bytes. Image geometry determines the
  // final metadata lengths, which are checked again before the single ZIP allocation.
  checkLayout(name, [...resources.values()]);
  if (!objects.readMedia)
    throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
  const read = objects.readMedia.bind(objects);
  const images = new Map<string, Uint8Array>();
  const photos = [...resources.values()].filter((asset) => asset.kind === 'photo');
  for await (const [asset, { original, geometry }] of readArchiveInOrder(photos, async (photo) => {
    const original = await readOriginal(objects, read, photo, signal);
    const geometry = await imageSize(original, photo.contentType);
    if (signal.aborted)
      throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
    return { original, geometry };
  })) {
    asset.width = geometry.width;
    asset.height = geometry.height;
    images.set(asset.assetId, original);
  }
  const { contentJson, metaJson } = prepareJianyingDraft(draft, plan, identity);
  const bytes = await writeJianyingZip(
    [
      {
        path: contentPath,
        sizeBytes: contentJson.length,
        read: () => contentJson,
      },
      { path: metaPath, sizeBytes: metaJson.length, read: () => metaJson },
      ...Array.from(resources.values(), (asset) => ({
        path: `${name}/${asset.path}`,
        sizeBytes: asset.sizeBytes,
        read: () => {
          const image = images.get(asset.assetId);
          if (!image) return readOriginal(objects, read, asset, signal);
          images.delete(asset.assetId);
          return image;
        },
      })),
    ],
    MAX_ZIP_BYTES,
  );
  return { filename: `${name}.zip`, bytes, sha256: sha256Bytes(bytes) };
}

export async function putJianyingExport(
  objects: Pick<AssetObjectStore, 'putArchive'>,
  exportAssetId: string,
  file: Archive,
  signal: AbortSignal,
) {
  if (!objects.putArchive)
    throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
  const key = jianyingExportKey(exportAssetId);
  const digest = file.sha256;
  try {
    const output = await objects.putArchive(key, file.bytes, digest, signal);
    if (
      output.key !== key ||
      output.sizeBytes !== file.bytes.length ||
      output.sha256 !== digest ||
      output.contentType !== ZIP_MIME ||
      !output.etag
    ) {
      throw new Error('JIANYING_PUT_MISMATCH');
    }
    return {
      key,
      filename: file.filename,
      sizeBytes: output.sizeBytes,
      etag: output.etag,
      contentType: ZIP_MIME,
    };
  } catch {
    throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
  }
}
