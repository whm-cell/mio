import type { AssetObjectStore } from '../assets/contracts.ts';
import type { CanvasStore } from './store.ts';

interface ProjectCover {
  project_id: string;
  key: string;
  content_type: string;
}

// Match videoDerivatives' source checks for existing compute jobs, including native edit posters.
const computedFrames = `UNION ALL
  SELECT j.id,j.owner_id,f.asset_id,f.role,f.etag,j.priority,f.ordinal,f.name
  FROM (
    SELECT v.id,v.owner_id,j.id AS job_id,
      CASE WHEN d.asset_id IS NOT NULL THEN 0
           WHEN i.asset_id IS NULL THEN 1
           WHEN i.profile='poster' THEN 2 ELSE 3 END AS priority
    FROM videos v
    JOIN mio_media_jobs j ON j.owner_id=v.owner_id AND j.state='succeeded'
      AND j.operation='video.derivatives' AND j.inputs->0->>'assetId'=v.id::text
      AND (j.inputs->0->>'key' IS NULL OR j.inputs->0->>'key'=v.raw_key)
    LEFT JOIN mio_canvas_derivatives d ON d.owner_id=v.owner_id AND d.asset_id=v.id
      AND d.request_id=j.request_id AND (d.job_id IS NULL OR d.job_id=j.id)
      AND j.parameters->>'profile'='canvas'
    LEFT JOIN mio_asset_derivative_intents i ON i.owner_id=v.owner_id AND i.asset_id=v.id
      AND i.request_id=j.request_id AND (i.job_id IS NULL OR i.job_id=j.id)
      AND i.profile=j.parameters->>'profile'
    WHERE d.asset_id IS NOT NULL OR i.asset_id IS NOT NULL OR j.parameters->>'profile'='poster'
    UNION ALL
    SELECT v.id,v.owner_id,j.id,1 FROM videos v
    JOIN mio_media_files src ON src.asset_id=v.id AND src.role='primary' AND src.object_key=v.raw_key
    JOIN mio_media_jobs j ON j.id=src.job_id AND j.owner_id=v.owner_id
      AND j.state='succeeded' AND j.operation<>'video.derivatives'
  ) j
  JOIN mio_media_files f ON f.job_id=j.job_id AND f.role IN ('poster','thumbnail')
  JOIN mio_assets output ON output.id=f.asset_id AND output.raw_key=f.object_key
    AND output.size_bytes=f.size_bytes AND lower(output.content_type)=lower(f.content_type)`;

