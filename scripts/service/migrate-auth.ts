import { Pool } from 'pg';
import { getMigrations } from 'better-auth/db/migration';
import { authOptions, readAuthConfig } from '../../src/auth/config.ts';
import { migrateSmsBudget, previewSmsBudgetMigration } from './migrate-auth-sms-budget.ts';
import { accountDeletionSchemaSQL } from '../../src/account-deletion/schema.ts';
import { authDeletionGuardsSQL, trialSchemaCurrent } from '../../src/auth/deletion-schema.ts';

const args = process.argv.slice(2);
if (args.some((arg) => !['--apply', '--rollback-sms-budget'].includes(arg)))
  throw new Error('Usage: auth:migrate [--rollback-sms-budget] [--apply]');
const apply = args.includes('--apply');
const rollback = args.includes('--rollback-sms-budget');
const config = readAuthConfig();
if (!config) throw new Error('AUTH_CONFIG: authentication configuration required');
// Better Auth may use several connections without one encompassing transaction.
// Append the migration policy after existing startup options so URL overrides cannot disable it.
const databaseURL = new URL(config.databaseURL);
databaseURL.searchParams.delete('lock_timeout');
databaseURL.searchParams.set(
  'options',
  `${databaseURL.searchParams.get('options') ?? ''} -c lock_timeout=5000`,
);
const pool = new Pool({ connectionString: databaseURL.toString(), connectionTimeoutMillis: 5000 });
try {
  const plan = await getMigrations(authOptions(config, pool));
  if (plan.schemaProblems.length)
    throw new Error(
      `AUTH_SCHEMA: manual schema repair required\n${plan.schemaProblems.join('\n')}`,
    );
  const baseChanges = Boolean(
    plan.toBeCreated.length || plan.toBeAdded.length || plan.toBeAddedIndexes.length,
  );
  const trialCurrent = !rollback && (await trialSchemaCurrent(pool));
  if (rollback) {
    const smsPlan = await previewSmsBudgetMigration(pool, true);
    if (smsPlan) {
      if (apply) {
        await migrateSmsBudget(pool, true);
        console.log('SMS budget rollback completed.');
      } else console.log(smsPlan);
    } else console.log('SMS budget already uses the earlier writer layout.');
  } else if (apply) {
    if (baseChanges) {
      await previewSmsBudgetMigration(pool, false);
      await plan.runMigrations();
    }
    await migrateSmsBudget(pool, false);
    await pool.query(accountDeletionSchemaSQL);
    await pool.query(authDeletionGuardsSQL);
    if (!(await trialSchemaCurrent(pool)))
      throw new Error('AUTH_SCHEMA: manual trial schema repair required');
    console.log('Authentication schema migration completed.');
  } else {
    const smsPlan = await previewSmsBudgetMigration(pool, false);
    if (baseChanges) console.log(await plan.compileMigrations());
    if (smsPlan) console.log(smsPlan);
    console.log(accountDeletionSchemaSQL);
    console.log(authDeletionGuardsSQL);
    if (!baseChanges && !smsPlan && trialCurrent) console.log('Authentication schema is current.');
  }
} finally {
  await pool.end();
}
