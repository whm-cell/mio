import { Pool } from 'pg';
import { readAssetDatabaseURL } from '../../src/assets/config.ts';
import { transaction } from '../../src/generations/transaction.ts';

const openAccount =
  'AND NOT EXISTS (SELECT 1 FROM mio_closed_accounts c WHERE c.user_id = h.owner_id)';
const generationMatch = `AND j.owner_id = h.owner_id AND j.id::text = h.business_task_id
  AND h.context_type IS DISTINCT FROM 'workbench'
  AND NOT (h.source_snapshot ? 'parameters')
  ${openAccount}`;

const canvasFields = `project_id = c.project_id, context_type = 'canvas', context_id = c.id,
  source_snapshot = h.source_snapshot || jsonb_build_object(
    'canvasTitle', c.title, 'context', jsonb_build_object('type', 'canvas', 'id', c.id),
    'projectId', c.project_id, 'nodeId', e.node_id, 'operation', e.operation, 'usedInputs', e.used_inputs)`;
const canvasMatch = `FROM mio_canvas_executions e
JOIN mio_canvases c ON c.owner_id = e.owner_id AND c.id = e.canvas_id
WHERE h.context_type IS NULL AND e.owner_id = h.owner_id
  AND e.downstream_id IS NOT NULL AND e.downstream_id::text = h.business_task_id
  ${openAccount}`;

const updates = {
  image: `UPDATE mio_asset_history h
SET source_snapshot = jsonb_strip_nulls(
  CASE WHEN j.command ? 'sceneRouting' THEN jsonb_build_object(
    'sceneKey', j.command #> '{sceneRouting,sceneKey}',
    'parameters', jsonb_build_object(
      'aspect_ratio', j.command #> '{sceneRouting,requestedAspectRatio}',
      'size', j.command #> '{input,size}'))
  ELSE jsonb_build_object(
    'modelRef', j.admitted->'modelRef',
    'parameters', jsonb_build_object(
      'n', COALESCE((j.command #>> '{input,n}')::integer, 1),
      'aspect_ratio', j.command #> '{input,aspect_ratio}',
      'size', j.command #> '{input,size}'))
  END) || h.source_snapshot
FROM mio_image_jobs j
WHERE h.producer_kind = 'image'
  ${generationMatch}`,

  video: `UPDATE mio_asset_history h
SET source_snapshot = h.source_snapshot || jsonb_build_object('parameters', (
  SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
  FROM jsonb_each(j.command #> '{request,parameters}')
  WHERE key IN ('mode', 'ratio', 'aspectRatio', 'resolution', 'durationSeconds', 'generateAudio',
    'audioType', 'audioSetting', 'watermark', 'offPeak', 'multiShot', 'cameraFixed', 'seed')
    AND jsonb_typeof(value) IN ('string', 'number', 'boolean')
))
FROM mio_video_jobs j
WHERE h.producer_kind = 'video'
  ${generationMatch}`,

  audio: `UPDATE mio_asset_history h
SET ${canvasFields} || jsonb_strip_nulls(jsonb_build_object(
    'modelRef', COALESCE(h.source_snapshot->'modelRef', e.prepared #> '{request,modelRef}'),
    'parameters', COALESCE(h.source_snapshot->'parameters', e.prepared #> '{request,parameters}')))
${canvasMatch}
  AND h.producer_kind = 'audio' AND e.operation = 'audio.generate'`,

  'compute.media': `UPDATE mio_asset_history h
SET ${canvasFields} || jsonb_build_object(
    'targetNodeId', e.prepared #> '{destination,nodeId}',
    'parameters', CASE WHEN e.operation = 'video.extract_frame' THEN jsonb_build_object(
      'timestampSeconds', e.prepared #> '{request,parameters,timestamps,0}')
    ELSE jsonb_build_object(
      'startSeconds', e.prepared #> '{request,parameters,startSeconds}',
      'endSeconds', e.prepared #> '{request,parameters,endSeconds}')
    END)
${canvasMatch}
  AND h.producer_kind = 'compute.media' AND e.operation IN ('video.extract_frame', 'video.trim')`,
};

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--apply'))
  throw new Error('Usage: node scripts/service/backfill-history-metadata.ts [--apply]');

const lockTimeout = "SET LOCAL lock_timeout = '5s'";
if (args.length === 0) {
  console.log(['BEGIN', lockTimeout, ...Object.values(updates), 'COMMIT'].join(';\n\n') + ';');
} else {
  const connectionString = readAssetDatabaseURL();
  if (!connectionString) throw new Error('ASSET_CONFIG: MIO_ASSETS_DATABASE_URL required');
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  try {
    const counts = await transaction(pool, async (client) => {
      await client.query(lockTimeout);
      const rows: string[] = [];
      for (const [name, sql] of Object.entries(updates)) {
        const result = await client.query(sql);
        rows.push(`${name}: ${result.rowCount}`);
      }
      return rows;
    });
    console.log(counts.join('\n'));
  } finally {
    await pool.end();
  }
}
