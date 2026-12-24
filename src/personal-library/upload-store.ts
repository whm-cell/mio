import type { Pool, PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AssetError, isUploadRawKey, waitForObjectHead } from '../assets/contracts.ts';
import { mediaFormat } from '../assets/media-formats.ts';
import { enqueueVideoDerivativeIntents, thumbnailForReadyAsset } from '../assets/media-ready.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { assertUploadedImageSignature } from '../assets/image-signature.ts';
import { handoffAssetBootstrap, lockAssetOwner } from '../asset-library/references.ts';
import { PERSONAL_UPLOAD_MAX_BYTES } from './contracts.ts';
import type { PersonalUploadInput } from './contracts.ts';
import { activeFolder, folderAncestors, itemView } from './tree.ts';
import type { ItemRow } from './tree.ts';

interface UploadRow {
  readonly asset_id: string;
  readonly target_folder_id: string | null;
  readonly state: 'pending' | 'completed' | 'cancelled';
  readonly library_item_id: string | null;
  readonly filename: string;
  readonly content_type: string;
  readonly size_bytes: string;
  readonly staging_key: string;
  readonly source_etag: string | null;
  readonly asset_state: string;
  readonly expired: boolean;
}

const uploadRowSQL = `SELECT u.*,a.filename,a.content_type,a.size_bytes,a.staging_key,a.source_etag,
  a.state AS asset_state,a.expires_at<=clock_timestamp() AS expired
  FROM mio_personal_uploads u JOIN mio_assets a ON a.id=u.asset_id AND a.owner_id=u.owner_id
  WHERE u.owner_id=$1 AND u.asset_id=$2`;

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
      const uploads: { assetId: string; objectKey: string; contentType: string; size: number }[] =
        [];
      for (const file of input.files) {
        const id = createId();
        const objectKey = `mio/raw/${id}/${createId()}`;
        await client.query(
          `INSERT INTO mio_assets(id,owner_id,filename,content_type,size_bytes,staging_key,state,expires_at)
          VALUES($1,$2,$3,$4,$5,$6,'pending',clock_timestamp()+interval '24 hours')`,
          [id, ownerId, file.filename, file.contentType, file.size, objectKey],
        );
        await client.query(
          'INSERT INTO mio_personal_uploads(asset_id,owner_id,target_folder_id) VALUES($1,$2,$3)',
          [id, ownerId, input.targetFolderId],
        );
        uploads.push({ assetId: id, objectKey, contentType: file.contentType, size: file.size });
      }
      return uploads;
    });
  }

  async complete(
    ownerId: string,
    id: string,
    objects: AssetObjectStore,
    signal: AbortSignal,
    onVideoReady?: () => void,
  ) {
    // Step 1: read-only pre-check without holding accounting locks or a DB connection during COS HEAD.
    const row = (await this.pool.query<UploadRow>(uploadRowSQL, [ownerId, id])).rows[0];
    if (!row) throw new AssetError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
    if (row.state === 'completed') return this.completed(this.pool, ownerId, row.library_item_id!);
    if (row.state === 'cancelled') throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_CANCELLED');
    if (row.expired || row.asset_state === 'expired')
      throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_EXPIRED');
    if (row.target_folder_id !== null) {
      const ancestors = await folderAncestors(this.pool, ownerId, [row.target_folder_id], false);
      activeFolder(ancestors, row.target_folder_id);
    }
    if (!isUploadRawKey(id, row.staging_key))
      throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
    const declaredSize = Number(row.size_bytes);
    if (
      !Number.isSafeInteger(declaredSize) ||
      declaredSize < 1 ||
      declaredSize > PERSONAL_UPLOAD_MAX_BYTES
    )
      throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
    signal.throwIfAborted();

    // Step 2: single out-of-transaction COS HEAD to confirm object existence, size and ETag.
    let head: { size: number; etag: string };
    try {
      head = await waitForObjectHead(() => objects.head(row.staging_key, signal), signal);
      signal.throwIfAborted();
    } catch (error) {
      if (signal.aborted)
        throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_UNAVAILABLE');
      if (error instanceof AssetError) throw error;
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 404) throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_UPLOAD_NOT_FOUND');
      if (status === 412) throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
      throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
    }
    if (head.size < 1 || head.size > PERSONAL_UPLOAD_MAX_BYTES || head.size !== declaredSize)
      throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SIZE_MISMATCH');
    if (!head.etag || head.etag.length > 256 || /[\x00-\x1f\x7f]/.test(head.etag))
      throw new AssetError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'ASSET_STORAGE_UNAVAILABLE');
    if (row.source_etag && row.source_etag !== head.etag)
      throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
    await assertUploadedImageSignature(
      objects,
      row.staging_key,
      head.etag,
      head.size,
      row.content_type,
      signal,
    );

    // Step 3: short locked transaction deciding cancel vs publish and committing metadata atomically.
    const result = await this.write(ownerId, async (client) => {
      const locked = await this.lock(client, ownerId, id);
      if (locked.state === 'completed')
        return {
          newlyCompleted: false,
          intentCreated: false,
          ...(await this.completed(client, ownerId, locked.library_item_id!)),
        };
      if (locked.state === 'cancelled')
        throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_CANCELLED');
      if (locked.expired || locked.asset_state === 'expired')
        throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_EXPIRED');
      if (locked.staging_key !== row.staging_key || Number(locked.size_bytes) !== declaredSize)
        throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
      if (locked.source_etag && locked.source_etag !== head.etag)
        throw new AssetError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
      if (locked.target_folder_id !== null) {
        const ancestors = await folderAncestors(client, ownerId, [locked.target_folder_id], true);
        activeFolder(ancestors, locked.target_folder_id);
      }
      await client.query(
        `UPDATE mio_assets SET state='ready',raw_key=staging_key,source_etag=$3,
          staging_deleted_at=clock_timestamp(),lease_id=NULL,lease_until=NULL
        WHERE owner_id=$1 AND id=$2`,
        [ownerId, id, head.etag],
      );
      const { mediaType } = mediaFormat(locked.content_type)!;
      const item = (
        await client.query<ItemRow>(
          `INSERT INTO mio_personal_items(owner_id,folder_id,name,asset_id,media_type,source,width,height)
        VALUES($1,$2,$3,$4,$5,'{"kind":"local_upload"}',NULL,NULL) RETURNING *`,
          [ownerId, locked.target_folder_id, locked.filename, id, mediaType],
        )
      ).rows[0]!;
      await client.query(
        `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
        VALUES($1,$2,'personal_item',$3)`,
        [ownerId, id, item.id],
      );
      await handoffAssetBootstrap(client, ownerId, [id]);
      const intentCreated =
        mediaType === 'video' &&
        (await enqueueVideoDerivativeIntents(client, ownerId, [id], this.derivativesEnabled));
      await client.query(
        "UPDATE mio_personal_uploads SET state='completed',library_item_id=$3 WHERE owner_id=$1 AND asset_id=$2",
        [ownerId, id, item.id],
      );
      return {
        newlyCompleted: true,
        intentCreated,
        status: 'completed' as const,
        item: itemView(item),
      };
    });
    if (result.intentCreated) onVideoReady?.();
    if (result.newlyCompleted && result.item.mediaType === 'image')
      await thumbnailForReadyAsset(
        this.pool,
        objects,
        ownerId,
        id,
        row.content_type,
        row.staging_key,
        head,
        signal,
      );
    return { status: result.status, item: result.item };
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
        // Keep the original 24h cleanup deadline: an outstanding 300s PUT may still land.
        await client.query(
          "UPDATE mio_assets SET state='expired',lease_id=NULL,lease_until=NULL WHERE owner_id=$1 AND id=$2",
          [ownerId, id],
        );
      }
      return { status: 'cancelled' as const, assetId: id };
    });
  }

  private async lock(client: PoolClient, ownerId: string, id: string): Promise<UploadRow> {
    const row = (await client.query<UploadRow>(`${uploadRowSQL} FOR UPDATE OF u,a`, [ownerId, id]))
      .rows[0];
    if (!row) throw new AssetError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
    return row;
  }

  private async completed(db: Pick<PoolClient, 'query'>, ownerId: string, id: string) {
    const item = (
      await db.query<ItemRow>('SELECT * FROM mio_personal_items WHERE owner_id=$1 AND id=$2', [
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
