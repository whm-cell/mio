import { HttpError } from '@mio/foundation/errors';
import { sha256Utf8 } from '@mio/foundation/hash';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import {
  MaterialError,
  MATERIAL_GROUP_NOT_READY_PUBLIC_MESSAGE,
  groupView,
  materialView,
  operationView,
  observedMaterialStatus,
} from './contracts.ts';
import type {
  GroupView,
  OperationView,
  MaterialPrincipal,
  MaterialUpstream,
  MaterialSourceSnapshot,
  OperationRow,
} from './contracts.ts';
import type { MaterialStore, MaterialCursor } from './store.ts';
import { AssetError } from '../assets/contracts.ts';
import type { MaterialSource, MaterialSourceIdentity } from '../assets/contracts.ts';
import { matchesVideoInputFormat } from '../generations/video/input-format.ts';
import type { createAssetService } from '../assets/service.ts';
import { decodeMaterialImage } from './decode.ts';
import { ProviderError } from '../providers/contracts.ts';
import type { ProviderService } from '../providers/service.ts';
import { MaterialUpstreamError } from '../integrations/onelink/materials.ts';
import type { AccountCredentialSnapshot } from '../providers/contracts.ts';

type Credentials = Pick<ProviderService, 'snapshotAccount' | 'openAccountSnapshot'>;
const MAX_CONCURRENT_IMAGES = 3;
const hash = (value: unknown) => sha256Utf8(JSON.stringify(value));
const unavailable = () =>
  new MaterialError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'MATERIAL_UNAVAILABLE');
const errorCode = (error: unknown) =>
  error instanceof MaterialError || error instanceof ProviderError || error instanceof AssetError
    ? error.code
    : 'UPSTREAM_RESULT_UNKNOWN';

function listCursor(value?: string): MaterialCursor | undefined {
  if (value === undefined) return;
  try {
    if (value.length > 512 || !/^[\w-]+$/.test(value)) throw new Error();
    const decoded: unknown = JSON.parse(Buffer.from(value, 'base64url').toString());
    if (!decoded || typeof decoded !== 'object' || !('createdAt' in decoded) || !('id' in decoded))
      throw new Error();
    const row = decoded as MaterialCursor;
    if (
      typeof row.createdAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(row.createdAt) ||
      new Date(row.createdAt).toISOString() !== row.createdAt.replace(/(\.\d{3})\d{3}Z$/, '$1Z') ||
      typeof row.id !== 'string' ||
      !isUuidV4(row.id)
    )
      throw new Error();
    return row;
  } catch {
    throw new MaterialError(HTTP_STATUS.BAD_REQUEST, 'CURSOR_INVALID');
  }
}
function page<T extends { id: string; created_at: Date; cursor_time?: string }, View>(
  rows: T[],
  limit: number,
  view: (row: T) => View,
) {
  const selected = rows.slice(0, limit);
  const last = selected.at(-1);
  return {
    items: selected.map(view),
    nextCursor:
      rows.length > limit && last
        ? Buffer.from(
            JSON.stringify({
              createdAt: last.cursor_time ?? last.created_at.toISOString(),
              id: last.id,
            }),
          ).toString('base64url')
        : null,
  };
}
function syncPage(cursor?: string): number {
  if (cursor === undefined) return 1;
  if (!/^[1-9][0-9]{0,5}$/.test(cursor))
    throw new MaterialError(HTTP_STATUS.BAD_REQUEST, 'CURSOR_INVALID');
  return Number(cursor);
}

async function upstreamExists(get: () => Promise<unknown>): Promise<boolean> {
  try {
    await get();
    return true;
  } catch (error) {
    if (error instanceof MaterialUpstreamError && error.code === 'UPSTREAM_RESOURCE_NOT_FOUND')
      return false;
    throw error;
  }
}

function canFallbackToLocalDelete(error: unknown): boolean {
  return (
    (error instanceof ProviderError && error.code === 'PROVIDER_UNAVAILABLE') ||
    (error instanceof MaterialUpstreamError && error.code === 'PROVIDER_UNAVAILABLE') ||
    (error instanceof MaterialError && error.code === 'MATERIAL_SUPPLIER_NOT_PINNED')
  );
}

const MATERIAL_PUBLIC_MESSAGES = {
  supplierNotPinned: '当前账户未配置只用的素材供应商，请配置线路或关闭全局路由策略',
  realGroupLineMismatch:
    '真人认证素材组仅支持在原认证线路使用，请切回原线路或在当前线路重新完成真人认证',
  remoteOnlyCannotHandoff: '该认证素材缺少本地原件，无法自动跨线路同步，请重新上传原文件',
  prepUnknown: '跨线路同步认证素材结果未确认，请稍后刷新状态或重试',
} as const;
const groupNotReady = () =>
  new MaterialError(HTTP_STATUS.CONFLICT, 'MATERIAL_GROUP_NOT_READY', undefined, {
    publicMessage: MATERIAL_GROUP_NOT_READY_PUBLIC_MESSAGE,
  });

async function registrationSource(
  source: MaterialSource,
  signal: AbortSignal,
): Promise<MaterialSourceSnapshot> {
  const identity = {
    version: 1 as const,
    rawKey: source.rawKey,
    rawEtag: source.rawEtag,
    size: source.size,
    contentType: source.contentType,
  };
  if ('prefix' in source) {
    if (!matchesVideoInputFormat(source.prefix, source.contentType))
      throw new MaterialError(HTTP_STATUS.BAD_REQUEST, 'MATERIAL_VIDEO_INVALID');
    return { ...identity, assetType: 'video' };
  }
  const dimensions = await decodeMaterialImage(source.data, source.contentType, signal);
  return { ...identity, assetType: 'image', sha256: source.sourceDigest, ...dimensions };
}

