import type { Pool } from 'pg';
import { accountClosureSchemaSQL } from '../account-deletion/domain-schema.ts';
import { subjectSchemaSQL } from './subject-schema.ts';
import { importSchemaSQL } from './import-schema.ts';
import { storyboardSchemaSQL } from './storyboard-schema.ts';
import { checkCompositionSchema, compositionSchemaSQL } from './composition-schema.ts';
import { imageObservationIndexSQL } from './image-observation.ts';

const dramaTables = [
  ['mio_drama_projects', 'owner_id'],
  ['mio_drama_compositions', 'owner_id'],
  ['mio_drama_composition_renders', 'owner_id'],
  ['mio_drama_exports', 'owner_id'],
  ['mio_drama_script_workspaces', 'owner_id'],
  ['mio_drama_episodes', 'owner_id'],
  ['mio_visual_styles', 'owner_id'],
  ['mio_drama_requests', 'owner_id'],
  ['mio_drama_operations', 'owner_id'],
  ['mio_drama_tasks', 'owner_id'],
  ['mio_drama_script_revisions', 'owner_id'],
  ['mio_drama_script_sources', 'owner_id'],
  ['mio_drama_storyboard_sets', 'owner_id'],
  ['mio_drama_shots', 'owner_id'],
  ['mio_drama_shot_subjects', 'owner_id'],
  ['mio_drama_shot_candidates', 'owner_id'],
  ['mio_drama_shot_audio_clips', 'owner_id'],
  ['mio_drama_structures', 'owner_id'],
  ['mio_drama_subjects', 'owner_id'],
  ['mio_drama_episode_subjects', 'owner_id'],
  ['mio_drama_subject_candidates', 'owner_id'],
  ['mio_drama_subject_references', 'owner_id'],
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
ALTER TABLE mio_drama_projects ADD COLUMN IF NOT EXISTS content_edited_at timestamptz;
CREATE INDEX IF NOT EXISTS mio_drama_projects_list ON mio_drama_projects(owner_id,status,id DESC);
CREATE TABLE IF NOT EXISTS mio_drama_script_workspaces (
  project_id uuid PRIMARY KEY, owner_id text NOT NULL,
  stage text NOT NULL DEFAULT 'draft' CHECK(stage IN ('draft','dialogue','structured','published')),
  text text NOT NULL DEFAULT '', conversation_id uuid,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  FOREIGN KEY(owner_id,project_id) REFERENCES mio_drama_projects(owner_id,id) ON DELETE CASCADE
);
ALTER TABLE mio_drama_script_workspaces ADD COLUMN IF NOT EXISTS dialogue_settings jsonb NOT NULL
  DEFAULT '{"episodeCount":null,"episodeDurationSeconds":null}'::jsonb;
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
CREATE TABLE IF NOT EXISTS mio_drama_structures (
  project_id uuid PRIMARY KEY, owner_id text NOT NULL,
  revision integer NOT NULL CHECK(revision>0), data jsonb,
  published_revision integer, published_data jsonb,
  FOREIGN KEY(owner_id,project_id) REFERENCES mio_drama_projects(owner_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS mio_drama_script_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL, owner_id text NOT NULL,
  revision integer NOT NULL CHECK(revision>0),
  source text NOT NULL CHECK(source IN ('manual','upload','xlsx_import','dialogue','confirm','publish','episode_snapshot','migration')),
  text text NOT NULL, stage text NOT NULL CHECK(stage IN ('draft','dialogue','structured','published')),
  structure jsonb, restored_from uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(project_id,revision),
  FOREIGN KEY(owner_id,project_id) REFERENCES mio_drama_projects(owner_id,id) ON DELETE CASCADE
);
ALTER TABLE mio_drama_script_revisions ADD COLUMN IF NOT EXISTS dialogue_settings jsonb NOT NULL
  DEFAULT '{"episodeCount":null,"episodeDurationSeconds":null}'::jsonb;
CREATE TABLE IF NOT EXISTS mio_drama_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id text NOT NULL, project_id uuid NOT NULL,
  request_id uuid NOT NULL, base_revision integer NOT NULL CHECK(base_revision>0),
  action text NOT NULL CHECK(action IN ('script_confirm','script_resplit','episode_regenerate','script_blueprint_refresh','episode_script_generate')),
  item_id uuid, state text NOT NULL DEFAULT 'pending'
    CHECK(state IN ('pending','running','succeeded','failed','conflicted','unknown')),
  model_ref text NOT NULL, template_version text NOT NULL, snapshot jsonb NOT NULL,
  credential_snapshot jsonb NOT NULL, input jsonb NOT NULL,
  output jsonb, observations jsonb NOT NULL DEFAULT '[]', error_code text, settled_revision integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY(owner_id,project_id) REFERENCES mio_drama_projects(owner_id,id) ON DELETE CASCADE
);
ALTER TABLE mio_drama_tasks ADD COLUMN IF NOT EXISTS script_progress jsonb;
ALTER TABLE mio_drama_tasks ADD COLUMN IF NOT EXISTS error_message text;
ALTER TABLE mio_drama_tasks ALTER COLUMN model_ref DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS scene_key text;
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid='mio_drama_tasks'::regclass
      AND conname='mio_drama_tasks_route_target_check'
  ) THEN
    ALTER TABLE mio_drama_tasks ADD CONSTRAINT mio_drama_tasks_route_target_check
      CHECK ((model_ref IS NOT NULL) <> (scene_key IS NOT NULL));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS mio_drama_tasks_owner_project ON mio_drama_tasks(owner_id,project_id);
