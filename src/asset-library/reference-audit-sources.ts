import { dramaPositionsSQL, dramaPositionTables } from './drama-positions.ts';

// The timestamp is the transaction's deletion timestamp, not evidence of a complete
// historical tree. Earlier independently deleted children must not be reconstructed.
const personalRecycleTree = `WITH RECURSIVE tree(batch_id,owner_id,folder_id,deleted_at) AS (
  SELECT b.id,b.owner_id,f.id,b.deleted_at FROM mio_personal_recycle_batches b
  JOIN mio_personal_folders f ON f.id=b.root_folder_id AND f.owner_id=b.owner_id AND f.deleted_at=b.deleted_at
  WHERE b.kind='folder' AND (b.state='emptying' OR (b.state='open' AND b.expires_at>transaction_timestamp()))
  UNION
  SELECT t.batch_id,t.owner_id,f.id,t.deleted_at FROM tree t JOIN mio_personal_folders f
    ON f.parent_id=t.folder_id AND f.owner_id=t.owner_id AND f.deleted_at=t.deleted_at
)`;

// Expired open batches still require reconciliation before their lifecycle can safely finish.
const personalRecycleDiagnosticTree = personalRecycleTree.replace(
  "(b.state='emptying' OR (b.state='open' AND b.expires_at>transaction_timestamp()))",
  "b.state IN ('open','emptying')",
);

