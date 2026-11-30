import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { checkAssetLibrarySchema } from './schema.ts';
import { checkPersonalLibrarySchema } from './personal-schema.ts';
import { folderDetails, PersonalFolderError } from './personal-folders.ts';
import {
  DownloadError,
  parseDownloadResolutionSource,
  parseManifestSources,
} from './download-contracts.ts';
import {
  downloadOriginal,
  downloadSourceKey,
  readDownloadOriginals,
  readBusinessDownloadOriginal,
} from './download-originals.ts';
import { readDownloadManifest } from './download-manifest.ts';
export { DownloadError } from './download-contracts.ts';
export type { DownloadSource } from './download-contracts.ts';

const log = createLogger('app', 'library-downloads');

/** Authorize a logical position in one read-only snapshot; sign locally after the snapshot. */
export async function createLibraryDownloads(
  databaseURL: string,
  objects: Pick<AssetObjectStore, 'downloadTicket'>,
  personalEnabled: boolean,
) {
  const pool = new Pool({ connectionString: databaseURL, max: 5, connectionTimeoutMillis: 5000 });
  pool.on('error', () => log.error('DOWNLOAD_DATABASE_CONNECTION_ERROR'));
  pool.on('connect', (client) =>
    client.on('error', () => log.error('DOWNLOAD_DATABASE_CONNECTION_ERROR')),
  );
  try {
    await checkAssetLibrarySchema(pool);
    if (personalEnabled) await checkPersonalLibrarySchema(pool);
  } catch (error) {
    await pool.end();
    throw error;
  }
  async function snapshot<T>(action: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result = await action(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      if (error instanceof PersonalFolderError && error.code === 'FOLDER_NOT_FOUND')
        throw new DownloadError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_SOURCE_UNAVAILABLE');
      throw error;
    } finally {
      client.release();
    }
  }
  return {
    async resolve(owner: string, value: unknown) {
      const selection = parseDownloadResolutionSource(value);
      if (selection.kind === 'personal_library' && !personalEnabled)
        throw new DownloadError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_SOURCE_UNAVAILABLE');
      const original = await snapshot(async (client) => {
        if (
          selection.kind === 'business_reference' ||
          selection.kind === 'project_upload' ||
          selection.kind === 'drama_result'
        ) {
          const row = await readBusinessDownloadOriginal(client, owner, selection);
          return { row, view: downloadOriginal(owner, row, false) };
        }
        const originals = await readDownloadOriginals(client, owner, [selection]);
        const row = originals.get(downloadSourceKey(selection))!;
        const view = downloadOriginal(owner, row, false);
        if (row.folder_id) await folderDetails(client, owner, row.folder_id);
        return { row, view };
      });
      if (!objects.downloadTicket)
        throw new DownloadError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'DOWNLOAD_UNAVAILABLE');
      const { row, view } = original;
      const ticket = objects.downloadTicket(row.raw_key, view.filename, view.contentType);
      return { source: selection, ...view, ...ticket };
    },
    async manifest(owner: string, value: unknown) {
      const selections = parseManifestSources(value);
      if (!personalEnabled && selections.some((s) => s.kind !== 'generation_history'))
        throw new DownloadError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_SOURCE_UNAVAILABLE');
      const prepared = await snapshot((client) => readDownloadManifest(client, owner, selections));
      if (prepared.files.length && !objects.downloadTicket)
        throw new DownloadError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'DOWNLOAD_UNAVAILABLE');
      const files = prepared.files.map(({ objectKey, ...file }) => ({
        ...file,
        ...objects.downloadTicket!(objectKey, file.filename, file.contentType),
      }));
      return {
        manifestVersion: 1 as const,
        directories: prepared.directories,
        files,
        fileCount: files.length,
        directoryCount: prepared.directories.length,
        totalBytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
      };
    },
    close: () => pool.end(),
  };
}