CREATE INDEX IF NOT EXISTS mio_drama_script_revisions_owner_project ON mio_drama_script_revisions(owner_id,project_id);
CREATE INDEX IF NOT EXISTS mio_drama_structures_owner_project ON mio_drama_structures(owner_id,project_id);
CREATE INDEX IF NOT EXISTS mio_drama_operations_owner_source ON mio_drama_operations(owner_id,source_project_id);
CREATE INDEX IF NOT EXISTS mio_drama_script_workspaces_owner_project ON mio_drama_script_workspaces(owner_id,project_id);
CREATE INDEX IF NOT EXISTS mio_drama_tasks_pending ON mio_drama_tasks(created_at,id) WHERE state IN ('pending','running');
${imageObservationIndexSQL}
CREATE UNIQUE INDEX IF NOT EXISTS mio_drama_workspace_conversation ON mio_drama_script_workspaces(conversation_id) WHERE conversation_id IS NOT NULL;
${subjectSchemaSQL}
${importSchemaSQL}
${storyboardSchemaSQL}
${compositionSchemaSQL}
${accountClosureSchemaSQL(dramaTables)}
UPDATE mio_drama_subjects
SET constraint_text = '约束：角色主体外观、形态、轮廓、细节与色彩固定不变。'
WHERE kind = 'character'
  AND constraint_text = '约束：人物五官、形体、服饰、武器造型色彩固定不变。'
  AND NOT EXISTS (SELECT 1 FROM mio_closed_accounts c WHERE c.user_id = mio_drama_subjects.owner_id);`;

/** Read-only startup check: no DDL or implicit migration. */
export async function checkDramaSchema(database: Pick<Pool, 'query'>): Promise<void> {
  await checkCompositionSchema(database);
  await database.query(`SELECT id,owner_id,name,description,cover_asset_id,narrator_voice_ref,
    aspect_ratio,creation_mode,visual_style,language,notes,status,revision,created_at,updated_at,content_edited_at
    FROM mio_drama_projects LIMIT 0`);
  await database.query(`SELECT project_id,owner_id,stage,text,conversation_id,revision,dialogue_settings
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
  await database.query(
    'SELECT project_id,owner_id,revision,data,published_revision,published_data FROM mio_drama_structures LIMIT 0',
  );
  await database.query(
    'SELECT id,project_id,owner_id,revision,source,text,stage,structure,dialogue_settings,restored_from,created_at FROM mio_drama_script_revisions LIMIT 0',
  );
  await database.query(
    'SELECT id,owner_id,project_id,request_id,base_revision,action,item_id,state,model_ref,scene_key,template_version,snapshot,credential_snapshot,input,output,observations,script_progress,error_code,error_message,settled_revision,created_at FROM mio_drama_tasks LIMIT 0',
  );
  const taskRoute = await database.query(`SELECT 1 FROM pg_constraint c
    WHERE c.conrelid='mio_drama_tasks'::regclass AND c.conname='mio_drama_tasks_route_target_check'
      AND c.contype='c' AND c.convalidated
      AND pg_get_expr(c.conbin,c.conrelid)='((model_ref IS NOT NULL) <> (scene_key IS NOT NULL))'
      AND 2=(SELECT count(*) FROM pg_attribute a WHERE a.attrelid=c.conrelid
        AND a.attname IN ('model_ref','scene_key') AND a.atttypid='text'::regtype
        AND NOT a.attnotnull AND NOT a.attisdropped)`);
  if (!taskRoute.rowCount) throw new Error('DRAMA_SCHEMA: invalid mio_drama_tasks route target');
  await database.query(`SELECT id,owner_id,project_id,kind,name,description,attributes,display_prompt,
    art_style,constraint_text,generation_mode,voice_ref,material_id,primary_candidate_id,revision,extraction
    FROM mio_drama_subjects LIMIT 0`);
  await database.query(
    'SELECT owner_id,project_id,episode_id,subject_id,extraction FROM mio_drama_episode_subjects LIMIT 0',
  );
  await database.query(
    'SELECT id,owner_id,project_id,subject_id,asset_id,source,display_prompt,task_id,output_index,created_at,generation_snapshot FROM mio_drama_subject_candidates LIMIT 0',
  );
  await database.query(
    'SELECT owner_id,project_id,subject_id,asset_id,position,is_primary FROM mio_drama_subject_references LIMIT 0',
  );
  await database.query(
    'SELECT id,owner_id,project_id,episode_id,asset_id,kind,summary,import_order,created_at FROM mio_drama_script_sources LIMIT 0',
  );
  await database.query(
    'SELECT id,owner_id,project_id,episode_id,source_id,version,revision,is_current,created_at FROM mio_drama_storyboard_sets LIMIT 0',
  );
  await database.query(`SELECT id,owner_id,project_id,set_id,sort_order,shot_number,description,framing,camera_motion,
    angle,composition,lighting,ambient_sound,dialogues,duration_seconds,revision,image_prompt,video_prompt,creation_form,source_row,
    final_image_candidate_id,final_video_candidate_id FROM mio_drama_shots LIMIT 0`);
  const directorMeta = await database.query(
    `SELECT 1
    FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attrelid='mio_drama_shots'::regclass AND a.attname='director_meta'
      AND a.atttypid='jsonb'::regtype AND a.attnotnull AND NOT a.attisdropped
      AND pg_get_expr(d.adbin,d.adrelid)=$1`,
    ["'{}'::jsonb"],
  );
  if (!directorMeta.rowCount)
    throw new Error('DRAMA_SCHEMA: invalid mio_drama_shots.director_meta');
  await database.query(
    'SELECT owner_id,project_id,shot_id,subject_id,position FROM mio_drama_shot_subjects LIMIT 0',
  );
  await database.query(`SELECT id,owner_id,project_id,shot_id,asset_id,media_type,source,display_prompt,
    task_id,output_index,created_at,generation_snapshot FROM mio_drama_shot_candidates LIMIT 0`);
  await database.query(`SELECT id,owner_id,project_id,shot_id,asset_id,task_id,output_index,dialogue_index,
    voice_ref,transcript,duration_ms,speed,dialogue_speed FROM mio_drama_shot_audio_clips LIMIT 0`);
  const fences = await database.query(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=ANY(current_schemas(false)) AND c.relname=ANY($1::text[])
      AND NOT EXISTS(SELECT 1 FROM pg_trigger t WHERE t.tgrelid=c.oid
        AND t.tgname='mio_closed_account_write' AND t.tgenabled='O')`,
    [dramaTables.map(([table]) => table)],
  );
  if (fences.rowCount) throw new Error('DRAMA_SCHEMA: run drama:migrate --apply');
}
