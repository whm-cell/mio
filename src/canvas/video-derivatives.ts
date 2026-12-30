import type { transaction } from '../generations/transaction.ts';

type Query = Pick<Parameters<typeof transaction>[0], 'query'>;

export interface VideoDerivative {
  sourceId: string;
  sourceOwnerId: string;
  assetId: string;
  role: 'poster' | 'thumbnail' | 'preview';
  key: string;
  contentType: string;
  size: number;
  etag: string;
}

// A native edit may have a companion poster. Automatic and on-demand derivatives instead
// identify the original in their job input. Never resolve another owner's output by UUID alone.
const computed = `UNION ALL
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
  JOIN mio_media_files f ON f.job_id=j.job_id AND f.role IN ('poster','thumbnail','preview')
  JOIN mio_assets output ON output.id=f.asset_id AND output.raw_key=f.object_key
    AND output.size_bytes=f.size_bytes AND lower(output.content_type)=lower(f.content_type)`;

/** Pass only already-authorized source IDs. First live file per role wins. Frozen copies have
 * their own holders and remain resolvable without a worker or the original job tables. */
export async function videoDerivatives(
  db: Query,
  ids: readonly string[],
): Promise<VideoDerivative[]> {
  if (!ids.length) return [];
  const installed = await db.query<{ media: boolean }>(
    `SELECT to_regclass('mio_media_jobs') IS NOT NULL AND to_regclass('mio_media_files') IS NOT NULL AS media`,
  );
  const { rows } = await db.query<VideoDerivative>(
    `WITH videos AS (
       SELECT id,owner_id,raw_key FROM mio_assets a WHERE id=ANY($1::uuid[]) AND a.state='ready'
         AND a.raw_key IS NOT NULL AND lower(a.content_type) LIKE 'video/%'
         AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key
           AND g.state IN ('pending','deleting','deleted'))
     ), files AS (
       SELECT v.id,v.owner_id,h.asset_id,r.role,NULL::text AS etag,-1 AS priority,0 AS ordinal,'' AS name
       FROM videos v CROSS JOIN (VALUES ('poster'),('thumbnail'),('preview')) r(role)
       JOIN mio_asset_holders h ON h.owner_id=v.owner_id AND h.holder_id=v.id::text
         AND h.holder_type='canvas_video_'||r.role
       ${installed.rows[0]!.media ? computed : ''}
     )
     SELECT f.id AS "sourceId",f.owner_id AS "sourceOwnerId",f.asset_id AS "assetId",f.role,a.raw_key AS key,
       lower(a.content_type) AS "contentType",a.size_bytes::int AS size,COALESCE(f.etag,a.source_etag) AS etag
     FROM files f JOIN mio_assets a ON a.owner_id=f.owner_id AND a.id=f.asset_id
       AND a.state='ready' AND a.raw_key IS NOT NULL
     WHERE ((f.role IN ('poster','thumbnail') AND lower(a.content_type) LIKE 'image/%')
         OR (f.role='preview' AND lower(a.content_type) LIKE 'video/%'))
       AND COALESCE(f.etag,a.source_etag) IS NOT NULL
       AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key
         AND g.state IN ('pending','deleting','deleted'))
     ORDER BY f.id,f.priority,CASE f.role WHEN 'poster' THEN 0 WHEN 'thumbnail' THEN 1 ELSE 2 END,
       f.ordinal,f.name,f.asset_id`,
    [ids],
  );
  return rows;
}
