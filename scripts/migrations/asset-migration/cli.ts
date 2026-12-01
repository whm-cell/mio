import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Pool } from 'pg';
import { assertAbsoluteTargetDatabase, MigrationConflictError } from './database.ts';
import { loadSnapshot } from './format.ts';
import { inventorySnapshot } from './inventory.ts';
import { applyAssetMigration, reportFromPlan } from './loader.ts';
import { createMigrationObjectTransport } from './transport.ts';

let loadedFingerprint: string | null = null;

const USAGE = `Usage:
  node scripts/migrations/asset-migration/cli.ts --snapshot <items.jsonl> --uploads <directory> [--report <report.json>]
  node scripts/migrations/asset-migration/cli.ts --snapshot <items.jsonl> --uploads <directory> --apply --database-url <isolated-postgres-url> [--prior-snapshot <previous.jsonl>] [--report <report.json>]

Dry-run is the default. --apply writes only to the explicitly supplied target database and, when assets exist, the configured private migration COS bucket.`;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

async function main(): Promise<void> {
  if (process.argv.includes('--help')) {
    console.log(USAGE);
    return;
  }
  const snapshotPath = option('--snapshot');
  const uploadsDirectory = option('--uploads');
  const reportPath = option('--report');
  const priorPath = option('--prior-snapshot');
  if (!snapshotPath || !uploadsDirectory) throw new Error(USAGE);
  const snapshot = await loadSnapshot(resolve(snapshotPath));
  loadedFingerprint = snapshot.fingerprint;
  const plan = await inventorySnapshot(snapshot, resolve(uploadsDirectory));
  const apply = process.argv.includes('--apply');
  if (priorPath && !apply) throw new Error('MIGRATION_PRIOR_REQUIRES_APPLY');
  const prior = priorPath ? await loadSnapshot(resolve(priorPath)) : null;
  let report = reportFromPlan(plan, 'dry-run', null);
  if (apply) {
    const databaseURL = option('--database-url');
    if (!databaseURL) throw new Error('MIGRATION_EXPLICIT_TARGET_REQUIRED: --database-url');
    assertAbsoluteTargetDatabase(databaseURL);
    const pool = new Pool({ connectionString: databaseURL, connectionTimeoutMillis: 5000 });
    try {
      const result = await applyAssetMigration(
        pool,
        createMigrationObjectTransport(databaseURL),
        plan,
        resolve(uploadsDirectory),
        prior?.records.filter((record) => record.kind === 'deferred'),
      );
      report = result.report;
      console.error(JSON.stringify({ action: 'apply', writes: result.writes }));
    } finally {
      await pool.end();
    }
  }
  const output = JSON.stringify(report, null, 2) + '\n';
  if (reportPath) await writeFile(resolve(reportPath), output, { encoding: 'utf8', mode: 0o600 });
  else process.stdout.write(output);
}

function failureReportPath(): string | undefined {
  const index = process.argv.indexOf('--report');
  return index >= 0 && process.argv[index + 1] && !process.argv[index + 1]!.startsWith('--')
    ? process.argv[index + 1]
    : undefined;
}

await main().catch(async (error: unknown) => {
  const conflict = error instanceof MigrationConflictError;
  const code = conflict ? 'MIGRATION_CONFLICT' : 'MIGRATION_FAILED';
  const message = error instanceof Error ? error.message : String(error);
  const reportPath = failureReportPath();
  if (reportPath) {
    const report = {
      formatVersion: 1,
      status: conflict ? 'conflict' : 'failed',
      mode: process.argv.includes('--apply') ? 'apply' : 'dry-run',
      snapshotFingerprint: loadedFingerprint,
      classificationFingerprint: null,
      error: { code, message: message.slice(0, 1000) },
      target: null,
    };
    await writeFile(resolve(reportPath), JSON.stringify(report, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    }).catch(() => {});
  }
  console.error(`ASSET_MIGRATION_FAILED: ${message}`);
  process.exitCode = 1;
});
