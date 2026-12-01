import type { Pool, PoolClient } from 'pg';
import type { LegacyRecord } from './extract-format.ts';
import { legacyUuid } from './input-primitives.ts';
import type { LegacyFile, MigrationPlan } from './load-model.ts';
import { migrationMediaTypes, requiredNativeAssetIds } from './load-model.ts';
import { auditNativeDomains } from './reconcile-native.ts';
import type { ReconciliationDifference, TargetReaders } from './reconcile-native.ts';
import { declaredMediaLinks, sourceFacts } from './source-facts.ts';
import { SourceIndex, digest, sha } from './transform-core.ts';
import { confirmedOutput } from './transform-history.ts';
import { fileMatches } from './transform-media.ts';
import type { SourceLink } from './transform-media.ts';

interface ReconciliationInput {
  readonly records: readonly LegacyRecord[];
  readonly files: readonly LegacyFile[];
  readonly plan: MigrationPlan;
}

type ReconciliationPools = { readonly [K in keyof TargetReaders]: Pool };

type Holder = {
  owner_id: string;
  holder_type: string;
  holder_id: string;
  asset_id: string;
};
type Mapping = { kind: string; source_id: string; target_id: string };
type NativeAsset = {
  id: string;
  owner_id: string;
  raw_key: string | null;
  size_bytes: string;
  content_type: string;
  source_etag: string | null;
  state: string;
};

type UploadRow = {
  source_id: string;
  asset_id: string;
  object_key: string;
  size_bytes: string;
  content_type: string;
  sha256: string;
  md5: string;
  verified_etag: string | null;
};

type StoredHistory = {
  source_id: string | null;
  owner_id: string;
  id: string;
  business_task_id: string;
  producer_kind: string;
  output_index: number;
  media_type: string;
  state: string;
  completed_at: string | null;
  source_deleted: boolean;
  source_snapshot: unknown;
  project_id: string | null;
  context_type: string | null;
  context_id: string | null;
  asset_id: string | null;
};

type ArchiveRow = {
  kind: string;
  source_id: string;
  owner_id: string | null;
  payload: unknown;
};

const tuple = (...parts: (string | null)[]) => JSON.stringify(parts);

async function inspect<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function sourcePlacement(input: SourceIndex, files: readonly LegacyFile[]) {
  const results = input.all('result');
  const exclusions = results.flatMap((row) => {
    if (row.mediaType === 'text') return [{ sourceId: row.id, reason: 'TEXT_OUTPUT' }];
    if (row.state === 'succeeded' || row.state === 'unknown') return [];
    return [{ sourceId: row.id, reason: row.state.toUpperCase() }];
  });
  const excludedIds = new Set(exclusions.map(({ sourceId }) => sourceId));
  const outputs = results.filter((row) => !excludedIds.has(row.id));
  const inventory = new Map(files.map((file) => [file.relativePath, file]));
  const hasOriginal = (owner: string, assetId: string, allowed: readonly string[]) => {
    const binding = input.get('asset', assetId);
    if (binding?.ownerId !== owner || binding.storageObjectId === null) return false;
    const object = input.get('storageObject', binding.storageObjectId);
    if (!object || object.ownerId !== owner || object.derived) return false;
    const file = inventory.get(object.relativePath);
    return (
      file !== undefined &&
      allowed.some((type) => object.contentType.startsWith(type + '/')) &&
      fileMatches(object, file)
    );
  };
  const aliases = new Set<string>();
  for (const row of results) {
    if (row.assetId !== null) aliases.add(row.assetId);
    if (
      row.source.domain !== 'workbench' ||
      !row.inputAssetIds?.length ||
      !confirmedOutput(row) ||
      row.deleted ||
      row.assetId === null ||
      input.get('asset', row.assetId)?.deleted ||
      !hasOriginal(row.ownerId, row.assetId, [row.mediaType])
    )
      continue;
    for (const assetId of row.inputAssetIds)
      if (hasOriginal(row.ownerId, assetId, migrationMediaTypes)) aliases.add(assetId);
  }
  const links = new Map<string, Extract<SourceLink, { business: true }>>();
  for (const entry of declaredMediaLinks(input)) {
    if (entry.link.assetId !== null) aliases.add(entry.link.assetId);
    if (entry.business && entry.link.origin !== 'result') links.set(entry.link.id, entry);
  }
  const unclaimed = input.all('asset').filter((row) => !aliases.has(row.id));
  const paths = new Set(input.all('storageObject').map(({ relativePath }) => relativePath));
  const orphan = files.filter(({ relativePath }) => !paths.has(relativePath));
  const materials = input.all('material');
  const expected =
    results.length + links.size + materials.length + unclaimed.length + orphan.length;
  return {
    outputs,
    links,
    materials,
    unclaimed,
    orphan,
    expected,
    exclusions,
  };
}

