import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AssetLibraryError } from './contracts.ts';
import type { MediaType, ResolveContext } from './contracts.ts';
import type { StorageHolder } from '../assets/storage.ts';

/** The calling domain has already verified this context and the specific persisted position. */
export interface BusinessAssetReference {
  readonly context: ResolveContext;
  readonly positionId: string;
  readonly assetIds: readonly string[];
}
export function businessHolderType(context: ResolveContext): string {
  return `${context.type}:${context.id}`;
}

/** Serialize with accounting writers before holder triggers acquire the same usage row. */
export async function lockAssetOwner(client: PoolClient, ownerId: string): Promise<void> {
  await client.query(
    "SELECT pg_advisory_xact_lock_shared(hashtextextended('mio:closed-account:'||$1,0))",
    [ownerId],
  );
  await client.query('INSERT INTO mio_storage_usage(owner_id) VALUES($1) ON CONFLICT DO NOTHING', [
    ownerId,
  ]);
  await client.query('SELECT owner_id FROM mio_storage_usage WHERE owner_id=$1 FOR UPDATE', [
    ownerId,
  ]);
}

export type ExpectedReferenceMedia = Readonly<
  { assetId: string } & ({ mediaType: MediaType } | { mediaTypes: readonly MediaType[] })
>;

/** Same-media-database transaction only. Install every new location before releasing any old one. */
export async function replaceAssetHolders(
  client: PoolClient,
  ownerId: string,
  holders: readonly StorageHolder[],
  media?: MediaType | readonly ExpectedReferenceMedia[],
): Promise<void> {
  await lockAssetOwner(client, ownerId);
  const ids = [...new Set(holders.flatMap((holder) => holder.assetIds))];
  const assets = await client.query<{ id: string; raw_key: string; content_type: string }>(
    `SELECT id,raw_key,content_type FROM mio_assets WHERE owner_id=$1 AND id=ANY($2::uuid[])
      AND state='ready' AND raw_key IS NOT NULL
      AND ($3::text IS NULL OR content_type LIKE $3||'/%') ORDER BY id FOR UPDATE`,
    [ownerId, ids, typeof media === 'string' ? media : null],
  );
  if (assets.rowCount !== ids.length)
    throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  if (media !== undefined && typeof media !== 'string') {
    const contentTypes = new Map(assets.rows.map((asset) => [asset.id, asset.content_type]));
    if (
      media.some((reference) => {
        const type = contentTypes.get(reference.assetId)?.toLowerCase();
        const types = 'mediaType' in reference ? [reference.mediaType] : reference.mediaTypes;
        return !types.some((candidate) => type?.startsWith(candidate + '/'));
      })
    )
      throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  }
  // Match the existing GC key protocol, mapping an already claimed key to the public 404.
  for (const asset of assets.rows) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mio:asset-gc:'||$1,0))", [
      asset.raw_key,
    ]);
  }
  const claimed = await client.query(
    `SELECT 1 FROM mio_asset_gc_objects WHERE object_key=ANY($1::text[])
      AND state IN ('pending','deleting','deleted') LIMIT 1`,
    [assets.rows.map((asset) => asset.raw_key)],
  );
  if (claimed.rowCount) throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  for (const holder of holders)
    await client.query(
      `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
        SELECT $1,id,$3,$4 FROM unnest($2::uuid[]) id ON CONFLICT DO NOTHING`,
      [ownerId, holder.assetIds, holder.type, holder.id],
    );
  for (const holder of holders)
    await client.query(
      `DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2 AND holder_id=$3
        AND NOT(asset_id=ANY($4::uuid[]))`,
      [ownerId, holder.type, holder.id, holder.assetIds],
    );
}

/** The calling domain has already authorized the context and exact saved position. */
export function replaceBusinessAssetReference(
  client: PoolClient,
  ownerId: string,
  reference: BusinessAssetReference,
): Promise<void> {
  return replaceAssetHolders(client, ownerId, [
    {
      type: businessHolderType(reference.context),
      id: reference.positionId,
      assetIds: reference.assetIds,
    },
  ]);
}

/** Query exact saved positions; neither selection nor URL signing calls the mutation above. */
export async function businessAssetReferences(
  client: PoolClient,
  ownerId: string,
  context: ResolveContext,
): Promise<readonly { positionId: string; assetId: string }[]> {
  return (
    await client.query<{ positionId: string; assetId: string }>(
      `SELECT holder_id AS "positionId",asset_id AS "assetId" FROM mio_asset_holders
      WHERE owner_id=$1 AND holder_type=$2 ORDER BY holder_id,asset_id`,
      [ownerId, businessHolderType(context)],
    )
  ).rows;
}

/** Only an integrated producer may hand off its upload bootstrap after installing all durable holds. */
export async function handoffAssetBootstrap(
  client: PoolClient,
  ownerId: string,
  assetIds: readonly string[],
): Promise<void> {
  await lockAssetOwner(client, ownerId);
  await client.query(
    `DELETE FROM mio_asset_holders h WHERE h.owner_id=$1 AND h.asset_id=ANY($2::uuid[])
      AND h.holder_type='asset' AND h.holder_id=h.asset_id::text
      AND EXISTS(SELECT 1 FROM mio_asset_holders other WHERE other.owner_id=h.owner_id
        AND other.asset_id=h.asset_id AND other.holder_type<>'asset')`,
    [ownerId, assetIds],
  );
}
