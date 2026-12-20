import type { PoolClient } from 'pg';
import { isUuidV4 } from '@mio/foundation/identifiers';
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

export const nativeInputTypesSQL = "'media:input','compute:input','image_input','video_input'";

// First use of an ordinary direct upload, independent of any project or canvas scope.
export const ordinaryUploadSQL = `((h.holder_type='asset' AND h.holder_id=a.id::text)
  OR (h.holder_type='upload_lease' AND h.holder_id='upload' AND a.expires_at>statement_timestamp()))`;

const taskSegment = '/task/';
export const savedPositionSQL = `h.holder_id NOT LIKE '%${taskSegment}%'`;

type BindingOptions = {
  // Only the writing domain can identify a saved work. Reservations omit it.
  work?: ResolveContext;
  ownerLocked?: boolean;
  // Set only by the domain transferring a frozen reference, never by the upload request.
  source?:
    | 'frozen-media'
    | 'recycle_batch'
    | 'provider_voice'
    | `canvas:${string}`
    | `canvas_execution:${string}`
    | undefined;
};

// Direct uploads need a live lease or a separate business grant, even after reconciliation
// removed the expired row. A frozen retry still runs the owner, ready and GC checks.
function lockReadyAssets(
  client: PoolClient,
  ownerId: string,
  ids: readonly string[],
  media: MediaType | null,
  target: string | undefined,
) {
  return client.query<{ id: string; raw_key: string; content_type: string }>(
    `SELECT id,raw_key,content_type FROM mio_assets a WHERE owner_id=$1 AND id=ANY($2::uuid[])
      AND state='ready' AND raw_key IS NOT NULL
      AND (staging_key IS DISTINCT FROM raw_key OR expires_at<=created_at OR source_etag IS NULL
        OR raw_key NOT LIKE 'mio/raw/'||a.id::text||'/%'
        -- In-flight task inputs must not block reattaching a fresh original after draft removal.
        OR (a.expires_at>statement_timestamp() AND NOT EXISTS(
          SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=$1 AND h.asset_id=a.id
            AND h.holder_type NOT IN (${nativeInputTypesSQL})))
        OR EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=$1 AND h.asset_id=a.id AND (
          ${ordinaryUploadSQL}
          OR h.holder_type IN ('material','history','history_input','personal_item','creation_turn_input')
          OR h.holder_type LIKE 'canvas:%' OR h.holder_type LIKE 'drama_project:%'
          OR (h.holder_type='upload_lease' AND a.expires_at>statement_timestamp()
            AND $4::text='canvas:'||h.holder_id)
          OR (h.holder_type IN ('avatar','conversation') AND h.holder_type=$4)
          OR ($4='recycle_batch' AND h.holder_type='recycle_batch')
          OR ($4='provider_voice' AND h.holder_type='audio_job')
          OR ($4 IN ('provider_voice','audio_job') AND h.holder_type='provider_voice')
          OR (h.holder_type='canvas_execution' AND $4='canvas_execution:'||h.holder_id)
          OR ($4='history_input' AND h.holder_type IN ('image_input','video_input'))))
        OR $4='frozen-media')
      AND ($3::text IS NULL OR content_type LIKE $3||'/%') ORDER BY id FOR UPDATE`,
    [ownerId, ids, media, target ?? null],
  );
}

async function claimedAssetKeys(
  client: PoolClient,
  assets: readonly { raw_key: string }[],
  limit: number | null,
) {
  const { rows } = await client.query<{ object_key: string }>(
    `SELECT object_key FROM mio_asset_gc_objects WHERE object_key=ANY($1::text[])
      AND state IN ('pending','deleting','deleted') LIMIT $2`,
    [assets.map((asset) => asset.raw_key), limit],
  );
  return rows.map(({ object_key }) => object_key);
}

