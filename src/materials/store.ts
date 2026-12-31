import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createLogger } from '@mio/foundation/logging';
import {
  MATERIAL_GROUP_NOT_READY_PUBLIC_MESSAGE,
  MATERIAL_SYNC_LEASE_EXPIRED,
  MaterialError,
  observedMaterialStatus,
} from './contracts.ts';
import type {
  CountedGroupRow,
  GroupBindingRow,
  GroupRow,
  MaterialAssetBindingRow,
  MaterialRow,
  OperationKind,
  OperationRow,
  UpstreamMaterial,
  MaterialSourceSnapshot,
} from './contracts.ts';
import type { MaterialSourceIdentity } from '../assets/contracts.ts';
import type { AccountCredentialSnapshot } from '../providers/contracts.ts';
import { MaterialAuthStore, withMaterialTransaction } from './auth-store.ts';
import { checkMaterialAuthSchema } from './auth-schema.ts';
import { checkMaterialSchema } from './schema.ts';
import {
  handoffAssetBootstrap,
  lockAssetBinding,
  lockAssetOwner,
} from '../asset-library/references.ts';
import { assertVideoMaterialsIdle, videoMaterialSources } from './video-references.ts';

const log = createLogger('app', 'material-store');
const missing = () => new MaterialError(HTTP_STATUS.NOT_FOUND, 'MATERIAL_NOT_FOUND');
const conflict = (code = 'REVISION_CONFLICT') =>
  new MaterialError(
    HTTP_STATUS.CONFLICT,
    code,
    undefined,
    code === 'MATERIAL_GROUP_NOT_READY'
      ? { publicMessage: MATERIAL_GROUP_NOT_READY_PUBLIC_MESSAGE }
      : undefined,
  );
const syncExpired = `(last_sync_status IS NOT DISTINCT FROM 'running' AND
  (sync_lease_until IS NULL OR sync_lease_until<=statement_timestamp())) AS sync_expired`;
const groupMaterialCount = `(SELECT count(*)::int FROM mio_materials m
  WHERE m.owner_id=g.owner_id AND m.group_id=g.id AND m.state<>'deleted') AS material_count`;
const groupCovers = `CROSS JOIN LATERAL (
  SELECT COALESCE(jsonb_agg(jsonb_build_object('materialId',recent.id,'assetType',recent.asset_type)
    ORDER BY recent.created_at DESC,recent.id DESC) FILTER (WHERE recent.state='active'),'[]'::jsonb) AS cover_materials
  FROM (
    SELECT m.id,m.asset_type,m.state,m.created_at FROM mio_materials m
    WHERE g.state='ready' AND m.owner_id=g.owner_id AND m.group_id=g.id AND m.state<>'deleted'
    ORDER BY m.created_at DESC,m.id DESC LIMIT 2
  ) recent
) covers`;
const materialListFields = `id,owner_id,provider_type,group_id,source_asset_id,
  asset_type,name,state,upstream_status,registration_credential_version,last_synced_at,
  next_query_at,error_code,error_message,revision,created_at,updated_at,deleted_at`;
const operationExpired = `(state IN ('creating','deleting') AND lease_until<=clock_timestamp()) AS lease_expired`;
type ObservedOperation = OperationRow & { lease_expired: boolean | null };
type Query = Pick<Pool, 'query'> | PoolClient;
export interface MaterialCursor {
  createdAt: string;
  id: string;
}

/** Short database transactions own every claim. No upstream request runs inside a transaction. */
export class MaterialStore {
  readonly authentication: MaterialAuthStore;
  private readonly pool: Pool;
  private readonly authCleanupTimer?: ReturnType<typeof setInterval>;
  private authCleanup: Promise<void> | undefined;

  constructor(pool: Pool, authentication: MaterialAuthStore, cleanupAuthSessions: boolean) {
    this.pool = pool;
    this.authentication = authentication;
    if (cleanupAuthSessions)
      this.authCleanupTimer = setInterval(() => {
        if (this.authCleanup) return;
        this.authCleanup = this.authentication
          .expire()
          .catch(() => log.error('MATERIAL_AUTH_EXPIRY_CLEANUP_FAILED'))
          .finally(() => {
            this.authCleanup = undefined;
          });
      }, 30_000).unref();
  }

  private async group(client: Query, owner: string, id: string, lock = false): Promise<GroupRow> {
    const row = (
      await client.query<GroupRow>(
        `SELECT *, ${syncExpired} FROM mio_material_groups WHERE owner_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`,
        [owner, id],
      )
    ).rows[0];
    if (!row) throw missing();
    return row;
  }

  private async material(
    client: Query,
    owner: string,
    id: string,
    lock = false,
  ): Promise<MaterialRow> {
    const row = (
      await client.query<MaterialRow>(
        `SELECT * FROM mio_materials WHERE owner_id=$1 AND id=$2${lock ? ' FOR UPDATE' : ''}`,
        [owner, id],
      )
    ).rows[0];
    if (!row) throw missing();
    return row;
  }

  async ownedGroup(owner: string, id: string): Promise<GroupRow> {
    const row = await this.group(this.pool, owner, id);
    if (row.state === 'deleted') throw missing();
    return row;
  }

  async ownedGroupSummary(owner: string, id: string): Promise<CountedGroupRow> {
    const row = (
      await this.pool.query<CountedGroupRow>(
        `SELECT g.*, ${syncExpired}, ${groupMaterialCount}, covers.cover_materials
         FROM mio_material_groups g ${groupCovers}
         WHERE g.owner_id=$1 AND g.id=$2 AND g.state<>'deleted'`,
        [owner, id],
      )
    ).rows[0];
    if (!row) throw missing();
    return row;
  }

  async ownedMaterial(owner: string, id: string): Promise<MaterialRow> {
    const row = await this.material(this.pool, owner, id);
    if (row.state === 'deleted') throw missing();
    return row;
  }

  async groupBinding(
    owner: string,
    groupId: string,
    supplierId: string,
    lock = false,
  ): Promise<GroupBindingRow | undefined> {
    return (
      await this.pool.query<GroupBindingRow>(
        `SELECT b.* FROM mio_material_group_bindings b
         WHERE b.owner_id=$1 AND b.group_id=$2 AND b.supplier_id=$3
           AND b.state NOT IN ('invalidated','deleted')
         ${lock ? 'FOR UPDATE' : ''}`,
        [owner, groupId, supplierId],
      )
    ).rows[0];
  }

  async materialBinding(
    owner: string,
    materialId: string,
    supplierId: string,
    lock = false,
  ): Promise<MaterialAssetBindingRow | undefined> {
    return (
      await this.pool.query<MaterialAssetBindingRow>(
        `SELECT b.* FROM mio_material_asset_bindings b
         JOIN mio_material_group_bindings gb ON gb.id=b.group_binding_id
         WHERE b.owner_id=$1 AND b.material_id=$2 AND b.supplier_id=$3
           AND b.state NOT IN ('invalidated','deleted')
         ${lock ? 'FOR UPDATE' : ''}`,
        [owner, materialId, supplierId],
      )
    ).rows[0];
  }

