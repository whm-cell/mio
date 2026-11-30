import { epochMs } from '@mio/foundation/time';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { waitForObjectHead } from '../assets/contracts.ts';
import type { AssetObjectStore, AssetPrincipal } from '../assets/contracts.ts';
import { AssetLibraryError } from './contracts.ts';
import type { DownloadFile, DownloadManifest, DownloadSource } from './download-contracts.ts';
import type { AssetLibraryStore } from './store.ts';
import { downloadName, downloadPaths } from './download-paths.ts';

const expiresIn = 300;
const headConcurrency = 24;
const headTimeoutMs = 4000;
const manifestTimeoutMs = 10_000;

async function downloadChecksums(objects: AssetObjectStore, files: readonly DownloadFile[]) {
  const unique = [...new Map(files.map((file) => [file.key, file])).values()];
  const checksums = new Map<string, { sha256: string | null; crc64: string | null }>();
  const stop = new AbortController();
  const manifestSignal = AbortSignal.any([stop.signal, AbortSignal.timeout(manifestTimeoutMs)]);
  let next = 0;
  const worker = async () => {
    while (next < unique.length) {
      manifestSignal.throwIfAborted();
      const file = unique[next++]!;
      const signal = AbortSignal.any([manifestSignal, AbortSignal.timeout(headTimeoutMs)]);
      const head = await waitForObjectHead(() => objects.head(file.key, signal), signal).catch(
        (error: unknown) => {
          if ((error as { statusCode?: number } | null)?.statusCode === 404)
            throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
          throw error;
        },
      );
      if (head.size !== file.size)
        throw new AssetLibraryError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_SOURCE_CHANGED');
      checksums.set(file.key, {
        sha256:
          head.sha256 !== undefined && /^[a-f0-9]{64}$/i.test(head.sha256)
            ? head.sha256.toLowerCase()
            : null,
        crc64: head.crc64 ?? null,
      });
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(headConcurrency, unique.length) }, worker));
  } catch (error) {
    stop.abort(error);
    throw error;
  }
  manifestSignal.throwIfAborted();
  return checksums;
}

export function createDownloads(
  store: Pick<AssetLibraryStore, 'planDownload'>,
  objects: AssetObjectStore,
) {
  const expiry = () => new Date((Math.floor(epochMs() / 1000) + expiresIn) * 1000).toISOString();
  const sign = (file: DownloadFile, name: string, fallbackExpiry: string) => {
    const downloadUrl = objects.downloadUrl(file.key, name);
    const signed = new URL(downloadUrl).searchParams.get('q-sign-time');
    const end = signed?.match(/^\d+;(\d{1,10})$/)?.[1];
    return {
      source: file.source,
      assetId: file.assetId,
      name,
      contentType: file.contentType,
      size: file.size,
      downloadUrl,
      expiresAt: end === undefined ? fallbackExpiry : new Date(Number(end) * 1000).toISOString(),
    };
  };
  return {
    async resolve(actor: AssetPrincipal, source: DownloadSource) {
      const { files } = await store.planDownload(actor.userId, { items: [source] });
      const file = files[0]!;
      return sign(file, downloadName(file.name, file.contentType), expiry());
    },
    async manifest(actor: AssetPrincipal, input: DownloadManifest) {
      const plan = await store.planDownload(actor.userId, input);
      const paths = downloadPaths(plan.folders, plan.files);
      const checksums = await downloadChecksums(objects, paths.files);
      const fallbackExpiry = expiry();
      const files = paths.files.map((file) => ({
        ...sign(file, file.name, fallbackExpiry),
        path: file.path,
        ...checksums.get(file.key)!,
      }));
      return {
        directories: paths.directories.map(({ folderId, path }) => ({ folderId, path })),
        files,
        expiresAt: files.reduce(
          (earliest, file) => (earliest < file.expiresAt ? earliest : file.expiresAt),
          files[0]?.expiresAt ?? fallbackExpiry,
        ),
      };
    },
  };
}