async function readMedia(db: PoolClient, owners: readonly string[], needed: ReadonlySet<string>) {
  const histories = (
    await db.query<StoredHistory>(
      `SELECT m.source_id,h.id,h.owner_id,h.business_task_id,h.producer_kind,h.output_index,h.media_type,h.state,
      to_char(h.completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS completed_at,
      h.source_deleted,h.source_snapshot,h.asset_id,h.project_id,h.context_type,h.context_id
     FROM mio_asset_history h LEFT JOIN mio_legacy_migration_map m
       ON m.kind='history' AND h.id::text=m.target_id
     WHERE h.owner_id=ANY($1::text[])`,
      [owners],
    )
  ).rows;
  const holders = (
    await db.query<Holder>(
      'SELECT owner_id,holder_type,holder_id,asset_id FROM mio_asset_holders WHERE owner_id=ANY($1::text[])',
      [owners],
    )
  ).rows;
  const archives = (
    await db.query<ArchiveRow>(
      'SELECT kind,source_id,owner_id,payload FROM mio_legacy_migration_archive',
    )
  ).rows;
  const uploads = (
    await db.query<UploadRow>(
      `SELECT source_id,asset_id,object_key,size_bytes,content_type,sha256,md5,verified_etag
      FROM mio_legacy_migration_uploads`,
    )
  ).rows;
  const personal = (
    await db.query<{ count: number }>(
      `SELECT (SELECT count(*) FROM mio_personal_items WHERE owner_id=ANY($1::text[]))::int +
        (SELECT count(*) FROM mio_personal_folders WHERE owner_id=ANY($1::text[]))::int AS count`,
      [owners],
    )
  ).rows[0]!.count;
  const assets = (
    await db.query<NativeAsset>(
      `SELECT id,owner_id,raw_key,state,source_etag,size_bytes,content_type FROM mio_assets
        WHERE owner_id=ANY($1::text[]) OR id=ANY($2::uuid[])`,
      [owners, [...needed]],
    )
  ).rows;
  return { histories, holders, archives, uploads, personal, assets };
}

function issue(
  differences: ReconciliationDifference[],
  code: string,
  kind: string,
  sourceId?: string,
) {
  differences.push({ code, kind, ...(sourceId && legacyUuid.test(sourceId) ? { sourceId } : {}) });
}

async function auditRawFacts(
  db: PoolClient,
  input: ReconciliationInput,
  differences: ReconciliationDifference[],
) {
  const recorded = new Map(
    (
      await db.query<{ kind: string; source_id: string; source_digest: string }>(
        'SELECT kind,source_id,source_digest FROM mio_legacy_migration_source_facts',
      )
    ).rows.map((row) => [tuple(row.kind, row.source_id), row.source_digest]),
  );
  const facts: Record<string, number> = {};
  for (const { kind, data } of input.records) {
    const key = tuple(kind, data.id);
    if (recorded.get(key) === digest(data)) facts[kind] = (facts[kind] ?? 0) + 1;
    else issue(differences, 'SOURCE_RECEIPT_MISSING_OR_CHANGED', kind, data.id);
    recorded.delete(key);
  }
  for (const key of recorded.keys()) {
    const [, sourceId] = JSON.parse(key) as [string, string];
    issue(differences, 'UNEXPECTED_SOURCE_RECEIPT', 'sourceFact', sourceId);
  }
  return facts;
}