/** Each admitted operation submits at most one remote mutation. */
export function createMaterialService(
  store: MaterialStore,
  credentials: Credentials,
  upstream: MaterialUpstream,
  assets?: Pick<ReturnType<typeof createAssetService>, 'readMaterialSource' | 'materialUrl'>,
  beforeClose?: () => Promise<void>,
) {
  let stopping = false;
  let activeImages = 0;
  let closing: Promise<void> | undefined;
  const stop = new AbortController();
  const active = new Set<Promise<unknown>>();
  const admit = <T>(work: () => Promise<T>): Promise<T> => {
    if (stopping) throw unavailable();
    const action = work();
    active.add(action);
    void action.then(
      () => active.delete(action),
      () => active.delete(action),
    );
    return action;
  };
  const outbound = async <T>(
    owner: string,
    work: (key: string, signal: AbortSignal) => Promise<T>,
  ) => {
    const snapshot = await credentials.snapshotAccount(owner);
    stop.signal.throwIfAborted();
    const key = credentials.openAccountSnapshot(owner, snapshot);
    return work(key, stop.signal);
  };
  const currentLine = async (owner: string, snapshot: AccountCredentialSnapshot) => {
    stop.signal.throwIfAborted();
    const key = credentials.openAccountSnapshot(owner, snapshot);
    const suppliers = await upstream.getKeySuppliers(key, stop.signal);
    if (!suppliers.assetSupplierId)
      throw new MaterialError(HTTP_STATUS.CONFLICT, 'MATERIAL_SUPPLIER_NOT_PINNED', undefined, {
        publicMessage: MATERIAL_PUBLIC_MESSAGES.supplierNotPinned,
      });
    return { key, supplierId: suppliers.assetSupplierId };
  };
  const ensureAigcBinding = async (
    owner: string,
    group: Awaited<ReturnType<MaterialStore['ownedGroup']>>,
    supplierId: string,
    key: string,
    signal: AbortSignal = stop.signal,
  ) => {
    const existing = await store.groupBinding(owner, group.id, supplierId);
    if (existing?.state === 'ready' && existing.upstream_group_id) return existing;
    if (group.group_type === 'real')
      throw new MaterialError(
        HTTP_STATUS.CONFLICT,
        'MATERIAL_REAL_GROUP_LINE_MISMATCH',
        undefined,
        { publicMessage: MATERIAL_PUBLIC_MESSAGES.realGroupLineMismatch },
      );
    const reserved = await store.reserveGroupBinding(owner, group.id, supplierId);
    if (!reserved.acquired) {
      if (reserved.binding.state === 'ready' && reserved.binding.upstream_group_id)
        return reserved.binding;
      if (reserved.binding.state === 'unknown')
        throw new MaterialError(
          HTTP_STATUS.SERVICE_UNAVAILABLE,
          'MATERIAL_PREP_UNKNOWN',
          undefined,
          {
            publicMessage: MATERIAL_PUBLIC_MESSAGES.prepUnknown,
          },
        );
      return reserved.binding;
    }
    let upstreamId: string | undefined;
    try {
      const remote = await upstream.createGroup(key, group.name, signal);
      upstreamId = remote.id;
      return await store.finishGroupBinding(
        owner,
        reserved.binding.id,
        reserved.binding.lease_id!,
        remote.id,
      );
    } catch (error) {
      if (upstreamId)
        await store
          .markGroupBindingUnknown(owner, reserved.binding.id, reserved.binding.lease_id!)
          .catch(() => {});
      else
        await store
          .discardCreatingGroupBinding(owner, reserved.binding.id, reserved.binding.lease_id!)
          .catch(() => {});
      throw error;
    }
  };
  const settleFailure = async (
    owner: string,
    op: OperationRow,
    error: unknown,
    returned: boolean,
    attempted: boolean,
    knownCreate?: { id: string; requestId: string | null },
  ) => {
    // A database failure after a successful response is just as uncertain as a transport timeout.
    const uncertain =
      returned || (attempted && (!(error instanceof MaterialUpstreamError) || error.uncertain));
    await store.failOperation(
      owner,
      op,
      uncertain,
      !attempted && !(error instanceof MaterialError) && !(error instanceof ProviderError)
        ? 'MATERIAL_UNAVAILABLE'
        : errorCode(error),
      !uncertain && error instanceof HttpError ? (error.publicMessage ?? null) : null,
      knownCreate,
    );
  };
  const operationResult = async (owner: string, op: OperationRow) => {
    const current = await store.operation(owner, op.id);
    return { operation: operationView(current) };
  };
  const removeUpstreamGroup = async (
    owner: string,
    id: string,
    requestId: string,
    revision: number,
    confirmCascade: boolean,
  ) => {
    const inputHash = hash({
      id,
      revision,
      scope: 'upstream',
      ...(confirmCascade ? { confirmCascade } : {}),
    });
    const previous = () => store.previous(owner, 'delete_group_upstream', requestId, inputHash);
    const old = await previous();
    if (old) return operationResult(owner, old);
    const localDelete = async (
      credential?: AccountCredentialSnapshot,
      localSupplierId?: string,
    ) => {
      const operation = await store.removeLocalWithOperation(
        owner,
        requestId,
        inputHash,
        'group',
        id,
        revision,
        credential,
        localSupplierId,
        confirmCascade,
      );
      return operationResult(owner, operation);
    };

    let target: Awaited<ReturnType<MaterialStore['precheckGroupDelete']>>;
    let snapshot: Awaited<ReturnType<Credentials['snapshotAccount']>> | undefined;
    let key: string;
    let supplierId: string | undefined;
    let upstreamGroupId: string;
    let exists: boolean;
    try {
      // Ownership, revision and active-reference checks happen before any provider lookup.
      await store.precheckGroupDelete(owner, id, revision, confirmCascade);
      snapshot = await credentials.snapshotAccount(owner);
      const line = await currentLine(owner, snapshot);
      key = line.key;
      supplierId = line.supplierId;
      target = await store.precheckGroupDelete(owner, id, revision, confirmCascade, supplierId);
      if (!target.upstreamId) return localDelete(snapshot, supplierId);
      upstreamGroupId = target.upstreamId;
      stop.signal.throwIfAborted();
      exists = await upstreamExists(() => upstream.getGroup(key, upstreamGroupId, stop.signal));
      if (exists && !confirmCascade)
        throw new MaterialError(HTTP_STATUS.CONFLICT, 'RESOURCE_IN_USE');
    } catch (error) {
      const accepted = await previous();
      if (accepted) return operationResult(owner, accepted);
      if (canFallbackToLocalDelete(error)) return localDelete(snapshot, supplierId);
      throw error;
    }
    const { operation: op, fresh } = await store.beginDelete(
      owner,
      requestId,
      inputHash,
      'group',
      id,
      revision,
      snapshot!,
      { upstreamId: upstreamGroupId, confirmCascade },
      supplierId!,
    );
    if (!fresh) return operationResult(owner, op);

    let attempted = false;
    let returned = !exists;
    let upstreamRequestId: string | null = null;
    try {
      stop.signal.throwIfAborted();
      if (exists) {
        if (op.protocol_snapshot.confirmCascade !== true)
          throw new MaterialError(HTTP_STATUS.CONFLICT, 'RESOURCE_IN_USE');
        const upstreamId = op.protocol_snapshot.upstreamId!;
        attempted = true;
        const receipt = await upstream.deleteGroup(key, upstreamId, stop.signal);
        returned = true;
        upstreamRequestId = receipt.requestId;
        if (
          !receipt.confirmed &&
          (await upstreamExists(() => upstream.getGroup(key, upstreamId, stop.signal)))
        )
          throw new MaterialError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'UPSTREAM_RESULT_UNKNOWN');
      }
      stop.signal.throwIfAborted();
      await store.finishDelete(owner, op, upstreamRequestId);
    } catch (error) {
      if (canFallbackToLocalDelete(error)) {
        try {
          await store.finishDelete(owner, op, upstreamRequestId);
        } catch (finishError) {
          await settleFailure(owner, op, finishError, returned, attempted);
        }
        return operationResult(owner, op);
      }
      await settleFailure(owner, op, error, returned, attempted);
    }
    return operationResult(owner, op);
  };
  return {
    keySuppliers(key: string, signal: AbortSignal) {
      return upstream.getKeySuppliers(key, signal);
    },
    groups(actor: MaterialPrincipal, type: string | undefined, limit: number, cursor?: string) {
      return admit(async () =>
        page(await store.groups(actor.userId, type, limit, listCursor(cursor)), limit, groupView),
      );
    },
    group(actor: MaterialPrincipal, id: string) {
      return admit(async () => groupView(await store.ownedGroupSummary(actor.userId, id)));
    },
    materials(actor: MaterialPrincipal, id: string, limit: number, cursor?: string) {
      return admit(async () =>
        page(
          await store.materials(actor.userId, id, limit, listCursor(cursor)),
          limit,
          materialView,
        ),
      );
    },
    material(actor: MaterialPrincipal, id: string) {
      return admit(async () => materialView(await store.ownedMaterial(actor.userId, id)));
    },
    createGroup(
      actor: MaterialPrincipal,
      requestId: string,
      name: string,
    ): Promise<{ operation: OperationView; group?: GroupView }> {
      return admit(async () => {
        const owner = actor.userId;
        const inputHash = hash({ type: 'aigc', name });
        const old = await store.previous(owner, 'create_group', requestId, inputHash);
        if (old) return operationResult(owner, old);
        const snapshot = await credentials.snapshotAccount(owner);
        const { key, supplierId } = await currentLine(owner, snapshot);
        const { operation: op, fresh } = await store.beginCreate(
          owner,
          requestId,
          inputHash,
          name,
          snapshot,
          supplierId,
        );
        if (!fresh) return operationResult(owner, op);
        let returned = false;
        let attempted = false;
        let remote: Awaited<ReturnType<MaterialUpstream['createGroup']>> | undefined;
        try {
          stop.signal.throwIfAborted();
          attempted = true;
          remote = await upstream.createGroup(key, name, stop.signal);
          returned = true;
          stop.signal.throwIfAborted();
          await store.finishCreate(owner, op, remote.id, remote.requestId);
        } catch (error) {
          await settleFailure(owner, op, error, returned, attempted, remote);
        }
        const result = await operationResult(owner, op);
        return {
          ...result,
          ...(result.operation.state === 'succeeded'
            ? { group: groupView(await store.ownedGroupSummary(owner, op.target_group_id!)) }
            : {}),
        };
      });
    },
    register(
      actor: MaterialPrincipal,
      groupId: string,
      requestId: string,
      assetId: string,
      name = '',
    ): Promise<{ operation: OperationView; material?: ReturnType<typeof materialView> }> {
      if (stopping) throw unavailable();
      return admit(async () => {
        const owner = actor.userId;
        const inputHash = hash({ groupId, assetId, name });
        const old = await store.previous(owner, 'register_material', requestId, inputHash);
        if (old) return operationResult(owner, old);
        if (!assets) throw new MaterialError(409, 'MATERIAL_REGISTRATION_UNAVAILABLE');
        const group = await store.ownedGroup(owner, groupId);
        if (
          group.state !== 'ready' ||
          (group.group_type === 'real' && group.auth_status !== 'verified')
        )
          throw groupNotReady();
        const snapshot = await credentials.snapshotAccount(owner);
        const { key, supplierId } = await currentLine(owner, snapshot);
        let frozen: MaterialSourceSnapshot;
        let imageSlot = false;
        try {
          const source = await assets.readMaterialSource(owner, assetId, stop.signal, () => {
            if (activeImages >= MAX_CONCURRENT_IMAGES)
              throw new MaterialError(409, 'MATERIAL_BUSY');
            activeImages++;
            imageSlot = true;
          });
          frozen = await registrationSource(source, stop.signal);
        } finally {
          if (imageSlot) activeImages--;
        }
        const binding = await ensureAigcBinding(owner, group, supplierId, key);
        if (binding.state !== 'ready' || !binding.upstream_group_id)
          throw new MaterialError(HTTP_STATUS.CONFLICT, 'MATERIAL_BUSY', undefined, {
            publicMessage: '素材组正在同步到当前线路，请稍后重试',
          });
        const url = await assets.materialUrl(owner, { assetId, ...frozen }, stop.signal);
        stop.signal.throwIfAborted();
        const { operation: op, fresh } = await store.beginRegister(
          owner,
          requestId,
          inputHash,
          group,
          assetId,
          name,
          frozen,
          snapshot,
          supplierId,
        );
        if (!fresh) return operationResult(owner, op);
        let remote: Awaited<ReturnType<MaterialUpstream['createMaterial']>> | undefined;
        let attempted = false,
          returned = false;
        try {
          stop.signal.throwIfAborted();
          attempted = true;
          remote = await upstream.createMaterial(
            key,
            binding.upstream_group_id!,
            url,
            frozen.assetType,
            name,
            stop.signal,
          );
          returned = true;
          stop.signal.throwIfAborted();
          await store.finishRegister(owner, op, remote.id, remote.requestId);
        } catch (error) {
          await settleFailure(owner, op, error, returned, attempted, remote);
        }
        const result = await operationResult(owner, op);
        return {
          ...result,
          ...(result.operation.state === 'succeeded'
            ? { material: materialView(await store.ownedMaterial(owner, op.target_material_id!)) }
            : {}),
        };
      });
    },
    rename(actor: MaterialPrincipal, id: string, revision: number, name: string) {
      return admit(async () => {
        const owner = actor.userId;
        await store.ownedGroup(owner, id);
        const snapshot = await credentials.snapshotAccount(owner);
        const { key, supplierId } = await currentLine(owner, snapshot);
        const binding = await store.groupBinding(owner, id, supplierId);
        const { lease } = await store.claimGroup(
          owner,
          id,
          revision,
          undefined,
          binding?.state === 'ready' && binding.upstream_group_id ? supplierId : undefined,
        );
        try {
          stop.signal.throwIfAborted();
          if (binding?.state === 'ready' && binding.upstream_group_id) {
            await upstream.getGroup(key, binding.upstream_group_id, stop.signal);
            await upstream.renameGroup(key, binding.upstream_group_id, name, stop.signal);
          }
          stop.signal.throwIfAborted();
          await store.rename(owner, id, lease, name);
          return groupView(await store.ownedGroupSummary(owner, id));
        } catch (error) {
          await store.releaseGroup(owner, id, lease).catch(() => {});
          throw error;
        }
      });
    },
    sync(actor: MaterialPrincipal, id: string, cursor?: string) {
      return admit(async () => {
        const owner = actor.userId;
        const number = syncPage(cursor);
        await store.ownedGroup(owner, id);
        const snapshot = await credentials.snapshotAccount(owner);
        const { key, supplierId } = await currentLine(owner, snapshot);
        const binding = await store.groupBinding(owner, id, supplierId);
        if (!binding?.upstream_group_id || binding.state !== 'ready') throw groupNotReady();
        const { group, lease } = await store.claimGroup(
          owner,
          id,
          undefined,
          String(number),
          supplierId,
        );
        try {
          stop.signal.throwIfAborted();
          await upstream.getGroup(key, binding.upstream_group_id, stop.signal);
          const batch = await upstream.listMaterials(
            key,
            binding.upstream_group_id,
            number,
            stop.signal,
          );
          stop.signal.throwIfAborted();
          const next = batch.hasMore ? String(number + 1) : null;
          await store.applySync(
            owner,
            group,
            lease,
            batch.items,
            next,
            snapshot.credentialVersion,
            supplierId,
          );
          return {
            group: groupView(await store.ownedGroupSummary(owner, id)),
            syncedCount: batch.items.length,
            nextCursor: next,
          };
        } catch (error) {
          await store.releaseGroup(owner, id, lease, errorCode(error)).catch(() => {});
          throw error;
        }
      });
    },
    refresh(actor: MaterialPrincipal, id: string) {
      return admit(async () => {
        const owner = actor.userId;
        const owned = await store.ownedMaterial(owner, id);
        const group = await store.ownedGroup(owner, owned.group_id);
        const snapshot = await credentials.snapshotAccount(owner);
        const { key, supplierId } = await currentLine(owner, snapshot);
        const groupBinding = await store.groupBinding(owner, group.id, supplierId);
        const assetBinding = await store.materialBinding(owner, id, supplierId);
        if (!assetBinding?.upstream_asset_id || ['registering'].includes(owned.state))
          throw new MaterialError(HTTP_STATUS.CONFLICT, 'MATERIAL_BUSY');
        if (group.state !== 'ready' || !groupBinding?.upstream_group_id) throw groupNotReady();
        const material = await store.claimRefresh(owner, id, group.id, supplierId);
        stop.signal.throwIfAborted();
        await upstream.getGroup(key, groupBinding.upstream_group_id, stop.signal);
        let item;
        try {
          item = await upstream.getMaterial(
            key,
            assetBinding.upstream_asset_id,
            groupBinding.upstream_group_id,
            stop.signal,
          );
        } catch (error) {
          if (
            !(error instanceof MaterialUpstreamError) ||
            error.code !== 'UPSTREAM_RESOURCE_NOT_FOUND'
          )
            throw error;
          item = null;
        }
        stop.signal.throwIfAborted();
        return materialView(await store.applyRefresh(owner, material, group, item, supplierId));
      });
    },
    resolveVideoMaterials(
      actor: Pick<MaterialPrincipal, 'userId'>,
      materialIds: readonly string[],
      _snapshot: AccountCredentialSnapshot,
      turnSignal: AbortSignal,
    ) {
      return admit(async () => {
        const signal = AbortSignal.any([stop.signal, turnSignal]);
        signal.throwIfAborted();
        const sources = await store.videoSources(actor.userId, materialIds);
        return sources;
      });
    },
    prepareVideoMaterials(
      owner: string,
      _modelId: string,
      slots: readonly { materialId: string; mediaType?: 'image' | 'video' }[],
      prep: { supplierId: string | null; deadlineAt: string; healedMaterialIds: string[] },
      key: string,
      materialUrl: (
        ownerId: string,
        source: MaterialSourceIdentity,
        signal: AbortSignal,
      ) => Promise<string>,
      signal: AbortSignal,
      persistPrep?: (next: {
        supplierId: string | null;
        deadlineAt: string;
        healedMaterialIds: string[];
      }) => Promise<boolean>,
    ) {
      return admit(async () => {
        if (!prep.supplierId)
          throw new MaterialError(HTTP_STATUS.CONFLICT, 'MATERIAL_SUPPLIER_NOT_PINNED', undefined, {
            publicMessage: MATERIAL_PUBLIC_MESSAGES.supplierNotPinned,
          });
        const supplierId = prep.supplierId;
        const healed = new Set(prep.healedMaterialIds);
        const recordHealed = async (materialId: string) => {
          if (healed.has(materialId)) return;
          healed.add(materialId);
          const next = { ...prep, healedMaterialIds: [...healed] };
          if (persistPrep && !(await persistPrep(next)))
            throw new MaterialError(HTTP_STATUS.CONFLICT, 'MATERIAL_OPERATION_SUPERSEDED');
        };
        const unique = [...new Map(slots.map((slot) => [slot.materialId, slot])).values()];
        const entries = await Promise.all(
          unique.map(async (slot) => {
            signal.throwIfAborted();
            const material = await store.ownedMaterial(owner, slot.materialId);
            const group = await store.ownedGroup(owner, material.group_id);
            return { slot, material, group };
          }),
        );

        // Source ownership and remote-only rejection happen before any group or asset mutation.
        for (const { material } of entries)
          if (!material.source_asset_id)
            throw new MaterialError(
              HTTP_STATUS.CONFLICT,
              'MATERIAL_REMOTE_ONLY_CANNOT_HANDOFF',
              undefined,
              { publicMessage: MATERIAL_PUBLIC_MESSAGES.remoteOnlyCannotHandoff },
            );

        const bindings = new Map<string, Awaited<ReturnType<MaterialStore['groupBinding']>>>();
        let pendingGroup = false;
        for (const { group } of entries) {
          if (bindings.has(group.id)) continue;
          let binding = await store.groupBinding(owner, group.id, supplierId);
          if (binding?.state === 'ready' && binding.upstream_group_id) {
            bindings.set(group.id, binding);
            continue;
          }
          if (group.group_type === 'real')
            throw new MaterialError(
              HTTP_STATUS.CONFLICT,
              'MATERIAL_REAL_GROUP_LINE_MISMATCH',
              undefined,
              { publicMessage: MATERIAL_PUBLIC_MESSAGES.realGroupLineMismatch },
            );
          if (binding?.state === 'unknown')
            throw new MaterialError(
              HTTP_STATUS.SERVICE_UNAVAILABLE,
              'MATERIAL_PREP_UNKNOWN',
              undefined,
              {
                publicMessage: MATERIAL_PUBLIC_MESSAGES.prepUnknown,
              },
            );
          if (binding?.state === 'creating') {
            pendingGroup = true;
            bindings.set(group.id, binding);
            continue;
          }
          binding = await ensureAigcBinding(owner, group, supplierId, key, signal);
          if (binding.state === 'unknown')
            throw new MaterialError(
              HTTP_STATUS.SERVICE_UNAVAILABLE,
              'MATERIAL_PREP_UNKNOWN',
              undefined,
              {
                publicMessage: MATERIAL_PUBLIC_MESSAGES.prepUnknown,
              },
            );
          if (binding.state !== 'ready' || !binding.upstream_group_id) pendingGroup = true;
          bindings.set(group.id, binding);
        }

        const prepareOne = async ({ material, group }: (typeof entries)[number]): Promise<void> => {
          signal.throwIfAborted();
          const initialGroupBinding = bindings.get(group.id);
          if (
            !initialGroupBinding ||
            initialGroupBinding.state !== 'ready' ||
            !initialGroupBinding.upstream_group_id
          )
            return;
          let groupBinding = initialGroupBinding;
          let assetBinding = await store.materialBinding(owner, material.id, supplierId);
          const observe = async (): Promise<'ready' | 'pending' | 'needs'> => {
            if (!assetBinding) return 'needs';
            if (assetBinding.state === 'rejected' || assetBinding.state === 'failed')
              throw new MaterialError(HTTP_STATUS.CONFLICT, 'MATERIAL_ASSET_REJECTED');
            if (assetBinding.state === 'unknown' && !assetBinding.upstream_asset_id)
              throw new MaterialError(
                HTTP_STATUS.SERVICE_UNAVAILABLE,
                'MATERIAL_PREP_UNKNOWN',
                undefined,
                {
                  publicMessage: MATERIAL_PUBLIC_MESSAGES.prepUnknown,
                },
              );
            if (!assetBinding.upstream_asset_id) return 'needs';
            if (
              (assetBinding.state === 'processing' || assetBinding.state === 'unknown') &&
              !(await store.claimBindingPoll(owner, assetBinding.id))
            )
              return 'pending';
            const expectedState = assetBinding.state;
            const expectedLeaseId = assetBinding.lease_id;
            try {
              const item = await upstream.getMaterial(
                key,
                assetBinding.upstream_asset_id,
                groupBinding.upstream_group_id!,
                signal,
              );
              if (
                item.id !== assetBinding.upstream_asset_id ||
                item.groupId !== groupBinding.upstream_group_id ||
                item.assetType !== material.asset_type
              )
                throw new MaterialError(
                  HTTP_STATUS.SERVICE_UNAVAILABLE,
                  'UPSTREAM_RESPONSE_INVALID',
                );
              if (item.status === 'Rejected' || item.status === 'Failed') {
                await store.updateAssetBinding(owner, assetBinding.id, {
                  state: item.status === 'Rejected' ? 'rejected' : 'failed',
                  upstreamStatus: item.status,
                  errorCode:
                    item.status === 'Rejected'
                      ? 'UPSTREAM_MATERIAL_REJECTED'
                      : 'UPSTREAM_MATERIAL_FAILED',
                  expectedState,
                  expectedLeaseId,
                });
                throw new MaterialError(HTTP_STATUS.CONFLICT, 'MATERIAL_ASSET_REJECTED');
              }
              const observation = observedMaterialStatus(item.status);
              const nextState =
                assetBinding.state === 'active' && observation.state === 'processing'
                  ? 'active'
                  : observation.state;
              await store.updateAssetBinding(owner, assetBinding.id, {
                state: nextState,
                upstreamStatus: item.status,
                nextQueryAt: nextState === 'processing' ? '3s' : null,
                expectedState,
                expectedLeaseId,
              });
              return nextState === 'active' ? 'ready' : 'pending';
            } catch (error) {
              if (
                !(error instanceof MaterialUpstreamError) ||
                error.code !== 'UPSTREAM_RESOURCE_NOT_FOUND'
              )
                throw error;
              if (healed.has(material.id))
                throw new MaterialError(HTTP_STATUS.CONFLICT, 'MATERIAL_PREP_RESOURCE_NOT_FOUND');
              await store.updateAssetBinding(owner, assetBinding.id, {
                state: 'invalidated',
                expectedState,
                expectedLeaseId,
              });
              await recordHealed(material.id);
              assetBinding = undefined;
              return 'needs';
            }
          };

          if (assetBinding && !['invalidated', 'deleted'].includes(assetBinding.state)) {
            const result = await observe();
            if (result === 'ready' || (result === 'pending' && assetBinding)) return;
          }
          const assetId = material.source_asset_id!;
          const raw = material.raw_snapshot;
          const rawKey = raw.rawKey;
          const rawEtag = raw.rawEtag;
          const rawSize = raw.size;
          const rawContentType = raw.contentType;
          let source: MaterialSourceIdentity | undefined;
          if (
            typeof rawKey === 'string' &&
            typeof rawEtag === 'string' &&
            typeof rawSize === 'number' &&
            Number.isSafeInteger(rawSize) &&
            rawSize > 0 &&
            typeof rawContentType === 'string'
          )
            source = {
              assetId,
              rawKey,
              rawEtag,
              size: rawSize,
              contentType: rawContentType,
            };
          else source = await store.materialSourceIdentity(owner, assetId);
          if (!source)
            throw new MaterialError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'MATERIAL_SOURCE_INVALID');
          const claimed = await store.claimAssetBinding(
            owner,
            material.id,
            groupBinding.id,
            supplierId,
          );
          assetBinding = claimed.binding;
          if (!claimed.acquired) {
            if (assetBinding.state === 'unknown' && !assetBinding.upstream_asset_id)
              throw new MaterialError(
                HTTP_STATUS.SERVICE_UNAVAILABLE,
                'MATERIAL_PREP_UNKNOWN',
                undefined,
                {
                  publicMessage: MATERIAL_PUBLIC_MESSAGES.prepUnknown,
                },
              );
            return;
          }
          const leaseId = assetBinding.lease_id!;
          let remoteId: string | undefined;
          try {
            const url = await materialUrl(owner, source, signal);
            let remote;
            try {
              remote = await upstream.createMaterial(
                key,
                groupBinding.upstream_group_id!,
                url,
                material.asset_type,
                material.name,
                signal,
              );
            } catch (error) {
              if (
                error instanceof MaterialUpstreamError &&
                error.code === 'UPSTREAM_RESOURCE_NOT_FOUND'
              ) {
                if (healed.has(material.id)) throw error;
                await store.invalidateGroupBinding(owner, groupBinding.id);
                await recordHealed(material.id);
                await store.discardCertifyingAssetBinding(owner, assetBinding.id, leaseId);
                groupBinding = await ensureAigcBinding(owner, group, supplierId, key, signal);
                if (groupBinding.state === 'creating' && !groupBinding.upstream_group_id) {
                  pendingGroup = true;
                  return;
                }
                const replacement = await store.claimAssetBinding(
                  owner,
                  material.id,
                  groupBinding.id,
                  supplierId,
                );
                if (!replacement.acquired) {
                  if (
                    replacement.binding.state === 'unknown' &&
                    !replacement.binding.upstream_asset_id
                  )
                    throw new MaterialError(
                      HTTP_STATUS.SERVICE_UNAVAILABLE,
                      'MATERIAL_PREP_UNKNOWN',
                      undefined,
                      { publicMessage: MATERIAL_PUBLIC_MESSAGES.prepUnknown },
                    );
                  return;
                }
                assetBinding = replacement.binding;
                remote = await upstream.createMaterial(
                  key,
                  groupBinding.upstream_group_id!,
                  url,
                  material.asset_type,
                  material.name,
                  signal,
                );
              } else throw error;
            }
            remoteId = remote.id;
            await store.updateAssetBinding(owner, assetBinding.id, {
              state: 'processing',
              upstreamAssetId: remote.id,
              upstreamStatus: 'Processing',
              nextQueryAt: '3s',
              expectedState: 'certifying',
              expectedLeaseId: assetBinding.lease_id,
            });
          } catch (error) {
            if (remoteId) {
              await store
                .markAssetBindingUnknown(
                  owner,
                  assetBinding.id,
                  assetBinding.lease_id ?? leaseId,
                  remoteId,
                  errorCode(error),
                )
                .catch(() => {});
              throw new MaterialError(
                HTTP_STATUS.SERVICE_UNAVAILABLE,
                'MATERIAL_PREP_UNKNOWN',
                undefined,
                {
                  publicMessage: MATERIAL_PUBLIC_MESSAGES.prepUnknown,
                },
              );
            }
            if (error instanceof MaterialUpstreamError && error.code === 'UPSTREAM_RATE_LIMITED') {
              await store.discardCertifyingAssetBinding(
                owner,
                assetBinding.id,
                assetBinding.lease_id ?? leaseId,
              );
              throw error;
            }
            await store
              .discardCertifyingAssetBinding(
                owner,
                assetBinding.id,
                assetBinding.lease_id ?? leaseId,
              )
              .catch(() => {});
            if (error instanceof AssetError)
              throw new MaterialError(
                error.status,
                error.code,
                error.message,
                error.publicMessage ? { publicMessage: error.publicMessage } : undefined,
              );
            throw error;
          }
        };

        await Promise.all(entries.map(prepareOne));
        if (pendingGroup)
          return { ready: false, prep: { ...prep, healedMaterialIds: [...healed] } };
        const ready = await Promise.all(
          unique.map(async (slot) => {
            const binding = await store.materialBinding(owner, slot.materialId, supplierId);
            return binding?.state === 'active' && binding.upstream_asset_id !== null;
          }),
        );
        return {
          ready: ready.every(Boolean),
          prep: { ...prep, healedMaterialIds: [...healed] },
        };
      });
    },
    remove(
      actor: MaterialPrincipal,
      kind: 'group' | 'material',
      id: string,
      requestId: string,
      revision: number,
      scope: 'local' | 'upstream',
      confirmCascade = false,
    ) {
      return admit(async () => {
        const owner = actor.userId;
        if (confirmCascade && (kind !== 'group' || scope !== 'upstream'))
          throw new MaterialError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
        if (scope === 'local') {
          const row = await store.removeLocal(owner, kind, id, revision);
          // Group tombstones are committed only once all members have been removed.
          return 'group_type' in row
            ? { group: groupView({ ...row, material_count: 0, cover_materials: [] }) }
            : { material: materialView(row) };
        }
        if (kind === 'group')
          return removeUpstreamGroup(owner, id, requestId, revision, confirmCascade);
        const inputHash = hash({ id, revision, scope });
        const previous = () =>
          store.previous(owner, 'delete_material_upstream', requestId, inputHash);
        const old = await previous();
        if (old) return operationResult(owner, old);
        const localDelete = async (
          credential?: AccountCredentialSnapshot,
          localSupplierId?: string,
        ) => {
          const operation = await store.removeLocalWithOperation(
            owner,
            requestId,
            inputHash,
            'material',
            id,
            revision,
            credential,
            localSupplierId,
          );
          return operationResult(owner, operation);
        };
        let snapshot: Awaited<ReturnType<Credentials['snapshotAccount']>> | undefined;
        let key: string;
        let supplierId: string | undefined;
        let upstreamGroupId: string;
        try {
          await store.precheckMaterialDelete(owner, id, revision);
          const material = await store.ownedMaterial(owner, id);
          const group = await store.ownedGroup(owner, material.group_id);
          snapshot = await credentials.snapshotAccount(owner);
          const line = await currentLine(owner, snapshot);
          key = line.key;
          supplierId = line.supplierId;
          const groupBinding = await store.groupBinding(owner, group.id, supplierId);
          const assetBinding = await store.materialBinding(owner, id, supplierId);
          if (!groupBinding?.upstream_group_id || !assetBinding?.upstream_asset_id)
            return localDelete(snapshot, supplierId);
          upstreamGroupId = groupBinding.upstream_group_id;
        } catch (error) {
          const accepted = await previous();
          if (accepted) return operationResult(owner, accepted);
          if (canFallbackToLocalDelete(error)) return localDelete(snapshot, supplierId);
          throw error;
        }
        const { operation: op, fresh } = await store.beginDelete(
          owner,
          requestId,
          inputHash,
          kind,
          id,
          revision,
          snapshot!,
          undefined,
          supplierId!,
        );
        if (!fresh) return operationResult(owner, op);
        let returned = false;
        let attempted = false;
        try {
          stop.signal.throwIfAborted();
          await upstream.getGroup(key, upstreamGroupId, stop.signal);
          const upstreamId = op.protocol_snapshot.upstreamId!;
          if (
            await upstreamExists(() =>
              upstream.getMaterial(key, upstreamId, upstreamGroupId, stop.signal),
            )
          ) {
            attempted = true;
            await upstream.deleteMaterial(key, upstreamId, stop.signal);
          }
          returned = true;
          stop.signal.throwIfAborted();
          await store.finishDelete(owner, op);
        } catch (error) {
          if (canFallbackToLocalDelete(error)) {
            try {
              await store.finishDelete(owner, op);
            } catch (finishError) {
              await settleFailure(owner, op, finishError, returned, attempted);
            }
            return operationResult(owner, op);
          }
          await settleFailure(owner, op, error, returned, attempted);
        }
        return operationResult(owner, op);
      });
    },
    operation(actor: MaterialPrincipal, id: string) {
      return admit(async () => {
        const owner = actor.userId;
        const op = await store.operation(owner, id);
        if (
          op.state !== 'unknown' ||
          (op.kind === 'create_group' && !op.protocol_snapshot.upstreamId) ||
          (op.kind === 'register_material' && !op.protocol_snapshot.upstreamId)
        )
          return operationView(op);
        const claim = await store.claimRecovery(owner, id);
        if (!claim) return operationView(op);
        try {
          await outbound(owner, async (key, signal) => {
            const suppliers = await upstream.getKeySuppliers(key, signal);
            if (suppliers.assetSupplierId !== claim.protocol_snapshot.supplierId)
              throw new MaterialError(HTTP_STATUS.CONFLICT, 'MATERIAL_SUPPLIER_CHANGED');
            if (claim.kind === 'register_material') {
              const group = await store.ownedGroup(owner, claim.target_group_id!);
              const binding = await store.groupBinding(
                owner,
                claim.target_group_id!,
                claim.protocol_snapshot.supplierId!,
              );
              if (
                group.state !== 'ready' ||
                binding?.upstream_group_id !== claim.protocol_snapshot.upstreamGroupId
              )
                throw groupNotReady();
              const upstreamGroupId = binding!.upstream_group_id!;
              await upstream.getGroup(key, upstreamGroupId, signal);
              const item = await upstream.getMaterial(
                key,
                claim.protocol_snapshot.upstreamId!,
                upstreamGroupId,
                signal,
              );
              signal.throwIfAborted();
              await store.finishRecovery(owner, claim, true, null, item);
              return;
            }
            if (claim.kind === 'create_group') {
              const binding = await store.groupBinding(
                owner,
                claim.target_group_id!,
                claim.protocol_snapshot.supplierId!,
              );
              const upstreamId = binding?.upstream_group_id ?? claim.protocol_snapshot.upstreamId;
              if (!upstreamId) throw groupNotReady();
              await upstream.getGroup(key, upstreamId, signal);
              signal.throwIfAborted();
              await store.finishRecovery(owner, claim, true, null);
              return;
            }
            const upstreamId = claim.protocol_snapshot.upstreamId!;
            let exists;
            if (claim.kind === 'delete_group_upstream')
              exists = await upstreamExists(() => upstream.getGroup(key, upstreamId, signal));
            else {
              const binding = await store.groupBinding(
                owner,
                claim.target_group_id!,
                claim.protocol_snapshot.supplierId!,
              );
              if (!binding?.upstream_group_id) throw groupNotReady();
              await upstream.getGroup(key, binding.upstream_group_id, signal);
              const upstreamGroupId = binding.upstream_group_id;
              exists = await upstreamExists(() =>
                upstream.getMaterial(key, upstreamId, upstreamGroupId, signal),
              );
            }
            signal.throwIfAborted();
            await store.finishRecovery(
              owner,
              claim,
              !exists,
              exists ? 'UPSTREAM_RESULT_UNKNOWN' : null,
            );
          });
        } catch (error) {
          await store.finishRecovery(owner, claim, false, errorCode(error)).catch(() => {});
        }
        return operationView(await store.operation(owner, id));
      });
    },
    close(): Promise<void> {
      if (closing) return closing;
      stopping = true;
      closing = (async () => {
        const deadline = setTimeout(() => stop.abort(), 5000);
        const failures: unknown[] = [];
        try {
          const consumer = Promise.resolve()
            .then(() => beforeClose?.())
            .catch((error) => {
              failures.push(error);
            });
          await Promise.allSettled([...active, consumer]);
        } finally {
          clearTimeout(deadline);
          try {
            await store.close();
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length) throw new AggregateError(failures, 'Material domain cleanup failed');
      })();
      return closing;
    },
  };
}
export type MaterialService = ReturnType<typeof createMaterialService>;
