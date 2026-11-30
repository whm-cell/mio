import type { Pool } from 'pg';

/**
 * Drama business tables live beside the shared asset domain. Media is referenced by
 * `assetId`; each committed selection additionally holds a library reference.
 * Composite (id, owner) keys keep every child relation owner-safe, not only project-scoped.
 */
export const dramaSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_drama_projects (
  id uuid PRIMARY KEY, owner_id text NOT NULL,
  name text NOT NULL, name_key text NOT NULL,
  description text NOT NULL DEFAULT '',
  cover_asset_id uuid,
  aspect_ratio text NOT NULL DEFAULT '16:9',
  visual_style jsonb NOT NULL DEFAULT '{}'::jsonb,
  creation_mode text NOT NULL DEFAULT 'dialogue'
    CHECK (creation_mode IN ('dialogue','narration')),
  language text NOT NULL DEFAULT 'zh-CN',
  notes text NOT NULL DEFAULT '',
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,owner_id)
);
CREATE INDEX IF NOT EXISTS mio_drama_projects_page
  ON mio_drama_projects(owner_id,sequence) WHERE archived_at IS NULL;
CREATE TABLE IF NOT EXISTS mio_drama_episodes (
  id uuid PRIMARY KEY, project_id uuid NOT NULL, owner_id text NOT NULL,
  number integer NOT NULL CHECK (number > 0),
  title text NOT NULL DEFAULT '', summary text NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','scripted','extracted','storyboarded','editing','edited')),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,owner_id), UNIQUE(project_id,number),
  FOREIGN KEY(project_id,owner_id) REFERENCES mio_drama_projects(id,owner_id)
);
CREATE INDEX IF NOT EXISTS mio_drama_episodes_page
  ON mio_drama_episodes(project_id,sequence);
CREATE TABLE IF NOT EXISTS mio_drama_subjects (
  id uuid PRIMARY KEY, project_id uuid NOT NULL, owner_id text NOT NULL,
  type text NOT NULL CHECK (type IN ('character','scene','prop')),
  name text NOT NULL, name_key text NOT NULL,
  description text NOT NULL DEFAULT '',
  fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  primary_candidate_id uuid,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,owner_id), UNIQUE(project_id,type,name_key),
  FOREIGN KEY(project_id,owner_id) REFERENCES mio_drama_projects(id,owner_id)
);
CREATE INDEX IF NOT EXISTS mio_drama_subjects_page
  ON mio_drama_subjects(project_id,type,sequence);