function auditUploads(
  input: ReconciliationInput,
  source: SourceIndex,
  uploads: readonly UploadRow[],
  differences: ReconciliationDifference[],
) {
  const physical = new Map(input.files.map((file) => [file.relativePath, file]));
  const expected = new Map(input.plan.assets.map((row) => [row.sourceId, row]));
  const verified = new Map<string, UploadRow>();
  for (const row of uploads) {
    const stored = source.get('storageObject', row.source_id);
    const file = stored && physical.get(stored.relativePath);
    const projected = expected.get(row.source_id);
    if (
      stored &&
      file &&
      projected &&
      row.asset_id === projected.id &&
      row.content_type === stored.contentType &&
      Number(row.size_bytes) === file.sizeBytes &&
      row.sha256 === file.sha256 &&
      row.md5 === file.md5 &&
      row.verified_etag &&
      row.object_key.startsWith('mio/raw/' + row.asset_id + '/')
    )
      verified.set(row.source_id, row);
    else issue(differences, 'UPLOAD_RECEIPT_MISSING_OR_CHANGED', 'storageObject', row.source_id);
    expected.delete(row.source_id);
  }
  for (const id of expected.keys())
    issue(differences, 'UPLOAD_RECEIPT_MISSING_OR_CHANGED', 'storageObject', id);
  return verified;
}

function auditHistories(
  source: ReturnType<typeof sourcePlacement>,
  histories: readonly StoredHistory[],
  plan: MigrationPlan,
  owners: ReadonlyMap<string, string>,
  assets: ReadonlyMap<string, string>,
  holders: readonly Holder[],
  differences: ReconciliationDifference[],
) {
  const remainingHolders = new Map(
    holders
      .filter(({ holder_type }) => holder_type === 'history')
      .map((row) => [tuple(row.owner_id, row.holder_type, row.holder_id, row.asset_id), row]),
  );
  const actual = new Map<string, StoredHistory>();
  for (const row of histories) {
    if (row.source_id === null) issue(differences, 'UNEXPECTED_HISTORY', 'result', row.id);
    else actual.set(row.source_id, row);
  }
  const planned = new Map(plan.history.map((row) => [row.sourceId, row]));
  const result = { history: 0, tombstones: 0 };
  for (const row of source.outputs) {
    const expected = planned.get(row.id);
    if (!expected) continue;
    const found = actual.get(row.id);
    const owner = owners.get(row.ownerId);
    const expectedAsset = expected.assetId;
    const held =
      expectedAsset === null ||
      (owner !== undefined &&
        remainingHolders.delete(tuple(owner, 'history', expected.id, expectedAsset)) &&
        assets.get(expectedAsset) === owner);
    if (
      found &&
      owner &&
      found.id === expected.id &&
      found.owner_id === owner &&
      found.business_task_id === row.businessTaskId &&
      found.producer_kind === expected.producerKind &&
      found.output_index === row.outputIndex &&
      found.media_type === row.mediaType &&
      found.state === expected.state &&
      found.completed_at === (expected.state === 'active' ? expected.completedAt : null) &&
      found.asset_id === expected.assetId &&
      found.source_deleted === (expected.state === 'purged' || expected.sourceDeleted) &&
      found.project_id === expected.projectId &&
      found.context_type === expected.contextType &&
      found.context_id === expected.contextId &&
      digest(found.source_snapshot) === digest(expected.sourceSnapshot) &&
      held
    )
      result[found.state === 'active' ? 'history' : 'tombstones']++;
    else issue(differences, 'HISTORY_MISSING_OR_CHANGED', 'result', row.id);
    actual.delete(row.id);
  }
  for (const id of actual.keys()) issue(differences, 'UNEXPECTED_HISTORY', 'result', id);
  for (const { holder_id } of remainingHolders.values())
    issue(differences, 'UNEXPECTED_HISTORY_HOLDER', 'history', holder_id);
  return result;
}

