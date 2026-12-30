import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import {
  handoffAssetBootstrap,
  lockAssetBinding,
  lockAssetOwner,
} from '../../../src/asset-library/references.ts';
import { inMediaTransaction, writeDomainRow } from './ledger.ts';
import type { MigrationPlan } from './load-model.ts';
import type { UploadProof } from './media.ts';

type Group = MigrationPlan['materialGroups'][number];
type Material = MigrationPlan['materials'][number];
type VideoArchive = MigrationPlan['materialArchive'][number];
type Archive = MigrationPlan['archives'][number];
const LEGACY_MATERIAL_SUPPLIER = 'onelink-volc-ark';

export function importMaterialGroup(client: PoolClient, item: Group, ownerId: string) {
  return inMediaTransaction(client, () =>
    writeDomainRow(client, 'material_group', item, async () => {
      await lockAssetOwner(client, ownerId);
      await client.query(
        `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,
          group_type,name,auth_status,state,created_at,updated_at)
        VALUES($1,$2,'onelink',$3,$4,$5,$6,'ready',COALESCE($7,now()),COALESCE($8,now()))`,
        [
          item.id,
          ownerId,
          item.providerConfigId,
          item.groupType,
          item.name,
          item.authStatus,
          item.createdAt,
          item.updatedAt,
        ],
      );
      await client.query(
        `INSERT INTO mio_material_group_bindings(
          id,owner_id,provider_type,group_id,supplier_id,upstream_group_id,state,last_synced_at)
         VALUES($1,$2,'onelink',$3,$4,$5,'ready',COALESCE($6,now()))`,
        [
          createId(),
          ownerId,
          item.id,
          LEGACY_MATERIAL_SUPPLIER,
          item.upstreamGroupId,
          item.updatedAt,
        ],
      );
    }),
  );
}

export function importMaterial(client: PoolClient, item: Material, ownerId: string) {
  return inMediaTransaction(client, () =>
    writeDomainRow(client, 'material', item, async () => {
      const source = item.sourceAssetId;
      if (source === null) await lockAssetOwner(client, ownerId);
      else await lockAssetBinding(client, ownerId, [source], 'image');
      await client.query(
        `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,
          asset_type,name,state,upstream_status,raw_snapshot,
          registration_credential_version,created_at,updated_at)
        VALUES($1,$2,'onelink',$3,$4,'image',$5,$6,$7,$8::jsonb,1,COALESCE($9,now()),COALESCE($10,now()))`,
        [
          item.id,
          ownerId,
          item.groupId,
          source,
          item.name,
          item.state,
          item.upstreamStatus,
          JSON.stringify(item.rawSnapshot),
          item.createdAt,
          item.updatedAt,
        ],
      );
      await client.query(
        `INSERT INTO mio_material_asset_bindings(
          id,owner_id,provider_type,material_id,group_binding_id,supplier_id,
          upstream_asset_id,upstream_status,state,last_synced_at)
         SELECT $1,$2,'onelink',$3,gb.id,$4,$5,$6,$7,COALESCE($8,now())
         FROM mio_material_group_bindings gb
         WHERE gb.owner_id=$2 AND gb.group_id=$9 AND gb.supplier_id=$4`,
        [
          createId(),
          ownerId,
          item.id,
          LEGACY_MATERIAL_SUPPLIER,
          item.upstreamAssetId,
          item.upstreamStatus,
          item.state,
          item.updatedAt,
          item.groupId,
        ],
      );
      if (source !== null) await handoffAssetBootstrap(client, ownerId, [source]);
    }),
  );
}

function archivalProof(assetIds: readonly string[], uploads: ReadonlyMap<string, UploadProof>) {
  return assetIds.map((assetId) => {
    const proof = uploads.get(assetId);
    if (!proof) throw new Error('MIGRATION_ARCHIVE_PROOF_UNAVAILABLE');
    return {
      assetId,
      storageObjectId: proof.sourceId,
      key: proof.key,
      etag: proof.etag,
      sizeBytes: proof.sizeBytes,
      sha256: proof.sha256,
    };
  });
}

function saveArchive(
  client: PoolClient,
  kind: string,
  item: Archive | VideoArchive,
  ownerId: string | null,
  payload: Readonly<Record<string, unknown>>,
) {
  return inMediaTransaction(client, () =>
    writeDomainRow(client, 'archive:' + kind, { ...item, sourceId: item.id }, () =>
      client.query(
        `INSERT INTO mio_legacy_migration_archive(kind,source_id,owner_id,payload)
        VALUES($1,$2,$3,$4::jsonb)`,
        [kind, item.id, ownerId, JSON.stringify({ sourceId: item.sourceId, ...payload })],
      ),
    ),
  );
}

export function archiveVideo(
  client: PoolClient,
  item: VideoArchive,
  ownerId: string,
  uploads: ReadonlyMap<string, UploadProof>,
) {
  return saveArchive(client, 'material_video', item, ownerId, {
    ...item,
    originals: archivalProof(item.sourceAssetId === null ? [] : [item.sourceAssetId], uploads),
  });
}

export function archiveUnsupported(
  client: PoolClient,
  item: Archive,
  ownerId: string | null,
  uploads: ReadonlyMap<string, UploadProof>,
) {
  return saveArchive(client, item.kind, item, ownerId, {
    scopeId: item.scopeId,
    detail: item.payload,
    originals: archivalProof(item.assetIds, uploads),
  });
}
