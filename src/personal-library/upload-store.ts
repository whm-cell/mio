import type { Pool, PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AssetError } from '../assets/contracts.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { handoffAssetBootstrap, lockAssetOwner } from '../asset-library/references.ts';
import type { PersonalUploadInput } from './contracts.ts';
import { activeFolder, folderAncestors, itemView } from './tree.ts';
import type { ItemRow } from './tree.ts';
import { inspectPersonalUpload } from './upload-media.ts';

interface UploadRow {
  readonly asset_id: string;
  readonly target_folder_id: string | null;
  readonly state: 'pending' | 'completed' | 'cancelled';
  readonly library_item_id: string | null;
  readonly filename: string;
  readonly content_type: string;
  readonly size_bytes: string;
  readonly staging_key: string;
  readonly asset_state: string;
  readonly expired: boolean;
}

/** Shares the media pool and its accounting lock order; the binding lock decides cancel vs publish. */
export class PersonalUploadStore {
  private readonly pool: Pool;
  private readonly derivativesEnabled: boolean;
  constructor(pool: Pool, derivativesEnabled: boolean) {
    this.pool = pool;
    this.derivativesEnabled = derivativesEnabled;
  }

  async accountClosed(ownerId: string): Promise<boolean> {
    return Boolean(
      (await this.pool.query('SELECT 1 FROM mio_closed_accounts WHERE user_id=$1', [ownerId]))
        .rowCount,
    );
  }

  create(ownerId: string, input: PersonalUploadInput) {
    return this.write(ownerId, async (client) => {
      if (input.targetFolderId !== null) {
        const ancestors = await folderAncestors(client, ownerId, [input.targetFolderId], true);
        activeFolder(ancestors, input.targetFolderId);
      }
      const uploads: { assetId: string; contentType: string; size: number }[] = [];
      for (const file of input.files) {
        const id = createId();
        await client.query(
          `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,state,expires_at)
          VALUES($1,$2,$3,$4,$5,$6,'pending',clock_timestamp()+interval '24 hours')`,
          [id, ownerId, file.filename, file.contentType, file.size, `mio/staging/${id}`],
        );
        await client.query(
          'INSERT INTO mio_personal_uploads(asset_id,owner_id,target_folder_id) VALUES($1,$2,$3)',
          [id, ownerId, input.targetFolderId],
        );
        uploads.push({ assetId: id, contentType: file.contentType, size: file.size });
      }
      return uploads;
    });
  }