function auditNativeAssets(
  plan: MigrationPlan,
  actual: readonly NativeAsset[],
  needed: ReadonlySet<string>,
  verified: ReadonlyMap<string, UploadRow>,
  owners: ReadonlyMap<string, string>,
  mappings: ReadonlyMap<string, string>,
  differences: ReconciliationDifference[],
) {
  const remaining = new Map(actual.map((row) => [row.id, row]));
  const ready = new Map<string, string>();
  for (const asset of plan.assets) {
    if (!needed.has(asset.id)) continue;
    const found = remaining.get(asset.id);
    const owner = owners.get(asset.ownerId);
    const upload = verified.get(asset.sourceId);
    if (
      found &&
      owner &&
      upload &&
      found.owner_id === owner &&
      found.state === 'ready' &&
      found.raw_key === upload.object_key &&
      found.source_etag === upload.verified_etag &&
      Number(found.size_bytes) === asset.sizeBytes &&
      found.content_type === asset.contentType &&
      mappings.get(tuple('storage_object', asset.sourceId)) === asset.id
    )
      ready.set(asset.id, owner);
    else issue(differences, 'NATIVE_ASSET_ORIGINAL_MISMATCH', 'storageObject', asset.sourceId);
    for (const alias of asset.aliases)
      if (mappings.get(tuple('asset_alias', alias.sourceId)) !== asset.id)
        issue(differences, 'NATIVE_ASSET_ALIAS_MISMATCH', 'asset', alias.sourceId);
    remaining.delete(asset.id);
  }
  for (const id of remaining.keys())
    issue(differences, 'UNEXPECTED_NATIVE_ASSET', 'storageObject', id);
  return ready;
}

