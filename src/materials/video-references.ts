import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { PoolClient } from 'pg';
import { lockAssetOwner } from '../asset-library/references.ts';
import { MaterialUpstreamError } from '../integrations/onelink/materials.ts';
import { MaterialError, observedMaterialStatus } from './contracts.ts';
import type { MaterialAssetType, MaterialUpstream } from './contracts.ts';

export interface VideoMaterialObservation {
  readonly materialId: string;
  readonly assetType: MaterialAssetType;
  readonly groupId: string;
  readonly providerConfigId: string;
  readonly upstreamAssetId: string;
  readonly upstreamGroupId: string;
  readonly sourceAssetId: string | null;
}

interface MaterialSource extends Omit<
  VideoMaterialObservation,
  'upstreamAssetId' | 'upstreamGroupId'
> {
  upstreamAssetId: string | null;
  upstreamGroupId: string | null;
  materialState: string;
  groupState: string;
  groupType: string;
  groupAuthStatus: string;
}

export interface VideoMaterialReference {
  readonly index: number;
  readonly material: VideoMaterialObservation;
}
export interface VideoMaterialReservation extends VideoMaterialReference {
  readonly requestId: string;
}

type VideoMaterialSlot = {
  readonly index: number;
  readonly materialId: string;
  readonly upstreamAssetId: string;
  readonly mediaType?: MaterialAssetType;
};
const inactive = () => new MaterialError(HTTP_STATUS.CONFLICT, 'MATERIAL_NOT_ACTIVE');
const unavailable = (publicMessage?: string) =>
  new MaterialError(
    HTTP_STATUS.SERVICE_UNAVAILABLE,
    'MATERIAL_VERIFICATION_UNAVAILABLE',
    undefined,
    publicMessage ? { publicMessage } : undefined,
  );
const referenceSource = `mio_materials m JOIN mio_material_groups g
  ON g.owner_id=m.owner_id AND g.id=m.group_id AND g.provider_type=m.provider_type`;
const currentReference = `m.owner_id=r.owner_id AND m.id=r.material_id AND m.group_id=r.group_id
  AND m.state='active' AND g.state='ready' AND g.provider_config_id=r.provider_config_id
  AND m.upstream_asset_id=r.upstream_asset_id AND g.upstream_group_id=r.upstream_group_id
  AND m.source_asset_id IS NOT DISTINCT FROM r.source_asset_id AND m.asset_type=r.asset_type`;

export async function videoMaterialSources(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  materialIds: readonly string[],
  providerConfigId: string,
): Promise<VideoMaterialObservation[]> {
  const { rows } = await client.query<MaterialSource>(
    `SELECT m.id AS "materialId", g.id AS "groupId", g.provider_config_id AS "providerConfigId",
      m.upstream_asset_id AS "upstreamAssetId", g.upstream_group_id AS "upstreamGroupId",
      m.source_asset_id AS "sourceAssetId", m.asset_type AS "assetType",
      m.state AS "materialState", g.state AS "groupState",
      g.group_type AS "groupType", g.auth_status AS "groupAuthStatus"
    FROM mio_materials m JOIN mio_material_groups g
      ON g.id=m.group_id AND g.owner_id=m.owner_id AND g.provider_type=m.provider_type
    WHERE m.owner_id=$1 AND m.id=ANY($2::uuid[])`,
    [ownerId, materialIds],
  );
  if (rows.length !== materialIds.length)
    throw new MaterialError(HTTP_STATUS.NOT_FOUND, 'MATERIAL_NOT_FOUND');
  return rows.map((row) => {
    if (
      row.materialState !== 'active' ||
      row.groupState !== 'ready' ||
      (row.groupType === 'real' && row.groupAuthStatus !== 'verified') ||
      !row.upstreamAssetId ||
      !row.upstreamGroupId
    )
      throw inactive();
    if (row.providerConfigId !== providerConfigId) throw unavailable();
    return {
      materialId: row.materialId,
      assetType: row.assetType,
      groupId: row.groupId,
      providerConfigId: row.providerConfigId,
      sourceAssetId: row.sourceAssetId,
      upstreamAssetId: row.upstreamAssetId,
      upstreamGroupId: row.upstreamGroupId,
    };
  });
}

