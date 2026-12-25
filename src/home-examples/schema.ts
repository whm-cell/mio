import type { MediaPool } from './contracts.ts';
import { accountClosureSchemaSQL } from '../account-deletion/domain-schema.ts';

export const homeExamplesSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_home_examples (
 slot text PRIMARY KEY CHECK(slot IN ('canvas','drama')),
 revision integer NOT NULL DEFAULT 1, example_project_id uuid NOT NULL,
 source_owner_id text NOT NULL,source_project_id uuid NOT NULL,title text NOT NULL,
 cover_asset_id uuid REFERENCES mio_assets(id),
 drama_voice_bindings jsonb NOT NULL DEFAULT '{}'::jsonb,
 updated_by text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE mio_home_examples ADD COLUMN IF NOT EXISTS canvas_display_meta jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE mio_home_examples ADD COLUMN IF NOT EXISTS drama_films jsonb NOT NULL DEFAULT '[]'::jsonb;
CREATE TABLE IF NOT EXISTS mio_home_example_jobs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 kind text NOT NULL CHECK(kind IN ('publish','claim_drama')),
 slot text NOT NULL CHECK(slot IN ('canvas','drama')),
 actor_id text NOT NULL, source_owner_id text NOT NULL, source_project_id uuid NOT NULL,
 expected_revision integer,example_revision integer,title_override text,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','succeeded','failed')),
 result_project_id uuid,error_code text,error_message text,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK((kind='publish' AND expected_revision IS NOT NULL)
    OR (kind='claim_drama' AND slot='drama' AND example_revision IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS mio_home_publish_active ON mio_home_example_jobs(slot)
 WHERE kind='publish' AND status IN ('pending','running');
CREATE UNIQUE INDEX IF NOT EXISTS mio_home_claim_active ON mio_home_example_jobs(actor_id,slot,example_revision)
 WHERE kind='claim_drama' AND status IN ('pending','running');
CREATE TABLE IF NOT EXISTS mio_home_example_claims (
 owner_id text NOT NULL,slot text NOT NULL CHECK(slot IN ('canvas','drama')),
 example_revision integer NOT NULL,project_id uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(owner_id,slot,example_revision)
);
CREATE TABLE IF NOT EXISTS mio_home_example_retired_projects (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),slot text NOT NULL CHECK(slot IN ('canvas','drama')),
 project_id uuid NOT NULL,cover_asset_id uuid,retired_at timestamptz NOT NULL DEFAULT now()
);
${accountClosureSchemaSQL([['mio_home_example_claims', 'owner_id']])}`;

export async function checkHomeExamplesSchema(pool: Pick<MediaPool, 'query'>) {
  await pool.query(
    `SELECT slot,revision,example_project_id,source_owner_id,source_project_id,title,cover_asset_id,drama_voice_bindings,canvas_display_meta,drama_films,updated_by,updated_at FROM mio_home_examples LIMIT 0`,
  );
  await pool.query(
    `SELECT id,kind,slot,actor_id,source_owner_id,source_project_id,expected_revision,example_revision,title_override,status,result_project_id,error_code,error_message,created_at,updated_at FROM mio_home_example_jobs LIMIT 0`,
  );
  await pool.query(
    'SELECT owner_id,slot,example_revision,project_id,created_at FROM mio_home_example_claims LIMIT 0',
  );
  await pool.query(
    'SELECT id,slot,project_id,cover_asset_id,retired_at FROM mio_home_example_retired_projects LIMIT 0',
  );
  const result =
    await pool.query(`SELECT 1 FROM pg_index WHERE indrelid='mio_home_example_jobs'::regclass AND indisunique AND indisvalid
 AND (SELECT count(*) FROM pg_attribute WHERE attrelid='mio_home_examples'::regclass
      AND attname IN ('canvas_display_meta','drama_films') AND atttypid='jsonb'::regtype AND attnotnull AND NOT attisdropped)=2
 AND indexrelid IN ('mio_home_publish_active'::regclass,'mio_home_claim_active'::regclass)
 AND EXISTS(SELECT 1 FROM pg_trigger WHERE tgrelid='mio_home_example_claims'::regclass AND tgname='mio_closed_account_write' AND tgenabled='O')`);
  if (result.rowCount !== 2) throw new Error('HOME_EXAMPLES_SCHEMA: run assets:migrate --apply');
}
