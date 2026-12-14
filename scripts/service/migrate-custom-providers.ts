import { Pool } from 'pg';
import { withAuthTransaction } from '../../src/auth/transaction.ts';
import {
  checkCustomProviderSchema,
  customProviderSchemaSQL,
} from '../../src/custom-providers/storage/schema.ts';
import { readProviderConfig } from '../../src/providers/config.ts';

const args = process.argv.slice(2);
if (args.length > 1 || args.some((arg) => arg !== '--apply'))
  throw new Error('Usage: custom-providers:migrate [--apply]');

if (!args.includes('--apply')) {
  console.log(customProviderSchemaSQL);
} else {
  const config = readProviderConfig();
  if (!config) throw new Error('PROVIDER_CONFIG: provider configuration required');
  const pool = new Pool({ connectionString: config.databaseURL, connectionTimeoutMillis: 5000 });
  try {
    await withAuthTransaction(pool, async (client) => {
      const { rows } = await client.query<{ ready: boolean }>(
        "SELECT to_regprocedure('mio_guard_closed_account()') IS NOT NULL AS ready",
      );
      if (!rows[0]?.ready)
        throw new Error(
          'CUSTOM_PROVIDER_SCHEMA: install the provider database account closure schema first',
        );
      await client.query(customProviderSchemaSQL);
      await checkCustomProviderSchema(client);
    });
    console.log('Custom provider schema is current.');
  } finally {
    await pool.end();
  }
}
