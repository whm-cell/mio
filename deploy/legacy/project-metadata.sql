-- Run in the independent target after loading the native project tables.
-- Import one row per source project only. Do not include synthetic containers.
CREATE TABLE IF NOT EXISTS mio_legacy_project_metadata (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  data jsonb NOT NULL CHECK (
    jsonb_typeof(data) = 'object' AND data ? 'project_type'
    AND data->>'project_type' IN ('video', 'canvas')
  )
);

-- Preserve source timestamps and nulls absent from the native episode schema.
CREATE TABLE IF NOT EXISTS mio_legacy_episode_metadata (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES mio_legacy_project_metadata(id),
  created_at timestamp NOT NULL,
  updated_at timestamp NOT NULL,
  summary_null boolean NOT NULL,
  content_null boolean NOT NULL
);

-- Match an editor representation to a specific migrated revision. Never use a
-- previous representation to answer a read after the native draft changes.
CREATE TABLE IF NOT EXISTS mio_legacy_composition_metadata (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES mio_legacy_project_metadata(id),
  owner_id text NOT NULL,
  episode_id uuid,
  revision integer NOT NULL CHECK (revision > 0),
  editor jsonb NOT NULL CHECK (jsonb_typeof(editor) = 'object'),
  output_asset_id uuid,
  output_sha256 text CHECK (output_sha256 ~ '^[0-9a-f]{64}$'),
  CHECK ((output_asset_id IS NULL) = (output_sha256 IS NULL))
);
CREATE INDEX IF NOT EXISTS mio_legacy_compositions_project
  ON mio_legacy_composition_metadata(owner_id,project_id,episode_id);

-- Multiple source assets can reference the same verified storage object.
CREATE TABLE IF NOT EXISTS mio_legacy_asset_metadata (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  project_id uuid REFERENCES mio_legacy_project_metadata(id),
  asset_id uuid NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object')
);

-- Active records only. No graph, token or raw source data in this directory.
CREATE TABLE IF NOT EXISTS mio_legacy_canvas_directory (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  target_project uuid NOT NULL,
  project_id uuid CHECK (project_id = target_project),
  parent_canvas_id uuid,
  root_id uuid NOT NULL,
  creation_session_id uuid NOT NULL,
  title text NOT NULL,
  revision integer NOT NULL,
  sort_order bigint NOT NULL,
  engine text NOT NULL,
  engine_version text NOT NULL,
  schema_version integer NOT NULL,
  created_at timestamp NOT NULL,
  updated_at timestamp NOT NULL,
  verified boolean NOT NULL,
  -- Only the original input order for nodes split by the native importer.
  image_inputs jsonb CHECK (verified AND jsonb_typeof(image_inputs) = 'object' OR image_inputs IS NULL),
  empty_asset_nodes text[] CHECK (verified OR empty_asset_nodes IS NULL)
);
ALTER TABLE mio_legacy_canvas_directory ADD COLUMN IF NOT EXISTS empty_asset_nodes text[];
CREATE INDEX IF NOT EXISTS mio_legacy_canvas_owner
  ON mio_legacy_canvas_directory(owner_id,root_id);

-- Preserve the most recent legacy serialization and replay marker only.
CREATE TABLE IF NOT EXISTS mio_legacy_canvas_saves (
  id uuid PRIMARY KEY REFERENCES mio_legacy_canvas_directory(id),
  owner_id text NOT NULL,
  revision integer NOT NULL,
  save_id text,
  payload_hash text NOT NULL,
  document jsonb
);

