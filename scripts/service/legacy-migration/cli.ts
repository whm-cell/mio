import { lstat, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import { readAssetConfig } from '../../../src/assets/config.ts';
import { readProviderConfig } from '../../../src/providers/config.ts';
import { migrationCos } from './cos.ts';
import { parseLegacyJsonl } from './extract-format.ts';
import { inventoryUploads, uploadsRoot } from './inventory.ts';
import { MigrationError } from './ledger.ts';
import { preuploadMigration, runMigration } from './load.ts';
import { decodeLegacyKey } from './providers.ts';
import { reconcileArchivedVideos, reconcileMigration } from './reconcile.ts';
import { transformLegacySnapshot } from './transform.ts';

const usage =
  'node scripts/service/legacy-migration/cli.ts {inspect|preupload|load|reconcile|archive-check} <snapshot.jsonl|snapshot-directory> <uploads-directory> [--apply]';

async function snapshotFiles(path: string) {
  const metadata = await lstat(path);
  if (metadata.isFile()) return [path];
  if (!metadata.isDirectory()) throw new MigrationError('MIGRATION_SNAPSHOT_PATH_INVALID');
  const files = (await readdir(path, { withFileTypes: true }))
    .filter((entry) => entry.name.endsWith('.jsonl'))
    .sort((left, right) => left.name.localeCompare(right.name, 'en'));
  if (!files.length || files.some((entry) => !entry.isFile()))
    throw new MigrationError('MIGRATION_SNAPSHOT_PATH_INVALID');
  return files.map(({ name }) => join(path, name));
}

export async function readMigrationInputs(
  snapshot: string,
  dir: string,
  wechatAppId: string | undefined,
) {
  const root = await uploadsRoot(dir);
  const records = [];
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  for (const file of await snapshotFiles(snapshot))
    for (const record of parseLegacyJsonl(utf8.decode(await readFile(file)))) records.push(record);
  const files = await inventoryUploads(root);
  const options = wechatAppId === undefined ? undefined : { wechatAppId };
  return { root, records, files, plan: transformLegacySnapshot(records, files, options) };
}

function destinationPool(value: string | undefined) {
  if (!value || !['postgres:', 'postgresql:'].includes(new URL(value).protocol))
    throw new MigrationError('MIGRATION_TARGET_URL_REQUIRED');
  return new Pool({ connectionString: value, connectionTimeoutMillis: 5000 });
}

function mediaConfig(env: NodeJS.ProcessEnv) {
  const config = readAssetConfig({
    MIO_ASSETS_DATABASE_URL: env.MIO_LEGACY_MEDIA_DATABASE_URL,
    MIO_COS_BUCKET: env.MIO_LEGACY_COS_BUCKET,
    MIO_COS_REGION: env.MIO_LEGACY_COS_REGION,
    MIO_COS_SECRET_ID: env.MIO_LEGACY_COS_SECRET_ID,
    MIO_COS_SECRET_KEY: env.MIO_LEGACY_COS_SECRET_KEY,
    MIO_COS_SESSION_TOKEN: env.MIO_LEGACY_COS_SESSION_TOKEN,
  });
  if (!config) throw new MigrationError('MIGRATION_MEDIA_CONFIG_REQUIRED');
  return config;
}

function providersConfig(env: NodeJS.ProcessEnv) {
  const config = readProviderConfig({
    MIO_PROVIDERS_DATABASE_URL: env.MIO_LEGACY_PROVIDERS_DATABASE_URL,
    MIO_PROVIDERS_MASTER_KEY: env.MIO_PROVIDERS_MASTER_KEY,
    MIO_PROVIDERS_MASTER_KEY_ID: env.MIO_PROVIDERS_MASTER_KEY_ID,
  });
  if (!config) throw new MigrationError('MIGRATION_PROVIDER_CONFIG_REQUIRED');
  return config;
}

async function run(args: readonly string[], env: NodeJS.ProcessEnv) {
  const [mode, snapshot, dir, commit] = args;
  if (mode === '--help' && args.length === 1) return console.log(usage);
  const readOnly = mode === 'inspect' || mode === 'reconcile' || mode === 'archive-check';
  if (
    !snapshot ||
    !dir ||
    (!readOnly && mode !== 'preupload' && mode !== 'load') ||
    (readOnly ? args.length !== 3 : args.length !== 4 || commit !== '--apply')
  )
    throw new MigrationError('MIGRATION_USAGE_INVALID');
  const input = await readMigrationInputs(snapshot, dir, env.MIO_LEGACY_WECHAT_APP_ID);
  const { root, plan } = input;
  if (mode === 'inspect') return console.log(JSON.stringify(plan.report));
  if (mode === 'archive-check') {
    const media = destinationPool(env.MIO_LEGACY_MEDIA_DATABASE_URL);
    try {
      const report = await reconcileArchivedVideos(input, media);
      console.log(JSON.stringify(report));
      if (!report.ok) process.exitCode = 1;
    } finally {
      await media.end();
    }
    return;
  }
  if (mode === 'reconcile') {
    const media = destinationPool(env.MIO_LEGACY_MEDIA_DATABASE_URL);
    const auth = destinationPool(env.MIO_LEGACY_AUTH_DATABASE_URL);
    const providers = destinationPool(env.MIO_LEGACY_PROVIDERS_DATABASE_URL);
    try {
      const report = await reconcileMigration(input, { media, auth, providers });
      console.log(JSON.stringify(report));
      if (!report.ok) process.exitCode = 1;
    } finally {
      await Promise.all([media.end(), auth.end(), providers.end()]);
    }
    return;
  }
  const assets = mediaConfig(env);
  const media = destinationPool(assets.databaseURL);
  const target = { media, root, objects: migrationCos(assets) };
  try {
    if (mode === 'preupload')
      return console.log(JSON.stringify(await preuploadMigration(plan, target)));
    const providerConfig = providersConfig(env);
    const legacyKey = plan.providers.length ? decodeLegacyKey(env.ENCRYPTION_KEY) : Buffer.alloc(0);
    const auth = destinationPool(env.MIO_LEGACY_AUTH_DATABASE_URL);
    const providers = destinationPool(providerConfig.databaseURL);
    try {
      const report = await runMigration(plan, {
        ...target,
        auth,
        providers,
        providerConfig,
        legacyKey,
        modelTransport: fetch,
      });
      console.log(JSON.stringify(report));
      if (report.pending.length > 0) process.exitCode = 1;
    } finally {
      legacyKey.fill(0);
      providerConfig.masterKey.fill(0);
      await Promise.all([providers.end(), auth.end()]);
    }
  } finally {
    await media.end();
  }
}

function safeInputCode(error: unknown): string {
  if (error instanceof Error) {
    const code = error.message.match(/^(LEGACY_MIGRATION_[A-Z0-9_]+) /)?.[1];
    if (code) return code;
  }
  return 'MIGRATION_COMMAND_FAILED';
}

if (import.meta.main) {
  try {
    await run(process.argv.slice(2), process.env);
  } catch (error) {
    const failure =
      error instanceof MigrationError
        ? { code: error.code, kind: error.kind, sourceId: error.sourceId }
        : { code: safeInputCode(error) };
    console.error(JSON.stringify(failure));
    if (error instanceof MigrationError && error.code === 'MIGRATION_USAGE_INVALID')
      console.error(usage);
    process.exitCode = 1;
  }
}
