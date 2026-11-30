import { normalizeMainlandPhone } from '../../../src/auth/phone.ts';
import { wechatAccountId } from '../../../src/integrations/wechat.ts';
import type { LegacyData } from './extract-format.ts';
import { invalid } from './input-primitives.ts';
import type {
  ArchivedMaterial,
  MigrationMaterial,
  MigrationMaterialGroup,
  MigrationProvider,
  MigrationUser,
} from './load-model.ts';
import { requiredTime } from './time.ts';
import { archive, identity, issue, orderedText, stableId, unique } from './transform-core.ts';
import type { SourceIndex, TransformEvidence } from './transform-core.ts';
import type { MigrationMedia } from './transform-media.ts';

export interface TransformOptions {
  readonly wechatAppId?: string;
}

const avatarMime = new Set(['image/jpeg', 'image/png', 'image/webp']);

export function transformUsers(
  input: SourceIndex,
  media: MigrationMedia,
  evidence: TransformEvidence,
  options: TransformOptions,
): MigrationUser[] {
  const phones = new Set<string>();
  const openids = new Set<string>();
  const displayIds = new Set<string>();
  return input.all('user').map((row) => {
    const phoneNumber = normalizeMainlandPhone(row.phone);
    if (
      row.phone !== null &&
      phoneNumber === null &&
      !/^[+0-9xX*＊•● -]*[xX*＊•●][+0-9xX*＊•● -]*$/u.test(row.phone)
    )
      return invalid(row.id, 'INVALID_MAINLAND_PHONE');
    const appId = options.wechatAppId;
    const openid = row.wechatOpenid;
    if (openid !== null && (!appId || !/^[a-zA-Z0-9_-]{1,128}$/.test(appId)))
      return invalid(row.id, 'WECHAT_APP_ID_REQUIRED');
    const wechat =
      openid && appId
        ? {
            id: stableId('wechat-account', row.id),
            appId,
            openid,
            accountId: wechatAccountId(appId, openid),
          }
        : null;
    for (const [value, keys] of [
      [phoneNumber, phones],
      [wechat?.accountId ?? null, openids],
      [row.displayId, displayIds],
    ] as const) {
      if (value === null) continue;
      if (keys.has(value)) return invalid(row.id, 'DUPLICATE_LOGIN_IDENTITY');
      keys.add(value);
    }
    const avatar = media.resolve(row.id, row.avatar, 'image');
    if (avatar && !avatarMime.has(avatar.contentType)) {
      issue(evidence.residuals, 'AVATAR_FORMAT_UNAVAILABLE', row.id);
      archive(evidence, row.id, row.id, row.id, 'avatar-original', {}, [avatar.id]);
    }
    return {
      ...identity('user', row, wechat?.appId),
      id: row.id,
      name: row.nickname,
      email: `phone-${row.id}@auth.mio.invalid`,
      phoneNumber,
      phoneNumberVerified: phoneNumber !== null,
      wechat,
      displayId: row.displayId,
      disabled: !row.isActive,
      disabledAt: row.isActive ? null : (row.disabledAt?.instant ?? null),
      avatarAssetId: avatar && avatarMime.has(avatar.contentType) ? avatar.id : null,
      createdAt: requiredTime(row.createdAt, row.id),
      updatedAt: requiredTime(row.updatedAt, row.id),
    };
  });
}

function validEndpoint(value: string | null): boolean {
  if (value === null) return true;
  try {
    const url = new URL(value);
    return (
      url.origin === 'https://api.onelinkai.cloud' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      ['/', '/v1', '/v1/'].includes(url.pathname)
    );
  } catch {
    return false;
  }
}
function preferredProvider(a: LegacyData<'provider'>, b: LegacyData<'provider'>): number {
  return (
    Number(b.enabled) - Number(a.enabled) ||
    orderedText(b.lastTestedAt?.instant ?? '', a.lastTestedAt?.instant ?? '') ||
    orderedText(a.id, b.id)
  );
}