function auditPositions(
  source: ReturnType<typeof sourcePlacement>['links'],
  assetSource: SourceIndex,
  plan: MigrationPlan,
  owners: ReadonlyMap<string, string>,
  actual: readonly Holder[],
  ready: ReadonlyMap<string, string>,
  mappings: ReadonlyMap<string, string>,
  differences: ReconciliationDifference[],
) {
  const work = actual.filter(
    (row) => row.holder_type.startsWith('canvas:') || row.holder_type.startsWith('drama_project:'),
  );
  const remaining = new Map(
    work.map((row) => [tuple(row.owner_id, row.holder_type, row.holder_id, row.asset_id), row]),
  );
  const verified = new Set<string>();
  const blocked = new Set<string>();

  function check(
    ownerId: string,
    kind: 'canvas' | 'drama_project',
    scopeId: string,
    position: string,
    assetId: string,
  ) {
    const owner = owners.get(ownerId);
    const holderType = kind + ':' + scopeId;
    const key = tuple(owner ?? null, holderType, position, assetId);
    const found = remaining.get(key);
    if (found && owner && ready.get(assetId) === owner)
      verified.add(tuple(owner, holderType, assetId));
    else {
      blocked.add(holderType);
      issue(differences, 'WORK_HOLDER_MISSING', kind, scopeId);
    }
    remaining.delete(key);
  }

  for (const { ownerId, context, positionId, assetIds } of plan.references)
    for (const assetId of assetIds) check(ownerId, context.type, context.id, positionId, assetId);

  // Active material references use the native material's optional local original.
  const activeMaterials = new Map(
    plan.materials
      .filter(({ state }) => state === 'active')
      .map(({ id, sourceAssetId }) => [id, sourceAssetId]),
  );
  for (const canvas of plan.canvases) {
    for (const { materialId, positionId } of canvas.inputs) {
      const assetId = materialId === null ? null : activeMaterials.get(materialId);
      if (assetId) check(canvas.ownerId, 'canvas', canvas.id, positionId, assetId);
    }
    for (const { outputs } of canvas.batches) {
      for (const { id, materialId } of outputs) {
        const assetId = materialId === null ? null : activeMaterials.get(materialId);
        if (assetId) check(canvas.ownerId, 'canvas', canvas.id, 'result:' + id, assetId);
      }
    }
  }
  for (const row of remaining.values()) {
    const [kind, scopeId] = row.holder_type.split(':');
    blocked.add(row.holder_type);
    issue(differences, 'UNEXPECTED_WORK_HOLDER', kind!, scopeId);
  }

  let count = 0;
  for (const id of plan.report.projectUploadSourceIds) {
    const entry = source.get(id);
    const aliasId = entry?.link.assetId;
    const assetAlias = aliasId && assetSource.get('asset', aliasId);
    if (entry?.link.origin === 'upload' && aliasId && assetAlias && assetAlias.storageObjectId) {
      const owner = owners.get(entry.ownerId);
      const scopeId = mappings.get(tuple(entry.context, entry.scopeId));
      const assetId = mappings.get(tuple('storage_object', assetAlias.storageObjectId));
      const holderType = entry.context + ':' + scopeId;
      // A source occurrence is counted only after its mapped scope's whole exact position set agrees.
      if (
        owner &&
        scopeId &&
        assetId &&
        !blocked.has(holderType) &&
        mappings.get(tuple('asset_alias', aliasId)) === assetId &&
        verified.has(tuple(owner, holderType, assetId))
      ) {
        count++;
        continue;
      }
    }
    issue(differences, 'DIRECT_UPLOAD_POSITION_UNVERIFIED', 'businessLink', id);
  }
  return count;
}

function auditAvatarsAndMaterialSources(
  plan: MigrationPlan,
  owners: ReadonlyMap<string, string>,
  ready: ReadonlyMap<string, string>,
  holders: readonly Holder[],
  differences: ReconciliationDifference[],
) {
  const dedicated = new Set(
    holders
      .filter(({ holder_type }) => holder_type === 'avatar' || holder_type === 'material')
      .map((row) => tuple(row.owner_id, row.holder_type, row.holder_id, row.asset_id)),
  );
  for (const { sourceId, avatarAssetId } of plan.users) {
    if (avatarAssetId === null) continue;
    const owner = owners.get(sourceId);
    const held = dedicated.delete(tuple(owner ?? null, 'avatar', owner ?? null, avatarAssetId));
    if (!owner || ready.get(avatarAssetId) !== owner || !held)
      issue(differences, 'AVATAR_SOURCE_UNVERIFIED', 'user', sourceId);
  }
  for (const { id, sourceId, ownerId, sourceAssetId } of plan.materials) {
    if (sourceAssetId === null) continue;
    const owner = owners.get(ownerId);
    const held = dedicated.delete(tuple(owner ?? null, 'material', id, sourceAssetId));
    if (!owner || ready.get(sourceAssetId) !== owner || !held)
      issue(differences, 'MATERIAL_SOURCE_UNVERIFIED', 'material', sourceId);
  }
  for (const key of dedicated) {
    const [, kind, id] = JSON.parse(key) as [string, string, string, string];
    issue(differences, 'UNEXPECTED_SOURCE_HOLDER', kind, id);
  }
}

