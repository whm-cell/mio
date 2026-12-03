import type { Pool } from 'pg';

export const compositionSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_drama_compositions (
  id uuid PRIMARY KEY, owner_id text NOT NULL, project_id uuid NOT NULL, episode_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0), draft jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(owner_id,project_id,episode_id) REFERENCES mio_drama_episodes(owner_id,project_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mio_drama_compositions_episode ON mio_drama_compositions(owner_id,episode_id,created_at,id);
CREATE INDEX IF NOT EXISTS mio_drama_compositions_project ON mio_drama_compositions(owner_id,project_id,id);

CREATE TABLE IF NOT EXISTS mio_drama_composition_renders (
  id uuid PRIMARY KEY, owner_id text NOT NULL, project_id uuid NOT NULL, episode_id uuid NOT NULL,
  composition_id uuid NOT NULL, base_revision integer NOT NULL CHECK(base_revision>0),
  version integer NOT NULL CHECK(version>0), request_id uuid NOT NULL,
  native_request_id uuid NOT NULL, native_job_id uuid, snapshot jsonb NOT NULL, asset_id uuid,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','running','succeeded','failed','conflicted','unknown')),
  error_code text, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
  FOREIGN KEY(owner_id,project_id) REFERENCES mio_drama_projects(owner_id,id) ON DELETE CASCADE,
  FOREIGN KEY(owner_id,asset_id) REFERENCES mio_assets(owner_id,id) DEFERRABLE INITIALLY DEFERRED,
  UNIQUE(composition_id,version), UNIQUE(owner_id,native_request_id)
);
CREATE INDEX IF NOT EXISTS mio_drama_renders_episode ON mio_drama_composition_renders(owner_id,episode_id,created_at,id);
CREATE INDEX IF NOT EXISTS mio_drama_renders_project ON mio_drama_composition_renders(owner_id,project_id,completed_at DESC,id DESC)
  WHERE state='succeeded';
CREATE INDEX IF NOT EXISTS mio_drama_composition_renders_owner_project ON mio_drama_composition_renders(owner_id,project_id);
CREATE INDEX IF NOT EXISTS mio_drama_renders_pending ON mio_drama_composition_renders(created_at,id)
  WHERE state IN ('pending','running','unknown');

ALTER TABLE mio_assets ALTER COLUMN staging_key DROP NOT NULL;
CREATE TABLE IF NOT EXISTS mio_drama_exports (
  id uuid PRIMARY KEY, owner_id text NOT NULL, project_id uuid NOT NULL, episode_id uuid NOT NULL,
  source text NOT NULL CHECK(source IN ('storyboard','composition')), composition_id uuid,
  request_id uuid NOT NULL, output_asset_id uuid, snapshot jsonb NOT NULL, prepared jsonb,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','running','succeeded','failed','conflicted','unknown')),
  error_code text, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  CHECK((source='composition') = (composition_id IS NOT NULL)),
  FOREIGN KEY(owner_id,project_id) REFERENCES mio_drama_projects(owner_id,id) ON DELETE CASCADE,
  FOREIGN KEY(owner_id,output_asset_id) REFERENCES mio_assets(owner_id,id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX IF NOT EXISTS mio_drama_exports_episode ON mio_drama_exports(owner_id,episode_id,created_at,id);
CREATE INDEX IF NOT EXISTS mio_drama_exports_owner_project ON mio_drama_exports(owner_id,project_id);
CREATE INDEX IF NOT EXISTS mio_drama_exports_unknown_episode ON mio_drama_exports(owner_id,project_id,episode_id)
  WHERE state='unknown';
CREATE INDEX IF NOT EXISTS mio_drama_exports_pending ON mio_drama_exports(next_attempt_at,created_at,id)
  WHERE state IN ('pending','running','unknown');`;

export async function checkCompositionSchema(database: Pick<Pool, 'query'>): Promise<void> {
  await database.query(
    'SELECT id,owner_id,project_id,episode_id,revision,draft,created_at,updated_at FROM mio_drama_compositions LIMIT 0',
  );
  await database.query(`SELECT id,owner_id,project_id,episode_id,composition_id,base_revision,
    version,request_id,native_request_id,native_job_id,snapshot,asset_id,state,error_code,created_at,completed_at
    FROM mio_drama_composition_renders LIMIT 0`);
  await database.query(`SELECT id,owner_id,project_id,episode_id,source,composition_id,request_id,
    output_asset_id,snapshot,prepared,state,error_code,created_at,completed_at,next_attempt_at FROM mio_drama_exports LIMIT 0`);
}
