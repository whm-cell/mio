import sharp from 'sharp';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { sha256Bytes } from '@mio/foundation/hash';
import { sourceEndDuration } from '@mio/compute-contracts';
import { AssetError, waitForObjectHead } from '../assets/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import type { PreparedDramaExport } from '../asset-library/project-files.ts';
import type { JianyingExportFormat } from './composition-contracts.ts';
import { DramaError } from './contracts.ts';
import {
  checkJianyingItemCount,
  jianyingDraftName,
  jianyingResourceName,
  jianyingResourcePath,
  planJianyingDraft,
  prepareJianyingDraft,
} from './jianying-export-draft.ts';
import type { JianyingDraft, JianyingAsset, JianyingIdentity } from './jianying-export-draft.ts';
import { checkJianyingNativeBudget, jianyingNativeFiles } from './jianying-export-native.ts';
import { jianyingZipLayout, readArchiveInOrder, writeJianyingZip } from './jianying-export-zip.ts';
import type { JianyingZipFile } from './jianying-export-zip.ts';

export type { JianyingDraft, JianyingAsset } from './jianying-export-draft.ts';

const MAX_ZIP_BYTES = 128 * 1024 * 1024;
const ZIP_MIME = 'application/zip' as const;
type Objects = Pick<AssetObjectStore, 'head' | 'readMedia'>;
type Archive = { filename: string; bytes: Buffer; sha256: string };

export function jianyingExportKey(assetId: string): string {
  return `mio/raw/${assetId}/${assetId}`;
}

function checkLayout(
  name: string,
  files: readonly Pick<JianyingZipFile, 'path' | 'sizeBytes'>[],
  format: JianyingExportFormat,
): void {
  if (format === 'jypack') {
    checkJianyingNativeBudget(name, files, MAX_ZIP_BYTES);
    return;
  }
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
  format: JianyingExportFormat = 'directory',
): void {
  checkJianyingItemCount(itemCount);
  checkLayout(
    jianyingDraftName(draftName),
    assets.map((asset) => ({
      path: jianyingResourcePath(format, jianyingResourceName(asset)),
      sizeBytes: asset.sizeBytes,
    })),
    format,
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
  format: JianyingExportFormat = 'directory',
): Promise<Archive> {
  const plan = planJianyingDraft(draft, assets, format);
  const { name, resources } = plan;
  const resolvedDraft: JianyingDraft = {
    ...draft,
    items: draft.items.map((item) => {
      if (!item.useSourceEnd) return item;
      const audio = resources.get(item.assetId!)!.sourceRanges!.audio!;
      const durationSeconds = sourceEndDuration(audio, item.sourceStartSeconds, item.speed);
      if (durationSeconds <= 0)
        throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_SOURCE_WINDOW_INVALID');
      if (item.startSeconds + durationSeconds > 3600)
        throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_TIMELINE_INVALID');
      return { ...item, durationSeconds };
    }),
  };
  // Reject impossible archives before reading any bytes. Image geometry determines the
  // final metadata lengths, which are checked again before the single ZIP allocation.
  checkLayout(name, [...resources.values()], format);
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
  const metadata = prepareJianyingDraft(resolvedDraft, plan, identity);
  const originals = Array.from(resources.values(), (asset) => ({
    path: asset.path,
    sizeBytes: asset.sizeBytes,
    read: () => {
      const image = images.get(asset.assetId);
      if (!image) return readOriginal(objects, read, asset, signal);
      images.delete(asset.assetId);
      return image;
    },
  }));
  const { contentJson, metaJson } = metadata;
  const archive =
    format === 'jypack'
      ? jianyingNativeFiles(
          name,
          resolvedDraft,
          identity,
          originals,
          new Map(Array.from(resources, ([id, { path }]) => [id, path])),
          metadata,
          MAX_ZIP_BYTES,
        )
      : {
          filename: `${name}.zip`,
          files: [
            {
              path: `${name}/draft_content.json`,
              sizeBytes: contentJson.length,
              read: () => contentJson,
            },
            {
              path: `${name}/draft_meta_info.json`,
              sizeBytes: metaJson.length,
              read: () => metaJson,
            },
            ...originals.map((file) => ({ ...file, path: `${name}/${file.path}` })),
          ],
        };
  const bytes = await writeJianyingZip(archive.files, MAX_ZIP_BYTES);
  return { filename: archive.filename, bytes, sha256: sha256Bytes(bytes) };
}

export async function archiveEtag(
  objects: AssetObjectStore,
  key: string,
  archive: PreparedDramaExport,
): Promise<string | null> {
  const signal = AbortSignal.timeout(5000);
  try {
    const head = await waitForObjectHead(() => objects.head(key, signal), signal);
    if (
      head.size !== archive.sizeBytes ||
      head.sha256 !== archive.sha256 ||
      head.contentType !== ZIP_MIME ||
      !head.etag
    )
      throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ARCHIVE_MISMATCH');
    return head.etag;
  } catch (error) {
    if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 404)
      return null;
    if (error instanceof DramaError) throw error;
    throw new DramaError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
  }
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
