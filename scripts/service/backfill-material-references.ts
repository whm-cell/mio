import { Pool } from 'pg';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import { bindLibraryReference } from '../../src/asset-library/store.ts';
import { checkAssetLibrarySchema } from '../../src/asset-library/schema.ts';
import { checkMaterialSchema } from '../../src/materials/schema.ts';

if (process.argv.slice(2).some((arg) => arg !== '--apply'))
  throw new Error('Usage: material-references:backfill [--apply]');
const databaseURL = readAssetDatabaseURL();
if (!databaseURL) throw new Error('ASSET_CONFIG: database URL required');
const pool = new Pool({ connectionString: databaseURL, connectionTimeoutMillis: 5000 });
try {
  await checkAssetLibrarySchema(pool);
  await checkMaterialSchema(pool);
  let scanned = 0;
  let bound = 0;
  if (process.argv.includes('--apply')) {
    let cursor = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const batch = await client.query<{ id: string; owner_id: string; source_asset_id: string }>(
          `SELECT id,owner_id,source_asset_id FROM mio_materials
           WHERE id>$1 AND source_asset_id IS NOT NULL AND state<>'deleted'
           ORDER BY id LIMIT 100 FOR UPDATE`,
          [cursor],
        );
        for (const row of batch.rows) {
          cursor = row.id;
          scanned++;
          const valid = await client.query(
            "SELECT 1 FROM mio_assets WHERE id=$1 AND owner_id=$2 AND state='ready' AND raw_key IS NOT NULL AND raw_key<>''",
            [row.source_asset_id, row.owner_id],
          );
          const previous = await client.query<{ asset_id: string }>(
            "SELECT asset_id FROM mio_library_references WHERE owner_id=$1 AND consumer_kind='material' AND resource_id=$2 AND position_key='source'",
            [row.owner_id, row.id],
          );
          if (
            !valid.rowCount ||
            (previous.rowCount && previous.rows[0]!.asset_id !== row.source_asset_id)
          )
            continue;
          await bindLibraryReference(client, {
            ownerId: row.owner_id,
            assetId: row.source_asset_id,
            consumerKind: 'material',
            resourceId: row.id,
            positionKey: 'source',
          });
          if (!previous.rowCount) bound++;
        }
        await client.query('COMMIT');
        if (!batch.rowCount) break;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
  }
  const report = await pool.query(
    `SELECT count(*)::int AS total,
       count(*) FILTER (WHERE a.id IS NULL OR a.owner_id<>m.owner_id OR a.state<>'ready' OR a.raw_key IS NULL OR a.raw_key='')::int AS invalid_asset,
       count(*) FILTER (WHERE r.id IS NULL)::int AS missing_reference,
       count(*) FILTER (WHERE r.id IS NOT NULL AND r.asset_id<>m.source_asset_id)::int AS conflicting_reference
     FROM mio_materials m LEFT JOIN mio_assets a ON a.id=m.source_asset_id
     LEFT JOIN mio_library_references r ON r.owner_id=m.owner_id AND r.consumer_kind='material'
       AND r.resource_id=m.id::text AND r.position_key='source'
     WHERE m.source_asset_id IS NOT NULL AND m.state<>'deleted'`,
  );
  const stale = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM mio_library_references r
     LEFT JOIN mio_materials m ON m.owner_id=r.owner_id AND m.id::text=r.resource_id
     WHERE r.consumer_kind='material' AND r.position_key='source'
       AND (m.id IS NULL OR m.state='deleted' OR m.source_asset_id IS NULL OR m.source_asset_id<>r.asset_id)`,
  );
  console.log(
    JSON.stringify({
      mode: process.argv.includes('--apply') ? 'apply' : 'preview',
      scanned,
      bound,
      ...report.rows[0],
      stale_reference: stale.rows[0]!.count,
    }),
  );
} finally {
  await pool.end();
}
