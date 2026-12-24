import { saveLegacyComposition } from './legacy-composition.ts';
import { transaction } from './generations/transaction.ts';
import { createLogger } from '@mio/foundation/logging';
import { saveLegacyCanvas } from './legacy-canvas-store.ts';
import { Pool } from 'pg';
// Only original project IDs have metadata. A synthetic container for standalone
// canvases must never appear in the legacy project picker.
const projects = `
WITH owned AS (
 SELECT id,owner_id,name,created_at,updated_at,description,'video' AS kind
 FROM mio_drama_projects WHERE owner_id=$1 AND status='active'
 UNION ALL
 SELECT id,owner_id,name,created_at,updated_at,NULL,'canvas'
 FROM mio_canvas_projects WHERE owner_id=$1 AND archived_at IS NULL
)
SELECT p.id,p.name,coalesce(p.description,m.data->>'description') AS description,
 p.kind AS project_type,m.data->>'status' AS status,m.data->>'notes' AS notes,
 m.data->>'language' AS language,m.data->>'aspect_ratio' AS aspect_ratio,
 m.data->>'visual_style' AS visual_style,m.data->>'visual_style_label' AS visual_style_label,
 m.data->>'visual_style_prompt' AS visual_style_prompt,m.data->>'creation_mode' AS creation_mode,
 m.data->>'creation_mode_label' AS creation_mode_label,
 m.data->>'script_workflow_version' AS script_workflow_version,
 m.data->>'cover_sha256' AS original,m.data->>'thumbnail_sha256' AS thumbnail,
 NULL AS first_canvas_id,
 to_char(p.created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS') AS created_at,
 to_char(p.updated_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS') AS updated_at
FROM owned p JOIN mio_legacy_project_metadata m USING(id,owner_id)
WHERE p.kind=m.data->>'project_type'
 AND ($2::uuid IS NULL OR p.id=$2)
 AND ($3::text IS NULL OR p.kind=$3)
 AND ($4::text IS NULL OR p.name ILIKE $4 OR coalesce(p.description,m.data->>'description') ILIKE $4)
ORDER BY p.updated_at DESC,p.id DESC LIMIT $5 OFFSET $6`;

const episodeView = `SELECT e.id,e.project_id,e.title,e.episode_number,e.status,
          CASE WHEN m.content_null AND e.text='' THEN NULL ELSE e.text END AS content,
          CASE WHEN m.summary_null AND e.summary='' THEN NULL ELSE e.summary END AS summary,
          to_char(m.created_at,'YYYY-MM-DD HH24:MI:SS') AS created_at,
          to_char(m.updated_at,'YYYY-MM-DD HH24:MI:SS') AS updated_at
        FROM mio_drama_episodes e
        JOIN mio_legacy_episode_metadata m USING(id,project_id)
        JOIN mio_drama_projects p ON p.id=e.project_id AND p.owner_id=e.owner_id
        WHERE e.owner_id=$1 AND e.project_id=$2 AND p.status='active'`;