/** Actual persisted positions, including retained versions and archived works. No release policy. */
export const referenceAuditSources = [
  {
    name: 'drama',
    category: 'business',
    tables: dramaPositionTables,
    sql:
      'SELECT asset_id,owner_id,kind,resource_id,position_key FROM (' +
      dramaPositionsSQL +
      ') positions',
  },
  {
    name: 'history',
    category: 'history',
    tables: ['mio_library_history'],
    sql: `SELECT asset_id,owner_id,NULL::text AS kind,id::text AS resource_id,''::text AS position_key
      FROM mio_library_history WHERE deleted_at IS NULL`,
  },
  {
    name: 'personal',
    category: 'personal',
    tables: ['mio_personal_items'],
    sql: `SELECT asset_id,owner_id,'personal-library-item'::text AS kind,id::text AS resource_id,'source'::text AS position_key
      FROM mio_personal_items WHERE deleted_at IS NULL`,
  },
  {
    name: 'canvas',
    category: 'canvas',
    tables: ['mio_canvas_results', 'mio_canvas_nodes', 'mio_canvases', 'mio_canvas_projects'],
    sql: `SELECT r.asset_id,r.owner_id,'canvas-result'::text AS kind,r.canvas_id::text AS resource_id,r.id::text AS position_key
      FROM mio_canvas_results r JOIN mio_canvas_nodes n ON n.instance_id=r.node_instance_id AND n.canvas_id=r.canvas_id AND n.owner_id=r.owner_id
      JOIN mio_canvases c ON c.id=r.canvas_id AND c.owner_id=r.owner_id
      JOIN mio_canvas_projects p ON p.id=c.project_id AND p.owner_id=c.owner_id
      WHERE n.active AND r.asset_id IS NOT NULL`,
  },
  {
    name: 'materials',
    category: 'materials',
    tables: ['mio_materials'],
    sql: `SELECT source_asset_id AS asset_id,owner_id,'material'::text AS kind,id::text AS resource_id,'source'::text AS position_key
      FROM mio_materials WHERE source_asset_id IS NOT NULL AND state<>'deleted'`,
  },
  {
    name: 'recycle',
    category: 'recycle',
    tables: [
      'mio_library_recycle_batches',
      'mio_library_recycle_batch_items',
      'mio_library_history',
    ],
    sql: `SELECT DISTINCT h.asset_id,b.owner_id,NULL::text AS kind,b.id::text AS resource_id,''::text AS position_key
      FROM mio_library_recycle_batches b JOIN mio_library_recycle_batch_items m ON m.batch_id=b.id AND m.owner_id=b.owner_id
      JOIN mio_library_history h ON h.id=m.history_id AND h.owner_id=b.owner_id
      WHERE (b.state='emptying' OR (b.state='open' AND b.expires_at>transaction_timestamp()))
      UNION SELECT h.asset_id,b.owner_id,NULL::text,b.id::text,''::text
      FROM mio_library_recycle_batches b JOIN mio_library_history h ON h.id=b.history_id AND h.owner_id=b.owner_id
      WHERE (b.state='emptying' OR (b.state='open' AND b.expires_at>transaction_timestamp()))`,
  },
  {
    name: 'personal-recycle',
    category: 'recycle',
    tables: [
      'mio_personal_recycle_batches',
      'mio_personal_recycle_folders',
      'mio_personal_recycle_items',
      'mio_personal_folders',
      'mio_personal_items',
    ],
    // Retain both frozen and current identities on disagreement. This observes roots,
    // but does not certify membership, ownership, reference completeness or deletion safety.
    sql: `SELECT DISTINCT frozen.asset_id,b.owner_id,NULL::text AS kind,b.id::text AS resource_id,''::text AS position_key
      FROM mio_personal_recycle_batches b JOIN LATERAL (
        SELECT m.asset_id FROM mio_personal_recycle_items m WHERE m.batch_id=b.id
        UNION SELECT i.asset_id FROM mio_personal_recycle_items m
          JOIN mio_personal_items i ON i.id=m.item_id WHERE m.batch_id=b.id
        UNION SELECT i.asset_id FROM mio_personal_items i WHERE i.id=b.root_item_id
      ) frozen ON true WHERE (b.state='emptying' OR (b.state='open' AND b.expires_at>transaction_timestamp()))`,
  },
  {
    name: 'personal-recycle-reconstructed',
    category: 'recycle',
    tables: ['mio_personal_recycle_batches', 'mio_personal_folders', 'mio_personal_items'],
    sql: `${personalRecycleTree}
      SELECT DISTINCT i.asset_id,t.owner_id,NULL::text AS kind,t.batch_id::text AS resource_id,''::text AS position_key
      FROM tree t JOIN mio_personal_items i ON i.folder_id=t.folder_id
        AND i.owner_id=t.owner_id AND i.deleted_at=t.deleted_at`,
  },
  {
    name: 'image',
    category: 'tasks',
    tables: ['mio_image_jobs'],
    sql: `SELECT (i.value->>'assetId')::uuid AS asset_id,j.owner_id,'image-generation-task'::text AS kind,j.id::text AS resource_id,i.position_key
      FROM mio_image_jobs j CROSS JOIN LATERAL (
        SELECT value,'image:'||(ordinality-1)::text AS position_key FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(j.command->'input'->'images')='array' THEN j.command->'input'->'images' ELSE '[]'::jsonb END) WITH ORDINALITY
        UNION ALL SELECT j.command->'input'->'image','image:0' WHERE j.command->'input'->'image' IS NOT NULL
        UNION ALL SELECT j.command->'input'->'mask','mask' WHERE j.command->'input'->'mask' IS NOT NULL
      ) i WHERE (j.state IN ('accepted','submitted','processing','materializing','unknown','partial','materialization_failed')
        OR (j.state='failed' AND (j.upstream_task_id IS NOT NULL OR j.error_code='IMAGE_QUERY_LIMIT')))
        AND (i.value->>'assetId') ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'`,
  },
  {
    name: 'video',
    category: 'tasks',
    tables: ['mio_video_jobs'],
    sql: `SELECT (i.value->>'assetId')::uuid AS asset_id,j.owner_id,'video-generation-task'::text AS kind,j.id::text AS resource_id,
      'input:'||(i.ordinality-1)::text AS position_key FROM mio_video_jobs j CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(j.command->'inputSnapshot')='array' THEN j.command->'inputSnapshot' ELSE '[]'::jsonb END) WITH ORDINALITY i(value,ordinality)
      WHERE (j.state IN ('accepted','submitted','processing','materializing','unknown','partial','materialization_failed') OR (j.state='failed' AND j.error_code IS DISTINCT FROM 'VIDEO_UPSTREAM_FAILED'))
        AND (i.value->>'assetId') ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'`,
  },
  {
    name: 'canvas-intents',
    category: 'tasks',
    tables: ['mio_canvas_image_executions'],
    sql: `SELECT (i.value->>'assetId')::uuid AS asset_id,j.owner_id,'canvas-image-execution-input'::text AS kind,j.id::text AS resource_id,
      'image:'||(i.ordinality-1)::text AS position_key FROM mio_canvas_image_executions j CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(j.input_snapshot->'originals')='array' THEN j.input_snapshot->'originals' ELSE '[]'::jsonb END) WITH ORDINALITY i(value,ordinality)
      WHERE j.admitted_job_id IS NULL AND (i.value->>'assetId') ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'`,
  },
  {
    name: 'compute',
    category: 'tasks',
    tables: ['mio_compute_jobs'],
    sql: `SELECT input_asset_id AS asset_id,owner_id,'compute-task'::text AS kind,id::text AS resource_id,'input'::text AS position_key
      FROM mio_compute_jobs WHERE state IN ('accepted','queued','running')`,
  },
  {
    name: 'media',
    category: 'tasks',
    tables: ['mio_media_jobs'],
    sql: `SELECT (i.value->>'assetId')::uuid AS asset_id,j.owner_id,'media-task'::text AS kind,j.id::text AS resource_id,
      'input:'||(i.ordinality-1)::text AS position_key FROM mio_media_jobs j
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(j.inputs)='array' THEN j.inputs ELSE '[]'::jsonb END)
        WITH ORDINALITY i(value,ordinality)
      WHERE j.state NOT IN ('succeeded','failed','cancelled') AND (i.value->>'assetId') ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'`,
  },
  {
    name: 'derivative-intents',
    category: 'tasks',
    tables: ['mio_asset_derivative_intents'],
    sql: `SELECT asset_id,owner_id,'asset-derivative-intent'::text AS kind,asset_id::text AS resource_id,profile::text AS position_key
      FROM mio_asset_derivative_intents WHERE job_id IS NULL AND error_code IS NULL`,
  },
] as const;