function auditArchives(
  plan: MigrationPlan,
  archives: readonly ArchiveRow[],
  verified: ReadonlyMap<string, UploadRow>,
  owners: ReadonlyMap<string, string>,
  differences: ReconciliationDifference[],
) {
  const actual = new Map(archives.map((row) => [tuple(row.kind, row.source_id), row]));
  const uploaded = new Map([...verified.values()].map((row) => [row.asset_id, row]));
  const result = { count: 0, originals: 0, other: 0 };

  function check(
    kind: string,
    item: { id: string; sourceId: string; ownerId: string },
    assetIds: readonly string[],
    detail: Readonly<Record<string, unknown>>,
  ) {
    const key = tuple(kind, item.id);
    const row = actual.get(key);
    actual.delete(key);
    const originals = assetIds.flatMap((id) => {
      const upload = uploaded.get(id);
      return upload
        ? [
            {
              assetId: id,
              storageObjectId: upload.source_id,
              key: upload.object_key,
              etag: upload.verified_etag,
              sizeBytes: Number(upload.size_bytes),
              sha256: upload.sha256,
            },
          ]
        : [];
    });
    if (
      originals.length === assetIds.length &&
      row &&
      row.owner_id === (owners.get(item.ownerId) ?? null) &&
      digest(row.payload) === digest({ sourceId: item.sourceId, ...detail, originals })
    )
      return true;
    issue(
      differences,
      kind === 'material_video' ? 'VIDEO_ARCHIVE_MISSING_OR_CHANGED' : 'ARCHIVE_MISSING_OR_CHANGED',
      kind === 'material_video' ? 'material' : kind,
      item.sourceId,
    );
    return false;
  }

  for (const item of plan.materialArchive) {
    const ids = item.sourceAssetId === null ? [] : [item.sourceAssetId];
    if (!check('material_video', item, ids, { ...item })) continue;
    result.count++;
    if (item.sourceAssetId !== null) result.originals++;
    else issue(differences, 'VIDEO_ARCHIVE_COLD_ORIGINAL_UNAVAILABLE', 'material', item.sourceId);
  }
  for (const item of plan.archives)
    if (check(item.kind, item, item.assetIds, { scopeId: item.scopeId, detail: item.payload }))
      result.other++;
  for (const row of actual.values()) {
    if (row.kind === 'material_video')
      issue(differences, 'UNEXPECTED_VIDEO_ARCHIVE', 'material', row.source_id);
    else issue(differences, 'UNEXPECTED_ARCHIVE', 'archive', row.source_id);
  }
  return result;
}

function residualsFromSource(
  source: ReturnType<typeof sourcePlacement>,
  plan: MigrationPlan,
  differences: ReconciliationDifference[],
) {
  const reasons = new Set(
    plan.report.residuals.map((row) => tuple(row.sourceKind ?? null, row.sourceId, row.code)),
  );
  let residual = source.orphan.length;
  const candidates = [
    {
      kind: 'result',
      ids: source.outputs.map((row) => row.id),
      matched: plan.history.map((row) => row.sourceId),
      allowed: [
        'UNCONFIRMED_OUTPUT',
        'FILE_MISSING',
        'FILE_ID_UNAVAILABLE',
        'FILE_MEDIA_TYPE_MISMATCH',
        'DERIVED_FILE_RETIRED',
        'FILE_DIGEST_OR_SIZE_MISMATCH',
      ],
    },
    {
      kind: 'material',
      ids: source.materials.map((row) => row.id),
      matched: [...plan.materials, ...plan.materialArchive].map((row) => row.sourceId),
      allowed: [],
    },
    {
      kind: 'asset',
      ids: source.unclaimed.map((row) => row.id),
      matched: [],
      allowed: ['RETIRED_ASSET_ALIAS', 'UNCLASSIFIED_ASSET_ALIAS'],
    },
    {
      kind: 'businessLink',
      ids: [...source.links.keys()],
      matched: plan.report.projectUploadSourceIds,
      allowed: ['UNCONFIRMED_BUSINESS_MEDIA', 'UNAVAILABLE_BUSINESS_MEDIA'],
    },
  ];
  for (const { kind, ids, matched, allowed } of candidates) {
    const placements = new Set(matched);
    for (const id of ids) {
      if (placements.has(id)) continue;
      if (allowed.some((code) => reasons.has(tuple(kind, id, code)))) residual++;
      else issue(differences, 'UNEXPLAINED_SOURCE_PLACEMENT', kind, id);
    }
  }
  return residual;
}

