import { Pool } from 'pg';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import {
  personalLibrarySchemaSQL,
  checkPersonalLibrarySchema,
} from '../../src/asset-library/personal-schema.ts';

if (process.argv.slice(2).some((arg) => arg !== '--apply'))
  throw new Error('Usage: personal-library:migrate [--apply]');
const url = readAssetDatabaseURL();
if (!url) throw new Error('ASSET_CONFIG: database URL required');
const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
try {
  if (process.argv.includes('--apply')) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(personalLibrarySchemaSQL);
      await checkPersonalLibrarySchema(client);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    console.log('Personal library schema is current.');
  } else console.log(personalLibrarySchemaSQL);
} finally {
  await pool.end();
}
