/** D3 tables share the asset database and the project's owner/closure fence. */
export const subjectSchemaSQL = `
CREATE UNIQUE INDEX IF NOT EXISTS mio_drama_episode_identity ON mio_drama_episodes(owner_id,project_id,id);
CREATE TABLE IF NOT EXISTS mio_drama_subjects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL, project_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('character','scene','prop')),
  name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 100), description text NOT NULL DEFAULT '',
  attributes jsonb NOT NULL DEFAULT '{}', display_prompt text NOT NULL DEFAULT '',
  art_style text NOT NULL DEFAULT '', constraint_text text NOT NULL DEFAULT '',
  generation_mode text NOT NULL DEFAULT 'single' CHECK(generation_mode IN ('single','three_view')),
  voice_ref uuid, material_id uuid, primary_candidate_id uuid,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  CHECK(kind='character' OR (voice_ref IS NULL AND material_id IS NULL)),
  FOREIGN KEY(owner_id,project_id) REFERENCES mio_drama_projects(owner_id,id) ON DELETE CASCADE,
  UNIQUE(owner_id,project_id,id), UNIQUE(project_id,kind,name)
);
CREATE TABLE IF NOT EXISTS mio_drama_episode_subjects (
  owner_id text NOT NULL, project_id uuid NOT NULL, episode_id uuid NOT NULL, subject_id uuid NOT NULL,
  PRIMARY KEY(episode_id,subject_id),
  FOREIGN KEY(owner_id,project_id,episode_id) REFERENCES mio_drama_episodes(owner_id,project_id,id) ON DELETE CASCADE,
  FOREIGN KEY(owner_id,project_id,subject_id) REFERENCES mio_drama_subjects(owner_id,project_id,id) ON DELETE CASCADE
);
ALTER TABLE mio_drama_subjects ADD COLUMN IF NOT EXISTS extraction jsonb NOT NULL DEFAULT '{}';
ALTER TABLE mio_drama_episode_subjects ADD COLUMN IF NOT EXISTS extraction jsonb;
CREATE INDEX IF NOT EXISTS mio_drama_subject_episodes ON mio_drama_episode_subjects(subject_id,episode_id);
CREATE TABLE IF NOT EXISTS mio_drama_subject_candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL, project_id uuid NOT NULL,
  subject_id uuid NOT NULL, asset_id uuid NOT NULL REFERENCES mio_assets(id),
  source text NOT NULL CHECK(source IN ('generated','edited','project_upload','library_selected')),
  display_prompt text, task_id uuid, output_index integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(owner_id,project_id,subject_id) REFERENCES mio_drama_subjects(owner_id,project_id,id) ON DELETE CASCADE,
  UNIQUE(subject_id,id), UNIQUE(subject_id,task_id,output_index)
);
ALTER TABLE mio_drama_subject_candidates ADD COLUMN IF NOT EXISTS generation_snapshot jsonb;
CREATE TABLE IF NOT EXISTS mio_drama_subject_references (
  owner_id text NOT NULL, project_id uuid NOT NULL, subject_id uuid NOT NULL,
  asset_id uuid NOT NULL REFERENCES mio_assets(id), position integer NOT NULL CHECK(position>=0),
  is_primary boolean NOT NULL DEFAULT false,
  PRIMARY KEY(subject_id,asset_id), UNIQUE(subject_id,position),
  FOREIGN KEY(owner_id,project_id,subject_id) REFERENCES mio_drama_subjects(owner_id,project_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mio_drama_episode_subjects_owner_project ON mio_drama_episode_subjects(owner_id,project_id);
CREATE INDEX IF NOT EXISTS mio_drama_subject_candidates_owner_asset ON mio_drama_subject_candidates(owner_id,asset_id);
CREATE INDEX IF NOT EXISTS mio_drama_subject_references_owner_asset ON mio_drama_subject_references(owner_id,asset_id);
CREATE UNIQUE INDEX IF NOT EXISTS mio_drama_subject_reference_primary ON mio_drama_subject_references(subject_id) WHERE is_primary;
ALTER TABLE mio_drama_subjects DROP CONSTRAINT IF EXISTS mio_drama_subject_primary;
ALTER TABLE mio_drama_subjects ADD CONSTRAINT mio_drama_subject_primary
  FOREIGN KEY(id,primary_candidate_id) REFERENCES mio_drama_subject_candidates(subject_id,id)
  ON DELETE SET NULL (primary_candidate_id) DEFERRABLE INITIALLY DEFERRED;
`;
