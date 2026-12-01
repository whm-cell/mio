import type { PoolClient } from 'pg';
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

export function importMaterialGroup(client: PoolClient, item: Group, ownerId: string) {
  return inMediaTransaction(client, () =>
    writeDomainRow(client, 'material_group', item, async () => {
      await lockAssetOwner(client, ownerId);
      await client.query(
        `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,upstream_scope,
          upstream_group_id,group_type,name,auth_status,state,created_at,updated_at)
        VALUES($1,$2,'onelink',$3,'onelink-volc-ark',$4,$5,$6,$7,'ready',COALESCE($8,now()),COALESCE($9,now()))`,
        [
          item.id,
          ownerId,
          item.providerConfigId,
          item.upstreamGroupId,
          item.groupType,
          item.name,
          item.authStatus,
          item.createdAt,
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
          upstream_asset_id,asset_type,name,state,upstream_status,raw_snapshot,
          registration_credential_version,created_at,updated_at)
        VALUES($1,$2,'onelink',$3,$4,$5,'image',$6,$7,$8,$9::jsonb,1,COALESCE($10,now()),COALESCE($11,now()))`,
        [
          item.id,
          ownerId,
          item.groupId,
          source,
          item.upstreamAssetId,
          item.name,
          item.state,
          item.upstreamStatus,
          JSON.stringify(item.rawSnapshot),
          item.createdAt,
          item.updatedAt,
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