async function reconcile(target: TargetReaders, input: ReconciliationInput) {
  const { plan, files, records } = input;
  const differences: ReconciliationDifference[] = [];
  const source = new SourceIndex(records);
  const placement = sourcePlacement(source, files);
  const facts = await auditRawFacts(target.media, input, differences);
  const { rows: mapped } = await target.media.query<Mapping>(
    `SELECT kind,source_id,target_id FROM mio_legacy_migration_map
      WHERE kind IN ('user','canvas','drama_project','storage_object','asset_alias')`,
  );
  const mappings = new Map(mapped.map((row) => [tuple(row.kind, row.source_id), row.target_id]));
  const owners = new Map(
    mapped.filter(({ kind }) => kind === 'user').map((row) => [row.source_id, row.target_id]),
  );
  for (const row of source.all('user'))
    if (!owners.has(row.id)) issue(differences, 'OWNER_MAP_MISSING', 'user', row.id);
  for (const kind of ['canvas', 'drama_project'] as const) {
    const scopes = kind === 'canvas' ? plan.canvases : plan.dramaProjects;
    for (const scope of scopes)
      if (mappings.get(tuple(kind, scope.sourceId)) !== scope.id)
        issue(differences, 'WORK_MAP_MISSING_OR_CHANGED', kind, scope.sourceId);
  }
  const neededAssets = requiredNativeAssetIds(plan);
  const native = await auditNativeDomains(target, plan, owners, neededAssets, differences);
  const media = await readMedia(target.media, [...owners.values()], neededAssets);
  const verifiedUploads = auditUploads(input, source, media.uploads, differences);
  const assets = auditNativeAssets(
    plan,
    media.assets,
    neededAssets,
    verifiedUploads,
    owners,
    mappings,
    differences,
  );
  for (const { holder_type, holder_id } of media.holders)
    if (holder_type === 'conversation')
      issue(differences, 'UNEXPECTED_CONVERSATION_HOLDER', 'conversation', holder_id);
  auditAvatarsAndMaterialSources(plan, owners, assets, media.holders, differences);
  const history = auditHistories(
    placement,
    media.histories,
    plan,
    owners,
    assets,
    media.holders,
    differences,
  );
  const projectUploads = auditPositions(
    placement.links,
    source,
    plan,
    owners,
    media.holders,
    assets,
    mappings,
    differences,
  );
  const archive = auditArchives(plan, media.archives, verifiedUploads, owners, differences);
  const certifiedMaterials = native.counts.material! + archive.count;
  const residual = residualsFromSource(placement, plan, differences);
  const excluded = placement.exclusions.length;
  if (excluded !== plan.report.placements.excludedResults)
    issue(differences, 'SOURCE_EXCLUSION_COUNT_MISMATCH', 'result');
  const observed =
    history.history +
    history.tombstones +
    projectUploads +
    certifiedMaterials +
    residual +
    excluded;
  if (observed !== placement.expected)
    issue(differences, 'PLACEMENT_TOTAL_UNBALANCED', 'placement');
  if (media.personal !== 0) issue(differences, 'PERSONAL_LIBRARY_NOT_EMPTY', 'personalLibrary');
  const sourceCounts = sourceFacts(records, source);
  for (const kind of ['user', 'style', 'dramaProject', 'canvasProject', 'canvas'] as const)
    if (native.counts[kind] !== sourceCounts[kind])
      issue(differences, 'DOMAIN_COUNT_UNBALANCED', kind);
  const orphan = placement.orphan.map((file) => ({
    fileRef: sha(file.relativePath),
    sizeBytes: file.sizeBytes,
  }));
  return {
    ok: differences.length === 0,
    source: sourceCounts,
    recordedSourceRows: facts,
    native: {
      ...native.counts,
      readyAssets: assets.size,
      archivedVideos: archive.count,
      otherArchives: archive.other,
      personalEntries: media.personal,
    },
    placements: {
      unit: 'legacy output, direct business occurrence, certified material, unreferenced alias or undeclared file',
      expected: placement.expected,
      observed,
      ...history,
      projectUploads,
      certifiedMaterials,
      residual: residual + excluded,
      mediaResidual: residual,
      excludedResults: excluded,
      exclusions: placement.exclusions,
    },
    files: {
      ...plan.report.files,
      inventory: {
        count: files.length,
        bytes: files.reduce((sum, file) => sum + file.sizeBytes, 0),
      },
      orphan: {
        count: orphan.length,
        bytes: orphan.reduce((sum, file) => sum + file.sizeBytes, 0),
        entries: orphan,
      },
      verifiedUploads: {
        count: verifiedUploads.size,
        bytes: [...verifiedUploads.values()].reduce((sum, row) => sum + Number(row.size_bytes), 0),
      },
      verifiedColdOriginals: archive.originals,
    },
    residuals: plan.report.residuals,
    adjustments: plan.report.adjustments,
    differences,
  };
}