CREATE TABLE IF NOT EXISTS mio_drama_episode_subjects (
  episode_id uuid NOT NULL, subject_id uuid NOT NULL, owner_id text NOT NULL,
  PRIMARY KEY(episode_id,subject_id),
  FOREIGN KEY(episode_id,owner_id) REFERENCES mio_drama_episodes(id,owner_id) ON DELETE CASCADE,
  FOREIGN KEY(subject_id,owner_id) REFERENCES mio_drama_subjects(id,owner_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mio_drama_episode_subjects_owner
  ON mio_drama_episode_subjects(owner_id,subject_id);
CREATE TABLE IF NOT EXISTS mio_drama_subject_candidates (
  id uuid PRIMARY KEY, subject_id uuid NOT NULL, owner_id text NOT NULL,
  asset_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('generated','upload','history','library')),
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,subject_id,owner_id),
  FOREIGN KEY(subject_id,owner_id) REFERENCES mio_drama_subjects(id,owner_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mio_drama_subject_candidates_page
  ON mio_drama_subject_candidates(subject_id,sequence);
CREATE TABLE IF NOT EXISTS mio_drama_subject_references (
  subject_id uuid NOT NULL, owner_id text NOT NULL, asset_id uuid NOT NULL, ordinal integer NOT NULL,
  PRIMARY KEY(subject_id,asset_id),
  FOREIGN KEY(subject_id,owner_id) REFERENCES mio_drama_subjects(id,owner_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS mio_drama_storyboard_sets (
  id uuid PRIMARY KEY, episode_id uuid NOT NULL, project_id uuid NOT NULL, owner_id text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','restore')),
  is_current boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,owner_id), UNIQUE(episode_id,version),
  FOREIGN KEY(episode_id,owner_id) REFERENCES mio_drama_episodes(id,owner_id),
  FOREIGN KEY(project_id,owner_id) REFERENCES mio_drama_projects(id,owner_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS mio_drama_storyboard_current
  ON mio_drama_storyboard_sets(episode_id) WHERE is_current;
CREATE INDEX IF NOT EXISTS mio_drama_storyboard_versions
  ON mio_drama_storyboard_sets(episode_id,version DESC);
CREATE TABLE IF NOT EXISTS mio_drama_shots (
  id uuid PRIMARY KEY, set_id uuid NOT NULL, owner_id text NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  content jsonb NOT NULL DEFAULT '{}'::jsonb,
  primary_image_candidate_id uuid, primary_video_candidate_id uuid,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,owner_id), UNIQUE(set_id,ordinal) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY(set_id,owner_id) REFERENCES mio_drama_storyboard_sets(id,owner_id)
);
CREATE INDEX IF NOT EXISTS mio_drama_shots_page ON mio_drama_shots(set_id,ordinal);
CREATE TABLE IF NOT EXISTS mio_drama_shot_subjects (
  shot_id uuid NOT NULL, subject_id uuid NOT NULL, owner_id text NOT NULL,
  role text NOT NULL DEFAULT 'appearance',
  PRIMARY KEY(shot_id,subject_id,role),
  FOREIGN KEY(shot_id,owner_id) REFERENCES mio_drama_shots(id,owner_id) ON DELETE CASCADE,
  FOREIGN KEY(subject_id,owner_id) REFERENCES mio_drama_subjects(id,owner_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS mio_drama_shot_candidates (
  id uuid PRIMARY KEY, shot_id uuid NOT NULL, owner_id text NOT NULL,
  media_type text NOT NULL CHECK (media_type IN ('image','video')),
  asset_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('generated','upload','history','library')),
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,shot_id,owner_id),
  FOREIGN KEY(shot_id,owner_id) REFERENCES mio_drama_shots(id,owner_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mio_drama_shot_candidates_page
  ON mio_drama_shot_candidates(shot_id,sequence);
CREATE TABLE IF NOT EXISTS mio_drama_requests (
  owner_id text NOT NULL, operation text NOT NULL, request_id uuid NOT NULL,
  input_hash text NOT NULL CHECK(input_hash ~ '^[0-9a-f]{64}$'), response_body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner_id,operation,request_id)
);
`;

export async function checkDramaSchema(database: Pick<Pool, 'query'>): Promise<void> {
  await database.query(
    'SELECT id,owner_id,name,revision,archived_at FROM mio_drama_projects LIMIT 0',
  );
  await database.query(
    'SELECT id,project_id,owner_id,number,status,revision FROM mio_drama_episodes LIMIT 0',
  );
  await database.query(
    'SELECT id,project_id,owner_id,type,name,primary_candidate_id,revision FROM mio_drama_subjects LIMIT 0',
  );
  await database.query(
    'SELECT episode_id,subject_id,owner_id FROM mio_drama_episode_subjects LIMIT 0',
  );
  await database.query(
    'SELECT id,subject_id,owner_id,asset_id,source FROM mio_drama_subject_candidates LIMIT 0',
  );
  await database.query(
    'SELECT subject_id,owner_id,asset_id,ordinal FROM mio_drama_subject_references LIMIT 0',
  );
  await database.query(
    'SELECT id,episode_id,project_id,owner_id,version,is_current FROM mio_drama_storyboard_sets LIMIT 0',
  );
  await database.query(
    'SELECT id,set_id,owner_id,ordinal,primary_image_candidate_id,revision FROM mio_drama_shots LIMIT 0',
  );
  await database.query(
    'SELECT shot_id,subject_id,owner_id,role FROM mio_drama_shot_subjects LIMIT 0',
  );
  await database.query(
    'SELECT id,shot_id,owner_id,media_type,asset_id,source FROM mio_drama_shot_candidates LIMIT 0',
  );
  await database.query('SELECT owner_id,operation,request_id FROM mio_drama_requests LIMIT 0');
}