-- Owner-only migration metadata. Never import tokens, provider URLs or keys.
CREATE TABLE IF NOT EXISTS mio_legacy_shared_canvases (
 canvas_id uuid PRIMARY KEY REFERENCES mio_legacy_canvas_directory(id),
 owner_id text NOT NULL
);
CREATE TABLE IF NOT EXISTS mio_legacy_catalog_version (
 id integer PRIMARY KEY CHECK(id=1), models_version integer NOT NULL CHECK(models_version>0)
);
CREATE TABLE IF NOT EXISTS mio_legacy_models (
 id uuid PRIMARY KEY, owner_id text NOT NULL, provider_id uuid NOT NULL,
 provider_name text NOT NULL, name text NOT NULL, model_id text NOT NULL, category text NOT NULL,
 description text, is_enabled boolean NOT NULL, is_default boolean NOT NULL,
 created_at text NOT NULL, provider_enabled boolean NOT NULL,
 generation_enabled boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS mio_legacy_models_owner ON mio_legacy_models(owner_id,category);

-- Private homepage reads from the frozen snapshot. No encrypted key or test result.
CREATE TABLE IF NOT EXISTS mio_legacy_providers (
 id uuid PRIMARY KEY,owner_id text NOT NULL,name text NOT NULL,
 base_url text CHECK(base_url ~ '^https://[a-zA-Z0-9./_-]+$'),
 credential_mode text,is_enabled boolean NOT NULL,default_image_watermark boolean NOT NULL,
 default_video_watermark boolean NOT NULL,created_at timestamp NOT NULL,updated_at timestamp NOT NULL
);
CREATE TABLE IF NOT EXISTS mio_legacy_notifications (
 id uuid PRIMARY KEY,owner_id text NOT NULL,type text NOT NULL,title text NOT NULL,
 content text,link text,is_read boolean NOT NULL,created_at timestamp NOT NULL
);
CREATE INDEX IF NOT EXISTS mio_legacy_notifications_owner ON mio_legacy_notifications(owner_id,created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS mio_legacy_announcements (
 id uuid PRIMARY KEY,title text NOT NULL,content text NOT NULL,announcement_type text,
 popup_enabled boolean NOT NULL,is_active boolean NOT NULL,published_at timestamp
);
CREATE TABLE IF NOT EXISTS mio_legacy_announcement_reads (
 owner_id text NOT NULL,announcement_id uuid NOT NULL REFERENCES mio_legacy_announcements(id),
 read_at timestamp NOT NULL DEFAULT (now() AT TIME ZONE 'Asia/Shanghai'),
 PRIMARY KEY(owner_id,announcement_id)
);

-- Frozen desktop rehearsal policy and owner balances. No subscription writes.
CREATE TABLE IF NOT EXISTS mio_legacy_storage_policy (
 id integer PRIMARY KEY CHECK(id=1), free_bytes bigint NOT NULL CHECK(free_bytes>0),
 desktop_bytes bigint NOT NULL CHECK(desktop_bytes>0),warning_bytes bigint NOT NULL CHECK(warning_bytes>=0),
 snapshot_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS mio_legacy_storage_usage (
 owner_id text PRIMARY KEY,extra_bytes bigint NOT NULL CHECK(extra_bytes>=0),
 used_bytes bigint NOT NULL CHECK(used_bytes>=0),reserved_bytes bigint NOT NULL CHECK(reserved_bytes>=0),
 object_count integer NOT NULL CHECK(object_count>=0),accounting_status text NOT NULL,
 reminder_version integer NOT NULL,acknowledged_version integer NOT NULL,
 desktop_quota_bytes bigint NOT NULL CHECK(desktop_quota_bytes>0),
 desktop_used_bytes bigint NOT NULL CHECK(desktop_used_bytes>=0),desktop_object_count integer NOT NULL,
 desktop_accounting_status text NOT NULL,desktop_sync_status text NOT NULL,
 desktop_last_reconciled_at timestamptz,desktop_last_synced_at timestamptz
);

-- Keep original null episode IDs. Recovery-only episodes are internal to Mio.
CREATE TABLE IF NOT EXISTS mio_legacy_storyboards (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES mio_legacy_project_metadata(id),
 owner_id text NOT NULL,episode_id uuid,version_id uuid,set_id uuid NOT NULL,
 shot_revision integer NOT NULL,set_revision integer NOT NULL,
 sort_order integer NOT NULL,shot_number integer NOT NULL,
 created_at timestamp NOT NULL,updated_at timestamp NOT NULL,
 fields jsonb NOT NULL CHECK(jsonb_typeof(fields)='object'),gen_params jsonb
);
CREATE INDEX IF NOT EXISTS mio_legacy_board_order ON mio_legacy_storyboards
 (owner_id,project_id,sort_order,shot_number,created_at,id);

-- NULL means the snapshot has not been reconciled. Zero means genuinely empty.
ALTER TABLE mio_legacy_storyboards ADD COLUMN IF NOT EXISTS candidate_count integer CHECK(candidate_count>=0);
CREATE TABLE IF NOT EXISTS mio_legacy_storyboard_candidates (
 id uuid PRIMARY KEY,owner_id text NOT NULL,project_id uuid NOT NULL,
 storyboard_id uuid NOT NULL REFERENCES mio_legacy_storyboards(id),
 asset_id uuid NOT NULL REFERENCES mio_legacy_asset_metadata(id),
 media_type text NOT NULL CHECK(media_type IN ('image','video')),
 is_finalized boolean NOT NULL,source text NOT NULL,created_at timestamp NOT NULL
);
CREATE INDEX IF NOT EXISTS mio_legacy_storyboard_media_order
 ON mio_legacy_storyboard_candidates(storyboard_id,is_finalized DESC,created_at DESC,id);
CREATE UNIQUE INDEX IF NOT EXISTS mio_legacy_storyboard_final
 ON mio_legacy_storyboard_candidates(storyboard_id) WHERE is_finalized;

-- A small set of legacy video records points at image thumbnails only.
-- Only explicitly audited rows may have no playable asset.
ALTER TABLE mio_legacy_storyboard_candidates ADD COLUMN IF NOT EXISTS unavailable_reason text;
ALTER TABLE mio_legacy_storyboard_candidates ALTER COLUMN asset_id DROP NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='mio_legacy_storyboard_candidates'::regclass
                  AND conname='legacy_candidate_availability') THEN
    ALTER TABLE mio_legacy_storyboard_candidates ADD CONSTRAINT legacy_candidate_availability
      CHECK ((asset_id IS NOT NULL AND unavailable_reason IS NULL) OR
        (asset_id IS NULL AND unavailable_reason IS NOT DISTINCT FROM 'legacy_video_image_only'
          AND media_type='video' AND source='storyboard-existing'));
  END IF;
END $$;

-- Measured offline against the immutable copy. Requests never start a decoder.
CREATE TABLE IF NOT EXISTS mio_legacy_media_info (
  sha256 text PRIMARY KEY CHECK(sha256 ~ '^[0-9a-f]{64}$'),
  content_type text NOT NULL, size_bytes bigint NOT NULL CHECK(size_bytes>0),
  source jsonb CHECK(jsonb_typeof(source)='object'),
  waveform jsonb NOT NULL CHECK(jsonb_typeof(waveform)='object' AND waveform ? 'status'
    AND waveform->>'status' IN ('ready','no_audio','unsupported','failed'))
);