/** The selected owner account must still see these exact IDs, with a single group lookup. */
export async function verifyVideoMaterials(
  upstream: Pick<MaterialUpstream, 'getGroup' | 'getMaterial'>,
  key: string,
  sources: readonly VideoMaterialObservation[],
  signal: AbortSignal,
): Promise<void> {
  const groups = new Set<string>();
  for (const source of sources) {
    let item;
    try {
      signal.throwIfAborted();
      if (!groups.has(source.upstreamGroupId)) {
        await upstream.getGroup(key, source.upstreamGroupId, signal);
        groups.add(source.upstreamGroupId);
      }
      item = await upstream.getMaterial(
        key,
        source.upstreamAssetId,
        source.upstreamGroupId,
        signal,
      );
      signal.throwIfAborted();
    } catch (error) {
      if (error instanceof MaterialUpstreamError) {
        if (error.code === 'UPSTREAM_RESOURCE_NOT_FOUND') throw inactive();
        if (!error.uncertain && error.publicMessage) throw unavailable(error.publicMessage);
      }
      throw unavailable();
    }
    if (
      item.id !== source.upstreamAssetId ||
      item.groupId !== source.upstreamGroupId ||
      item.assetType !== source.assetType
    )
      throw unavailable();
    const { state } = observedMaterialStatus(item.status);
    if (state === 'unknown') throw unavailable();
    if (state !== 'active') throw inactive();
  }
}

export async function reserveVideoMaterials(
  client: PoolClient,
  ownerId: string,
  references: readonly VideoMaterialReservation[],
): Promise<void> {
  if (!references.length) return;
  await lockAssetOwner(client, ownerId);
  const sources = await videoMaterialSources(
    client,
    ownerId,
    [...new Set(references.map(({ material }) => material.materialId))],
    references[0]!.material.providerConfigId,
  );
  const byId = new Map(sources.map((source) => [source.materialId, source]));
  for (const { material } of references) {
    const current = byId.get(material.materialId)!;
    if (
      current.groupId !== material.groupId ||
      current.providerConfigId !== material.providerConfigId ||
      current.upstreamAssetId !== material.upstreamAssetId ||
      current.upstreamGroupId !== material.upstreamGroupId ||
      current.sourceAssetId !== material.sourceAssetId ||
      current.assetType !== material.assetType
    )
      throw inactive();
  }
  await client.query(
    `INSERT INTO mio_material_references(
      owner_id,request_id,input_index,material_id,group_id,provider_config_id,
      upstream_asset_id,upstream_group_id,source_asset_id,asset_type)
    SELECT $1,r.request_id,r.input_index,r.material_id,r.group_id,r.provider_config_id,
      r.upstream_asset_id,r.upstream_group_id,r.source_asset_id,r.asset_type
    FROM jsonb_to_recordset($2::jsonb) AS r(
      request_id uuid,input_index integer,material_id uuid,group_id uuid,provider_config_id uuid,
      upstream_asset_id text,upstream_group_id text,source_asset_id uuid,asset_type text)`,
    [
      ownerId,
      JSON.stringify(
        references.map(({ requestId, index, material }) => ({
          request_id: requestId,
          input_index: index,
          material_id: material.materialId,
          group_id: material.groupId,
          provider_config_id: material.providerConfigId,
          upstream_asset_id: material.upstreamAssetId,
          upstream_group_id: material.upstreamGroupId,
          source_asset_id: material.sourceAssetId,
          asset_type: material.assetType,
        })),
      ),
    ],
  );
}

/** Rehydrate private observations without including supplier IDs in an orchestration record. */
export async function readReservedVideoMaterials(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  requestId: string,
): Promise<VideoMaterialObservation[]> {
  const { rows } = await client.query<VideoMaterialObservation>(
    `SELECT material_id AS "materialId",group_id AS "groupId",
      provider_config_id AS "providerConfigId",upstream_asset_id AS "upstreamAssetId",
      upstream_group_id AS "upstreamGroupId",source_asset_id AS "sourceAssetId",asset_type AS "assetType"
    FROM mio_material_references WHERE owner_id=$1 AND request_id=$2 AND state='reserved'
    ORDER BY input_index`,
    [ownerId, requestId],
  );
  return rows;
}

/** Native acceptance takes over the exact holds recorded by the owning business transaction. */
export async function attachVideoMaterials(
  client: PoolClient,
  ownerId: string,
  requestId: string,
  videoJobId: string,
  materials: readonly VideoMaterialSlot[],
): Promise<void> {
  await lockAssetOwner(client, ownerId);
  const { rows } = await client.query<VideoMaterialSlot>(
    `UPDATE mio_material_references r SET video_job_id=$3,state='attached'
    FROM ${referenceSource}
    WHERE r.owner_id=$1 AND r.request_id=$2 AND r.state='reserved'
      AND ${currentReference}
    RETURNING r.input_index AS index,r.material_id AS "materialId",
      r.upstream_asset_id AS "upstreamAssetId",r.asset_type AS "mediaType"`,
    [ownerId, requestId, videoJobId],
  );
  const byIndex = new Map(rows.map((row) => [row.index, row]));
  if (
    rows.length !== materials.length ||
    materials.some(({ index, materialId, upstreamAssetId, mediaType = 'image' }) => {
      const row = byIndex.get(index);
      return (
        row?.materialId !== materialId ||
        row.upstreamAssetId !== upstreamAssetId ||
        row.mediaType !== mediaType
      );
    })
  )
    throw inactive();
}