/** All new references use the same owner and ready media rows as ordinary GC. */
export async function lockAssetBinding(
  client: PoolClient,
  ownerId: string,
  ids: readonly string[],
  media?: MediaType | readonly ExpectedReferenceMedia[],
  options?: { ownerLocked?: boolean; target?: string },
) {
  // A caller may reuse only its own transaction lock for this owner.
  if (!options?.ownerLocked) await lockAssetOwner(client, ownerId);
  if (ids.length === 0) return [];
  const ready = await lockReadyAssets(
    client,
    ownerId,
    ids,
    typeof media === 'string' ? media : null,
    options?.target,
  );
  if (ready.rowCount !== ids.length)
    throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  if (Array.isArray(media)) {
    const contentTypes = new Map(ready.rows.map((asset) => [asset.id, asset.content_type]));
    const accepted = media as readonly ExpectedReferenceMedia[];
    if (
      accepted.some((reference) => {
        const type = contentTypes.get(reference.assetId)?.toLowerCase();
        const types = 'mediaType' in reference ? [reference.mediaType] : reference.mediaTypes;
        return !types.some((candidate) => type?.startsWith(candidate + '/'));
      })
    )
      throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  }
  if ((await claimedAssetKeys(client, ready.rows, 1)).length)
    throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  return ready.rows;
}

const holderRecords = `jsonb_to_recordset($2::jsonb) h(type text,id text,"assetIds" uuid[])`;

function insertAssetHolders(
  client: PoolClient,
  ownerId: string,
  holders: readonly StorageHolder[],
  work?: ResolveContext,
) {
  return client.query(
    `WITH installed AS (
      INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      SELECT $1,a.id,h.type,h.id FROM ${holderRecords}
      CROSS JOIN LATERAL unnest(h."assetIds") AS a(id) ON CONFLICT DO NOTHING
      RETURNING asset_id,holder_type,holder_id
    )
    DELETE FROM mio_asset_holders l USING installed h
      WHERE l.owner_id=$1 AND l.asset_id=h.asset_id AND l.holder_type='upload_lease' AND l.holder_id='upload'
        AND (h.holder_type IN ('personal_item','creation_turn_input','history_input','provider_voice')
          OR (h.holder_type=$3 AND ${savedPositionSQL}))`,
    [ownerId, JSON.stringify(holders), work ? businessHolderType(work) : null],
  );
}

/** Install prospective holds before the independent source can commit its new references. */
export async function addAssetHolders(
  client: PoolClient,
  ownerId: string,
  holders: readonly StorageHolder[],
  media?: MediaType | readonly ExpectedReferenceMedia[],
  options?: BindingOptions,
): Promise<void> {
  const ids = [...new Set(holders.flatMap((holder) => holder.assetIds))];
  const type = holders[0]?.type;
  const target = options?.source ?? (holders.every((h) => h.type === type) ? type : undefined);
  await lockAssetBinding(client, ownerId, ids, media, target ? { ...options, target } : options);
  if (ids.length === 0) return;
  await insertAssetHolders(client, ownerId, holders, options?.work);
}

/** The owner lock is already held. Preserve the request order while protecting surviving outputs. */
export async function addAvailableConversationAssetHolds(
  client: PoolClient,
  ownerId: string,
  id: string,
  requested: readonly string[],
): Promise<string[]> {
  const { rows } = await lockReadyAssets(client, ownerId, requested, null, 'conversation');
  if (rows.length === 0) return [];
  const claimed = new Set(await claimedAssetKeys(client, rows, null));
  const available = new Set(
    rows.filter(({ raw_key }) => !claimed.has(raw_key)).map((asset) => asset.id),
  );
  const assetIds = requested.filter((assetId) => available.has(assetId));
  if (assetIds.length)
    await insertAssetHolders(client, ownerId, [{ type: 'conversation', id, assetIds }]);
  return assetIds;
}

/** Same-media-database transaction only. Install every new location before releasing any old one. */
export async function replaceAssetHolders(
  client: PoolClient,
  ownerId: string,
  holders: readonly StorageHolder[],
  media?: MediaType | readonly ExpectedReferenceMedia[],
  options?: BindingOptions,
): Promise<void> {
  await addAssetHolders(client, ownerId, holders, media, options);
  if (holders.length === 0) return;
  const { rows } = await client.query<{ asset_id: string; holder_type: string; holder_id: string }>(
    `DELETE FROM mio_asset_holders p USING ${holderRecords}
      WHERE p.owner_id=$1 AND p.holder_type=h.type AND p.holder_id=h.id
        AND NOT(p.asset_id=ANY(h."assetIds")) RETURNING p.asset_id,p.holder_type,p.holder_id`,
    [ownerId, JSON.stringify(holders)],
  );
  await releaseWorkBootstrap(client, ownerId, rows);
}