export function transformProviders(
  input: SourceIndex,
  evidence: TransformEvidence,
): MigrationProvider[] {
  const byOwner = new Map<string, LegacyData<'provider'>>();
  for (const row of input.all('provider')) {
    input.owner(row.ownerId, row.id);
    if (!/^onelink$/i.test(row.providerType)) continue;
    const current = byOwner.get(row.ownerId);
    if (current === undefined || preferredProvider(row, current) < 0) {
      if (current !== undefined)
        issue(evidence.adjustments, 'ONELINK_CONFIG_NOT_SELECTED', current.id);
      byOwner.set(row.ownerId, row);
    } else issue(evidence.adjustments, 'ONELINK_CONFIG_NOT_SELECTED', row.id);
  }
  return [...byOwner.values()].map((row) => {
    if (!row.cipher || !validEndpoint(row.baseUrl))
      return invalid(row.id, 'ONELINK_CONFIGURATION_INVALID');
    return {
      ...identity('provider', row),
      ownerId: row.ownerId,
      enabled: row.enabled,
      defaultImageWatermark: row.defaultImageWatermark,
      defaultVideoWatermark: row.defaultVideoWatermark,
      cipher: row.cipher,
      createdAt: requiredTime(row.createdAt, row.id),
      updatedAt: requiredTime(row.updatedAt, row.id),
      lastTestedAt: row.lastTestedAt?.instant ?? null,
    };
  });
}

export function transformMaterials(
  input: SourceIndex,
  providers: readonly MigrationProvider[],
  media: MigrationMedia,
  evidence: TransformEvidence,
) {
  const byOwner = new Map(providers.map((row) => [row.ownerId, row]));
  const groupsBySource = new Map<string, MigrationMaterialGroup>();
  const groups = input.all('materialGroup').map((row): MigrationMaterialGroup => {
    const provider = byOwner.get(row.ownerId);
    if (!provider) return invalid(row.id, 'MATERIAL_PROVIDER_UNAVAILABLE');
    const real = row.type === 'LivenessFace';
    const group = {
      ...identity('material-group', row, provider.id),
      ownerId: row.ownerId,
      providerConfigId: provider.id,
      upstreamGroupId: row.upstreamGroupId,
      groupType: real ? ('real' as const) : ('aigc' as const),
      name: row.name,
      authStatus: real ? ('verified' as const) : ('not_applicable' as const),
      createdAt: requiredTime(row.createdAt, row.id),
      updatedAt: requiredTime(row.updatedAt, row.id),
    };
    groupsBySource.set(row.id, group);
    return group;
  });
  unique(groups, (row) => row.upstreamGroupId, 'materialGroups.upstreamGroupId');
  const materials: MigrationMaterial[] = [];
  const materialArchive: ArchivedMaterial[] = [];
  const rows = input.all('material');
  unique(rows, (row) => row.upstreamAssetId, 'materials.upstreamAssetId');
  for (const row of rows) {
    const group = groupsBySource.get(row.groupId);
    if (!group || group.ownerId !== row.ownerId) return invalid(row.id, 'MATERIAL_GROUP_BINDING');
    const asset = media.resolve(row.ownerId, row.source, row.assetType);
    const base = {
      ...identity('material', row, { groupId: group.id, sourceAssetId: asset?.id }),
      ownerId: row.ownerId,
      groupId: group.id,
      sourceAssetId: asset?.id ?? null,
      upstreamAssetId: row.upstreamAssetId,
      name: row.name,
      state: row.upstreamStatus === 'Active' ? ('active' as const) : ('failed' as const),
      upstreamStatus: row.upstreamStatus,
      rawSnapshot: row.metadata,
      createdAt: requiredTime(row.createdAt, row.id),
      updatedAt: requiredTime(row.updatedAt, row.id),
    };
    if (row.assetType === 'video') {
      materialArchive.push({
        ...base,
        assetType: 'video',
        upstreamGroupId: group.upstreamGroupId,
        providerConfigId: group.providerConfigId,
      });
    } else {
      // The native table accepts a bounded operational snapshot. Original export metadata stays in the migration archive.
      materials.push({ ...base, assetType: 'image', rawSnapshot: { status: row.upstreamStatus } });
      if (Object.keys(row.metadata).length > 0)
        archive(evidence, row.ownerId, group.id, row.id, 'material-metadata', row.metadata);
    }
  }
  return { materialGroups: groups, materials, materialArchive };
}
