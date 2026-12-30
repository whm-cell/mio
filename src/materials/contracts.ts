import { HttpError } from '@mio/foundation/errors';

export class MaterialError extends HttpError {}
export interface MaterialPrincipal {
  userId: string;
  sessionId: string;
}
export interface KeySuppliers {
  assetSupplierId: string | null;
  onlySuppliers: Record<string, string[]>;
}
type GroupType = 'real' | 'aigc';
type GroupState = 'creating' | 'ready' | 'unknown' | 'invalidated' | 'deleted';
export type MaterialAssetType = 'image' | 'video';
type MaterialState =
  'registering' | 'processing' | 'active' | 'rejected' | 'unknown' | 'deleted' | 'failed';
export type GroupBindingState = 'creating' | 'ready' | 'unknown' | 'invalidated' | 'deleted';
export type MaterialAssetBindingState =
  | 'certifying'
  | 'processing'
  | 'active'
  | 'rejected'
  | 'failed'
  | 'unknown'
  | 'invalidated'
  | 'deleted';
export type OperationKind =
  'create_group' | 'register_material' | 'delete_material_upstream' | 'delete_group_upstream';
export interface GroupRow {
  id: string;
  owner_id: string;
  provider_type: 'onelink';
  provider_config_id: string;
  /** @deprecated compatibility-only view field. Durable identity lives in bindings. */
  upstream_scope?: 'onelink-volc-ark';
  /** @deprecated compatibility-only view field. Durable identity lives in bindings. */
  upstream_group_id?: string | null;
  group_type: GroupType;
  name: string;
  auth_status: 'not_applicable' | 'verified';
  state: GroupState;
  revision: number;
  sync_cursor: string | null;
  sync_lease_id: string | null;
  sync_lease_until: Date | null;
  last_sync_attempt_at: Date | null;
  last_sync_status: 'running' | 'succeeded' | 'failed' | null;
  last_sync_error_code: string | null;
  last_synced_at: Date | null;
  source_session_id: string | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
  sync_expired?: boolean;
}
export type CountedGroupRow = GroupRow & {
  material_count: number;
  cover_materials: GroupView['coverMaterials'];
};
export interface MaterialRow {
  id: string;
  owner_id: string;
  provider_type: 'onelink';
  group_id: string;
  source_asset_id: string | null;
  /** @deprecated compatibility-only view field. Durable identity lives in bindings. */
  upstream_asset_id?: string | null;
  asset_type: MaterialAssetType;
  name: string;
  state: MaterialState;
  upstream_status: string | null;
  raw_snapshot: Record<string, unknown>;
  registration_credential_version: number;
  last_synced_at: Date | null;
  next_query_at: Date | null;
  error_code: string | null;
  error_message: string | null;
  revision: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}
export interface OperationRow {
  id: string;
  owner_id: string;
  request_id: string;
  kind: OperationKind;
  target_group_id: string | null;
  target_material_id: string | null;
  input_hash: string;
  state: 'creating' | 'deleting' | 'succeeded' | 'failed' | 'unknown';
  provider_config_id: string;
  credential_version: number;
  protocol_snapshot: {
    version: 1;
    supplierId?: string;
    upstreamId?: string;
    previousState?: GroupState | MaterialState;
    upstreamGroupId?: string;
    confirmCascade?: true;
  };
  upstream_request_id: string | null;
  attempt: number;
  lease_id: string | null;
  lease_until: Date | null;
  next_query_at: Date | null;
  result_local_id: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: Date;
  updated_at: Date;
}
export interface GroupBindingRow {
  id: string;
  owner_id: string;
  provider_type: 'onelink';
  group_id: string;
  supplier_id: string;
  upstream_group_id: string | null;
  state: GroupBindingState;
  lease_id: string | null;
  lease_until: Date | null;
  last_synced_at: Date | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}
export interface MaterialAssetBindingRow {
  id: string;
  owner_id: string;
  provider_type: 'onelink';
  material_id: string;
  group_binding_id: string;
  supplier_id: string;
  upstream_asset_id: string | null;
  upstream_status: string | null;
  state: MaterialAssetBindingState;
  error_code: string | null;
  error_message: string | null;
  lease_id: string | null;
  lease_until: Date | null;
  next_query_at: Date | null;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}