export async function projectCovers(
  store: CanvasStore,
  owner: string,
  projectIds: readonly string[],
  objects?: AssetObjectStore,
) {
  const urls = new Map<string, string>();
  if (!objects?.originalUrl || !projectIds.length) return urls;

  const materials = store.materialsInstalled
    ? `SELECT m.id,m.source_asset_id FROM mio_materials m
       JOIN mio_material_groups g ON g.owner_id=m.owner_id AND g.id=m.group_id AND g.state='ready'
       WHERE m.owner_id=$1 AND m.state='active'`
    : 'SELECT NULL::uuid AS id,NULL::uuid AS source_asset_id WHERE false';
  const { rows } = await store.pool.query<ProjectCover>(
    `WITH nodes AS (
       SELECT c.project_id,n.canvas_id,n.node_id,n.current_result_id
       FROM mio_canvases c JOIN mio_canvas_nodes n ON n.owner_id=c.owner_id AND n.canvas_id=c.id
       WHERE c.owner_id=$1 AND c.project_id=ANY($2::uuid[]) AND c.archived_at IS NULL
         AND NOT n.removed AND n.node_type IN ('image','video')
         AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts closed WHERE closed.user_id=$1)
     ), positions AS (
       SELECT n.project_id,n.canvas_id,r.asset_id,r.material_id,r.granted_asset_id,
         b.list_order AS batch_order,r.output_index,NULL::int AS position_order
       FROM nodes n JOIN mio_canvas_results selected ON selected.id=n.current_result_id
         AND selected.owner_id=$1 AND selected.canvas_id=n.canvas_id AND selected.node_id=n.node_id
       JOIN mio_canvas_result_batches b ON b.id=selected.batch_id
       JOIN mio_canvas_results r ON r.owner_id=$1 AND r.canvas_id=n.canvas_id
         AND r.node_id=n.node_id AND r.batch_id=b.id
       UNION ALL
       SELECT n.project_id,n.canvas_id,i.asset_id,i.material_id,i.granted_asset_id,NULL,NULL,i.position_order
       FROM nodes n JOIN mio_canvas_inputs i ON i.owner_id=$1 AND i.canvas_id=n.canvas_id AND i.node_id=n.node_id
     ), candidates AS (
       SELECT p.project_id,p.batch_order,p.output_index,p.position_order,a.id,a.owner_id,a.created_at,
          a.content_type,a.raw_key,a.content_type~*'^image/' AS is_image
       FROM positions p
       LEFT JOIN (${materials}) m ON m.id=p.material_id
       LEFT JOIN mio_canvas_granted_assets g ON g.owner_id=$1 AND g.canvas_id=p.canvas_id
         AND g.asset_id=p.granted_asset_id
       JOIN mio_assets a ON a.id=COALESCE(p.asset_id,m.source_asset_id,g.asset_id)
         AND a.owner_id=COALESCE(g.source_owner_id,$1)
       WHERE a.state='ready' AND a.raw_key IS NOT NULL AND a.content_type~*'^(image|video)/'
         AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
           AND gc.state IN ('pending','deleting','deleted'))
     ), videos AS (
       SELECT DISTINCT id,owner_id,raw_key FROM candidates WHERE NOT is_image
     ), files AS (
       SELECT v.id,v.owner_id,h.asset_id,r.role,NULL::text AS etag,-1 AS priority,0 AS ordinal,'' AS name
       FROM videos v CROSS JOIN (VALUES ('poster'),('thumbnail')) r(role)
       JOIN mio_asset_holders h ON h.owner_id=v.owner_id AND h.holder_id=v.id::text
         AND h.holder_type='canvas_video_'||r.role
       ${store.mediaInstalled ? computedFrames : ''}
     ), frames AS (
       SELECT DISTINCT ON (f.id) f.id,a.raw_key,a.content_type
       FROM files f JOIN mio_assets a ON a.owner_id=f.owner_id AND a.id=f.asset_id
       WHERE a.state='ready' AND a.raw_key IS NOT NULL AND a.content_type~*'^image/'
         AND COALESCE(f.etag,a.source_etag) IS NOT NULL
         AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
           AND gc.state IN ('pending','deleting','deleted'))
       ORDER BY f.id,(f.role='poster') DESC,f.priority,f.ordinal,f.name,f.asset_id
     )
     SELECT DISTINCT ON (c.project_id) c.project_id,
       CASE WHEN c.is_image THEN COALESCE(t.thumbnail_key,c.raw_key) ELSE f.raw_key END AS key,
       CASE WHEN c.is_image THEN COALESCE(t.content_type,c.content_type) ELSE f.content_type END AS content_type
     FROM candidates c LEFT JOIN frames f ON f.id=c.id
     LEFT JOIN mio_asset_thumbnails t ON c.is_image AND t.asset_id=c.id AND t.owner_id=c.owner_id
       AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=t.thumbnail_key
         AND gc.state IN ('pending','deleting','deleted'))
     WHERE c.is_image OR f.id IS NOT NULL
     ORDER BY c.project_id,c.batch_order DESC NULLS LAST,c.output_index,c.created_at DESC,c.position_order DESC,c.id`,
    [owner, projectIds],
  );
  for (const row of rows) urls.set(row.project_id, objects.originalUrl(row.key, row.content_type));
  return urls;
}
