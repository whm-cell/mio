import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { readAssetConfig, readAssetDatabaseURL } from '../../src/assets/config.ts';
import { checkAssetSchema } from '../../src/assets/schema.ts';
import { createCosStorage } from '../../src/integrations/cos.ts';
import { readProviderConfig } from '../../src/providers/config.ts';
import { checkProviderSchema } from '../../src/providers/schema.ts';
import { createProviderStore } from '../../src/providers/store.ts';
import {
  applyVoicePreviewMigration,
  backfillClonedVoiceReferences,
  deliverVoiceImportHolders,
  planAllVoicePreviewMigrations,
  planVoicePreviewMigration,
  stageVoicePreviews,
} from './voice-preview-migration.ts';

const usage = `Usage:
  audio:previews:import --stage --source-manifest <file> --source-directory <dir> [--staging-directory <dir>]
  audio:previews:import --owner-id <id> --model-id <id> [--staging-directory <dir>]
  audio:previews:import [--apply] --all-owners --model-id <id> [--staging-directory <dir>] [--concurrency <1..8>]
  audio:previews:import --apply --owner-id <id> --model-id <id> [--staging-directory <dir>] [--concurrency <1..8>]
  audio:previews:import --backfill-clones [--apply] [--owner-id <id>]`;

interface Arguments {
  stage: boolean;
  apply: boolean;
  allOwners: boolean;
  backfillClones: boolean;
  sourceManifest?: string;
  sourceDirectory?: string;
  stagingDirectory: string;
  ownerId?: string;
  modelId?: string;
  concurrency: number;
}

function argumentsFrom(argv: string[]): Arguments {
  const result: Arguments = {
    stage: false,
    apply: false,
    allOwners: false,
    backfillClones: false,
    stagingDirectory: '.runtime/dev/voice-previews',
    concurrency: 4,
  };
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index];
    if (key === '--') continue;
    if (key === '--stage') result.stage = true;
    else if (key === '--apply') result.apply = true;
    else if (key === '--all-owners') result.allOwners = true;
    else if (key === '--backfill-clones') result.backfillClones = true;
    else if (
      [
        '--source-manifest',
        '--source-directory',
        '--staging-directory',
        '--owner-id',
        '--model-id',
        '--concurrency',
      ].includes(key ?? '')
    ) {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error(usage);
      if (key === '--source-manifest') result.sourceManifest = value;
      else if (key === '--source-directory') result.sourceDirectory = value;
      else if (key === '--staging-directory') result.stagingDirectory = value;
      else if (key === '--owner-id') result.ownerId = value;
      else if (key === '--model-id') result.modelId = value;
      else result.concurrency = Number(value);
    } else throw new Error(usage);
  }
  if (result.stage) {
    if (
      result.apply ||
      result.allOwners ||
      result.backfillClones ||
      !result.sourceManifest ||
      !result.sourceDirectory ||
      result.ownerId ||
      result.modelId
    )
      throw new Error(usage);
  } else {
    if (result.sourceManifest || result.sourceDirectory) throw new Error(usage);
    if (result.backfillClones) {
      if (result.allOwners || result.modelId) throw new Error(usage);
    } else if (!result.modelId || Boolean(result.ownerId) === result.allOwners)
      throw new Error(usage);
  }
  if (!Number.isInteger(result.concurrency) || result.concurrency < 1 || result.concurrency > 8)
    throw new Error(usage);
  return result;
}