  async complete(ownerId: string, id: string, objects: AssetObjectStore, signal: AbortSignal) {
    const rawKey = `mio/raw/${id}/${createId()}`;
    // Commit the exact potential orphan before holding a publication connection. Five concurrent
    // confirmations must not occupy this five-connection pool while each waits for a second one.
    // Only a pending owned binding may record a locator; the closure fence covers this write too.
    await this.write(ownerId, (client) =>
      client.query(
        `INSERT INTO mio_asset_gc_objects(object_key,owner_id,state)
          SELECT $3,$1,'held' WHERE EXISTS(
            SELECT 1 FROM mio_personal_uploads WHERE owner_id=$1 AND asset_id=$2 AND state='pending')`,
        [ownerId, id, rawKey],
      ),
    );
    signal.throwIfAborted();
    return this.write(ownerId, async (client) => {
      const row = await this.lock(client, ownerId, id);
      if (row.state === 'completed') return this.completed(client, ownerId, row.library_item_id!);
      if (row.state === 'cancelled') throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_CANCELLED');
      if (row.expired || row.asset_state === 'expired')
        throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_EXPIRED');
      if (row.target_folder_id !== null) {
        const ancestors = await folderAncestors(client, ownerId, [row.target_folder_id], true);
        activeFolder(ancestors, row.target_folder_id);
      }
      let inspected: Awaited<ReturnType<typeof inspectPersonalUpload>>;
      try {
        inspected = await inspectPersonalUpload(
          objects,
          row.staging_key,
          row.content_type,
          Number(row.size_bytes),
          signal,
        );
        if (row.content_type === 'audio/mpeg') {
          if (!objects.ensureAudioPrivate)
            throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
          await objects.ensureAudioPrivate(
            row.staging_key,
            { sizeBytes: Number(row.size_bytes), etag: inspected.etag },
            signal,
          );
        }
        await objects.copy(row.staging_key, rawKey, inspected.etag, 'private', {
          signal,
          contentType: row.content_type,
        });
        signal.throwIfAborted();
      } catch (error) {
        if (error instanceof AssetError) throw error;
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 404) throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_UPLOAD_NOT_FOUND');
        if (status === 412) throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
        throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
      }
      await client.query(
        `UPDATE mio_assets SET state='ready',raw_key=$3,source_etag=$4,lease_id=NULL,lease_until=NULL
        WHERE owner_id=$1 AND id=$2`,
        [ownerId, id, rawKey, inspected.etag],
      );
      const mediaType =
        row.content_type === 'video/mp4'
          ? 'video'
          : row.content_type === 'audio/mpeg'
            ? 'audio'
            : 'image';
      const item = (
        await client.query<ItemRow>(
          `INSERT INTO mio_personal_items(owner_id,folder_id,name,asset_id,media_type,source,width,height)
        VALUES($1,$2,$3,$4,$5,'{"kind":"local_upload"}',$6,$7) RETURNING *`,
          [
            ownerId,
            row.target_folder_id,
            row.filename,
            id,
            mediaType,
            inspected.width,
            inspected.height,
          ],
        )
      ).rows[0]!;
      await client.query(
        `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
        VALUES($1,$2,'personal_item',$3)`,
        [ownerId, id, item.id],
      );
      await handoffAssetBootstrap(client, ownerId, [id]);
      if (this.derivativesEnabled && mediaType === 'video')
        await client.query(
          `INSERT INTO mio_asset_derivative_intents(asset_id,owner_id,profile) VALUES($1,$2,'ordinary')`,
          [id, ownerId],
        );
      await client.query(
        "UPDATE mio_personal_uploads SET state='completed',library_item_id=$3 WHERE owner_id=$1 AND asset_id=$2",
        [ownerId, id, item.id],
      );
      return { status: 'completed' as const, item: itemView(item) };
    });
  }

  cancel(ownerId: string, id: string) {
    return this.write(ownerId, async (client) => {
      const row = await this.lock(client, ownerId, id);
      if (row.state === 'completed') return this.completed(client, ownerId, row.library_item_id!);
      if (row.state !== 'cancelled') {
        await client.query(
          "UPDATE mio_personal_uploads SET state='cancelled' WHERE owner_id=$1 AND asset_id=$2",
          [ownerId, id],
        );
        // Keep the original 24h cleanup deadline: an outstanding 300s PUT may recreate staging.
        await client.query(
          "UPDATE mio_assets SET state='expired',lease_id=NULL,lease_until=NULL WHERE owner_id=$1 AND id=$2",
          [ownerId, id],
        );
      }
      return { status: 'cancelled' as const, assetId: id };
    });
  }

  private async lock(client: PoolClient, ownerId: string, id: string): Promise<UploadRow> {
    const row = (
      await client.query<UploadRow>(
        `SELECT u.*,a.filename,a.content_type,a.size_bytes,a.staging_key,a.state AS asset_state,
        a.expires_at<=clock_timestamp() AS expired
      FROM mio_personal_uploads u JOIN mio_assets a ON a.id=u.asset_id AND a.owner_id=u.owner_id
      WHERE u.owner_id=$1 AND u.asset_id=$2 FOR UPDATE OF u,a`,
        [ownerId, id],
      )
    ).rows[0];
    if (!row) throw new AssetError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
    return row;
  }

  private async completed(client: PoolClient, ownerId: string, id: string) {
    const item = (
      await client.query<ItemRow>('SELECT * FROM mio_personal_items WHERE owner_id=$1 AND id=$2', [
        ownerId,
        id,
      ])
    ).rows[0]!;
    return { status: 'completed' as const, item: itemView(item) };
  }

  private async write<T>(ownerId: string, run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await lockAssetOwner(client, ownerId);
      const result = await run(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
