import { Pool } from 'pg';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import { canvasSchemaSQL, checkCanvasSchema } from '../../src/canvas/schema.ts';

if (process.argv.slice(2).some((arg) => arg !== '--apply'))
  throw new Error('Usage: canvas:migrate [--apply]');
if (!process.argv.includes('--apply')) console.log(canvasSchemaSQL);
else {
  const url = readAssetDatabaseURL();
  if (!url) throw new Error('CANVAS_CONFIG: assets database URL required');
  const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(canvasSchemaSQL);
      await checkCanvasSchema(client);
      await client.query('COMMIT');
      console.log('Canvas schema is current.');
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
