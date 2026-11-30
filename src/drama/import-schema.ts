/** Persistence shared by project imports and the episode-scoped storyboard lifecycle. */
export const importSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_drama_script_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL,
  project_id uuid NOT NULL, asset_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('upload','xlsx_import')),
  summary jsonb NOT NULL, import_order bigint GENERATED ALWAYS AS IDENTITY,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(owner_id,project_id,id),
  FOREIGN KEY(owner_id,project_id) REFERENCES mio_drama_projects(owner_id,id) ON DELETE CASCADE,
  FOREIGN KEY(owner_id,asset_id) REFERENCES mio_assets(owner_id,id)
);
CREATE INDEX IF NOT EXISTS mio_drama_script_sources_latest ON mio_drama_script_sources(project_id,import_order DESC);
CREATE INDEX IF NOT EXISTS mio_drama_script_sources_asset ON mio_drama_script_sources(owner_id,asset_id);
CREATE UNIQUE INDEX IF NOT EXISTS mio_drama_episodes_owner_project_id ON mio_drama_episodes(owner_id,project_id,id);
CREATE TABLE IF NOT EXISTS mio_drama_storyboard_sets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL, project_id uuid NOT NULL,
  episode_id uuid NOT NULL, source_id uuid,
  version integer NOT NULL CHECK(version>0), revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  is_current boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner_id,project_id,id), UNIQUE(episode_id,version),
  FOREIGN KEY(owner_id,project_id,episode_id)
    REFERENCES mio_drama_episodes(owner_id,project_id,id) ON DELETE CASCADE,
  FOREIGN KEY(owner_id,project_id,source_id) REFERENCES mio_drama_script_sources(owner_id,project_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS mio_drama_storyboard_current ON mio_drama_storyboard_sets(episode_id) WHERE is_current;
CREATE INDEX IF NOT EXISTS mio_drama_storyboard_sets_source ON mio_drama_storyboard_sets(source_id);
CREATE TABLE IF NOT EXISTS mio_drama_shots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL, project_id uuid NOT NULL,
  set_id uuid NOT NULL, sort_order integer NOT NULL CHECK(sort_order>=0),
  shot_number integer NOT NULL CHECK(shot_number>0), description text NOT NULL,
  framing text NOT NULL, camera_motion text NOT NULL, angle text NOT NULL, composition text NOT NULL,
  lighting text NOT NULL, ambient_sound text NOT NULL, dialogues jsonb NOT NULL,
  duration_seconds integer NOT NULL CHECK(duration_seconds BETWEEN 4 AND 15),
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  UNIQUE(set_id,sort_order), UNIQUE(set_id,shot_number),
  FOREIGN KEY(owner_id,project_id,set_id) REFERENCES mio_drama_storyboard_sets(owner_id,project_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mio_drama_shots_owner ON mio_drama_shots(owner_id,id);
`;
