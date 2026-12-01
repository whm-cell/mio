import type { Pool, PoolClient } from 'pg';
import { checkAssetSchema } from '../../../src/assets/schema.ts';
import { checkCanvasSchema } from '../../../src/canvas/schema.ts';
import { checkDramaSchema } from '../../../src/drama/schema.ts';
import { checkMaterialSchema } from '../../../src/materials/schema.ts';
import { checkProviderSchema } from '../../../src/providers/schema.ts';
import type { ProviderConfig } from '../../../src/providers/config.ts';
import { ProviderStore } from '../../../src/providers/store.ts';
import type { ModelTransport } from '../../../src/integrations/onelink/models.ts';
import { importAvatar, importUser } from './accounts.ts';
import { importCanvas, importCanvasProject } from './canvas.ts';
import type { MigrationObjects } from './cos.ts';
import { importDramaProject, importStyle } from './drama.ts';
import { importHistory } from './history.ts';
import { uploadsRoot } from './inventory.ts';
import {
  checkSourceFacts,
  MigrationError,
  migrationReceiptSQL,
  recordSourceFacts,
  withMigrationJournal,
} from './ledger.ts';
import { ensureUpload, readRegisteredUpload, registerAsset } from './media.ts';
import type { UploadProof } from './media.ts';
import {
  archiveUnsupported,
  archiveVideo,
  importMaterial,
  importMaterialGroup,
} from './related.ts';
import { discoverMigratedProvider, importProvider } from './providers.ts';
import type { DiscoveryAudit } from './providers.ts';
import type { MigrationPlan } from './load-model.ts';
import { requiredNativeAssetIds } from './load-model.ts';

interface PreuploadTargets {
  readonly media: Pool;
  readonly root: string;
  readonly objects: MigrationObjects;
}
interface MigrationTargets extends PreuploadTargets {
  readonly auth: Pool;
  readonly providers: Pool;
  readonly providerConfig: ProviderConfig;
  readonly legacyKey: Buffer;
  readonly modelTransport: ModelTransport;
}

async function uploadAll(client: PoolClient, plan: MigrationPlan, target: PreuploadTargets) {
  const root = await uploadsRoot(target.root);
  const uploaded = new Map<string, UploadProof>();
  for (const asset of plan.assets) {
    const recorded = await readRegisteredUpload(client, asset);
    const proof = recorded ?? (await ensureUpload(client, asset, root, target.objects));
    uploaded.set(asset.id, proof);
  }
  return uploaded;
}

function uploadCounts(uploads: ReadonlyMap<string, UploadProof>) {
  const uploaded = [...uploads.values()].filter((proof) => proof.uploaded).length;
  return { uploaded, reused: uploads.size - uploaded };
}

export function preuploadMigration(plan: MigrationPlan, targets: PreuploadTargets) {
  return withMigrationJournal(targets.media, async (client) => ({
    input: plan.report,
    media: uploadCounts(await uploadAll(client, plan, targets)),
  }));
}

async function checkTargetSchemas(client: PoolClient, targets: MigrationTargets) {
  await checkAssetSchema(client);
  await checkDramaSchema(client);
  await checkMaterialSchema(client);
  if (!(await checkCanvasSchema(client)))
    throw new MigrationError('MIGRATION_CANVAS_SCHEMA_REQUIRED');
  await targets.auth.query(
    `SELECT id,name,email,"phoneNumber","phoneNumberVerified","displayId",disabled,"avatarAssetId"
      FROM "user" LIMIT 0;
      SELECT id,"providerId","accountId","userId" FROM "account" LIMIT 0;`,
  );
  await checkProviderSchema(targets.providers);
}

function requireOwner(owners: ReadonlyMap<string, string>, oldId: string) {
  const ownerId = owners.get(oldId);
  if (ownerId === undefined) throw new MigrationError('MIGRATION_OWNER_UNAVAILABLE', 'user', oldId);
  return ownerId;
}

async function installAssets(
  client: PoolClient,
  plan: MigrationPlan,
  owners: ReadonlyMap<string, string>,
  uploads: ReadonlyMap<string, UploadProof>,
) {
  const native = requiredNativeAssetIds(plan);
  const scripts = new Set(
    plan.dramaProjects.flatMap(({ scriptSources }) => scriptSources.map(({ assetId }) => assetId)),
  );
  let inserted = 0;
  for (const item of plan.assets) {
    if (native.has(item.id))
      inserted += Number(
        await registerAsset(
          client,
          item,
          requireOwner(owners, item.ownerId),
          uploads.get(item.id),
          scripts.has(item.id),
        ),
      );
  }
  return inserted;
}

type Pending = { readonly kind: string; readonly sourceId: string; readonly code: string };
type LoadedProvider = { readonly id: string; readonly ownerId: string };

async function loadProviderRows(
  client: PoolClient,
  plan: MigrationPlan,
  targets: MigrationTargets,
  owners: ReadonlyMap<string, string>,
  pending: Pending[],
) {
  const providers: LoadedProvider[] = [];
  let inserted = 0;
  let repaired = 0;
  for (const source of plan.providers) {
    const ownerId = requireOwner(owners, source.ownerId);
    try {
      const result = await importProvider(
        client,
        targets.providers,
        targets.providerConfig,
        targets.legacyKey,
        source,
        ownerId,
      );
      inserted += Number(result.inserted);
      repaired += Number(result.repaired);
      providers.push({ id: source.id, ownerId });
    } catch (error) {
      if (
        !(error instanceof MigrationError) ||
        error.code !== 'MIGRATION_LEGACY_CREDENTIAL_INVALID'
      )
        throw error;
      pending.push({ kind: 'provider', sourceId: source.sourceId, code: error.code });
    }
  }
  return { providers, inserted, repaired };
}