export interface GroupView {
  groupId: string;
  type: GroupType;
  name: string;
  authStatus: GroupRow['auth_status'];
  state: GroupState;
  revision: number;
  materialCount: number;
  coverMaterials: readonly { materialId: string; assetType: MaterialAssetType }[];
  lastSyncedAt: string | null;
  lastSyncStatus: GroupRow['last_sync_status'];
  lastSyncErrorCode: string | null;
}
export interface MaterialView {
  materialId: string;
  groupId: string;
  sourceAssetId: string | null;
  assetType: MaterialAssetType;
  name: string;
  state: MaterialState;
  revision: number;
  lastSyncedAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  pollAfterMs: number;
}
export interface OperationView {
  operationId: string;
  kind: OperationKind;
  state: OperationRow['state'];
  resultLocalId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  pollAfterMs: number;
}
export type MaterialSourceSnapshot = {
  version: 1;
  rawKey: string;
  rawEtag: string;
  size: number;
  contentType: string;
} & (
  | { assetType: 'video' }
  | {
      assetType: 'image';
      sha256: string;
      width: number;
      height: number;
      pages: number;
      totalPixels: number;
    }
);
export interface UpstreamMaterial {
  id: string;
  groupId: string;
  name: string;
  status: string;
  assetType: MaterialAssetType;
}
export interface MaterialUpstream {
  getKeySuppliers(key: string, signal: AbortSignal): Promise<KeySuppliers>;
  createGroup(
    key: string,
    name: string,
    signal: AbortSignal,
  ): Promise<{ id: string; requestId: string | null }>;
  createMaterial(
    key: string,
    groupId: string,
    url: string,
    assetType: MaterialAssetType,
    name: string,
    signal: AbortSignal,
  ): Promise<{ id: string; requestId: string | null }>;
  getGroup(key: string, id: string, signal: AbortSignal): Promise<void>;
  renameGroup(key: string, id: string, name: string, signal: AbortSignal): Promise<void>;
  deleteGroup(
    key: string,
    id: string,
    signal: AbortSignal,
  ): Promise<{ confirmed: boolean; requestId: string | null }>;
  listMaterials(
    key: string,
    id: string,
    page: number,
    signal: AbortSignal,
  ): Promise<{ items: UpstreamMaterial[]; hasMore: boolean }>;
  getMaterial(
    key: string,
    id: string,
    groupId: string,
    signal: AbortSignal,
  ): Promise<UpstreamMaterial>;
  deleteMaterial(key: string, id: string, signal: AbortSignal): Promise<void>;
}
export function groupView(row: CountedGroupRow): GroupView {
  const expired =
    row.sync_expired || (row.state === 'deleted' && row.last_sync_status === 'running');
  return {
    groupId: row.id,
    type: row.group_type,
    name: row.name,
    authStatus: row.auth_status,
    state: row.state,
    revision: row.revision,
    materialCount: row.material_count,
    coverMaterials: row.cover_materials,
    lastSyncedAt: row.last_synced_at?.toISOString() ?? null,
    lastSyncStatus: expired ? 'failed' : row.last_sync_status,
    lastSyncErrorCode: expired ? MATERIAL_SYNC_LEASE_EXPIRED : row.last_sync_error_code,
  };
}
export function materialView(row: Omit<MaterialRow, 'raw_snapshot'>): MaterialView {
  const { state, errorCode } = { state: row.state, errorCode: row.error_code };
  return {
    materialId: row.id,
    groupId: row.group_id,
    sourceAssetId: row.source_asset_id,
    assetType: row.asset_type,
    name: row.name,
    state,
    revision: row.revision,
    lastSyncedAt: row.last_synced_at?.toISOString() ?? null,
    errorCode,
    errorMessage: row.error_message ?? null,
    pollAfterMs: state === 'processing' ? 4000 : 0,
  };
}
export function operationView(row: OperationRow): OperationView {
  return {
    operationId: row.id,
    kind: row.kind,
    state: row.state,
    resultLocalId: row.result_local_id,
    errorCode: row.error_code,
    errorMessage: row.error_message ?? null,
    pollAfterMs: ['creating', 'deleting'].includes(row.state) ? 3000 : 0,
  };
}
export const MATERIAL_SYNC_LEASE_EXPIRED = 'MATERIAL_SYNC_LEASE_EXPIRED';

export function observedMaterialStatus(status: string): {
  state: MaterialState;
  errorCode: string | null;
} {
  switch (status) {
    case 'Active':
      return { state: 'active', errorCode: null };
    case 'Processing':
    case 'Pending':
      return { state: 'processing', errorCode: null };
    case 'Rejected':
      return { state: 'rejected', errorCode: null };
    case 'Failed':
      return { state: 'failed', errorCode: 'UPSTREAM_MATERIAL_FAILED' };
    default:
      return { state: 'unknown', errorCode: null };
  }
}
