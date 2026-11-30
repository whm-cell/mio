import { Pool } from 'pg';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import { checkAssetLibrarySchema } from '../../src/asset-library/schema.ts';
import { bindLibraryReference } from '../../src/asset-library/store.ts';
import { checkComputeSchema } from '../../src/compute/schema.ts';

if (process.argv.slice(2).some((arg) => arg !== '--apply'))
  throw new Error('Usage: compute-references:backfill [--apply]');
const databaseURL = readAssetDatabaseURL();
if (!databaseURL) throw new Error('ASSET_CONFIG: database URL required');
const apply = process.argv.includes('--apply');
const pool = new Pool({ connectionString: databaseURL, connectionTimeoutMillis: 5000 });
type Row = { id: string; owner_id: string; inputs: unknown };
type Snapshot = { assetId: string; key: string; sizeBytes: number };
const report = {
  jobs: 0,
  inputs: 0,
  malformed: 0,
  invalid_asset: 0,
  missing_reference: 0,
  conflicting_reference: 0,
  bound: 0,
  stale_reference: 0,
};
try {
  await checkAssetLibrarySchema(pool);
  await checkComputeSchema(pool);
  for (const kind of ['compute-task', 'media-task'] as const) {
    let cursor = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const select =
          kind === 'compute-task'
            ? `SELECT id,owner_id,jsonb_build_array(jsonb_build_object('assetId',input_asset_id,'key',input_key,'sizeBytes',input_size)) AS inputs FROM mio_compute_jobs WHERE id>$1 AND state IN ('accepted','queued','running') ORDER BY id LIMIT 1`
            : `SELECT id,owner_id,inputs FROM mio_media_jobs WHERE id>$1 AND state IN ('accepted','queued','running','reconciling','cancel_requested') ORDER BY id LIMIT 1`;
        const batch = await client.query<Row>(`${select}${apply ? ' FOR UPDATE' : ''}`, [cursor]);
        for (const row of batch.rows) {
          cursor = row.id;
          report.jobs++;
          if (!Array.isArray(row.inputs) || row.inputs.length === 0) {
            report.malformed++;
            continue;
          }
          const positions = Array.from(row.inputs.entries()).sort((a, b) => {
            const first = typeof a[1]?.assetId === 'string' ? a[1].assetId : '';
            const second = typeof b[1]?.assetId === 'string' ? b[1].assetId : '';
            return first.localeCompare(second) || a[0] - b[0];
          });
          for (const [index, raw] of positions) {
            report.inputs++;
            const input = raw as Partial<Snapshot> | null;
            if (
              !input ||
              typeof input.assetId !== 'string' ||
              typeof input.key !== 'string' ||
              !Number.isSafeInteger(input.sizeBytes) ||
              input.sizeBytes! < 0
            ) {
              report.malformed++;
              continue;
            }
            const position = kind === 'compute-task' ? 'input' : `input:${index}`;
            const asset = await client.query(
              `SELECT 1 FROM mio_assets WHERE id::text=$1 AND owner_id=$2 AND state='ready' AND raw_key=$3 AND size_bytes=$4${apply ? ' FOR UPDATE' : ''}`,
              [input.assetId, row.owner_id, input.key, input.sizeBytes],
            );
            const existing = await client.query<{ asset_id: string }>(
              'SELECT asset_id FROM mio_library_references WHERE owner_id=$1 AND consumer_kind=$2 AND resource_id=$3 AND position_key=$4',
              [row.owner_id, kind, row.id, position],
            );
            if (!asset.rowCount) report.invalid_asset++;
            if (!existing.rowCount) report.missing_reference++;
            else if (existing.rows[0]!.asset_id !== input.assetId) report.conflicting_reference++;
            if (apply && asset.rowCount && !existing.rowCount) {
              await bindLibraryReference(client, {
                ownerId: row.owner_id,
                assetId: input.assetId,
                consumerKind: kind,
                resourceId: row.id,
                positionKey: position,
              });
              report.bound++;
            }
          }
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
  const stale = await pool.query<{ count: number }>(`
    SELECT count(*)::int AS count FROM mio_library_references r
    WHERE (r.consumer_kind='compute-task' AND NOT EXISTS (
      SELECT 1 FROM mio_compute_jobs j WHERE j.id::text=r.resource_id AND j.owner_id=r.owner_id
      AND j.state IN ('accepted','queued','running') AND r.position_key='input' AND j.input_asset_id=r.asset_id
    )) OR (r.consumer_kind='media-task' AND NOT EXISTS (
      SELECT 1 FROM mio_media_jobs j CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(j.inputs)='array' THEN j.inputs ELSE '[]'::jsonb END) WITH ORDINALITY AS i(input,ordinal)
      WHERE j.id::text=r.resource_id AND j.owner_id=r.owner_id AND j.state IN ('accepted','queued','running','reconciling','cancel_requested')
      AND r.position_key='input:' || (i.ordinal-1)::text AND i.input->>'assetId'=r.asset_id::text
    ))`);
  report.stale_reference = stale.rows[0]!.count;
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'preview', ...report }));
} finally {
  await pool.end();
}