export async function openLegacyProjectStore(databaseURL: string) {
  const pool = new Pool({
    connectionString: databaseURL,
    max: 3,
    statement_timeout: 5000,
    connectionTimeoutMillis: 5000,
    application_name: 'mio-legacy-projects',
  });
  const log = createLogger('app', 'legacy-projects');
  pool.on('error', () => log.error('LEGACY_PROJECTS_CONNECTION_ERROR'));
  try {
    await pool.query(projects, ['', null, null, null, 0, 0]);
  } catch (error) {
    await pool.end();
    throw error;
  }
  return {
    close: () => pool.end(),
    patchCanvas: (owner: string, id: string, body: Record<string, unknown>) =>
      transaction(pool, (client) => saveLegacyCanvas(client, owner, id, body)),
    async storageUsage(owner: string) {
      // Frozen personal usage and subscription grants are separate from desktop usage.
      const result = await pool.query<{
        quota: number;
        used: number;
        reserved: number;
        objects: number;
        accounting: string;
        reminder: number;
        ack: number;
        warning: number;
        desktop_quota: number;
        desktop_used: number;
        desktop_objects: number;
        desktop_accounting: string;
        sync: string;
        reconciled: string | null;
        synced: string | null;
        calculated_at: string;
      }>(
        `SELECT (p.free_bytes+coalesce(u.extra_bytes,0))::float8 AS quota,
        coalesce(u.used_bytes,0)::float8 AS used,coalesce(u.reserved_bytes,0)::float8 AS reserved,
        coalesce(u.object_count,0) AS objects,coalesce(u.accounting_status,'ready') AS accounting,
        coalesce(u.reminder_version,0) AS reminder,coalesce(u.acknowledged_version,0) AS ack,
        p.warning_bytes::float8 AS warning,coalesce(u.desktop_quota_bytes,p.desktop_bytes)::float8 AS desktop_quota,
        coalesce(u.desktop_used_bytes,0)::float8 AS desktop_used,coalesce(u.desktop_object_count,0) AS desktop_objects,
        coalesce(u.desktop_accounting_status,'ready') AS desktop_accounting,coalesce(u.desktop_sync_status,'pending') AS sync,
        u.desktop_last_reconciled_at AS reconciled,u.desktop_last_synced_at AS synced, p.snapshot_at AS calculated_at
        FROM mio_legacy_storage_policy p LEFT JOIN mio_legacy_storage_usage u ON u.owner_id=$1
        WHERE p.id=1`,
        [owner],
      );
      const row = result.rows[0];
      if (!row) return;
      const committed = row.used + row.reserved;
      const level = (quota: number, used: number) =>
        used >= quota ? 'full' : quota - used < row.warning ? 'warning' : 'safe';
      const status = level(row.quota, committed);
      const desktop = level(row.desktop_quota, row.desktop_used);
      const ratio = committed / row.quota;
      const local = row.desktop_used / row.desktop_quota;
      // The old Python response rounded midpoint percentages to the even integer.
      const percent = (fraction: number) => {
        const value = fraction * 100;
        const lower = Math.floor(value);
        return value - lower === 0.5 && lower % 2 === 0 ? lower : Math.round(value);
      };
      return {
        quota_bytes: row.quota,
        used_bytes: row.used,
        reserved_bytes: row.reserved,
        available_bytes: Math.max(0, row.quota - committed),
        usage_ratio: ratio,
        usage_percent: percent(ratio),
        status,
        warning_available_bytes: row.warning,
        object_count: row.objects,
        accounting_status: row.accounting,
        reminder_version: row.reminder,
        threshold_reminder_pending: row.reminder > row.ack && status !== 'safe',
        write_blocked:
          (row.reserved > 0 && row.accounting !== 'ready') ||
          (desktop === 'full' && row.desktop_accounting === 'ready'),
        calculated_at: row.calculated_at,
        desktop_quota_bytes: row.desktop_quota,
        desktop_used_bytes: row.desktop_used,
        desktop_available_bytes: Math.max(0, row.desktop_quota - row.desktop_used),
        desktop_usage_ratio: local,
        desktop_usage_percent: percent(local),
        desktop_status: desktop,
        desktop_object_count: row.desktop_objects,
        desktop_accounting_status: row.desktop_accounting,
        desktop_sync_status: row.sync,
        desktop_last_reconciled_at: row.reconciled,
        desktop_last_synced_at: row.synced,
        desktop_device_id: null,
        cloud_user_id: null,
        desktop_device_count: 0,
        desktop_stale_device_count: 0,
      };
    },
    async latestPopup(owner: string, force: boolean) {
      const result = await pool.query(
        `WITH latest AS (
        SELECT id,title,content,announcement_type,popup_enabled,published_at
        FROM mio_legacy_announcements WHERE is_active AND popup_enabled AND published_at<=now() AT TIME ZONE 'Asia/Shanghai'
        ORDER BY published_at DESC,id DESC LIMIT 1
      )
      SELECT id,title,content,coalesce(nullif(announcement_type,''),'all') AS announcement_type,popup_enabled,
        to_char(published_at,'YYYY-MM-DD HH24:MI:SS') AS published_at,false AS is_read
      FROM latest l WHERE $2::boolean OR NOT EXISTS(SELECT FROM mio_legacy_announcement_reads r WHERE r.owner_id=$1 AND r.announcement_id=l.id)`,
        [owner, force],
      );
      return result.rows[0] ?? null;
    },
    async markAnnouncement(owner: string, id: string) {
      const result = await pool.query(
        `WITH eligible AS (
        SELECT id FROM mio_legacy_announcements WHERE id=$2 AND is_active AND published_at<=now() AT TIME ZONE 'Asia/Shanghai'
      ), marked AS (
        INSERT INTO mio_legacy_announcement_reads(owner_id,announcement_id)
        SELECT $1,id FROM eligible ON CONFLICT DO NOTHING
      ) SELECT id FROM eligible`,
        [owner, id],
      );
      return result.rowCount === 1;
    },
    async providers(owner: string) {
      const result = await pool.query(
        `SELECT id,name,'onelink' AS provider_type,base_url,
        NULL AS api_key_masked,NULL AS secondary_base_url,NULL AS secondary_api_key_masked,
        credential_mode,false AS maas_video_encrypt_enabled,false AS maas_video_public_key_configured,
        false AS maas_video_private_key_configured,is_enabled,default_image_watermark,default_video_watermark,
        false AS is_connected,NULL AS last_tested_at,to_char(created_at,'YYYY-MM-DD HH24:MI:SS') AS created_at
        FROM mio_legacy_providers WHERE owner_id=$1 ORDER BY updated_at DESC,created_at DESC,id DESC`,
        [owner],
      );
      return result.rows;
    },
    async unreadCount(owner: string) {
      return (
        await pool.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM mio_legacy_notifications WHERE owner_id=$1 AND NOT is_read',
          [owner],
        )
      ).rows[0]!;
    },
    async notifications(
      owner: string,
      type: string | null,
      read: boolean | null,
      size: number,
      offset: number,
    ) {
      const result = await pool.query<{ list: unknown[]; total: number }>(
        `
        WITH visible AS (
          SELECT id,type,title,content,link,is_read,created_at FROM mio_legacy_notifications
          WHERE owner_id=$1 AND ($2::text IS NULL OR starts_with(type,$2)) AND ($3::boolean IS NULL OR is_read=$3)
        ), page AS (
          SELECT id,type,title,content,link,is_read,to_char(created_at,'YYYY-MM-DD HH24:MI:SS') AS created_at
          FROM visible v ORDER BY v.created_at DESC,id DESC LIMIT $4 OFFSET $5
        )
        SELECT coalesce((SELECT json_agg(p) FROM page p),'[]') AS list,(SELECT count(*)::int FROM visible) AS total`,
        [owner, type, read, size, offset],
      );
      return result.rows[0]!;
    },
    async shareStatus(owner: string, id: string) {
      const result = await pool.query<{ pending: boolean }>(
        `
      SELECT EXISTS(SELECT FROM mio_legacy_shared_canvases s WHERE s.canvas_id=d.id AND s.owner_id=d.owner_id)
        OR EXISTS(SELECT FROM mio_canvas_shares s WHERE s.canvas_id=d.id AND s.owner_id=d.owner_id) AS pending
      FROM mio_legacy_canvas_directory d
      JOIN mio_canvas_projects p ON p.id=d.target_project AND p.owner_id=d.owner_id AND p.archived_at IS NULL
      LEFT JOIN mio_canvases c ON c.id=d.id AND c.owner_id=d.owner_id AND c.project_id=d.target_project
      WHERE d.owner_id=$1 AND d.id=$2 AND c.archived_at IS NULL AND (NOT d.verified OR c.id IS NOT NULL)`,
        [owner, id],
      );
      return result.rows[0];
    },
    async modelCatalog(
      owner: string,
      category: string | null,
      versionOnly: boolean,
      availableOnly: boolean,
    ) {
      const result = await pool.query<{ models_version: number; items: unknown[] }>(
        `
        SELECT v.models_version, CASE WHEN $3::boolean THEN NULL ELSE COALESCE((
          SELECT json_agg(json_build_object('id',m.id,'provider_id',m.provider_id,'provider_type','onelink',
            'provider_name',m.provider_name,'name',m.name,'model_id',m.model_id,'category',m.category,
            'description',m.description,'is_enabled',m.is_enabled,'is_default',m.is_default,
            'created_at',m.created_at,'capabilities',json_build_object('generation_enabled',m.generation_enabled))
            ORDER BY m.created_at,m.id)
          FROM mio_legacy_models m WHERE m.owner_id=$1 AND ($2::text IS NULL OR m.category=$2)
            AND (NOT $4::boolean OR (m.is_enabled AND m.provider_enabled AND m.generation_enabled))
        ),'[]') END AS items FROM mio_legacy_catalog_version v WHERE v.id=1`,
        [owner, category, versionOnly, availableOnly],
      );
      return result.rows[0];
    },
    async canvas(owner: string, id: string) {
      const { rows } = await pool.query<{ document: unknown }>(
        `
        SELECT d.id,d.project_id,d.parent_canvas_id,d.creation_session_id,d.title,d.revision,
          d.engine,d.engine_version,d.schema_version,'active' AS status,
          to_char(d.created_at,'YYYY-MM-DD HH24:MI:SS') AS created_at,
          to_char(d.updated_at,'YYYY-MM-DD HH24:MI:SS') AS updated_at,
          CASE WHEN d.verified AND c.revision=d.revision THEN
            CASE WHEN w.revision=d.revision AND w.document IS NOT NULL THEN w.document WHEN d.image_inputs IS NULL AND d.empty_asset_nodes IS NULL THEN c.document ELSE
              jsonb_set(c.document,'{records}',(
                SELECT jsonb_agg(
                  CASE WHEN (node->>'id')=ANY(d.empty_asset_nodes) AND NOT (node->'props' ? 'assetId')
                    THEN jsonb_set(node,'{props,assetId}','""'::jsonb)
                    WHEN node->'props'->>'nodeType'='image' AND d.image_inputs ? (node->>'id')
                    THEN jsonb_set(node #- '{props,textSourceIds}', '{props,imageSourceIds}',
                                   d.image_inputs->(node->>'id'))
                    ELSE node END ORDER BY pos)
                FROM jsonb_array_elements(c.document->'records') WITH ORDINALITY AS n(node,pos)
              ))
            END
          END AS document
        FROM mio_legacy_canvas_directory d
        JOIN mio_canvas_projects p ON p.id=d.target_project AND p.owner_id=d.owner_id AND p.archived_at IS NULL
        LEFT JOIN mio_canvases c ON c.id=d.id AND c.owner_id=d.owner_id AND c.project_id=d.target_project
        LEFT JOIN mio_legacy_canvas_saves w ON w.id=d.id AND w.owner_id=d.owner_id
        WHERE d.owner_id=$1 AND d.id=$2 AND c.archived_at IS NULL AND (NOT d.verified OR c.id IS NOT NULL)`,
        [owner, id],
      );
      return rows[0];
    },
    async canvasPage(
      owner: string,
      project: string | null,
      tree: string | null,
      roots: boolean,
      status: string,
      search: string | null,
      size: number,
      offset: number,
    ) {
      const { rows } = await pool.query<{ items: unknown[]; total: number }>(
        `
        WITH visible AS (
          SELECT d.* FROM mio_legacy_canvas_directory d
          JOIN mio_canvas_projects p ON p.id=d.target_project AND p.owner_id=d.owner_id AND p.archived_at IS NULL
          LEFT JOIN mio_canvases c ON c.id=d.id AND c.owner_id=d.owner_id AND c.project_id=d.target_project
          WHERE d.owner_id=$1 AND c.archived_at IS NULL AND (NOT d.verified OR c.id IS NOT NULL)
        ), filtered AS (
          SELECT * FROM visible WHERE ($2::uuid IS NULL OR project_id=$2)
            AND CASE WHEN $3::uuid IS NULL THEN NOT $4::boolean OR parent_canvas_id IS NULL
              ELSE root_id=(SELECT root_id FROM visible WHERE id=$3) END
            AND $5::text='active' AND ($6::text IS NULL OR title ILIKE $6)
        ), page_rows AS (
          SELECT id,project_id,parent_canvas_id,creation_session_id,title,revision,schema_version,
            'active' AS status,sort_order::integer,0 AS active_run_count,
            to_char(created_at,'YYYY-MM-DD HH24:MI:SS') AS created_at,
            to_char(updated_at,'YYYY-MM-DD HH24:MI:SS') AS updated_at
          FROM filtered f ORDER BY f.sort_order,f.updated_at DESC,f.created_at DESC,f.id DESC
          LIMIT $7 OFFSET $8
        )
        SELECT coalesce((SELECT json_agg(r) FROM page_rows r),'[]') AS items,
          (SELECT count(*)::integer FROM filtered) AS total
        WHERE ($3 IS NULL OR EXISTS(SELECT FROM visible WHERE id=$3))
          AND ($2 IS NULL OR EXISTS(SELECT FROM mio_legacy_project_metadata m JOIN mio_canvas_projects p USING(id,owner_id)
            WHERE p.id=$2 AND p.owner_id=$1 AND p.archived_at IS NULL))`,
        [
          owner,
          project,
          tree,
          roots,
          status,
          search ? '%' + search + '%' : null,
          tree ? null : size,
          tree ? 0 : offset,
        ],
      );
      return rows[0];
    },
    async resolveCanvasAssets(owner: string, id: string, ids: string[]) {
      const result = await pool.query<{
        items: Array<{
          asset_id: string;
          asset_type: string | null;
          forbidden: boolean;
          known: boolean;
          name: string | null;
          prompt: string | null;
        }>;
      }>(
        `
        WITH visible AS (
        SELECT m.id,m.data->>'asset_type' AS asset_type,m.data->>'name' AS name,m.data->>'prompt' AS prompt
        FROM mio_legacy_asset_metadata m
        JOIN mio_assets a ON a.id=m.asset_id AND a.owner_id=m.owner_id AND a.state='ready'
        WHERE m.owner_id=$1 AND m.id=ANY($3::uuid[]) AND coalesce(m.data->>'scope','personal')='personal' AND (
          m.project_id IS NULL OR EXISTS (
            SELECT 1 FROM mio_drama_projects p WHERE p.id=m.project_id AND p.owner_id=$1 AND p.status='active'
          ) OR EXISTS (
            SELECT 1 FROM mio_canvas_projects p WHERE p.id=m.project_id AND p.owner_id=$1 AND p.archived_at IS NULL
          )
        )
        )
        SELECT coalesce((SELECT json_agg(json_build_object('asset_id',r.asset_id,'asset_type',v.asset_type,
          'known',m.id IS NOT NULL,'forbidden',m.owner_id<>$1,
          'name',v.name,'prompt',v.prompt) ORDER BY r.pos)
          FROM unnest($3::uuid[]) WITH ORDINALITY r(asset_id,pos) LEFT JOIN visible v ON v.id=r.asset_id LEFT JOIN mio_legacy_asset_metadata m ON m.id=r.asset_id),'[]') AS items
        FROM mio_legacy_canvas_directory d
        JOIN mio_canvas_projects p ON p.id=d.target_project AND p.owner_id=d.owner_id AND p.archived_at IS NULL
        LEFT JOIN mio_canvases c ON c.id=d.id AND c.owner_id=d.owner_id AND c.project_id=d.target_project
        WHERE d.owner_id=$1 AND d.id=$2 AND c.archived_at IS NULL AND (NOT d.verified OR c.id IS NOT NULL)`,
        [owner, id, ids],
      );
      return result.rows[0]?.items;
    },
    async editorMedia(owner: string, id: string) {
      const result = await pool.query<{
        asset_type: string;
        project_id: string | null;
        storyboard_id: string | null;
        candidate_id: string | null;
        version: string;
        content_type: string;
        size: string;
        source: Record<string, unknown> | null;
        waveform: Record<string, unknown> | null;
      }>(
        `
      SELECT m.data->>'asset_type' AS asset_type,m.project_id,a.content_type,a.size_bytes::text AS size,
        a.id::text AS version,info.source,info.waveform,board.storyboard_id,board.id AS candidate_id
      FROM mio_legacy_asset_metadata m
      JOIN mio_assets a ON a.id=m.asset_id AND a.owner_id=m.owner_id AND a.state='ready'
        AND split_part(a.content_type,'/',1)=m.data->>'asset_type'
      LEFT JOIN mio_legacy_media_info info ON info.sha256=m.sha256 AND info.content_type=a.content_type AND info.size_bytes=a.size_bytes
      LEFT JOIN LATERAL (
        SELECT c.storyboard_id,c.id FROM mio_legacy_storyboard_candidates c
        JOIN mio_legacy_storyboards b ON b.id=c.storyboard_id AND b.project_id=c.project_id AND b.owner_id=c.owner_id
        JOIN mio_drama_shots s ON s.id=b.id AND s.owner_id=b.owner_id AND s.project_id=b.project_id AND s.set_id=b.set_id AND s.revision=b.shot_revision
        JOIN mio_drama_storyboard_sets t ON t.id=b.set_id AND t.owner_id=b.owner_id AND t.project_id=b.project_id AND t.is_current AND t.revision=b.set_revision
        JOIN mio_drama_projects p ON p.id=b.project_id AND p.owner_id=b.owner_id AND p.status='active'
        WHERE m.data->>'scope'='project' AND c.asset_id=m.id AND c.owner_id=m.owner_id AND c.project_id=m.project_id
          AND c.media_type=m.data->>'asset_type' AND (b.episode_id IS NULL OR b.episode_id=t.episode_id)
        ORDER BY c.is_finalized DESC,c.created_at DESC,c.id LIMIT 1
      ) board ON true
      WHERE m.owner_id=$1 AND m.id=$2 AND (board.id IS NOT NULL OR
        (coalesce(m.data->>'scope','personal')='personal' AND (
          m.project_id IS NULL OR EXISTS(SELECT FROM mio_drama_projects p WHERE p.id=m.project_id AND p.owner_id=m.owner_id AND p.status='active')
          OR EXISTS(SELECT FROM mio_canvas_projects p WHERE p.id=m.project_id AND p.owner_id=m.owner_id AND p.archived_at IS NULL)
        )))`,
        [owner, id],
      );
      return result.rows[0];
    },
    async asset(owner: string, id: string) {
      const { rows } = await pool.query<{
        id: string;
        sha256: string;
        content_type: string;
        size: string;
        asset_type: string;
      }>(
        `
        SELECT m.id,m.project_id,m.sha256,a.content_type,a.size_bytes::text AS size,
          m.data->>'name' AS name,m.data->>'asset_type' AS asset_type,
          m.data->>'category' AS category,m.data->>'prompt' AS prompt,
          m.data->>'model' AS model,m.data->>'created_at' AS created_at,
          m.data->'is_primary' AS is_primary,m.data->'is_starred' AS is_starred,
          m.data->'metadata_json' AS metadata_json,'personal' AS scope
        FROM mio_legacy_asset_metadata m
        JOIN mio_assets a ON a.id=m.asset_id AND a.owner_id=m.owner_id AND a.state='ready'
        WHERE m.owner_id=$1 AND m.id=$2 AND coalesce(m.data->>'scope','personal')='personal' AND (
          m.project_id IS NULL OR EXISTS (
            SELECT 1 FROM mio_drama_projects p WHERE p.id=m.project_id AND p.owner_id=$1 AND p.status='active'
          ) OR EXISTS (
            SELECT 1 FROM mio_canvas_projects p WHERE p.id=m.project_id AND p.owner_id=$1 AND p.archived_at IS NULL
          )
        )`,
        [owner, id],
      );
      return rows[0];
    },
    saveComposition(
      owner: string,
      session: string,
      project: string,
      id: string,
      marker: string | undefined,
      body: Record<string, unknown>,
    ) {
      return transaction(pool, (client) =>
        saveLegacyComposition(client, owner, session, project, id, marker, body),
      );
    },
    async compositions(
      owner: string,
      project: string,
      episode: string | null,
      composition: string | null,
    ) {
      if (episode) {
        const found = await pool.query(
          `SELECT 1 FROM mio_drama_episodes e JOIN mio_legacy_episode_metadata m USING(id,project_id)
          WHERE e.owner_id=$1 AND e.project_id=$2 AND e.id=$3`,
          [owner, project, episode],
        );
        if (!found.rowCount) return null;
      }
      const { rows } = await pool.query<{
        id: string;
        current: boolean;
        output_sha256: string | null;
        revision: number;
      }>(
        `
        SELECT c.id,c.project_id,m.episode_id,c.revision,c.revision=m.revision AS current,
          c.draft->>'name' AS name,c.draft->>'resolution' AS resolution,CASE WHEN c.draft->>'aspectRatio'='auto' THEN 'original' ELSE c.draft->>'aspectRatio' END AS aspect_ratio,
          m.editor->'timeline' AS timeline,m.editor->'track_settings' AS track_settings,
          m.editor->'library_asset_ids' AS library_asset_ids,m.editor->'subtitle_style' AS subtitle_style,
          m.editor->>'status' AS status,NULL AS task_id,NULL AS "taskId",
          to_char(c.created_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS') AS created_at,
          to_char(c.updated_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI:SS') AS updated_at,
          CASE WHEN EXISTS (
            SELECT 1 FROM mio_drama_composition_renders r JOIN mio_assets a ON a.owner_id=r.owner_id AND a.id=r.asset_id
            WHERE r.owner_id=c.owner_id AND r.project_id=c.project_id AND r.composition_id=c.id
              AND r.episode_id=c.episode_id AND r.asset_id=m.output_asset_id AND r.state='succeeded'
              AND a.state='ready' AND a.content_type='video/mp4'
          ) THEN m.output_sha256 END AS output_sha256
        FROM mio_drama_compositions c
        JOIN mio_legacy_composition_metadata m USING(id,owner_id,project_id)
        JOIN mio_drama_projects p ON p.id=c.project_id AND p.owner_id=c.owner_id AND p.status='active'
        WHERE c.owner_id=$1 AND c.project_id=$2 AND ($3::uuid IS NULL OR m.episode_id=$3)
          AND (m.episode_id IS NULL OR m.episode_id=c.episode_id)
          AND ($4::uuid IS NULL OR c.id=$4)
        ORDER BY c.created_at DESC,c.id DESC`,
        [owner, project, episode, composition],
      );
      return rows;
    },
    async projectStoryboardAssets(
      owner: string,
      project: string,
      kind: string,
      limit: number,
      offset: number,
    ) {
      const { rows } = await pool.query<{
        items: Array<{ id: string; name: string; storyboard_id: string; candidate_id: string }>;
        total: number;
      }>(
        `
        WITH eligible AS (
          SELECT DISTINCT ON (x.id) x.id,x.data->>'name' AS name,
            c.storyboard_id,c.id AS candidate_id,c.created_at
          FROM mio_legacy_storyboard_candidates c
          JOIN mio_legacy_storyboards m ON m.id=c.storyboard_id AND m.project_id=c.project_id AND m.owner_id=c.owner_id
          JOIN mio_drama_shots s ON s.owner_id=m.owner_id AND s.project_id=m.project_id AND s.id=m.id AND s.set_id=m.set_id AND s.revision=m.shot_revision
          JOIN mio_drama_storyboard_sets t ON t.id=m.set_id AND t.owner_id=m.owner_id AND t.project_id=m.project_id AND t.revision=m.set_revision AND t.is_current
          JOIN mio_legacy_asset_metadata x ON x.id=c.asset_id AND x.owner_id=c.owner_id AND x.project_id=c.project_id
          JOIN mio_assets a ON a.owner_id=x.owner_id AND a.id=x.asset_id AND a.state='ready'
          WHERE c.owner_id=$1 AND c.project_id=$2 AND c.media_type=$3
            AND x.data->>'scope'='project' AND x.data->>'category'='storyboard'
            AND x.data->>'asset_type'=$3 AND split_part(a.content_type,'/',1)=$3
            AND (m.episode_id IS NULL OR t.episode_id=m.episode_id)
          ORDER BY x.id,c.is_finalized DESC,c.created_at DESC,c.id
        ), page AS (
          SELECT id,name,storyboard_id,candidate_id FROM eligible
          ORDER BY created_at DESC,id DESC LIMIT $4 OFFSET $5
        )
        SELECT coalesce((SELECT json_agg(item) FROM page item),'[]') AS items,(SELECT count(*)::int FROM eligible) AS total
        WHERE EXISTS(SELECT FROM mio_drama_projects WHERE id=$2 AND owner_id=$1 AND status='active')
      `,
        [owner, project, kind, limit, offset],
      );
      return rows[0];
    },
    async storyboardCandidates(owner: string, project: string, shot: string) {
      const result = await pool.query<{
        current: boolean;
        complete: boolean;
        items: Array<{
          asset_id: string | null;
          scope: string;
          sha256: string;
          content_type: string;
          size: string;
          media_type: string;
          id: string;
          storyboard_id: string;
          is_finalized: boolean;
          source: string;
          created_at: string;
        }>;
      }>(
        `
        SELECT (s.revision=m.shot_revision AND t.revision=m.set_revision AND t.is_current
          AND (m.episode_id IS NULL OR t.episode_id=m.episode_id)) AS current,
          (count(c.id)=m.candidate_count AND count(c.id)=count(a.id)+count(c.id) FILTER (WHERE c.asset_id IS NULL AND c.unavailable_reason='legacy_video_image_only')) AS complete,
          coalesce(json_agg(json_build_object('id',c.id,'storyboard_id',m.id,'asset_id',c.asset_id,'scope',coalesce(x.data->>'scope','personal'),
            'sha256',x.sha256,'size',a.size_bytes::text,'content_type',a.content_type,
            'media_type',c.media_type,'source',c.source,'is_finalized',c.is_finalized,
            'created_at',to_char(c.created_at,'YYYY-MM-DD HH24:MI:SS'))
            ORDER BY c.is_finalized DESC,c.created_at DESC,c.id ASC) FILTER(WHERE a.id IS NOT NULL OR (c.asset_id IS NULL AND c.unavailable_reason='legacy_video_image_only')),'[]') AS items
        FROM mio_legacy_storyboards m
        JOIN mio_drama_projects p ON p.id=m.project_id AND p.owner_id=m.owner_id AND p.status='active'
        JOIN mio_drama_shots s ON s.id=m.id AND s.owner_id=m.owner_id AND s.project_id=m.project_id AND s.set_id=m.set_id
        JOIN mio_drama_storyboard_sets t ON t.id=m.set_id AND t.project_id=m.project_id AND t.owner_id=m.owner_id
        LEFT JOIN mio_legacy_storyboard_candidates c ON c.storyboard_id=m.id AND c.owner_id=m.owner_id AND c.project_id=m.project_id
        LEFT JOIN mio_legacy_asset_metadata x ON x.id=c.asset_id AND x.owner_id=c.owner_id AND (x.project_id IS NULL OR x.project_id=m.project_id) AND x.data->>'asset_type'=c.media_type
          AND (coalesce(x.data->>'scope','personal')='personal' OR (x.data->>'scope'='project' AND x.project_id=m.project_id))
        LEFT JOIN mio_assets a ON a.id=x.asset_id AND a.owner_id=m.owner_id AND a.state='ready' AND split_part(a.content_type,'/',1)=c.media_type
        WHERE m.owner_id=$1 AND m.project_id=$2 AND m.id=$3
        GROUP BY m.id,s.revision,t.revision,t.is_current,t.episode_id`,
        [owner, project, shot],
      );
      return result.rows[0];
    },
    async storyboards(
      owner: string,
      projectId: string,
      episode: string | null,
      limit: number,
      offset: number,
      includeParams: boolean,
    ) {
      const result = await pool.query<{ matches: boolean; board: unknown }>(
        `
      SELECT (s.id IS NOT NULL AND t.id IS NOT NULL AND t.is_current AND s.revision=m.shot_revision AND t.revision=m.set_revision
        AND (m.episode_id IS NULL OR t.episode_id=m.episode_id)) AS matches,
        m.fields || jsonb_build_object('id',m.id,'project_id',m.project_id,'episode_id',m.episode_id,
          'storyboard_version_id',m.version_id,'is_current_version',true,'sort_order',m.sort_order,
          'shot_number',m.shot_number,'created_at',to_char(m.created_at,'YYYY-MM-DD HH24:MI:SS'),
          'updated_at',to_char(m.updated_at,'YYYY-MM-DD HH24:MI:SS'),
          'gen_params',CASE WHEN $6::boolean THEN m.gen_params END) AS board
      FROM mio_legacy_storyboards m
      JOIN mio_drama_projects p ON p.id=m.project_id AND p.owner_id=m.owner_id AND p.status='active'
      LEFT JOIN mio_drama_shots s ON s.id=m.id AND s.owner_id=m.owner_id AND s.project_id=m.project_id AND s.set_id=m.set_id
      LEFT JOIN mio_drama_storyboard_sets t ON t.id=m.set_id AND t.owner_id=m.owner_id AND t.project_id=m.project_id
      WHERE m.owner_id=$1 AND m.project_id=$2 AND ($3::uuid IS NULL OR m.episode_id=$3)
      ORDER BY m.sort_order,m.shot_number,m.created_at,m.id LIMIT $4 OFFSET $5`,
        [owner, projectId, episode, limit, offset, includeParams],
      );
      return result.rows;
    },
    startEdit(owner: string, projectId: string, episodeId: string) {
      return transaction(pool, async (client) => {
        // The legacy route accepts pre-storyboarded states when visible shots
        // exist. Its empty body carries neither a revision nor a replay ID.
        const params = [owner, projectId, episodeId];
        // A statement waiting on the episode lock can still see pre-commit
        // metadata from its original snapshot. Read the joined view afterwards.
        const locked = await client.query<{ status: string }>(
          `SELECT e.status FROM mio_drama_episodes e
             JOIN mio_drama_projects p ON p.id=e.project_id AND p.owner_id=e.owner_id
             JOIN mio_legacy_episode_metadata m ON m.id=e.id AND m.project_id=e.project_id
             WHERE e.owner_id=$1 AND e.project_id=$2 AND e.id=$3 AND p.status='active'
             FOR UPDATE OF e`,
          params,
        );
        const current = locked.rows[0];
        if (!current) return;
        if (current.status !== 'editing' && current.status !== 'edited') {
          const result = await client.query(
            `
          UPDATE mio_drama_episodes e SET status='editing',revision=e.revision+1
          WHERE e.owner_id=$1 AND e.project_id=$2 AND e.id=$3 AND EXISTS(
            SELECT FROM mio_legacy_storyboards b
            JOIN mio_drama_storyboard_sets t ON t.id=b.set_id AND t.project_id=b.project_id AND t.owner_id=b.owner_id AND t.episode_id=b.episode_id AND t.is_current AND t.revision=b.set_revision
            JOIN mio_drama_shots s ON s.set_id=t.id AND s.id=b.id AND s.project_id=b.project_id AND s.owner_id=b.owner_id AND s.revision=b.shot_revision
            WHERE b.project_id=e.project_id AND b.owner_id=e.owner_id AND b.episode_id=e.id
          )`,
            params,
          );
          if (!result.rowCount) return current;
          const metadata = await client.query(
            "UPDATE mio_legacy_episode_metadata SET updated_at=clock_timestamp() AT TIME ZONE 'Asia/Shanghai' WHERE project_id=$1 AND id=$2",
            [projectId, episodeId],
          );
          if (metadata.rowCount !== 1) throw new Error('EPISODE_METADATA_MISSING');
        }
        const detail = (
          await client.query<{ status: string }>(episodeView + ' AND e.id=$3', params)
        ).rows[0];
        if (!detail) throw new Error('EPISODE_METADATA_MISSING');
        return detail;
      });
    },
    episodes(owner: string, projectId: string) {
      return pool.query(episodeView + ' ORDER BY e.episode_number,e.id', [owner, projectId]);
    },
    read(
      owner: string,
      id: string | null,
      type: string | null,
      search: string | null,
      limit: number,
      offset: number,
    ) {
      return pool.query<{ id: string; original: string | null; thumbnail: string | null }>(
        projects,
        [owner, id, type, search ? '%' + search + '%' : null, limit, offset],
      );
    },
  };
}
