import { Pool } from 'pg';
import { getMigrations } from 'better-auth/db/migration';
import { createId } from '@mio/foundation/identifiers';
import { sha256Utf8 } from '@mio/foundation/hash';
import { authOptions, readAuthConfig } from '../../src/auth/config.ts';
import { readOneLinkSsoConfig } from '../../src/integrations/onelink/sso.ts';
import { migrateSmsBudget, previewSmsBudgetMigration } from './migrate-auth-sms-budget.ts';
import { accountDeletionSchemaSQL } from '../../src/account-deletion/schema.ts';
import { authDeletionGuardsSQL } from '../../src/auth/deletion-schema.ts';
import { trialSchemaSQL } from '../../src/auth/trial-schema.ts';

async function migrateOneLinkLegacy(pool: Pool) {
  const config = (() => {
    try {
      return readOneLinkSsoConfig();
    } catch {
      return undefined;
    }
  })();
  const issuer = config?.issuer || 'legacy';
  const clientId = config?.clientName || 'miioo';
  const rows = await pool.query<{ accountId: string; userId: string }>(
    `SELECT "accountId","userId" FROM "account" WHERE "providerId"='onelink' ORDER BY "createdAt"`,
  );
  for (const row of rows.rows) {
    await pool.query(
      `INSERT INTO "mioOnelinkIdentity" (id, "identityKey", issuer, "clientId", subject, "userId", "createdAt")
       VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp())
       ON CONFLICT DO NOTHING`,
      [
        createId(),
        sha256Utf8(`${issuer}\n${clientId}\n${row.accountId}`),
        issuer,
        clientId,
        row.accountId,
        row.userId,
      ],
    );
  }
  await pool.query(`DELETE FROM "account" WHERE "providerId"='onelink'`);
  await pool.query('DROP TABLE IF EXISTS "mioOneLinkPending"');
}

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
    await pool.query(trialSchemaSQL);
    await migrateOneLinkLegacy(pool);
    console.log('Authentication schema migration completed.');
  } else {
    const smsPlan = await previewSmsBudgetMigration(pool, false);
    if (baseChanges) console.log(await plan.compileMigrations());
    if (smsPlan) console.log(smsPlan);
    console.log(accountDeletionSchemaSQL);
    console.log(authDeletionGuardsSQL);
    console.log(trialSchemaSQL);
    if (!baseChanges && !smsPlan) console.log('Authentication schema is current.');
  }
} finally {
  await pool.end();
}
