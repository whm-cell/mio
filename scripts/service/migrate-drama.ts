import { Pool } from 'pg';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import { checkDramaSchema, dramaSchemaSQL } from '../../src/drama/schema.ts';

if (process.argv.slice(2).some((arg) => arg !== '--apply'))
  throw new Error('Usage: drama:migrate [--apply]');
if (!process.argv.includes('--apply')) console.log(dramaSchemaSQL);
else {
  const url = readAssetDatabaseURL();
  if (!url) throw new Error('DRAMA_CONFIG: assets database URL required');
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(dramaSchemaSQL);
      await checkDramaSchema(client);
      await client.query('COMMIT');
      console.log('Drama schema is current.');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}