async function loadMaterials(
  client: PoolClient,
  plan: MigrationPlan,
  owners: ReadonlyMap<string, string>,
  providers: readonly LoadedProvider[],
  pending: Pending[],
) {
  const accepted = new Map(providers.map(({ id, ownerId }) => [id, ownerId]));
  const groups = new Set<string>();
  let groupsWritten = 0;
  let materialsWritten = 0;
  for (const row of plan.materialGroups) {
    const ownerId = requireOwner(owners, row.ownerId);
    if (accepted.get(row.providerConfigId) !== ownerId) {
      pending.push({
        kind: 'material_group',
        sourceId: row.sourceId,
        code: 'MIGRATION_PROVIDER_UNAVAILABLE',
      });
      continue;
    }
    groupsWritten += Number(await importMaterialGroup(client, row, ownerId));
    groups.add(row.id);
  }
  for (const row of plan.materials) {
    if (!groups.has(row.groupId)) {
      pending.push({
        kind: 'material',
        sourceId: row.sourceId,
        code: 'MIGRATION_GROUP_UNAVAILABLE',
      });
      continue;
    }
    materialsWritten += Number(
      await importMaterial(client, row, requireOwner(owners, row.ownerId)),
    );
  }
  return { groupsWritten, materialsWritten };
}

async function discoverAll(
  client: PoolClient,
  targets: MigrationTargets,
  providers: readonly LoadedProvider[],
) {
  // Parallel reads are deliberately bounded and each persisted claim authorizes one request.
  const store = new ProviderStore(targets.providers, targets.providerConfig);
  const discovery: DiscoveryAudit[] = [];
  for (let offset = 0; offset < providers.length; offset += 4) {
    const results = await Promise.allSettled(
      providers
        .slice(offset, offset + 4)
        .map(({ id, ownerId }) =>
          discoverMigratedProvider(
            client,
            store,
            targets.providerConfig,
            id,
            ownerId,
            targets.modelTransport,
          ),
        ),
    );
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      discovery.push(result.value);
    }
  }
  return discovery;
}

async function installWorks(
  client: PoolClient,
  plan: MigrationPlan,
  owners: ReadonlyMap<string, string>,
) {
  const writes = { styles: 0, dramaProjects: 0, canvasProjects: 0, canvases: 0, history: 0 };
  for (const row of plan.styles)
    writes.styles += Number(await importStyle(client, row, requireOwner(owners, row.ownerId)));
  for (const row of plan.dramaProjects)
    writes.dramaProjects += Number(
      await importDramaProject(client, row, requireOwner(owners, row.ownerId)),
    );
  for (const row of plan.canvasProjects)
    writes.canvasProjects += Number(
      await importCanvasProject(client, row, requireOwner(owners, row.ownerId)),
    );
  for (const row of plan.canvases)
    writes.canvases += Number(await importCanvas(client, row, requireOwner(owners, row.ownerId)));
  const ordered = [...plan.history].sort(
    (a, b) =>
      a.ownerId.localeCompare(b.ownerId) ||
      a.producerKind.localeCompare(b.producerKind) ||
      a.businessTaskId.localeCompare(b.businessTaskId) ||
      b.outputIndex - a.outputIndex,
  );
  for (const row of ordered)
    writes.history += Number(await importHistory(client, row, requireOwner(owners, row.ownerId)));
  return writes;
}

/** Apply the pure projection to native domains. Its report combines input classification with actual writes. */
export function runMigration(plan: MigrationPlan, targets: MigrationTargets) {
  return withMigrationJournal(targets.media, async (client) => {
    await checkTargetSchemas(client, targets);
    await checkSourceFacts(client, plan.sourceRecords);
    await targets.auth.query(migrationReceiptSQL);
    await targets.providers.query(migrationReceiptSQL);
    const owners = new Map<string, string>();
    let users = 0;
    const repairedMappings = { users: 0, avatars: 0, providers: 0 };
    for (const source of plan.users) {
      const user = await importUser(client, targets.auth, source);
      owners.set(source.id, user.id);
      users += Number(user.inserted);
      repairedMappings.users += Number(user.repaired);
    }
    const uploads = await uploadAll(client, plan, targets);
    const assets = await installAssets(client, plan, owners, uploads);
    let avatars = 0;
    for (const row of plan.users) {
      if (row.avatarAssetId !== null) {
        const result = await importAvatar(
          client,
          targets.auth,
          row,
          requireOwner(owners, row.id),
          row.avatarAssetId,
        );
        avatars += Number(result.inserted);
        repairedMappings.avatars += Number(result.repaired);
      }
    }
    const pending: Pending[] = [];
    const { providers, inserted, repaired } = await loadProviderRows(
      client,
      plan,
      targets,
      owners,
      pending,
    );
    repairedMappings.providers = repaired;
    const { groupsWritten, materialsWritten } = await loadMaterials(
      client,
      plan,
      owners,
      providers,
      pending,
    );

    let materialArchive = 0;
    let archives = 0;
    for (const item of plan.materialArchive)
      materialArchive += Number(
        await archiveVideo(client, item, requireOwner(owners, item.ownerId), uploads),
      );
    for (const item of plan.archives)
      archives += Number(
        await archiveUnsupported(client, item, owners.get(item.ownerId) ?? null, uploads),
      );
    const works = await installWorks(client, plan, owners);
    const discovery = await discoverAll(client, targets, providers);
    await recordSourceFacts(client, plan.sourceRecords);
    return {
      input: plan.report,
      media: uploadCounts(uploads),
      writes: {
        users,
        avatars,
        assets,
        providers: inserted,
        materialGroups: groupsWritten,
        materials: materialsWritten,
        materialArchive,
        archives,
        ...works,
      },
      repairedMappings,
      pending,
      discovery,
    };
  });
}
