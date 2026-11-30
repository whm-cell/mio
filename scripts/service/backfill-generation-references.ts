import { Pool } from 'pg';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import { checkAssetLibrarySchema } from '../../src/asset-library/schema.ts';
import { bindLibraryReference } from '../../src/asset-library/store.ts';
import { checkGenerationSchema } from '../../src/generations/schema.ts';

if (process.argv.slice(2).some((arg) => arg !== '--apply'))
  throw new Error('Usage: generation-references:backfill [--apply]');
const url = readAssetDatabaseURL();
if (!url) throw new Error('ASSET_CONFIG: database URL required');
const apply = process.argv.includes('--apply');
const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 5000 });
type Kind = 'image-generation-task' | 'video-generation-task';
type Row = { id: string; owner_id: string; command: unknown };
type Entry = {
  assetId: string;
  position: string;
  key?: string;
  size?: number;
  contentType?: string;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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
const activeImage =
  "(state IN ('accepted','submitted','processing','materializing','unknown','partial','materialization_failed') OR (state='failed' AND (upstream_task_id IS NOT NULL OR error_code='IMAGE_QUERY_LIMIT')))";
const activeVideo =
  "(state IN ('accepted','submitted','processing','materializing','unknown','partial','materialization_failed') OR (state='failed' AND error_code='VIDEO_QUERY_LIMIT'))";
function entries(kind: Kind, command: unknown): Entry[] | null {
  if (!command || typeof command !== 'object' || Array.isArray(command)) return null;
  const value = command as Record<string, unknown>;
  const result: Entry[] = [];
  function add(raw: unknown, position: string): boolean {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const item = raw as Record<string, unknown>;
    if (typeof item.assetId !== 'string' || !uuid.test(item.assetId)) return false;
    if (kind === 'image-generation-task') {
      if (
        typeof item.key !== 'string' ||
        !Number.isSafeInteger(item.sizeBytes) ||
        typeof item.contentType !== 'string'
      )
        return false;
      result.push({
        assetId: item.assetId,
        position,
        key: item.key,
        size: item.sizeBytes as number,
        contentType: item.contentType,
      });
    } else result.push({ assetId: item.assetId, position });
    return true;
  }
  if (kind === 'video-generation-task') {
    if (!Array.isArray(value.inputSnapshot)) return null;
    for (const [index, input] of value.inputSnapshot.entries())
      if (!add(input, `input:${index}`)) return null;
  } else {
    if (!value.input || typeof value.input !== 'object' || Array.isArray(value.input)) return null;
    const input = value.input as Record<string, unknown>;
    if (input.images !== undefined && !Array.isArray(input.images)) return null;
    if (input.images !== undefined && input.image !== undefined) return null;
    const images = Array.isArray(input.images)
      ? input.images
      : input.image === undefined
        ? []
        : [input.image];
    for (const [index, image] of images.entries()) if (!add(image, `image:${index}`)) return null;
    if (input.mask !== undefined && !add(input.mask, 'mask')) return null;
  }
  return result;
}
try {
  await checkAssetLibrarySchema(pool);
  await checkGenerationSchema(pool);
  for (const kind of ['image-generation-task', 'video-generation-task'] as const) {
    const table = kind === 'image-generation-task' ? 'mio_image_jobs' : 'mio_video_jobs';
    const active = kind === 'image-generation-task' ? activeImage : activeVideo;
    let cursor = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const batch = await client.query<Row>(
          `SELECT id,owner_id,command FROM ${table} WHERE id>$1 AND ${active} ORDER BY id LIMIT 1${apply ? ' FOR UPDATE' : ''}`,
          [cursor],
        );
        const row = batch.rows[0];
        if (row) {
          cursor = row.id;
          report.jobs++;
          const inputs = entries(kind, row.command);
          if (!inputs) report.malformed++;
          else
            for (const input of inputs.sort(
              (a, b) => a.assetId.localeCompare(b.assetId) || a.position.localeCompare(b.position),
            )) {
              report.inputs++;
              const asset = await client.query(
                `SELECT 1 FROM mio_assets WHERE id=$1::uuid AND owner_id=$2 AND state='ready' AND raw_key IS NOT NULL AND raw_key<>'' AND ($3::text IS NULL OR (raw_key=$3 AND size_bytes=$4 AND content_type=$5))${apply ? ' FOR UPDATE' : ''}`,
                [
                  input.assetId,
                  row.owner_id,
                  input.key ?? null,
                  input.size ?? null,
                  input.contentType ?? null,
                ],
              );
              const existing = await client.query<{ asset_id: string }>(
                'SELECT asset_id FROM mio_library_references WHERE owner_id=$1 AND consumer_kind=$2 AND resource_id=$3 AND position_key=$4',
                [row.owner_id, kind, row.id, input.position],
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
                  positionKey: input.position,
                });
                report.bound++;
              }
            }
        }
        await client.query('COMMIT');
        if (!row) break;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
    let referenceCursor = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const refs = await pool.query<{
        id: string;
        owner_id: string;
        resource_id: string;
        asset_id: string;
        position_key: string;
      }>(
        'SELECT id,owner_id,resource_id,asset_id,position_key FROM mio_library_references WHERE consumer_kind=$1 AND id>$2 ORDER BY id LIMIT 100',
        [kind, referenceCursor],
      );
      for (const ref of refs.rows) {
        referenceCursor = ref.id;
        if (!uuid.test(ref.resource_id)) {
          report.stale_reference++;
          continue;
        }
        const job = await pool.query<Row>(
          `SELECT id,owner_id,command FROM ${table} WHERE id=$1::uuid AND owner_id=$2 AND ${active}`,
          [ref.resource_id, ref.owner_id],
        );
        const inputs = job.rows[0] && entries(kind, job.rows[0].command);
        if (
          !inputs?.some(
            (input) => input.position === ref.position_key && input.assetId === ref.asset_id,
          )
        )
          report.stale_reference++;
      }
      if (refs.rows.length < 100) break;
    }
  }
  console.log(JSON.stringify({ mode: apply ? 'apply' : 'preview', ...report }));
} finally {
  await pool.end();
}
