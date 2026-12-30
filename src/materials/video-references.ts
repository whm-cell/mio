import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { PoolClient } from 'pg';
import { lockAssetOwner } from '../asset-library/references.ts';
import { MaterialUpstreamError } from '../integrations/onelink/materials.ts';
import { MaterialError, observedMaterialStatus } from './contracts.ts';
import type { MaterialAssetType, MaterialUpstream } from './contracts.ts';

/** Admission carries only the local identity. Supplier identity is resolved by the runner. */
export interface VideoMaterialObservation {
  readonly materialId: string;
  readonly assetType: MaterialAssetType;
  readonly groupId: string;
  readonly providerConfigId: string | null;
  readonly upstreamAssetId: string | null;
  readonly upstreamGroupId: string | null;
  readonly sourceAssetId: string | null;
}

export interface VideoMaterialReference {
  readonly index: number;
  readonly material: VideoMaterialObservation;
}
export interface VideoMaterialReservation extends VideoMaterialReference {
  readonly requestId: string;
}

export type VideoMaterialSlot = {
  readonly index: number;
  readonly materialId: string;
  readonly upstreamAssetId?: string | null;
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
  AND m.provider_type='onelink' AND m.state='active' AND g.state='ready'
  AND m.source_asset_id IS NOT DISTINCT FROM r.source_asset_id AND m.asset_type=r.asset_type`;

export async function videoMaterialSources(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  materialIds: readonly string[],
): Promise<VideoMaterialObservation[]> {
  const uniqueIds = [...new Set(materialIds)];
  const { rows } = await client.query<{
    materialId: string;
    groupId: string;
    sourceAssetId: string | null;
    assetType: MaterialAssetType;
    materialState: string;
    groupState: string;
    groupType: string;
    groupAuthStatus: string;
  }>(
    `SELECT m.id AS "materialId",g.id AS "groupId",m.source_asset_id AS "sourceAssetId",
      m.asset_type AS "assetType",m.state AS "materialState",g.state AS "groupState",
      g.group_type AS "groupType",g.auth_status AS "groupAuthStatus"
    FROM mio_materials m JOIN mio_material_groups g
      ON g.id=m.group_id AND g.owner_id=m.owner_id AND g.provider_type=m.provider_type
    WHERE m.owner_id=$1 AND m.id=ANY($2::uuid[])`,
    [ownerId, uniqueIds],
  );
  if (rows.length !== uniqueIds.length)
    throw new MaterialError(HTTP_STATUS.NOT_FOUND, 'MATERIAL_NOT_FOUND');
  return uniqueIds.map((id) => {
    const row = rows.find((candidate) => candidate.materialId === id)!;
    if (
      row.materialState !== 'active' ||
      row.groupState !== 'ready' ||
      (row.groupType === 'real' && row.groupAuthStatus !== 'verified')
    )
      throw inactive();
    return {
      materialId: row.materialId,
      assetType: row.assetType,
      groupId: row.groupId,
      providerConfigId: null,
      sourceAssetId: row.sourceAssetId,
      upstreamAssetId: null,
      upstreamGroupId: null,
    };
  });
}

/** Retained for explicit remote verification callers. Admission itself never calls this. */
export async function verifyVideoMaterials(
  upstream: Pick<MaterialUpstream, 'getGroup' | 'getMaterial'>,
  key: string,
  sources: readonly VideoMaterialObservation[],
  signal: AbortSignal,
): Promise<void> {
  const groups = new Set<string>();
  for (const source of sources) {
    if (!source.upstreamAssetId || !source.upstreamGroupId) throw unavailable();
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
  const sources = await videoMaterialSources(client, ownerId, [
    ...new Set(references.map(({ material }) => material.materialId)),
  ]);
  const byId = new Map(sources.map((source) => [source.materialId, source]));
  for (const { material } of references) {
    const current = byId.get(material.materialId);
    if (
      !current ||
      current.groupId !== material.groupId ||
      current.sourceAssetId !== material.sourceAssetId ||
      current.assetType !== material.assetType
    )
      throw inactive();
  }
  await client.query(
    `INSERT INTO mio_material_references(
      owner_id,request_id,input_index,material_id,group_id,provider_config_id,
      supplier_id,upstream_asset_id,upstream_group_id,source_asset_id,asset_type)
    SELECT $1,r.request_id,r.input_index,r.material_id,r.group_id,NULL,NULL,NULL,NULL,r.source_asset_id,r.asset_type
    FROM jsonb_to_recordset($2::jsonb) AS r(
      request_id uuid,input_index integer,material_id uuid,group_id uuid,source_asset_id uuid,asset_type text)`,
    [
      ownerId,
      JSON.stringify(
        references.map(({ requestId, index, material }) => ({
          request_id: requestId,
          input_index: index,
          material_id: material.materialId,
          group_id: material.groupId,
          source_asset_id: material.sourceAssetId,
          asset_type: material.assetType,
        })),
      ),
    ],
  );
}

export async function readReservedVideoMaterials(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  requestId: string,
): Promise<VideoMaterialObservation[]> {
  const { rows } = await client.query<VideoMaterialObservation>(
    `SELECT material_id AS "materialId",group_id AS "groupId",provider_config_id AS "providerConfigId",
      upstream_asset_id AS "upstreamAssetId",upstream_group_id AS "upstreamGroupId",
      source_asset_id AS "sourceAssetId",asset_type AS "assetType"
    FROM mio_material_references WHERE owner_id=$1 AND request_id=$2 AND state='reserved'
    ORDER BY input_index`,
    [ownerId, requestId],
  );
  return rows;
}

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
    WHERE r.owner_id=$1 AND r.request_id=$2 AND r.state='reserved' AND ${currentReference}
    RETURNING r.input_index AS index,r.material_id AS "materialId",r.asset_type AS "mediaType"`,
    [ownerId, requestId, videoJobId],
  );
  const byIndex = new Map(rows.map((row) => [row.index, row]));
  if (
    rows.length !== materials.length ||
    materials.some(({ index, materialId, mediaType = 'image' }) => {
      const row = byIndex.get(index);
      return row?.materialId !== materialId || row.mediaType !== mediaType;
    })
  )
    throw inactive();
}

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
      supplier_id,upstream_asset_id,upstream_group_id,source_asset_id,asset_type,video_job_id,state)
    SELECT $1,$2,r.input_index,r.material_id,r.group_id,NULL,NULL,NULL,NULL,r.source_asset_id,r.asset_type,$3,'attached'
    FROM (
      SELECT slot.index AS input_index,
        (slot.material->>'materialId')::uuid AS material_id,
        (slot.material->>'groupId')::uuid AS group_id,
        (slot.material->>'sourceAssetId')::uuid AS source_asset_id,
        slot.material->>'assetType' AS asset_type
      FROM jsonb_to_recordset($4::jsonb) AS slot(index integer,material jsonb)
    ) r, ${referenceSource}
    WHERE ${currentReference}
    ON CONFLICT(owner_id,request_id,input_index) DO NOTHING`,
    [ownerId, requestId, videoJobId, JSON.stringify(references)],
  );
  if (rowCount !== references.length) throw inactive();
}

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
