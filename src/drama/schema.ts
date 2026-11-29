import type { Pool } from 'pg';
import { accountClosureSchemaSQL } from '../account-deletion/domain-schema.ts';

const dramaTables = [
  ['mio_drama_projects', 'owner_id'],
  ['mio_drama_script_workspaces', 'owner_id'],
  ['mio_drama_episodes', 'owner_id'],
  ['mio_visual_styles', 'owner_id'],
  ['mio_drama_requests', 'owner_id'],
  ['mio_drama_operations', 'owner_id'],
] as const;

/** Explicit migration only; every table shares the assets database and its closure fence. */
export const dramaSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_visual_styles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL,
  name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 50),
  profile text NOT NULL CHECK(octet_length(profile) BETWEEN 1 AND 16384),
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0)
);
CREATE INDEX IF NOT EXISTS mio_visual_styles_owner ON mio_visual_styles(owner_id,id);
CREATE TABLE IF NOT EXISTS mio_drama_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL,
  name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 50),
  description text NOT NULL DEFAULT '' CHECK(char_length(description)<=300),
  cover_asset_id uuid REFERENCES mio_assets(id), narrator_voice_ref uuid,
  aspect_ratio text NOT NULL CHECK(aspect_ratio IN ('16:9','9:16','1:1')),
  creation_mode text NOT NULL CHECK(creation_mode IN ('dialogue','narration')),
  visual_style text NOT NULL, language text NOT NULL, notes text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner_id,id)
);
CREATE INDEX IF NOT EXISTS mio_drama_projects_list ON mio_drama_projects(owner_id,status,id DESC);
CREATE TABLE IF NOT EXISTS mio_drama_script_workspaces (
  project_id uuid PRIMARY KEY, owner_id text NOT NULL,
  stage text NOT NULL DEFAULT 'draft' CHECK(stage IN ('draft','dialogue','structured','published')),
  text text NOT NULL DEFAULT '', conversation_id uuid,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  FOREIGN KEY(owner_id,project_id) REFERENCES mio_drama_projects(owner_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS mio_drama_episodes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL, owner_id text NOT NULL,
  episode_number integer NOT NULL CHECK(episode_number>0), title text NOT NULL,
  summary text NOT NULL DEFAULT '', text text NOT NULL DEFAULT '', item_id uuid,
  status text NOT NULL DEFAULT 'draft'
    CHECK(status IN ('draft','scripted','extracted','storyboarded','editing','edited')),
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  FOREIGN KEY(owner_id,project_id) REFERENCES mio_drama_projects(owner_id,id) ON DELETE CASCADE,
  UNIQUE(project_id,episode_number)
);
CREATE TABLE IF NOT EXISTS mio_drama_requests (
  owner_id text NOT NULL, scope text NOT NULL, request_id uuid NOT NULL,
  input jsonb NOT NULL, response jsonb NOT NULL, PRIMARY KEY(owner_id,scope,request_id)
);
CREATE TABLE IF NOT EXISTS mio_drama_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL,
  source_project_id uuid NOT NULL, project_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','succeeded','failed')),
  error_code text, snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(owner_id,source_project_id) REFERENCES mio_drama_projects(owner_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mio_drama_operations_pending ON mio_drama_operations(created_at,id) WHERE state='pending';
${accountClosureSchemaSQL(dramaTables)}`;

/** Read-only startup check: no DDL or implicit migration. */
export async function checkDramaSchema(database: Pick<Pool, 'query'>): Promise<void> {
  await database.query(`SELECT id,owner_id,name,description,cover_asset_id,narrator_voice_ref,
    aspect_ratio,creation_mode,visual_style,language,notes,status,revision,created_at,updated_at
    FROM mio_drama_projects LIMIT 0`);
  await database.query(`SELECT project_id,owner_id,stage,text,conversation_id,revision
    FROM mio_drama_script_workspaces LIMIT 0`);
  await database.query(`SELECT id,owner_id,project_id,episode_number,title,summary,text,item_id,status,revision
    FROM mio_drama_episodes LIMIT 0`);
  await database.query('SELECT id,owner_id,name,profile,revision FROM mio_visual_styles LIMIT 0');
  await database.query(
    'SELECT owner_id,scope,request_id,input,response FROM mio_drama_requests LIMIT 0',
  );
  await database.query(
    'SELECT id,owner_id,source_project_id,project_id,state,error_code,snapshot,created_at FROM mio_drama_operations LIMIT 0',
  );
  const fences = await database.query(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=ANY(current_schemas(false)) AND c.relname=ANY($1::text[])
      AND NOT EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgrelid=c.oid
        AND t.tgname='mio_closed_account_write' AND t.tgenabled='O')`,
    [dramaTables.map(([table]) => table)],
  );
  if (fences.rowCount) throw new Error('DRAMA_SCHEMA: run drama:migrate --apply');
}