/** Public admission inserts the exact live observations in the native job transaction. */
export async function insertAttachedVideoMaterials(
  client: PoolClient,
  ownerId: string,
  requestId: string,
  videoJobId: string,
  references: readonly VideoMaterialReference[],
): Promise<void> {
  await lockAssetOwner(client, ownerId);
  const { rowCount } = await client.query(
    `INSERT INTO mio_material_references(
      owner_id,request_id,input_index,material_id,group_id,provider_config_id,
      upstream_asset_id,upstream_group_id,source_asset_id,asset_type,video_job_id,state)
    SELECT r.owner_id,$2,r.input_index,r.material_id,r.group_id,r.provider_config_id,
      r.upstream_asset_id,r.upstream_group_id,r.source_asset_id,r.asset_type,$3,'attached'
    FROM (
      SELECT $1::text AS owner_id, slot.index AS input_index,
        (slot.material->>'materialId')::uuid AS material_id,
        (slot.material->>'groupId')::uuid AS group_id,
        (slot.material->>'providerConfigId')::uuid AS provider_config_id,
        slot.material->>'upstreamAssetId' AS upstream_asset_id,
        slot.material->>'upstreamGroupId' AS upstream_group_id,
        (slot.material->>'sourceAssetId')::uuid AS source_asset_id,
        slot.material->>'assetType' AS asset_type
      FROM jsonb_to_recordset($4::jsonb) AS slot(index integer,material jsonb)
    ) r, ${referenceSource}
    WHERE ${currentReference} AND (g.group_type<>'real' OR g.auth_status='verified')
    ON CONFLICT(owner_id,request_id,input_index) DO NOTHING`,
    [ownerId, requestId, videoJobId, JSON.stringify(references)],
  );
  if (rowCount !== references.length) throw inactive();
}

/** A refresh may have observed a revocation after the original upstream lookup. */
export async function assertAttachedVideoMaterials(
  client: PoolClient,
  ownerId: string,
  jobId: string,
  expectedCount: number,
): Promise<void> {
  await lockAssetOwner(client, ownerId);
  const { rowCount } = await client.query(
    `SELECT 1 FROM mio_material_references r, ${referenceSource}
    WHERE r.owner_id=$1 AND r.video_job_id=$2 AND r.state='attached' AND ${currentReference}`,
    [ownerId, jobId],
  );
  if (rowCount !== expectedCount) throw inactive();
}

export async function releaseReservedVideoMaterials(
  client: PoolClient,
  ownerId: string,
  requestIds: readonly string[],
): Promise<void> {
  if (!requestIds.length) return;
  const { rows } = await client.query<{ present: boolean }>(
    "SELECT to_regclass('mio_material_references') IS NOT NULL AS present",
  );
  if (!rows[0]!.present) return;
  await client.query(
    `UPDATE mio_material_references SET state='released'
    WHERE owner_id=$1 AND request_id=ANY($2::uuid[]) AND state='reserved'`,
    [ownerId, requestIds],
  );
}

export async function releaseAttachedVideoMaterials(
  client: PoolClient,
  ownerId: string,
  jobId: string,
): Promise<void> {
  await client.query(
    `UPDATE mio_material_references SET state='released'
    WHERE owner_id=$1 AND video_job_id=$2 AND state='attached'`,
    [ownerId, jobId],
  );
}

export async function assertVideoMaterialsIdle(
  client: PoolClient,
  ownerId: string,
  groupId: string,
  materialId?: string,
): Promise<void> {
  const result = await client.query(
    `SELECT 1 FROM mio_material_references WHERE owner_id=$1 AND group_id=$2
    AND state IN ('reserved','attached')${materialId === undefined ? '' : ' AND material_id=$3'} LIMIT 1`,
    materialId === undefined ? [ownerId, groupId] : [ownerId, groupId, materialId],
  );
  if (result.rowCount) throw new MaterialError(HTTP_STATUS.CONFLICT, 'RESOURCE_IN_USE');
}