  async reserveGroupBinding(owner: string, groupId: string, supplierId: string) {
    return withMaterialTransaction(this.pool, async (client) => {
      await this.group(client, owner, groupId, true);
      const leaseId = createId();
      const row = (
        await client.query<GroupBindingRow>(
          `INSERT INTO mio_material_group_bindings(id,owner_id,provider_type,group_id,supplier_id,state,lease_id,lease_until)
           VALUES($1,$2,'onelink',$3,$4,'creating',$5,clock_timestamp()+interval '75 seconds')
           ON CONFLICT (group_id,supplier_id) WHERE state NOT IN ('invalidated','deleted') DO NOTHING
           RETURNING *`,
          [createId(), owner, groupId, supplierId, leaseId],
        )
      ).rows[0];
      if (row) return { binding: row, acquired: true };
      const existing = (
        await client.query<GroupBindingRow>(
          `SELECT * FROM mio_material_group_bindings
           WHERE owner_id=$1 AND group_id=$2 AND supplier_id=$3
           AND state NOT IN ('invalidated','deleted') FOR UPDATE`,
          [owner, groupId, supplierId],
        )
      ).rows[0]!;
      if (
        existing.state === 'creating' &&
        existing.upstream_group_id === null &&
        existing.lease_until !== null &&
        existing.lease_until <=
          (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now
      ) {
        await client.query(
          `UPDATE mio_material_group_bindings SET state='unknown',lease_id=NULL,lease_until=NULL,updated_at=now()
           WHERE owner_id=$1 AND id=$2 AND state='creating' AND upstream_group_id IS NULL`,
          [owner, existing.id],
        );
        existing.state = 'unknown';
        existing.lease_id = null;
        existing.lease_until = null;
      }
      return { binding: existing, acquired: false };
    });
  }

  async discardCreatingGroupBinding(
    owner: string,
    bindingId: string,
    leaseId: string,
  ): Promise<void> {
    await this.pool.query(
      `DELETE FROM mio_material_group_bindings
       WHERE owner_id=$1 AND id=$2 AND state='creating' AND lease_id=$3`,
      [owner, bindingId, leaseId],
    );
  }

  async markGroupBindingUnknown(owner: string, bindingId: string, leaseId: string): Promise<void> {
    await this.pool.query(
      `UPDATE mio_material_group_bindings SET state='unknown',lease_id=NULL,lease_until=NULL,updated_at=now()
       WHERE owner_id=$1 AND id=$2 AND state='creating' AND lease_id=$3`,
      [owner, bindingId, leaseId],
    );
  }

  async finishGroupBinding(
    owner: string,
    bindingId: string,
    leaseId: string,
    upstreamGroupId: string,
  ): Promise<GroupBindingRow> {
    return withMaterialTransaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      const row = (
        await client.query<GroupBindingRow>(
          `UPDATE mio_material_group_bindings SET upstream_group_id=$4,state='ready',lease_id=NULL,
          lease_until=NULL,last_synced_at=now(),updated_at=now()
         WHERE owner_id=$1 AND id=$2 AND state='creating' AND lease_id=$3
           AND lease_until>clock_timestamp() RETURNING *`,
          [owner, bindingId, leaseId, upstreamGroupId],
        )
      ).rows[0];
      if (!row) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      return row;
    });
  }

  async invalidateGroupBinding(owner: string, bindingId: string): Promise<void> {
    await withMaterialTransaction(this.pool, async (client) => {
      await client.query(
        `UPDATE mio_material_group_bindings SET state='invalidated',deleted_at=now(),updated_at=now()
         WHERE owner_id=$1 AND id=$2 AND state NOT IN ('deleted','invalidated')`,
        [owner, bindingId],
      );
      await client.query(
        `UPDATE mio_material_asset_bindings SET state='invalidated',deleted_at=now(),updated_at=now()
         WHERE owner_id=$1 AND group_binding_id=$2 AND state='active'`,
        [owner, bindingId],
      );
    });
  }

  async claimAssetBinding(
    owner: string,
    materialId: string,
    groupBindingId: string,
    supplierId: string,
  ): Promise<{ binding: MaterialAssetBindingRow; acquired: boolean }> {
    return withMaterialTransaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      await this.material(client, owner, materialId, true);
      const existing = (
        await client.query<MaterialAssetBindingRow>(
          `SELECT * FROM mio_material_asset_bindings
           WHERE owner_id=$1 AND material_id=$2 AND supplier_id=$3
             AND state NOT IN ('invalidated','deleted') FOR UPDATE`,
          [owner, materialId, supplierId],
        )
      ).rows[0];
      if (existing) {
        if (
          existing.state === 'certifying' &&
          existing.lease_until !== null &&
          existing.lease_until <=
            (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0]!.now
        ) {
          await client.query(
            `UPDATE mio_material_asset_bindings SET state='unknown',lease_id=NULL,lease_until=NULL,updated_at=now()
             WHERE owner_id=$1 AND id=$2 AND state='certifying'`,
            [owner, existing.id],
          );
          existing.state = 'unknown';
          existing.lease_id = null;
          existing.lease_until = null;
        }
        return { binding: existing, acquired: false };
      }
      const row = (
        await client.query<MaterialAssetBindingRow>(
          `INSERT INTO mio_material_asset_bindings(
             id,owner_id,provider_type,material_id,group_binding_id,supplier_id,state,lease_id,lease_until)
           VALUES($1,$2,'onelink',$3,$4,$5,'certifying',$6,clock_timestamp()+interval '75 seconds')
           ON CONFLICT (material_id,supplier_id) WHERE state NOT IN ('invalidated','deleted') DO NOTHING
           RETURNING *`,
          [createId(), owner, materialId, groupBindingId, supplierId, createId()],
        )
      ).rows[0];
      if (row) return { binding: row, acquired: true };
      const raced = (
        await client.query<MaterialAssetBindingRow>(
          `SELECT * FROM mio_material_asset_bindings
           WHERE owner_id=$1 AND material_id=$2 AND supplier_id=$3
             AND state NOT IN ('invalidated','deleted') FOR UPDATE`,
          [owner, materialId, supplierId],
        )
      ).rows[0];
      if (!raced) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      return { binding: raced, acquired: false };
    });
  }

  async claimBindingPoll(
    owner: string,
    bindingId: string,
  ): Promise<MaterialAssetBindingRow | undefined> {
    return (
      await this.pool.query<MaterialAssetBindingRow>(
        `UPDATE mio_material_asset_bindings SET next_query_at=clock_timestamp()+interval '3 seconds',updated_at=now()
         WHERE owner_id=$1 AND id=$2 AND state IN ('processing','unknown')
           AND upstream_asset_id IS NOT NULL
           AND (next_query_at IS NULL OR next_query_at<=clock_timestamp()) RETURNING *`,
        [owner, bindingId],
      )
    ).rows[0];
  }

  async updateAssetBinding(
    owner: string,
    bindingId: string,
    update: {
      state: MaterialAssetBindingRow['state'];
      upstreamAssetId?: string | null;
      upstreamStatus?: string | null;
      errorCode?: string | null;
      errorMessage?: string | null;
      nextQueryAt?: '3s' | null;
      expectedState?: MaterialAssetBindingRow['state'];
      expectedLeaseId?: string | null;
    },
  ): Promise<MaterialAssetBindingRow> {
    return withMaterialTransaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      const row = (
        await client.query<MaterialAssetBindingRow>(
          `UPDATE mio_material_asset_bindings SET
           state=$3,upstream_asset_id=COALESCE($4,upstream_asset_id),upstream_status=$5,
           error_code=$6,error_message=$7,lease_id=NULL,lease_until=NULL,
           next_query_at=CASE WHEN $8::text='3s' THEN clock_timestamp()+interval '3 seconds' ELSE NULL END,
           updated_at=now(),deleted_at=CASE WHEN $3 IN ('invalidated','deleted') THEN now() ELSE deleted_at END
         WHERE owner_id=$1 AND id=$2
           AND ($9::text IS NULL OR state=$9::text)
           AND ($10::uuid IS NULL OR lease_id=$10::uuid) RETURNING *`,
          [
            owner,
            bindingId,
            update.state,
            update.upstreamAssetId ?? null,
            update.upstreamStatus ?? null,
            update.errorCode ?? null,
            update.errorMessage ?? null,
            update.nextQueryAt ?? null,
            update.expectedState ?? null,
            update.expectedLeaseId ?? null,
          ],
        )
      ).rows[0];
      if (!row) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      return row;
    });
  }

  async discardCertifyingAssetBinding(
    owner: string,
    bindingId: string,
    leaseId: string,
  ): Promise<void> {
    await this.pool.query(
      `DELETE FROM mio_material_asset_bindings
       WHERE owner_id=$1 AND id=$2 AND state='certifying' AND lease_id=$3`,
      [owner, bindingId, leaseId],
    );
  }

  async markAssetBindingUnknown(
    owner: string,
    bindingId: string,
    leaseId: string,
    upstreamAssetId?: string,
    errorCode?: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE mio_material_asset_bindings SET state='unknown',upstream_asset_id=COALESCE($4,upstream_asset_id),
        error_code=$5,lease_id=NULL,lease_until=NULL,updated_at=now()
       WHERE owner_id=$1 AND id=$2 AND state='certifying' AND lease_id=$3`,
      [owner, bindingId, leaseId, upstreamAssetId ?? null, errorCode ?? null],
    );
  }

  videoSources(ownerId: string, materialIds: readonly string[]) {
    return videoMaterialSources(this.pool, ownerId, materialIds);
  }

  async materialSourceIdentity(
    owner: string,
    assetId: string,
  ): Promise<MaterialSourceIdentity | undefined> {
    const row = (
      await this.pool.query<{
        raw_key: string | null;
        source_etag: string | null;
        size_bytes: string;
        content_type: string;
      }>(
        `SELECT raw_key,source_etag,size_bytes,content_type FROM mio_assets
         WHERE owner_id=$1 AND id=$2 AND state='ready' AND raw_key IS NOT NULL`,
        [owner, assetId],
      )
    ).rows[0];
    if (!row?.raw_key || !row.source_etag) return;
    return {
      assetId,
      rawKey: row.raw_key,
      rawEtag: row.source_etag,
      size: Number(row.size_bytes),
      contentType: row.content_type,
    };
  }

  async groups(
    owner: string,
    type: string | undefined,
    limit: number,
    cursor?: MaterialCursor,
  ): Promise<CountedGroupRow[]> {
    const parameters: unknown[] = [owner];
    const typeFilter = type === undefined ? '' : ` AND g.group_type=$${parameters.push(type)}`;
    const cursorFilter = cursor
      ? ` AND (g.created_at,g.id)<($${parameters.push(cursor.createdAt)}::timestamptz,$${parameters.push(cursor.id)}::uuid)`
      : '';
    const pageLimit = parameters.push(limit + 1);
    return (
      await this.pool.query<CountedGroupRow>(
        `SELECT g.*, ${syncExpired}, to_char(g.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time,
           ${groupMaterialCount}, covers.cover_materials
         FROM (
           SELECT g.* FROM mio_material_groups g WHERE g.owner_id=$1 AND g.state IN ('ready','deleting')${typeFilter}${cursorFilter}
           ORDER BY g.created_at DESC,g.id DESC LIMIT $${pageLimit}
         ) g ${groupCovers}
         ORDER BY g.created_at DESC,g.id DESC`,
        parameters,
      )
    ).rows;
  }

  async materials(
    owner: string,
    groupId: string,
    limit: number,
    cursor?: MaterialCursor,
  ): Promise<Omit<MaterialRow, 'raw_snapshot'>[]> {
    await this.ownedGroup(owner, groupId);
    const parameters: unknown[] = [owner, groupId];
    const cursorFilter = cursor
      ? ` AND (created_at,id)<($${parameters.push(cursor.createdAt)}::timestamptz,$${parameters.push(cursor.id)}::uuid)`
      : '';
    const pageLimit = parameters.push(limit + 1);
    return (
      await this.pool.query<Omit<MaterialRow, 'raw_snapshot'>>(
        `SELECT ${materialListFields}, to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time
         FROM mio_materials WHERE owner_id=$1 AND group_id=$2 AND state<>'deleted'${cursorFilter}
         ORDER BY created_at DESC,id DESC LIMIT $${pageLimit}`,
        parameters,
      )
    ).rows;
  }

  async operation(owner: string, id: string): Promise<OperationRow> {
    const existing = (
      await this.pool.query<ObservedOperation>(
        `SELECT *, ${operationExpired} FROM mio_material_operations WHERE owner_id=$1 AND id=$2`,
        [owner, id],
      )
    ).rows[0];
    if (!existing) throw missing();
    if (!existing.lease_expired) return existing;
    return withMaterialTransaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      // Targets are immutable once the admitting transaction commits. Lock the group before
      // re-reading the operation, so completion and failure settlement share G -> O -> M.
      if (existing.target_group_id) await this.group(client, owner, existing.target_group_id, true);
      const row = (
        await client.query<ObservedOperation>(
          `SELECT *, ${operationExpired} FROM mio_material_operations WHERE owner_id=$1 AND id=$2 FOR UPDATE`,
          [owner, id],
        )
      ).rows[0];
      if (!row) throw missing();
      if (row.lease_expired) {
        const updated = (
          await client.query<OperationRow>(
            "UPDATE mio_material_operations SET state='unknown',error_code='UPSTREAM_RESULT_UNKNOWN',error_message=NULL,lease_id=NULL,lease_until=NULL,updated_at=now() WHERE id=$1 RETURNING *",
            [id],
          )
        ).rows[0]!;
        if (row.target_material_id)
          await client.query(
            "UPDATE mio_materials SET state='unknown',error_code='UPSTREAM_RESULT_UNKNOWN',error_message=NULL,updated_at=now() WHERE owner_id=$1 AND id=$2 AND state='registering'",
            [owner, row.target_material_id],
          );
        else if (row.target_group_id)
          await client.query(
            "UPDATE mio_material_groups SET state='unknown',updated_at=now() WHERE owner_id=$1 AND id=$2 AND state='creating'",
            [owner, row.target_group_id],
          );
        return updated;
      }
      return row;
    });
  }

  async previous(
    owner: string,
    kind: OperationKind,
    requestId: string,
    inputHash: string,
  ): Promise<OperationRow | undefined> {
    const row = (
      await this.pool.query<OperationRow>(
        'SELECT * FROM mio_material_operations WHERE owner_id=$1 AND kind=$2 AND request_id=$3',
        [owner, kind, requestId],
      )
    ).rows[0];
    if (row && row.input_hash !== inputHash) throw conflict('IDEMPOTENCY_CONFLICT');
    return row;
  }

  async beginRegister(
    owner: string,
    requestId: string,
    inputHash: string,
    group: GroupRow,
    assetId: string,
    name: string,
    source: MaterialSourceSnapshot,
    credential: AccountCredentialSnapshot,
    supplierId?: string,
  ): Promise<{ operation: OperationRow; fresh: boolean }> {
    return withMaterialTransaction(this.pool, async (client) => {
      if (!supplierId) throw conflict('MATERIAL_SUPPLIER_NOT_PINNED');
      const line = supplierId;
      // Holder triggers take GC-key locks; accounting must precede the asset and group locks.
      await lockAssetOwner(client, owner);
      const current = await this.group(client, owner, group.id, true);
      const previous = (
        await client.query<OperationRow>(
          "SELECT * FROM mio_material_operations WHERE owner_id=$1 AND kind='register_material' AND request_id=$2",
          [owner, requestId],
        )
      ).rows[0];
      if (previous) {
        if (previous.input_hash !== inputHash) throw conflict('IDEMPOTENCY_CONFLICT');
        return { operation: previous, fresh: false };
      }
      this.assertMutable(current);
      if (current.group_type === 'real' && current.auth_status !== 'verified')
        throw conflict('MATERIAL_GROUP_NOT_READY');
      const binding = (
        await client.query<GroupBindingRow>(
          `SELECT * FROM mio_material_group_bindings
           WHERE owner_id=$1 AND group_id=$2 AND supplier_id=$3 AND state='ready' FOR UPDATE`,
          [owner, current.id, line],
        )
      ).rows[0];
      if (!binding?.upstream_group_id) throw conflict('MATERIAL_GROUP_NOT_READY');
      const groupOperation = await client.query(
        `SELECT 1 FROM mio_material_operations WHERE owner_id=$1 AND target_group_id=$2
         AND target_material_id IS NULL AND state IN ('creating','deleting','unknown') LIMIT 1`,
        [owner, current.id],
      );
      if (groupOperation.rowCount) throw conflict('MATERIAL_BUSY');
      await lockAssetBinding(client, owner, [assetId]).catch((error: unknown) => {
        if (error instanceof HttpError)
          throw new MaterialError(
            error.status,
            error.code,
            error.message,
            error.publicMessage ? { publicMessage: error.publicMessage } : undefined,
          );
        throw error;
      });
      const asset = await client.query(
        'SELECT 1 FROM mio_assets WHERE owner_id=$1 AND id=$2 AND raw_key=$3 AND size_bytes=$4 AND content_type=$5',
        [owner, assetId, source.rawKey, source.size, source.contentType],
      );
      if (!asset.rowCount) throw conflict('ASSET_NOT_READY');
      const lease = createId();
      const op = (
        await client.query<OperationRow>(
          `INSERT INTO mio_material_operations(id,owner_id,request_id,kind,input_hash,state,provider_config_id,credential_version,protocol_snapshot,lease_id,lease_until)
        VALUES($1,$2,$3,'register_material',$4,'creating',$5,$6,$7,$8,clock_timestamp()+interval '75 seconds')
        ON CONFLICT(owner_id,kind,request_id) DO NOTHING RETURNING *`,
          [
            createId(),
            owner,
            requestId,
            inputHash,
            credential.providerConfigId,
            credential.credentialVersion,
            { version: 1, supplierId: line, upstreamGroupId: binding.upstream_group_id },
            lease,
          ],
        )
      ).rows[0];
      if (!op) {
        const old = (
          await client.query<OperationRow>(
            "SELECT * FROM mio_material_operations WHERE owner_id=$1 AND kind='register_material' AND request_id=$2",
            [owner, requestId],
          )
        ).rows[0]!;
        if (old.input_hash !== inputHash) throw conflict('IDEMPOTENCY_CONFLICT');
        return { operation: old, fresh: false };
      }
      const id = createId();
      const { assetType, ...rawSnapshot } = source;
      await client.query(
        `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,source_asset_id,asset_type,name,state,raw_snapshot,registration_credential_version)
        VALUES($1,$2,'onelink',$3,$4,$5,$6,'registering',$7,$8)`,
        [
          id,
          owner,
          current.id,
          assetId,
          assetType,
          name,
          rawSnapshot,
          credential.credentialVersion,
        ],
      );
      await handoffAssetBootstrap(client, owner, [assetId]);
      return {
        operation: (
          await client.query<OperationRow>(
            'UPDATE mio_material_operations SET target_group_id=$2,target_material_id=$3 WHERE id=$1 RETURNING *',
            [op.id, current.id, id],
          )
        ).rows[0]!,
        fresh: true,
      };
    });
  }

  async finishRegister(
    owner: string,
    op: OperationRow,
    id: string,
    requestId: string | null,
  ): Promise<void> {
    await withMaterialTransaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      const group = await this.group(client, owner, op.target_group_id!, true);
      if (group.state !== 'ready') throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      const claim = await client.query(
        "SELECT 1 FROM mio_material_operations WHERE owner_id=$1 AND id=$2 AND lease_id=$3 AND state='creating' AND input_hash=$4 AND lease_until>clock_timestamp() FOR UPDATE",
        [owner, op.id, op.lease_id, op.input_hash],
      );
      if (!claim.rowCount) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      const binding = (
        await client.query<GroupBindingRow>(
          `SELECT * FROM mio_material_group_bindings
           WHERE owner_id=$1 AND group_id=$2 AND supplier_id=$3 AND upstream_group_id=$4 AND state='ready' FOR UPDATE`,
          [
            owner,
            op.target_group_id,
            op.protocol_snapshot.supplierId,
            op.protocol_snapshot.upstreamGroupId,
          ],
        )
      ).rows[0];
      if (!binding) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      const entity = await client.query(
        "UPDATE mio_materials SET state='processing',error_message=NULL,next_query_at=now()+interval '4 seconds',updated_at=now() WHERE owner_id=$1 AND id=$2 AND state='registering' AND group_id=$3",
        [owner, op.target_material_id, op.target_group_id],
      );
      if (entity.rowCount !== 1) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      await client.query(
        `INSERT INTO mio_material_asset_bindings(
          id,owner_id,provider_type,material_id,group_binding_id,supplier_id,upstream_asset_id,
          state,next_query_at)
         VALUES($1,$2,'onelink',$3,$4,$5,$6,'processing',clock_timestamp()+interval '3 seconds')
         ON CONFLICT (material_id,supplier_id) WHERE state NOT IN ('invalidated','deleted')
         DO UPDATE SET upstream_asset_id=EXCLUDED.upstream_asset_id,state='processing',
           next_query_at=EXCLUDED.next_query_at,updated_at=now()`,
        [createId(), owner, op.target_material_id, binding.id, op.protocol_snapshot.supplierId, id],
      );
      const closed = await client.query(
        "UPDATE mio_material_operations SET state='succeeded',error_message=NULL,result_local_id=target_material_id,upstream_request_id=$5,lease_id=NULL,lease_until=NULL,updated_at=now() WHERE owner_id=$1 AND id=$2 AND lease_id=$3 AND input_hash=$4 AND lease_until>clock_timestamp()",
        [owner, op.id, op.lease_id, op.input_hash, requestId],
      );
      if (closed.rowCount !== 1) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
    });
  }

  async beginCreate(
    owner: string,
    requestId: string,
    inputHash: string,
    name: string,
    credential: AccountCredentialSnapshot,
    supplierId?: string,
  ): Promise<{ operation: OperationRow; fresh: boolean }> {
    return withMaterialTransaction(this.pool, async (client) => {
      if (!supplierId) throw conflict('MATERIAL_SUPPLIER_NOT_PINNED');
      const op = (
        await client.query<OperationRow>(
          `INSERT INTO mio_material_operations(id,owner_id,request_id,kind,input_hash,state,provider_config_id,credential_version,protocol_snapshot,lease_id,lease_until)
        VALUES($1,$2,$3,'create_group',$4,'creating',$5,$6,'{"version":1}',$7,clock_timestamp()+interval '75 seconds')
        ON CONFLICT(owner_id,kind,request_id) DO NOTHING RETURNING *`,
          [
            createId(),
            owner,
            requestId,
            inputHash,
            credential.providerConfigId,
            credential.credentialVersion,
            createId(),
          ],
        )
      ).rows[0];
      if (!op) {
        const old = (
          await client.query<OperationRow>(
            "SELECT * FROM mio_material_operations WHERE owner_id=$1 AND kind='create_group' AND request_id=$2",
            [owner, requestId],
          )
        ).rows[0]!;
        if (old.input_hash !== inputHash) throw conflict('IDEMPOTENCY_CONFLICT');
        return { operation: old, fresh: false };
      }
      const groupId = createId();
      await client.query(
        `INSERT INTO mio_material_groups(id,owner_id,provider_type,provider_config_id,group_type,name,auth_status,state)
        VALUES($1,$2,'onelink',$3,'aigc',$4,'not_applicable','creating')`,
        [groupId, owner, credential.providerConfigId, name],
      );
      return {
        operation: (
          await client.query<OperationRow>(
            'UPDATE mio_material_operations SET target_group_id=$2,protocol_snapshot=$3 WHERE id=$1 RETURNING *',
            [op.id, groupId, supplierId ? { version: 1, supplierId } : { version: 1 }],
          )
        ).rows[0]!,
        fresh: true,
      };
    });
  }

  async finishCreate(
    owner: string,
    operation: OperationRow,
    upstreamId: string,
    requestId: string | null,
  ): Promise<void> {
    await withMaterialTransaction(this.pool, async (client) => {
      await this.group(client, owner, operation.target_group_id!, true);
      const claim = (
        await client.query<OperationRow>(
          "SELECT * FROM mio_material_operations WHERE owner_id=$1 AND id=$2 AND state='creating' AND lease_id=$3 AND lease_until>clock_timestamp() AND input_hash=$4 FOR UPDATE",
          [owner, operation.id, operation.lease_id, operation.input_hash],
        )
      ).rows[0];
      if (!claim) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      const saved = await client.query(
        "UPDATE mio_material_groups SET state='ready',updated_at=now() WHERE owner_id=$1 AND id=$2 AND state='creating'",
        [owner, operation.target_group_id],
      );
      if (saved.rowCount !== 1) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      await client.query(
        `INSERT INTO mio_material_group_bindings(
          id,owner_id,provider_type,group_id,supplier_id,upstream_group_id,state)
         VALUES($1,$2,'onelink',$3,$4,$5,'ready')`,
        [
          createId(),
          owner,
          operation.target_group_id,
          operation.protocol_snapshot.supplierId,
          upstreamId,
        ],
      );
      const closed = await client.query(
        "UPDATE mio_material_operations SET state='succeeded',error_message=NULL,result_local_id=target_group_id,upstream_request_id=$2,lease_id=NULL,lease_until=NULL,updated_at=now() WHERE owner_id=$1 AND id=$3 AND lease_id=$4 AND input_hash=$5 AND lease_until>clock_timestamp()",
        [owner, requestId, operation.id, operation.lease_id, operation.input_hash],
      );
      if (closed.rowCount !== 1) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
    });
  }

  async failOperation(
    owner: string,
    operation: OperationRow,
    uncertain: boolean,
    code: string,
    errorMessage: string | null,
    knownCreate?: { id: string; requestId: string | null },
  ): Promise<void> {
    await withMaterialTransaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      if (operation.target_group_id)
        await this.group(client, owner, operation.target_group_id, true);
      const row = (
        await client.query<OperationRow>(
          `UPDATE mio_material_operations SET state=$4,error_code=$5,error_message=$9,lease_id=NULL,lease_until=NULL,updated_at=now(),
          protocol_snapshot=CASE WHEN kind IN ('create_group','register_material') AND $6::text IS NOT NULL THEN protocol_snapshot || jsonb_build_object('upstreamId',$6::text) ELSE protocol_snapshot END,
          upstream_request_id=CASE WHEN kind IN ('create_group','register_material') AND $6::text IS NOT NULL THEN $7 ELSE upstream_request_id END
        WHERE owner_id=$1 AND id=$2 AND input_hash=$8 AND ((lease_id=$3 AND state IN ('creating','deleting')) OR
          (kind IN ('create_group','register_material') AND state='unknown' AND lease_id IS NULL AND protocol_snapshot->>'upstreamId' IS NULL AND $6::text IS NOT NULL)) RETURNING *`,
          [
            owner,
            operation.id,
            operation.lease_id,
            uncertain ? 'unknown' : 'failed',
            code,
            knownCreate?.id ?? null,
            knownCreate?.requestId ?? null,
            operation.input_hash,
            errorMessage,
          ],
        )
      ).rows[0];
      if (!row) return;
      if (row.target_material_id)
        await client.query(
          "UPDATE mio_materials SET state=$3,error_code=$4,error_message=$5,revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2 AND state IN ('registering','deleting')",
          [
            owner,
            row.target_material_id,
            uncertain ? 'unknown' : (row.protocol_snapshot.previousState ?? 'failed'),
            code,
            row.protocol_snapshot.previousState === 'unknown' ? null : errorMessage,
          ],
        );
      else if (row.target_group_id)
        await client.query(
          "UPDATE mio_material_groups SET state=$3,deleted_at=CASE WHEN $3='deleted' THEN now() ELSE deleted_at END,revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2 AND state IN ('creating','deleting')",
          [
            owner,
            row.target_group_id,
            uncertain ? 'unknown' : row.kind === 'delete_group_upstream' ? 'ready' : 'deleted',
          ],
        );
    });
  }

  private assertMutable(row: GroupRow, expected?: number) {
    if (expected !== undefined && row.revision !== expected) throw conflict();
    if (row.state !== 'ready') throw conflict('MATERIAL_GROUP_NOT_READY');
  }

  private async claimGroupLease(
    client: PoolClient,
    owner: string,
    id: string,
    lease: string,
    seconds: number,
    cursor?: string | null,
  ): Promise<void> {
    // The prior holder is inactive. Settle its expired sync before replacing its deadline.
    const claim = await client.query(
      `UPDATE mio_material_groups SET sync_lease_id=$3,sync_lease_until=clock_timestamp()+($4::integer*interval '1 second'),
      sync_cursor=COALESCE($5::text,sync_cursor),
      last_sync_attempt_at=CASE WHEN $5 IS NOT NULL THEN now() ELSE last_sync_attempt_at END,
      last_sync_status=CASE WHEN $5 IS NOT NULL THEN 'running' WHEN last_sync_status='running' THEN 'failed' ELSE last_sync_status END,
      last_sync_error_code=CASE WHEN $5 IS NOT NULL THEN NULL WHEN last_sync_status='running' THEN $6 ELSE last_sync_error_code END
      WHERE owner_id=$1 AND id=$2 AND (sync_lease_until IS NULL OR sync_lease_until<=clock_timestamp())`,
      [owner, id, lease, seconds, cursor ?? null, MATERIAL_SYNC_LEASE_EXPIRED],
    );
    if (claim.rowCount !== 1) throw conflict('MATERIAL_BUSY');
  }

  private async assertNoPendingRegistration(client: PoolClient, owner: string, id: string) {
    const registration = await client.query(
      "SELECT 1 FROM mio_material_operations WHERE owner_id=$1 AND target_group_id=$2 AND kind='register_material' AND state IN ('creating','unknown') LIMIT 1",
      [owner, id],
    );
    if (registration.rowCount) throw conflict('MATERIAL_BUSY');
  }

  async claimGroup(
    owner: string,
    id: string,
    revision: number | undefined,
    cursor?: string | null,
    supplierId?: string,
  ): Promise<{ group: GroupRow; lease: string }> {
    return withMaterialTransaction(this.pool, async (client) => {
      const row = await this.group(client, owner, id, true);
      this.assertMutable(row, revision);
      if (supplierId !== undefined) {
        const binding = (
          await client.query<GroupBindingRow>(
            `SELECT 1 FROM mio_material_group_bindings
             WHERE owner_id=$1 AND group_id=$2 AND supplier_id=$3 AND state='ready' AND upstream_group_id IS NOT NULL`,
            [owner, id, supplierId],
          )
        ).rows[0];
        if (!binding) throw conflict('MATERIAL_GROUP_NOT_READY');
      }
      await this.assertNoPendingRegistration(client, owner, id);
      const lease = createId();
      await this.claimGroupLease(client, owner, id, lease, 60, cursor);
      return { group: row, lease };
    });
  }

  async rename(owner: string, id: string, lease: string, name: string): Promise<GroupRow> {
    const row = (
      await this.pool.query<GroupRow>(
        `UPDATE mio_material_groups SET name=$4,revision=revision+1,sync_lease_id=NULL,sync_lease_until=NULL,
      updated_at=now() WHERE owner_id=$1 AND id=$2 AND state='ready' AND sync_lease_id=$3 AND sync_lease_until>clock_timestamp() RETURNING *`,
        [owner, id, lease, name],
      )
    ).rows[0];
    if (!row) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
    return row;
  }

  async releaseGroup(owner: string, id: string, lease: string, syncError?: string): Promise<void> {
    await this.pool.query(
      `UPDATE mio_material_groups SET sync_lease_id=NULL,sync_lease_until=NULL,
      last_sync_status=CASE WHEN $4::text IS NOT NULL THEN 'failed' ELSE last_sync_status END,
      last_sync_error_code=COALESCE($4,last_sync_error_code)
      WHERE owner_id=$1 AND id=$2 AND sync_lease_id=$3 AND sync_lease_until>clock_timestamp() AND state='ready'`,
      [owner, id, lease, syncError ?? null],
    );
  }

  async applySync(
    owner: string,
    group: GroupRow,
    lease: string,
    items: UpstreamMaterial[],
    next: string | null,
    credentialVersion: number,
    supplierId?: string,
  ): Promise<void> {
    await withMaterialTransaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      if (!supplierId) throw conflict('MATERIAL_SUPPLIER_NOT_PINNED');
      const current = await client.query(
        `SELECT 1 FROM mio_material_groups WHERE owner_id=$1 AND id=$2 AND provider_type='onelink'
         AND state='ready' AND sync_lease_id=$3 AND sync_lease_until>clock_timestamp() FOR UPDATE`,
        [owner, group.id, lease],
      );
      if (!current.rowCount) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      const binding = (
        await client.query<GroupBindingRow>(
          `SELECT * FROM mio_material_group_bindings
           WHERE owner_id=$1 AND group_id=$2 AND supplier_id=$3 AND state='ready' AND upstream_group_id IS NOT NULL
           FOR UPDATE`,
          [owner, group.id, supplierId],
        )
      ).rows[0];
      if (!binding) throw conflict('MATERIAL_GROUP_NOT_READY');

      // A registration can start during ListAssets. Recheck under the same group lock as beginRegister.
      await this.assertNoPendingRegistration(client, owner, group.id);
      const page = items.map((item) => {
        if (item.groupId !== binding.upstream_group_id) throw conflict('UPSTREAM_RESPONSE_INVALID');
        const observation = observedMaterialStatus(item.status);
        return {
          id: createId(),
          upstream_id: item.id,
          asset_type: item.assetType,
          name: item.name,
          state: observation.state,
          upstream_status: item.status,
          error_code: observation.errorCode,
        };
      });
      for (const item of page) {
        const existing = (
          await client.query<{
            material_id: string;
            binding_id: string;
            binding_state: MaterialAssetBindingRow['state'];
            material_state: MaterialRow['state'];
          }>(
            `SELECT b.material_id,b.id AS binding_id,b.state AS binding_state,m.state AS material_state FROM mio_material_asset_bindings b
             JOIN mio_materials m ON m.owner_id=b.owner_id AND m.id=b.material_id
             WHERE b.owner_id=$1 AND b.group_binding_id=$2 AND b.supplier_id=$3
               AND b.upstream_asset_id=$4 FOR UPDATE`,
            [owner, binding.id, supplierId, item.upstream_id],
          )
        ).rows[0];
        const existingState = existing?.binding_state;
        const nextState =
          existingState === 'active' && item.state === 'processing' ? 'active' : item.state;
        const nextMaterialState =
          existing?.material_state === 'active' && item.state === 'processing'
            ? 'active'
            : item.state;
        if (existing) {
          if (existing.binding_state === 'deleted' || existing.material_state === 'deleted')
            continue;
          const pendingDelete = await client.query(
            `SELECT 1 FROM mio_material_operations
             WHERE owner_id=$1 AND target_material_id=$2 AND kind='delete_material_upstream'
               AND state='unknown' LIMIT 1`,
            [owner, existing.material_id],
          );
          if (pendingDelete.rowCount) continue;
          await client.query(
            `UPDATE mio_material_asset_bindings SET upstream_status=$3,state=$4,error_code=$5,
              error_message=NULL,deleted_at=CASE WHEN $4='deleted' THEN deleted_at ELSE NULL END,updated_at=now()
             WHERE owner_id=$1 AND id=$2`,
            [owner, existing.binding_id, item.upstream_status, nextState, item.error_code],
          );
          await client.query(
            `UPDATE mio_materials SET name=$3,asset_type=$4,state=$5,error_code=$6,error_message=NULL,revision=revision+1,deleted_at=CASE WHEN $5='deleted' THEN deleted_at ELSE NULL END,updated_at=now()
             WHERE owner_id=$1 AND id=$2`,
            [
              owner,
              existing.material_id,
              item.name,
              item.asset_type,
              nextMaterialState,
              item.error_code,
            ],
          );
          continue;
        }
        const materialId = createId();
        await client.query(
          `INSERT INTO mio_materials(id,owner_id,provider_type,group_id,asset_type,name,state,
            error_code,raw_snapshot,registration_credential_version,last_synced_at)
           VALUES($1,$2,'onelink',$3,$4,$5,$6,$7,'{}',$8,now())`,
          [
            materialId,
            owner,
            group.id,
            item.asset_type,
            item.name,
            item.state,
            item.error_code,
            credentialVersion,
          ],
        );
        await client.query(
          `INSERT INTO mio_material_asset_bindings(
            id,owner_id,provider_type,material_id,group_binding_id,supplier_id,upstream_asset_id,
            upstream_status,state,error_code)
           VALUES($1,$2,'onelink',$3,$4,$5,$6,$7,$8,$9)`,
          [
            createId(),
            owner,
            materialId,
            binding.id,
            supplierId,
            item.upstream_id,
            item.upstream_status,
            nextState,
            item.error_code,
          ],
        );
      }
      const saved = await client.query(
        `UPDATE mio_material_groups SET sync_cursor=$4,sync_lease_id=NULL,sync_lease_until=NULL,last_sync_status='succeeded',
         last_sync_error_code=NULL,last_synced_at=now(),updated_at=now()
         WHERE owner_id=$1 AND id=$2 AND sync_lease_id=$3 AND sync_lease_until>clock_timestamp() AND state='ready'`,
        [owner, group.id, lease, next],
      );
      if (saved.rowCount !== 1) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
    });
  }

  async removeLocal(
    owner: string,
    kind: 'group' | 'material',
    id: string,
    revision: number,
    cascade = false,
  ): Promise<GroupRow | MaterialRow> {
    return withMaterialTransaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      const materialRef = kind === 'material' ? await this.material(client, owner, id) : undefined;
      const group = await this.group(client, owner, materialRef?.group_id ?? id, true);
      const row = materialRef ? await this.material(client, owner, id, true) : group;
      if (row.state === 'deleted') return row;
      if (row.revision !== revision) throw conflict();
      if (
        ['unknown', 'deleting'].includes(group.state) ||
        ['creating', 'registering'].includes(row.state)
      )
        throw conflict('MATERIAL_BUSY');
      await this.assertIdle(client, owner, group, materialRef?.id);
      await assertVideoMaterialsIdle(client, owner, group.id, materialRef?.id);
      return kind === 'group'
        ? this.tombstoneGroup(client, owner, id, cascade, [group.state])
        : this.tombstoneMaterial(client, owner, id, [row.state as MaterialRow['state']]);
    });
  }

  async removeLocalWithOperation(
    owner: string,
    requestId: string,
    inputHash: string,
    kind: 'group' | 'material',
    id: string,
    revision: number,
    credential?: Pick<AccountCredentialSnapshot, 'providerConfigId' | 'credentialVersion'>,
    supplierId?: string,
    confirmCascade = false,
  ): Promise<OperationRow> {
    return withMaterialTransaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      const operationKind: OperationKind =
        kind === 'group' ? 'delete_group_upstream' : 'delete_material_upstream';
      const previous = (
        await client.query<OperationRow>(
          'SELECT * FROM mio_material_operations WHERE owner_id=$1 AND kind=$2 AND request_id=$3',
          [owner, operationKind, requestId],
        )
      ).rows[0];
      if (previous) {
        if (previous.input_hash !== inputHash) throw conflict('IDEMPOTENCY_CONFLICT');
        return previous;
      }

      const materialRef = kind === 'material' ? await this.material(client, owner, id) : undefined;
      const group = await this.group(client, owner, materialRef?.group_id ?? id, true);
      const row = materialRef ? await this.material(client, owner, id, true) : group;
      if (row.state === 'deleted') throw missing();
      if (row.revision !== revision) throw conflict();
      if (
        ['unknown', 'deleting', 'creating', 'registering'].includes(group.state) ||
        (kind === 'material' && ['deleting', 'creating', 'registering'].includes(row.state))
      )
        throw conflict('MATERIAL_BUSY');
      await this.assertIdle(client, owner, group, materialRef?.id);
      await assertVideoMaterialsIdle(client, owner, group.id, materialRef?.id);

      const providerConfigId = credential?.providerConfigId ?? group.provider_config_id;
      const credentialVersion =
        credential?.credentialVersion ?? materialRef?.registration_credential_version ?? 1;
      const protocolSnapshot = {
        version: 1 as const,
        ...(supplierId ? { supplierId } : {}),
        ...(kind === 'group' && confirmCascade ? { confirmCascade: true as const } : {}),
      };
      if (kind === 'group')
        await this.tombstoneGroup(client, owner, id, confirmCascade, [group.state]);
      else await this.tombstoneMaterial(client, owner, id, [row.state as MaterialRow['state']]);

      const operation = (
        await client.query<OperationRow>(
          `INSERT INTO mio_material_operations(
             id,owner_id,request_id,kind,input_hash,state,target_group_id,target_material_id,
             provider_config_id,credential_version,protocol_snapshot,result_local_id)
           VALUES($1,$2,$3,$4,$5,'succeeded',$6,$7,$8,$9,$10,$11)
           ON CONFLICT(owner_id,kind,request_id) DO NOTHING RETURNING *`,
          [
            createId(),
            owner,
            requestId,
            operationKind,
            inputHash,
            group.id,
            kind === 'material' ? id : null,
            providerConfigId,
            credentialVersion,
            protocolSnapshot,
            id,
          ],
        )
      ).rows[0];
      if (operation) return operation;
      const old = (
        await client.query<OperationRow>(
          'SELECT * FROM mio_material_operations WHERE owner_id=$1 AND kind=$2 AND request_id=$3',
          [owner, operationKind, requestId],
        )
      ).rows[0]!;
      if (old.input_hash !== inputHash) throw conflict('IDEMPOTENCY_CONFLICT');
      return old;
    });
  }

  private async assertIdle(
    client: PoolClient,
    owner: string,
    group: GroupRow,
    materialId?: string,
    exceptOperation?: string,
  ) {
    const busy = await client.query(
      `SELECT 1 FROM mio_material_groups WHERE owner_id=$1 AND id=$2 AND sync_lease_until>clock_timestamp()`,
      [owner, group.id],
    );
    if (busy.rowCount) throw conflict('MATERIAL_BUSY');
    const parameters: unknown[] = [owner, group.id];
    // A NULL material target denotes an operation on the whole group, so it also blocks
    // an individual member. Omitted filters are separate SQL shapes, not NULL parameters.
    const materialFilter =
      materialId === undefined
        ? ''
        : ` AND (target_material_id IS NULL OR target_material_id=$${parameters.push(materialId)}::uuid)`;
    const operationFilter =
      exceptOperation === undefined ? '' : ` AND id<>$${parameters.push(exceptOperation)}::uuid`;
    const operation = await client.query(
      `SELECT 1 FROM mio_material_operations WHERE owner_id=$1 AND target_group_id=$2
      ${materialFilter}${operationFilter}
      AND state IN ('creating','deleting','unknown') LIMIT 1`,
      parameters,
    );
    if (operation.rowCount) throw conflict('MATERIAL_BUSY');
  }

  private async assertEmpty(client: PoolClient, owner: string, id: string) {
    if (
      (
        await client.query(
          "SELECT 1 FROM mio_materials WHERE owner_id=$1 AND group_id=$2 AND state<>'deleted' LIMIT 1",
          [owner, id],
        )
      ).rowCount
    )
      throw conflict('RESOURCE_IN_USE');
  }

  async precheckGroupDelete(
    owner: string,
    id: string,
    revision: number,
    confirmCascade: boolean,
    supplierId?: string,
  ) {
    return withMaterialTransaction(this.pool, async (client) => {
      const group = await this.group(client, owner, id, true);
      if (group.revision !== revision) throw conflict();
      if (group.state !== 'ready' && group.state !== 'failed')
        throw conflict('MATERIAL_GROUP_NOT_READY');
      await this.assertIdle(client, owner, group);
      await assertVideoMaterialsIdle(client, owner, id);
      if (
        (
          await client.query(
            `SELECT 1 FROM mio_material_references
             WHERE owner_id=$1 AND group_id=$2 AND state IN ('reserved','attached') LIMIT 1`,
            [owner, id],
          )
        ).rowCount
      )
        throw conflict('RESOURCE_IN_USE');
      if (!confirmCascade) await this.assertEmpty(client, owner, id);
      const binding =
        supplierId && group.state !== 'failed'
          ? await client.query<GroupBindingRow>(
              `SELECT * FROM mio_material_group_bindings
             WHERE owner_id=$1 AND group_id=$2 AND supplier_id=$3
               AND state NOT IN ('invalidated','deleted') FOR UPDATE`,
              [owner, id, supplierId],
            )
          : { rows: [] as GroupBindingRow[] };
      return {
        upstreamId: binding.rows[0]?.upstream_group_id ?? null,
      };
    });
  }

  async precheckMaterialDelete(owner: string, id: string, revision: number): Promise<void> {
    await withMaterialTransaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      const materialRef = await this.material(client, owner, id);
      const group = await this.group(client, owner, materialRef.group_id, true);
      const material = await this.material(client, owner, id, true);
      this.assertMutable(group);
      if (material.revision !== revision) throw conflict();
      await this.assertIdle(client, owner, group, id);
      await assertVideoMaterialsIdle(client, owner, group.id, id);
      if (
        (
          await client.query(
            `SELECT 1 FROM mio_material_references
             WHERE owner_id=$1 AND material_id=$2 AND state IN ('reserved','attached') LIMIT 1`,
            [owner, id],
          )
        ).rowCount
      )
        throw conflict('RESOURCE_IN_USE');
    });
  }

  async beginDelete(
    owner: string,
    requestId: string,
    hash: string,
    kind: 'group' | 'material',
    id: string,
    revision: number,
    credential: AccountCredentialSnapshot,
    groupCheck?: { upstreamId: string; confirmCascade: boolean },
    supplierId?: string,
  ): Promise<{ operation: OperationRow; fresh: boolean }> {
    return withMaterialTransaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      const opKind: OperationKind =
        kind === 'group' ? 'delete_group_upstream' : 'delete_material_upstream';
      const previous = (
        await client.query<OperationRow>(
          'SELECT * FROM mio_material_operations WHERE owner_id=$1 AND kind=$2 AND request_id=$3',
          [owner, opKind, requestId],
        )
      ).rows[0];
      if (previous) {
        if (previous.input_hash !== hash) throw conflict('IDEMPOTENCY_CONFLICT');
        return { operation: previous, fresh: false };
      }
      const material = kind === 'material' ? await this.material(client, owner, id) : undefined;
      const group = await this.group(client, owner, material?.group_id ?? id, true);
      if (!supplierId) throw conflict('MATERIAL_SUPPLIER_NOT_PINNED');
      const line = supplierId;
      const groupBinding = (
        await client.query<GroupBindingRow>(
          `SELECT * FROM mio_material_group_bindings
           WHERE owner_id=$1 AND group_id=$2 AND supplier_id=$3
             AND state NOT IN ('invalidated','deleted') FOR UPDATE`,
          [owner, group.id, line],
        )
      ).rows[0];
      const assetBinding = material
        ? (
            await client.query<MaterialAssetBindingRow>(
              `SELECT * FROM mio_material_asset_bindings
               WHERE owner_id=$1 AND material_id=$2 AND supplier_id=$3
                 AND state NOT IN ('invalidated','deleted') FOR UPDATE`,
              [owner, material.id, line],
            )
          ).rows[0]
        : undefined;
      const op = (
        await client.query<OperationRow>(
          `INSERT INTO mio_material_operations(id,owner_id,request_id,kind,input_hash,state,provider_config_id,credential_version,protocol_snapshot,lease_id,lease_until)
        VALUES($1,$2,$3,$4,$5,'deleting',$6,$7,'{"version":1}',$8,clock_timestamp()+interval '75 seconds')
        ON CONFLICT(owner_id,kind,request_id) DO NOTHING RETURNING *`,
          [
            createId(),
            owner,
            requestId,
            opKind,
            hash,
            credential.providerConfigId,
            credential.credentialVersion,
            createId(),
          ],
        )
      ).rows[0];
      if (!op) {
        const old = (
          await client.query<OperationRow>(
            'SELECT * FROM mio_material_operations WHERE owner_id=$1 AND kind=$2 AND request_id=$3',
            [owner, opKind, requestId],
          )
        ).rows[0]!;
        if (old.input_hash !== hash) throw conflict('IDEMPOTENCY_CONFLICT');
        return { operation: old, fresh: false };
      }
      this.assertMutable(group);
      const row = material ? await this.material(client, owner, id, true) : group;
      if (row.revision !== revision) throw conflict();
      if (['deleted', 'deleting', 'registering'].includes(row.state))
        throw conflict('MATERIAL_BUSY');
      await this.assertIdle(client, owner, group, material?.id, op.id);
      await assertVideoMaterialsIdle(client, owner, group.id, material?.id);
      if (
        (
          await client.query(
            `SELECT 1 FROM mio_material_references
             WHERE owner_id=$1 AND ${kind === 'group' ? 'group_id' : 'material_id'}=$2
               AND state IN ('reserved','attached') LIMIT 1`,
            [owner, id],
          )
        ).rowCount
      )
        throw conflict('RESOURCE_IN_USE');
      const confirmed = kind === 'group' && groupCheck?.confirmCascade === true;
      if (kind === 'group' && group.provider_config_id !== credential.providerConfigId)
        throw conflict('PROVIDER_UNAVAILABLE');
      if (kind === 'group' && !confirmed) await this.assertEmpty(client, owner, id);
      const upstreamId = material
        ? assetBinding?.upstream_asset_id
        : groupBinding?.upstream_group_id;
      if (!upstreamId) throw conflict('MATERIAL_GROUP_NOT_READY');
      if (groupCheck && upstreamId !== groupCheck.upstreamId)
        throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      const table = kind === 'group' ? 'mio_material_groups' : 'mio_materials';
      await client.query(
        `UPDATE ${table} SET state='deleting',${kind === 'material' ? 'error_message=NULL,' : ''}revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2`,
        [owner, id],
      );
      const updated = (
        await client.query<OperationRow>(
          `UPDATE mio_material_operations SET target_group_id=$2,target_material_id=$3,protocol_snapshot=$4 WHERE id=$1 RETURNING *`,
          [
            op.id,
            group.id,
            material?.id ?? null,
            {
              version: 1,
              supplierId: line,
              upstreamId,
              previousState: row.state,
              ...(confirmed ? { confirmCascade: true } : {}),
            },
          ],
        )
      ).rows[0]!;
      return { operation: updated, fresh: true };
    });
  }

  private async tombstoneGroup(
    client: PoolClient,
    owner: string,
    id: string,
    cascade: boolean,
    states: GroupRow['state'][],
  ): Promise<GroupRow> {
    if (!cascade) await this.assertEmpty(client, owner, id);
    const saved = await client.query<GroupRow>(
      `UPDATE mio_material_groups SET state='deleted',deleted_at=now(),revision=revision+1,updated_at=now()
       WHERE owner_id=$1 AND id=$2 AND state=ANY($3::text[]) RETURNING *`,
      [owner, id, states],
    );
    if (saved.rowCount !== 1) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
    if (cascade)
      await client.query(
        `UPDATE mio_materials SET state='deleted',error_message=NULL,deleted_at=now(),revision=revision+1,updated_at=now()
         WHERE owner_id=$1 AND group_id=$2 AND state<>'deleted'`,
        [owner, id],
      );
    await client.query(
      `UPDATE mio_material_asset_bindings SET state='deleted',deleted_at=now(),updated_at=now()
       WHERE owner_id=$1 AND group_binding_id IN
         (SELECT id FROM mio_material_group_bindings WHERE owner_id=$1 AND group_id=$2)
         AND state<>'deleted'`,
      [owner, id],
    );
    await client.query(
      `UPDATE mio_material_group_bindings SET state='deleted',deleted_at=now(),updated_at=now()
       WHERE owner_id=$1 AND group_id=$2 AND state<>'deleted'`,
      [owner, id],
    );
    return saved.rows[0]!;
  }

  private async tombstoneMaterial(
    client: PoolClient,
    owner: string,
    id: string,
    states: MaterialRow['state'][],
  ): Promise<MaterialRow> {
    const saved = await client.query<MaterialRow>(
      `UPDATE mio_materials SET state='deleted',error_message=NULL,revision=revision+1,deleted_at=now(),updated_at=now()
       WHERE owner_id=$1 AND id=$2 AND state=ANY($3::text[]) RETURNING *`,
      [owner, id, states],
    );
    if (saved.rowCount !== 1) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
    await client.query(
      `UPDATE mio_material_asset_bindings SET state='deleted',deleted_at=now(),updated_at=now()
       WHERE owner_id=$1 AND material_id=$2 AND state<>'deleted'`,
      [owner, id],
    );
    return saved.rows[0]!;
  }

  async finishDelete(
    owner: string,
    op: OperationRow,
    requestId: string | null = null,
  ): Promise<void> {
    await withMaterialTransaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      await this.group(client, owner, op.target_group_id!, true);
      const claim = (
        await client.query<OperationRow>(
          "SELECT * FROM mio_material_operations WHERE owner_id=$1 AND id=$2 AND state='deleting' AND lease_id=$3 AND lease_until>clock_timestamp() AND input_hash=$4 FOR UPDATE",
          [owner, op.id, op.lease_id, op.input_hash],
        )
      ).rows[0];
      if (!claim) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      const id =
        claim.kind === 'delete_group_upstream' ? claim.target_group_id : claim.target_material_id;
      if (!id) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      if (claim.kind === 'delete_group_upstream')
        await this.tombstoneGroup(
          client,
          owner,
          id,
          claim.protocol_snapshot.confirmCascade === true,
          ['deleting'],
        );
      else await this.tombstoneMaterial(client, owner, id, ['deleting']);
      const closed = await client.query(
        "UPDATE mio_material_operations SET state='succeeded',error_message=NULL,result_local_id=$2,upstream_request_id=$6,lease_id=NULL,lease_until=NULL,updated_at=now() WHERE owner_id=$1 AND id=$3 AND lease_id=$4 AND input_hash=$5 AND lease_until>clock_timestamp()",
        [owner, id, op.id, op.lease_id, op.input_hash, requestId],
      );
      if (closed.rowCount !== 1) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
    });
  }

  async claimRefresh(
    owner: string,
    id: string,
    groupId: string,
    supplierId?: string,
  ): Promise<MaterialRow> {
    return withMaterialTransaction(this.pool, async (client) => {
      const row = await this.material(client, owner, id, true);
      if (!supplierId) throw conflict('MATERIAL_SUPPLIER_NOT_PINNED');
      const binding = (
        await client.query<MaterialAssetBindingRow>(
          `SELECT b.* FROM mio_material_asset_bindings b
           WHERE b.owner_id=$1 AND b.material_id=$2 AND b.supplier_id=$3
             AND b.state NOT IN ('invalidated','deleted') FOR UPDATE`,
          [owner, id, supplierId],
        )
      ).rows[0];
      if (
        row.group_id !== groupId ||
        !binding?.upstream_asset_id ||
        ['deleted', 'registering'].includes(row.state)
      )
        throw conflict('MATERIAL_BUSY');
      const pending = await client.query(
        "SELECT 1 FROM mio_material_operations WHERE owner_id=$1 AND target_material_id=$2 AND state IN ('creating','deleting','unknown') LIMIT 1",
        [owner, id],
      );
      if (pending.rowCount) throw conflict('MATERIAL_BUSY');
      const claimed = await client.query(
        `UPDATE mio_material_asset_bindings SET next_query_at=clock_timestamp()+interval '4 seconds'
         WHERE owner_id=$1 AND id=$2 AND (next_query_at IS NULL OR next_query_at<=clock_timestamp())`,
        [owner, binding.id],
      );
      if (!claimed.rowCount) throw new MaterialError(429, 'MATERIAL_QUERY_LIMITED');
      return row;
    });
  }

  async applyRefresh(
    owner: string,
    material: MaterialRow,
    group: GroupRow,
    item: UpstreamMaterial | null,
    supplierId?: string,
  ): Promise<MaterialRow> {
    return withMaterialTransaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      if (!supplierId) throw conflict('MATERIAL_SUPPLIER_NOT_PINNED');
      const current = await this.group(client, owner, group.id, true);
      const groupBinding = (
        await client.query<GroupBindingRow>(
          `SELECT * FROM mio_material_group_bindings
           WHERE owner_id=$1 AND group_id=$2 AND supplier_id=$3 AND state='ready' AND upstream_group_id IS NOT NULL FOR UPDATE`,
          [owner, group.id, supplierId],
        )
      ).rows[0];
      const assetBinding = (
        await client.query<MaterialAssetBindingRow>(
          `SELECT * FROM mio_material_asset_bindings
           WHERE owner_id=$1 AND material_id=$2 AND supplier_id=$3 AND group_binding_id=$4
             AND state NOT IN ('invalidated','deleted') FOR UPDATE`,
          [owner, material.id, supplierId, groupBinding?.id],
        )
      ).rows[0];
      if (
        current.state !== 'ready' ||
        !groupBinding?.upstream_group_id ||
        !assetBinding?.upstream_asset_id
      )
        throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      if (
        item &&
        (item.id !== assetBinding.upstream_asset_id ||
          item.groupId !== groupBinding.upstream_group_id)
      )
        throw conflict('UPSTREAM_RESPONSE_INVALID');
      const observation = item
        ? observedMaterialStatus(item.status)
        : { state: 'active' as const, errorCode: 'UPSTREAM_RESOURCE_NOT_FOUND' };
      const nextMaterialState =
        material.state === 'active' && observation.state === 'processing'
          ? 'active'
          : observation.state;
      const saved = (
        await client.query<MaterialRow>(
          `UPDATE mio_materials SET name=$3,asset_type=$4,state=$5,last_synced_at=now(),revision=revision+1,
        error_code=$6,error_message=NULL,updated_at=now()
        WHERE owner_id=$1 AND id=$2 AND group_id=$7 AND revision=$8
          AND state NOT IN ('deleted','registering') RETURNING *`,
          [
            owner,
            material.id,
            item?.name ?? material.name,
            item?.assetType ?? material.asset_type,
            nextMaterialState,
            observation.errorCode,
            group.id,
            material.revision,
          ],
        )
      ).rows[0];
      if (!saved) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      await client.query(
        `UPDATE mio_material_asset_bindings SET upstream_status=$3,state=$4,error_code=$5,
          error_message=NULL,deleted_at=CASE WHEN $4='invalidated' THEN now() ELSE NULL END,updated_at=now()
         WHERE owner_id=$1 AND id=$2`,
        [
          owner,
          assetBinding.id,
          item?.status ?? null,
          item
            ? assetBinding.state === 'active' && observation.state === 'processing'
              ? 'active'
              : observation.state
            : 'invalidated',
          observation.errorCode,
        ],
      );
      return saved;
    });
  }

  async claimRecovery(owner: string, id: string): Promise<OperationRow | undefined> {
    return withMaterialTransaction(this.pool, async (client) => {
      const existing = (
        await client.query<OperationRow>(
          'SELECT * FROM mio_material_operations WHERE owner_id=$1 AND id=$2',
          [owner, id],
        )
      ).rows[0];
      if (!existing?.target_group_id) return;
      if (existing.protocol_snapshot.supplierId) {
        const binding = (
          await client.query<GroupBindingRow>(
            `SELECT * FROM mio_material_group_bindings
             WHERE owner_id=$1 AND group_id=$2 AND supplier_id=$3
               AND state NOT IN ('invalidated','deleted')`,
            [owner, existing.target_group_id, existing.protocol_snapshot.supplierId],
          )
        ).rows[0];
        if (
          existing.kind === 'delete_group_upstream' &&
          binding?.upstream_group_id !== existing.protocol_snapshot.upstreamId
        )
          return;
      }
      const busy = await client.query(
        'SELECT 1 FROM mio_material_groups WHERE owner_id=$1 AND id=$2 AND sync_lease_until>clock_timestamp()',
        [owner, existing.target_group_id],
      );
      if (busy.rowCount) return;
      const lease = createId();
      const claim = (
        await client.query<OperationRow>(
          `UPDATE mio_material_operations SET error_message=NULL,lease_id=$3,lease_until=clock_timestamp()+interval '60 seconds',next_query_at=now()+interval '5 seconds'
        WHERE owner_id=$1 AND id=$2 AND state='unknown' AND kind IN ('create_group','register_material','delete_material_upstream','delete_group_upstream')
        AND (kind NOT IN ('create_group','register_material') OR protocol_snapshot->>'upstreamId' IS NOT NULL)
        AND (lease_until IS NULL OR lease_until<=clock_timestamp()) AND (next_query_at IS NULL OR next_query_at<=now()) RETURNING *`,
          [owner, id, lease],
        )
      ).rows[0];
      if (!claim) return;
      await this.claimGroupLease(client, owner, existing.target_group_id, lease, 60);
      return claim;
    });
  }

  async finishRecovery(
    owner: string,
    op: OperationRow,
    confirmed: boolean,
    code: string | null,
    material?: UpstreamMaterial,
  ): Promise<void> {
    await withMaterialTransaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      await this.group(client, owner, op.target_group_id!, true);
      const group = await client.query(
        'SELECT 1 FROM mio_material_groups WHERE owner_id=$1 AND id=$2 AND sync_lease_id=$3 AND sync_lease_until>clock_timestamp()',
        [owner, op.target_group_id, op.lease_id],
      );
      if (!group.rowCount) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      const current = (
        await client.query<OperationRow>(
          "SELECT * FROM mio_material_operations WHERE owner_id=$1 AND id=$2 AND state='unknown' AND lease_id=$3 AND lease_until>clock_timestamp() AND input_hash=$4 FOR UPDATE",
          [owner, op.id, op.lease_id, op.input_hash],
        )
      ).rows[0];
      if (!current) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
      if (
        confirmed &&
        op.kind === 'register_material' &&
        (!material ||
          material.id !== current.protocol_snapshot.upstreamId ||
          material.groupId !== current.protocol_snapshot.upstreamGroupId)
      )
        throw conflict('UPSTREAM_RESPONSE_INVALID');
      if (confirmed) {
        const id = current.target_material_id ?? current.target_group_id;
        const observation = material ? observedMaterialStatus(material.status) : undefined;
        if (current.kind === 'delete_group_upstream')
          await this.tombstoneGroup(
            client,
            owner,
            current.target_group_id!,
            current.protocol_snapshot.confirmCascade === true,
            ['unknown', 'deleting'],
          );
        else {
          const saved =
            current.kind === 'register_material'
              ? await (async () => {
                  const binding = (
                    await client.query<GroupBindingRow>(
                      `SELECT * FROM mio_material_group_bindings
                       WHERE owner_id=$1 AND group_id=$2 AND supplier_id=$3
                         AND upstream_group_id=$4 AND state NOT IN ('invalidated','deleted') FOR UPDATE`,
                      [
                        owner,
                        op.target_group_id,
                        current.protocol_snapshot.supplierId,
                        current.protocol_snapshot.upstreamGroupId,
                      ],
                    )
                  ).rows[0];
                  if (!binding || !material) throw conflict('UPSTREAM_RESPONSE_INVALID');
                  const saved = await client.query(
                    "UPDATE mio_materials SET state=$5,upstream_status=$7,last_synced_at=now(),error_code=$6,error_message=NULL,asset_type=$3,next_query_at=now()+interval '3 seconds',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2 AND state='unknown' AND group_id=$4",
                    [
                      owner,
                      id,
                      material.assetType,
                      op.target_group_id,
                      observation!.state,
                      observation!.errorCode,
                      material.status,
                    ],
                  );
                  if (saved.rowCount)
                    await client.query(
                      `INSERT INTO mio_material_asset_bindings(
                        id,owner_id,provider_type,material_id,group_binding_id,supplier_id,upstream_asset_id,
                        upstream_status,state,next_query_at)
                       VALUES($1,$2,'onelink',$3,$4,$5,$6,$7,$8,clock_timestamp()+interval '3 seconds')
                       ON CONFLICT (material_id,supplier_id) WHERE state NOT IN ('invalidated','deleted')
                       DO UPDATE SET upstream_asset_id=EXCLUDED.upstream_asset_id,upstream_status=EXCLUDED.upstream_status,
                         state=EXCLUDED.state,next_query_at=EXCLUDED.next_query_at,updated_at=now()`,
                      [
                        createId(),
                        owner,
                        id,
                        binding.id,
                        current.protocol_snapshot.supplierId,
                        material.id,
                        material.status,
                        observation!.state,
                      ],
                    );
                  return saved;
                })()
              : current.kind === 'create_group'
                ? await (async () => {
                    const saved = await client.query(
                      "UPDATE mio_material_groups SET state='ready',revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2 AND state='unknown'",
                      [owner, id],
                    );
                    if (saved.rowCount)
                      await client.query(
                        `INSERT INTO mio_material_group_bindings(
                          id,owner_id,provider_type,group_id,supplier_id,upstream_group_id,state)
                         VALUES($1,$2,'onelink',$3,$4,$5,'ready')
                         ON CONFLICT (group_id,supplier_id) WHERE state NOT IN ('invalidated','deleted')
                         DO UPDATE SET upstream_group_id=EXCLUDED.upstream_group_id,state='ready',updated_at=now()`,
                        [
                          createId(),
                          owner,
                          id,
                          current.protocol_snapshot.supplierId,
                          current.protocol_snapshot.upstreamId,
                        ],
                      );
                    return saved;
                  })()
                : await client.query(
                    "UPDATE mio_materials SET state='deleted',error_message=NULL,deleted_at=now(),revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2 AND state='unknown'",
                    [owner, id],
                  );
          if (current.kind === 'delete_material_upstream')
            await client.query(
              `UPDATE mio_material_asset_bindings SET state='deleted',deleted_at=now(),updated_at=now()
               WHERE owner_id=$1 AND material_id=$2 AND state<>'deleted'`,
              [owner, id],
            );
          if (saved.rowCount !== 1) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
        }
        await client.query(
          "UPDATE mio_material_operations SET state='succeeded',error_message=NULL,error_code=NULL,result_local_id=$4,lease_id=NULL,lease_until=NULL,updated_at=now() WHERE owner_id=$1 AND id=$2 AND lease_id=$3",
          [owner, op.id, op.lease_id, id],
        );
      } else
        await client.query(
          'UPDATE mio_material_operations SET error_code=$4,error_message=NULL,lease_id=NULL,lease_until=NULL,updated_at=now() WHERE owner_id=$1 AND id=$2 AND lease_id=$3',
          [owner, op.id, op.lease_id, code ?? 'UPSTREAM_RESULT_UNKNOWN'],
        );
      const released = await client.query(
        'UPDATE mio_material_groups SET sync_lease_id=NULL,sync_lease_until=NULL WHERE owner_id=$1 AND id=$2 AND sync_lease_id=$3 AND sync_lease_until>clock_timestamp()',
        [owner, op.target_group_id, op.lease_id],
      );
      if (released.rowCount !== 1) throw conflict('MATERIAL_OPERATION_SUPERSEDED');
    });
  }

  async close(): Promise<void> {
    clearInterval(this.authCleanupTimer);
    await this.authCleanup;
    await this.pool.end();
  }
}

export async function createMaterialStore(
  databaseURL: string,
  requireAuthentication = false,
): Promise<MaterialStore> {
  const pool = new Pool({
    connectionString: databaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 8000,
    application_name: 'mio-materials',
  });
  pool.on('error', () => log.error('MATERIAL_DATABASE_CONNECTION_ERROR'));
  try {
    await checkMaterialSchema(pool);
    if (requireAuthentication) await checkMaterialAuthSchema(pool);
    const hasAuthSessions =
      requireAuthentication ||
      (
        await pool.query<{ present: boolean }>(
          "SELECT to_regclass('mio_material_auth_sessions') IS NOT NULL AS present",
        )
      ).rows[0]!.present;
    const authentication = new MaterialAuthStore(pool);
    if (hasAuthSessions) await authentication.expire();
    return new MaterialStore(pool, authentication, hasAuthSessions);
  } catch {
    await pool.end();
    throw new Error('MATERIAL_SCHEMA: run materials:migrate and check database access');
  }
}