export type ReferenceAuditCategory =
  'history' | 'personal' | 'business' | 'canvas' | 'materials' | 'recycle' | 'tasks';

/** Unclassified/stale references remain observed holds; these sets never authorize release. */
export const referenceAuditKinds = {
  business: [
    'conversation-image',
    'profile-avatar',
    'audio-output',
    'voice-preview',
    'drama-project-cover',
    'drama-subject-candidate',
    'drama-subject-final',
    'drama-subject-reference',
    'drama-shot-candidate',
    'drama-shot-image-final',
    'drama-shot-video-final',
  ],
  tasks: [
    'image-generation-task',
    'video-generation-task',
    'compute-task',
    'media-task',
    'audio-clone-input',
    'canvas-image-execution-input',
    'asset-derivative-intent',
  ],
  canvas: ['canvas-result'],
  personal: ['personal-library-item'],
  materials: ['material'],
} as const;

// Legacy history batches may store only the root. Match restore/finalize's root-plus-members view.
// Overdue open batches remain diagnostic inputs because corruption can block their finalization.
const historyRecycleMembers = `WITH members AS (
  SELECT b.id AS batch_id,b.owner_id,b.deleted_at,b.history_id,b.owner_id AS member_owner
  FROM mio_library_recycle_batches b WHERE b.state IN ('open','emptying')
  UNION
  SELECT b.id,b.owner_id,b.deleted_at,m.history_id,m.owner_id
  FROM mio_library_recycle_batches b JOIN mio_library_recycle_batch_items m ON m.batch_id=b.id
  WHERE b.state IN ('open','emptying')
)`;

