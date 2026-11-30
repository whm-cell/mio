import { Pool } from 'pg';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import { assetGcSchemaSQL, checkAssetGcSchema } from '../../src/asset-library/gc-schema.ts';

const args = process.argv.slice(2);
if (args.length > 1 || args.some((arg) => arg !== '--apply'))
  throw new Error('Usage: assets:gc:migrate [--apply]');
if (!args.length) console.log(assetGcSchemaSQL);
else {
  const url = readAssetDatabaseURL();
  if (!url) throw new Error('GC_DATABASE_REQUIRED');
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(assetGcSchemaSQL);
      await checkAssetGcSchema(client);
      await client.query('COMMIT');
      console.log('Asset GC claim schema is current; execution is separately controlled.');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}