export async function runVoicePreviewImport(argv: string[]): Promise<number> {
  const args = argumentsFrom(argv);
  if (args.stage) {
    const manifest = await stageVoicePreviews({
      sourceManifest: resolve(args.sourceManifest!),
      sourceDirectory: resolve(args.sourceDirectory!),
      stagingDirectory: resolve(args.stagingDirectory),
    });
    console.log(
      JSON.stringify({
        mode: 'stage',
        stagingDirectory: resolve(args.stagingDirectory),
        count: manifest.entries.length,
        totalBytes: manifest.entries.reduce((total, entry) => total + entry.sizeBytes, 0),
        sourceManifestSha256: manifest.sourceManifestSha256,
      }),
    );
    return 0;
  }
  const assetDatabaseURL = readAssetDatabaseURL();
  const providerConfig = readProviderConfig();
  if (!assetDatabaseURL || !providerConfig)
    throw new Error('VOICE_PREVIEW_DATABASE_CONFIG_REQUIRED');
  const assetPool = new Pool({
    connectionString: assetDatabaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
  });
  const providerPool = new Pool({
    connectionString: providerConfig.databaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
  });
  try {
    await checkAssetSchema(assetPool);
    await checkProviderSchema(providerPool);
    const config = args.apply ? readAssetConfig() : undefined;
    if (args.apply && !config) throw new Error('VOICE_PREVIEW_COS_CONFIG_REQUIRED');
    const objects = config && createCosStorage(config);
    if (args.backfillClones) {
      const report = await backfillClonedVoiceReferences(
        providerPool,
        assetPool,
        objects,
        args.ownerId,
      );
      console.log(
        JSON.stringify({
          mode: args.apply ? 'backfill-clones-apply' : 'backfill-clones-preview',
          ...report,
        }),
      );
      return report.failed === 0 && report.pending === 0 ? 0 : 1;
    }
    const options = {
      modelId: args.modelId!,
      whitelist: Boolean(providerConfig.catalogWhitelist),
      stagingDirectory: resolve(args.stagingDirectory),
    };
    let plans = args.allOwners
      ? await planAllVoicePreviewMigrations(providerPool, options)
      : [await planVoicePreviewMigration(providerPool, { ...options, ownerId: args.ownerId! })];
    const registrations = plans.flatMap((plan) =>
      plan.registrations.map((voice) => ({ plan, voice })),
    );
    let registered = 0;
    if (objects && registrations.length > 0) {
      const store = await createProviderStore(providerConfig);
      try {
        for (const { plan, voice } of registrations) {
          const result = await store.registerSystemVoice(
            {
              ownerId: plan.ownerId,
              modelRef: 'onelink:model:' + plan.modelKey,
              upstreamId: voice.upstreamId,
              name: voice.name,
              evidence: 'Existing verified system voice registration ' + voice.sourceVoiceRef,
            },
            true,
            true,
          );
          if (!result.exists && result.voiceRef !== null) registered++;
        }
      } finally {
        await store.close();
      }
      plans = await planAllVoicePreviewMigrations(providerPool, options);
    }
    const entries = plans.flatMap((plan) => plan.entries);
    const shortReferences = entries.filter((entry) => entry.reference);
    if (!objects) {
      const alreadyBound = entries.filter((entry) => entry.alreadyBound).length;
      const plannedShort = registrations.filter(({ voice }) => voice.durationMs >= 2000).length;
      console.log(
        JSON.stringify({
          mode: 'preview',
          modelId: options.modelId,
          owners: plans.length,
          ...(!args.allOwners ? { ownerId: args.ownerId, providerId: plans[0]!.providerId } : {}),
          count: entries.length + registrations.length,
          totalBytes: plans.reduce((sum, plan) => sum + plan.totalBytes, 0),
          alreadyBound,
          pending:
            entries.filter(
              (entry) =>
                !entry.alreadyBound || (entry.reference !== null && !entry.referenceAlreadyBound),
            ).length + registrations.length,
          shortReferences: shortReferences.length + plannedShort,
          plannedRegistrations: registrations.length,
          pendingShortReferences:
            shortReferences.filter((entry) => !entry.referenceAlreadyBound).length + plannedShort,
          writes: 0,
        }),
      );
      return 0;
    }
    const totals = { bound: 0, existing: 0, uploaded: 0, reconciled: 0, failed: 0 };
    for (const plan of plans) {
      const report = await applyVoicePreviewMigration(providerPool, assetPool, objects, plan, {
        stagingDirectory: options.stagingDirectory,
        concurrency: args.concurrency,
      });
      for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += report[key];
    }
    const holds = await deliverVoiceImportHolders(
      providerPool,
      assetPool,
      shortReferences.map(({ voiceRef }) => voiceRef),
    );
    console.log(
      JSON.stringify({
        mode: 'apply',
        ...totals,
        ...holds,
        registered,
        count: entries.length,
        owners: plans.length,
      }),
    );
    return totals.failed === 0 && holds.pending === 0 ? 0 : 1;
  } finally {
    await Promise.all([providerPool.end(), assetPool.end()]);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = await runVoicePreviewImport(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'VOICE_PREVIEW_IMPORT_FAILED');
    process.exitCode = 1;
  }
}