/** A removed saved position proves adoption. A prepared copy with no project yet proves only a reservation. */
async function releaseWorkBootstrap(
  client: PoolClient,
  ownerId: string,
  released: readonly { asset_id: string; holder_type: string; holder_id: string }[],
): Promise<void> {
  const work = released.flatMap(({ asset_id, holder_type, holder_id }) => {
    const [kind, id] = holder_type.split(':');
    return (kind === 'canvas' || kind === 'drama_project') &&
      id !== undefined &&
      isUuidV4(id) &&
      !holder_id.includes(taskSegment)
      ? [{ asset_id, kind, id }]
      : [];
  });
  if (work.length === 0) return;
  const {
    rows: [installed],
  } = await client.query<{ canvas: boolean; drama: boolean }>(
    `SELECT to_regclass('mio_canvases') IS NOT NULL AS canvas,
      to_regclass('mio_drama_projects') IS NOT NULL AS drama`,
  );
  const canvas = installed!.canvas
    ? `OR (b.kind='canvas' AND EXISTS(SELECT 1 FROM mio_canvases c WHERE c.owner_id=$1 AND c.id=b.id))`
    : '';
  const drama = installed!.drama
    ? `OR (b.kind='drama_project' AND EXISTS(SELECT 1 FROM mio_drama_projects p WHERE p.owner_id=$1 AND p.id=b.id))`
    : '';
  if (!canvas && !drama) return;
  await client.query(
    `DELETE FROM mio_asset_holders h
      USING jsonb_to_recordset($2::jsonb) b(asset_id uuid,kind text,id uuid)
      WHERE h.owner_id=$1 AND h.holder_type='asset' AND h.holder_id=h.asset_id::text
        AND h.asset_id=b.asset_id AND (false ${canvas} ${drama})`,
    [ownerId, JSON.stringify(work)],
  );
}

/** The calling domain has already authorized the context and exact saved position. */
export function replaceBusinessAssetReference(
  client: PoolClient,
  ownerId: string,
  reference: BusinessAssetReference,
): Promise<void> {
  return replaceAssetHolders(
    client,
    ownerId,
    [
      {
        type: businessHolderType(reference.context),
        id: reference.positionId,
        assetIds: reference.assetIds,
      },
    ],
    undefined,
    { work: reference.context },
  );
}

/** Query exact saved positions; neither selection nor URL signing calls the mutation above. */
export async function businessAssetReferences(
  client: PoolClient,
  ownerId: string,
  context: ResolveContext,
): Promise<readonly { positionId: string; assetId: string }[]> {
  return (
    await client.query<{ positionId: string; assetId: string }>(
      `SELECT holder_id AS "positionId",asset_id AS "assetId" FROM mio_asset_holders h
      WHERE owner_id=$1 AND holder_type=$2 AND ${savedPositionSQL} ORDER BY holder_id,asset_id`,
      [ownerId, businessHolderType(context)],
    )
  ).rows;
}

/** Only an integrated producer may hand off its upload bootstrap after installing all durable holds. */
export async function handoffAssetBootstrap(
  client: PoolClient,
  ownerId: string,
  assetIds: readonly string[],
  options?: { ownerLocked?: boolean },
): Promise<void> {
  if (assetIds.length === 0) return;
  if (!options?.ownerLocked) await lockAssetOwner(client, ownerId);
  await client.query(
    `DELETE FROM mio_asset_holders h WHERE h.owner_id=$1 AND h.asset_id=ANY($2::uuid[])
      AND h.holder_type IN ('asset','upload_lease')
      AND EXISTS(SELECT 1 FROM mio_asset_holders other WHERE other.owner_id=h.owner_id
        AND other.asset_id=h.asset_id AND (
          (h.holder_type='asset' AND h.holder_id=h.asset_id::text AND other.holder_type<>'asset')
          OR (h.holder_type='upload_lease' AND (other.holder_type='canvas:'||h.holder_id
            OR (h.holder_id='upload' AND (other.holder_type IN ('avatar','conversation','material','history') OR other.holder_type LIKE 'canvas:%'))))))`,
    [ownerId, assetIds],
  );
}