/** Verify recovery against the retained local upload snapshot independently of live COS keys. */
export function reconcileArchivedVideos(input: ReconciliationInput, media: Pool) {
  return inspect(media, async (db) => {
    const differences: ReconciliationDifference[] = [];
    const source = new SourceIndex(input.records);
    const { rows: uploads } = await db.query<UploadRow>(
      `SELECT u.source_id,u.asset_id,u.object_key,u.size_bytes,u.content_type,
        u.sha256,u.md5,u.verified_etag FROM mio_legacy_migration_uploads u
       WHERE EXISTS(SELECT 1 FROM mio_legacy_migration_archive a
         CROSS JOIN LATERAL jsonb_array_elements(a.payload->'originals') o
         WHERE a.kind='material_video' AND o->>'storageObjectId'=u.source_id)`,
    );
    const { rows: archives } = await db.query<ArchiveRow>(
      "SELECT kind,source_id,owner_id,payload FROM mio_legacy_migration_archive WHERE kind='material_video'",
    );
    const { rows: users } = await db.query<{ source_id: string; target_id: string }>(
      "SELECT source_id,target_id FROM mio_legacy_migration_map WHERE kind='user'",
    );
    const videoIds = new Set(input.plan.materialArchive.map(({ sourceAssetId }) => sourceAssetId));
    const plan = {
      ...input.plan,
      archives: [],
      assets: input.plan.assets.filter(({ id }) => videoIds.has(id)),
    };
    const projected = new Set(plan.materialArchive.map(({ sourceId }) => sourceId));
    for (const row of source.all('material'))
      if (row.assetType === 'video' && !projected.has(row.id))
        issue(differences, 'VIDEO_ARCHIVE_NOT_PROJECTED', 'material', row.id);
    const verified = auditUploads({ ...input, plan }, source, uploads, differences);
    const owners = new Map(users.map((row) => [row.source_id, row.target_id]));
    const classified = auditArchives(plan, archives, verified, owners, differences);
    return {
      ok: differences.length === 0,
      archivedVideos: classified.count,
      verifiedColdOriginals: classified.originals,
      differences,
    };
  });
}

/** During cutover the three target domains must be quiescent while their read-only snapshots are compared. */
export function reconcileMigration(input: ReconciliationInput, pools: ReconciliationPools) {
  return inspect(pools.media, (media) =>
    inspect(pools.auth, (auth) =>
      inspect(pools.providers, (providers) => reconcile({ media, auth, providers }, input)),
    ),
  );
}