/** Detect inconsistent recycle records and skipped JSON identities without repairing them. */
export const referenceAuditChecks = [
  {
    name: 'history-recycle-member-mismatch',
    table: 'mio_library_recycle_batches',
    sql: `${historyRecycleMembers}
      SELECT count(*)::text AS n FROM members m LEFT JOIN mio_library_history h ON h.id=m.history_id
      WHERE m.member_owner IS DISTINCT FROM m.owner_id OR h.owner_id IS DISTINCT FROM m.owner_id
        OR h.deleted_at IS DISTINCT FROM m.deleted_at`,
  },
  {
    name: 'history-recycle-output-mismatch',
    table: 'mio_library_recycle_batches',
    sql: `${historyRecycleMembers}
      SELECT count(*)::text AS n FROM members m JOIN mio_library_history h ON h.id=m.history_id
      LEFT JOIN mio_library_outputs o ON o.id=h.output_id
      WHERE o.owner_id IS DISTINCT FROM m.owner_id OR o.asset_id IS DISTINCT FROM h.asset_id`,
  },
  {
    name: 'history-recycle-overlapping-members',
    table: 'mio_library_recycle_batches',
    sql: `${historyRecycleMembers}
      SELECT count(*)::text AS n FROM (
        SELECT history_id FROM members GROUP BY history_id HAVING count(DISTINCT batch_id)>1
      ) overlap_groups`,
  },
  {
    name: 'personal-recycle-missing-tree-members',
    table: 'mio_personal_recycle_batches',
    sql: `${personalRecycleDiagnosticTree}
      SELECT count(*)::text AS n FROM (
        SELECT t.batch_id,t.folder_id AS member_id,'folder'::text AS kind FROM tree t
        WHERE NOT EXISTS (SELECT 1 FROM mio_personal_recycle_folders m
          WHERE m.batch_id=t.batch_id AND m.owner_id=t.owner_id AND m.folder_id=t.folder_id)
        UNION ALL
        SELECT t.batch_id,i.id,'file' FROM tree t JOIN mio_personal_items i
          ON i.folder_id=t.folder_id AND i.owner_id=t.owner_id AND i.deleted_at=t.deleted_at
        WHERE NOT EXISTS (SELECT 1 FROM mio_personal_recycle_items m
          WHERE m.batch_id=t.batch_id AND m.owner_id=t.owner_id AND m.item_id=i.id)
      ) missing`,
  },
  {
    name: 'personal-recycle-active-descendants',
    table: 'mio_personal_recycle_batches',
    sql: `${personalRecycleDiagnosticTree}
      SELECT count(*)::text AS n FROM (
        SELECT t.batch_id,f.id,'folder'::text AS kind FROM tree t JOIN mio_personal_folders f
          ON f.parent_id=t.folder_id AND f.owner_id=t.owner_id AND f.deleted_at IS NULL
        UNION ALL
        SELECT t.batch_id,i.id,'file' FROM tree t JOIN mio_personal_items i
          ON i.folder_id=t.folder_id AND i.owner_id=t.owner_id AND i.deleted_at IS NULL
      ) active`,
  },
  {
    name: 'personal-recycle-tree-invalid',
    table: 'mio_personal_recycle_batches',
    sql: `SELECT count(*)::text AS n FROM mio_personal_recycle_batches b
    WHERE b.state IN ('open','emptying') AND (
      (b.kind='file' AND (
        NOT EXISTS (SELECT 1 FROM mio_personal_recycle_items i WHERE i.batch_id=b.id
          AND i.owner_id=b.owner_id AND i.item_id=b.root_item_id AND i.folder_id IS NOT DISTINCT FROM b.original_parent_id)
        OR EXISTS (SELECT 1 FROM mio_personal_recycle_items i WHERE i.batch_id=b.id AND i.item_id<>b.root_item_id)
        OR EXISTS (SELECT 1 FROM mio_personal_recycle_folders f WHERE f.batch_id=b.id)))
      OR (b.kind='folder' AND (
        NOT EXISTS (SELECT 1 FROM mio_personal_recycle_folders f WHERE f.batch_id=b.id
          AND f.owner_id=b.owner_id AND f.folder_id=b.root_folder_id AND f.parent_id IS NOT DISTINCT FROM b.original_parent_id
          AND ((b.original_parent_id IS NULL AND f.display_depth=2) OR (b.original_parent_id IS NOT NULL AND f.display_depth>=3)))
        OR EXISTS (SELECT 1 FROM mio_personal_recycle_folders root JOIN mio_personal_recycle_folders p
          ON p.batch_id=root.batch_id AND p.folder_id=root.parent_id
          WHERE root.batch_id=b.id AND root.folder_id=b.root_folder_id)
        OR EXISTS (SELECT 1 FROM mio_personal_recycle_folders f WHERE f.batch_id=b.id
          AND f.folder_id<>b.root_folder_id AND NOT EXISTS (SELECT 1 FROM mio_personal_recycle_folders p
            WHERE p.batch_id=b.id AND p.owner_id=b.owner_id AND p.folder_id=f.parent_id AND p.display_depth=f.display_depth-1))
        OR EXISTS (SELECT 1 FROM mio_personal_recycle_items i WHERE i.batch_id=b.id
          AND NOT EXISTS (SELECT 1 FROM mio_personal_recycle_folders f WHERE f.batch_id=b.id
            AND f.owner_id=b.owner_id AND f.folder_id=i.folder_id)))))`,
  },
  {
    name: 'personal-recycle-missing-root',
    table: 'mio_personal_recycle_batches',
    sql: `SELECT count(*)::text AS n FROM mio_personal_recycle_batches b
    WHERE b.state IN ('open','emptying') AND (
      (b.kind='file' AND NOT EXISTS (SELECT 1 FROM mio_personal_recycle_items i
        WHERE i.batch_id=b.id AND i.owner_id=b.owner_id AND i.item_id=b.root_item_id))
      OR (b.kind='folder' AND NOT EXISTS (SELECT 1 FROM mio_personal_recycle_folders f
        WHERE f.batch_id=b.id AND f.owner_id=b.owner_id AND f.folder_id=b.root_folder_id)))`,
  },
  {
    name: 'personal-recycle-item-mismatch',
    table: 'mio_personal_recycle_batches',
    sql: `SELECT count(*)::text AS n FROM mio_personal_recycle_batches b
    JOIN mio_personal_recycle_items m ON m.batch_id=b.id
    LEFT JOIN mio_personal_items i ON i.id=m.item_id AND i.owner_id=b.owner_id
    WHERE b.state IN ('open','emptying') AND (
      m.owner_id IS DISTINCT FROM b.owner_id OR i.id IS NULL OR i.deleted_at IS DISTINCT FROM b.deleted_at
      OR i.asset_id IS DISTINCT FROM m.asset_id OR i.folder_id IS DISTINCT FROM m.folder_id
      OR i.name IS DISTINCT FROM m.name OR i.name_key IS DISTINCT FROM m.name_key)`,
  },
  {
    name: 'personal-recycle-folder-mismatch',
    table: 'mio_personal_recycle_batches',
    sql: `SELECT count(*)::text AS n FROM mio_personal_recycle_batches b
    JOIN mio_personal_recycle_folders m ON m.batch_id=b.id
    LEFT JOIN mio_personal_folders f ON f.id=m.folder_id AND f.owner_id=b.owner_id
    WHERE b.state IN ('open','emptying') AND (
      m.owner_id IS DISTINCT FROM b.owner_id OR f.id IS NULL OR f.deleted_at IS DISTINCT FROM b.deleted_at
      OR f.parent_id IS DISTINCT FROM m.parent_id OR f.name IS DISTINCT FROM m.name
      OR f.name_key IS DISTINCT FROM m.name_key OR f.display_depth IS DISTINCT FROM m.display_depth)`,
  },
  {
    name: 'personal-recycle-without-personal-hold',
    table: 'mio_personal_recycle_batches',
    sql: `SELECT count(*)::text AS n FROM mio_personal_recycle_batches b
    JOIN mio_personal_recycle_items m ON m.batch_id=b.id
    WHERE b.state IN ('open','emptying') AND NOT EXISTS (
      SELECT 1 FROM mio_library_references r WHERE r.owner_id=b.owner_id AND r.asset_id=m.asset_id
        AND r.consumer_kind='personal-library-item' AND r.resource_id=m.item_id::text AND r.position_key='source')`,
  },
  {
    name: 'personal-recycle-overlapping-members',
    table: 'mio_personal_recycle_batches',
    sql: `SELECT count(*)::text AS n FROM (
      SELECT kind,id FROM (
        SELECT b.id AS batch_id,'file'::text AS kind,b.root_item_id AS id FROM mio_personal_recycle_batches b
          WHERE b.state IN ('open','emptying') AND b.root_item_id IS NOT NULL
        UNION SELECT b.id,'folder',b.root_folder_id FROM mio_personal_recycle_batches b
          WHERE b.state IN ('open','emptying') AND b.root_folder_id IS NOT NULL
        UNION SELECT b.id,'file',m.item_id FROM mio_personal_recycle_batches b
          JOIN mio_personal_recycle_items m ON m.batch_id=b.id
          WHERE b.state IN ('open','emptying')
        UNION SELECT b.id,'folder',m.folder_id FROM mio_personal_recycle_batches b
          JOIN mio_personal_recycle_folders m ON m.batch_id=b.id
          WHERE b.state IN ('open','emptying')
      ) members GROUP BY kind,id HAVING count(*)>1
    ) overlap_groups`,
  },
  {
    name: 'image-state',
    table: 'mio_image_jobs',
    sql: `SELECT count(*)::text AS n FROM mio_image_jobs WHERE state NOT IN
    ('accepted','submitted','processing','materializing','completed','partial','materialization_failed','unknown','failed','rejected')`,
  },
  {
    name: 'video-state',
    table: 'mio_video_jobs',
    sql: `SELECT count(*)::text AS n FROM mio_video_jobs WHERE state NOT IN
    ('accepted','submitted','processing','materializing','completed','partial','materialization_failed','unknown','failed','rejected','cancelled')`,
  },
  {
    name: 'compute-state',
    table: 'mio_compute_jobs',
    sql: `SELECT count(*)::text AS n FROM mio_compute_jobs WHERE state NOT IN
    ('accepted','queued','running','succeeded','failed')`,
  },
  {
    name: 'media-state',
    table: 'mio_media_jobs',
    sql: `SELECT count(*)::text AS n FROM mio_media_jobs WHERE state NOT IN
    ('accepted','queued','running','reconciling','cancel_requested','succeeded','failed','cancelled')`,
  },
  {
    name: 'media-input-shape',
    table: 'mio_media_jobs',
    sql: `SELECT count(*)::text AS n FROM mio_media_jobs j
    WHERE state NOT IN ('succeeded','failed','cancelled') AND (
      jsonb_typeof(inputs) IS DISTINCT FROM 'array' OR jsonb_array_length(CASE WHEN jsonb_typeof(inputs)='array' THEN inputs ELSE '[]'::jsonb END)=0
      OR EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(inputs)='array' THEN inputs ELSE '[]'::jsonb END) i
        WHERE coalesce(i->>'assetId','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'))`,
  },
  {
    name: 'video-input-shape',
    table: 'mio_video_jobs',
    sql: `SELECT count(*)::text AS n FROM mio_video_jobs j
    WHERE (state IN ('accepted','submitted','processing','materializing','unknown','partial','materialization_failed') OR (state='failed' AND error_code IS DISTINCT FROM 'VIDEO_UPSTREAM_FAILED'))
    AND (jsonb_typeof(command->'inputSnapshot') IS DISTINCT FROM 'array'
      OR EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(command->'inputSnapshot')='array' THEN command->'inputSnapshot' ELSE '[]'::jsonb END) i
        WHERE coalesce(i->>'assetId','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'))`,
  },
  {
    name: 'canvas-intent-input-shape',
    table: 'mio_canvas_image_executions',
    sql: `SELECT count(*)::text AS n FROM mio_canvas_image_executions j
    WHERE admitted_job_id IS NULL AND (jsonb_typeof(input_snapshot->'originals') IS DISTINCT FROM 'array'
      OR EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(input_snapshot->'originals')='array' THEN input_snapshot->'originals' ELSE '[]'::jsonb END) i
        WHERE coalesce(i->>'assetId','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'))`,
  },
  {
    name: 'image-input-shape',
    table: 'mio_image_jobs',
    sql: `SELECT count(*)::text AS n FROM mio_image_jobs j
    WHERE (state IN ('accepted','submitted','processing','materializing','unknown','partial','materialization_failed')
      OR (state='failed' AND (upstream_task_id IS NOT NULL OR error_code='IMAGE_QUERY_LIMIT'))) AND (
      jsonb_typeof(command->'input') IS DISTINCT FROM 'object'
      OR (command->'input' ? 'images' AND jsonb_typeof(command->'input'->'images') IS DISTINCT FROM 'array')
      OR (command->'input' ? 'image' AND command->'input' ? 'images')
      OR EXISTS(SELECT 1 FROM (
        SELECT value FROM jsonb_array_elements(CASE WHEN jsonb_typeof(command->'input'->'images')='array' THEN command->'input'->'images' ELSE '[]'::jsonb END)
        UNION ALL SELECT command->'input'->'image' WHERE command->'input' ? 'image'
        UNION ALL SELECT command->'input'->'mask' WHERE command->'input' ? 'mask'
      ) i WHERE coalesce(value->>'assetId','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'))`,
  },
] as const;
