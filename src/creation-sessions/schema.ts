import type { Pool } from 'pg';
import { accountClosureSchemaSQL } from '../account-deletion/domain-schema.ts';

const tables = ['mio_creation_sessions', 'mio_creation_turns'];

/** Session metadata lives beside the asset holders, including turns awaiting audio admission. */
export const creationSessionSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_creation_sessions (
  id uuid PRIMARY KEY, owner_id text NOT NULL, title text NOT NULL,
  last_accepted_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
-- Older sessions have no rename history. Preserve all their titles.
ALTER TABLE mio_creation_sessions
  ADD COLUMN IF NOT EXISTS title_customized boolean NOT NULL DEFAULT true;
ALTER TABLE mio_creation_sessions
  ALTER COLUMN title_customized SET DEFAULT false;
ALTER TABLE mio_creation_sessions
  ADD COLUMN IF NOT EXISTS session_type text NOT NULL DEFAULT 'normal'
    CHECK (session_type IN ('normal','daily_edit')),
  ADD COLUMN IF NOT EXISTS business_date date
    CHECK ((session_type='normal' AND business_date IS NULL)
        OR (session_type='daily_edit' AND business_date IS NOT NULL));
CREATE UNIQUE INDEX IF NOT EXISTS mio_creation_sessions_daily
  ON mio_creation_sessions(owner_id,business_date)
  WHERE session_type='daily_edit' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS mio_creation_sessions_page
  ON mio_creation_sessions(owner_id,last_accepted_at DESC,id DESC) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS mio_creation_turns (
  id uuid PRIMARY KEY, session_id uuid NOT NULL REFERENCES mio_creation_sessions(id),
  owner_id text NOT NULL, sequence integer NOT NULL CHECK (sequence >= 1),
  request_id uuid NOT NULL, input_hash text NOT NULL,
  media_type text NOT NULL CHECK (media_type IN ('image','video','audio')),
  task_id uuid, expected_count integer NOT NULL CHECK (expected_count >= 1),
  input_snapshot jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner_id,request_id), UNIQUE(session_id,sequence)
);
ALTER TABLE mio_creation_turns ADD COLUMN IF NOT EXISTS task_kind text
  CHECK (task_kind IN ('image','video','audio','compute.media','local'));
UPDATE mio_creation_turns SET task_kind=media_type WHERE task_kind IS NULL;
ALTER TABLE mio_creation_turns ALTER COLUMN task_kind SET NOT NULL;
ALTER TABLE mio_creation_turns ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
CREATE INDEX IF NOT EXISTS mio_creation_turns_page ON mio_creation_turns(session_id,sequence DESC);
CREATE INDEX IF NOT EXISTS mio_creation_turns_owner ON mio_creation_turns(owner_id,created_at DESC);
${accountClosureSchemaSQL(tables.map((table) => [table, 'owner_id']))}`;

export async function checkCreationSessionSchema(pool: Pick<Pool, 'query'>): Promise<void> {
  for (const [sql, types] of [
    [
      'SELECT id,owner_id,title,title_customized,last_accepted_at,created_at,deleted_at,session_type,business_date FROM mio_creation_sessions LIMIT 0',
      [2950, 25, 25, 16, 1184, 1184, 1184, 25, 1082],
    ],
    [
      `SELECT id,session_id,owner_id,sequence,request_id,input_hash,media_type,task_id,expected_count,
        input_snapshot,created_at,task_kind,deleted_at FROM mio_creation_turns LIMIT 0`,
      [2950, 2950, 25, 23, 2950, 25, 25, 2950, 23, 3802, 1184, 25, 1184],
    ],
  ] as const) {
    const result = await pool.query(sql);
    if (result.fields.some((field, index) => field.dataTypeID !== types[index]))
      throw new Error('CREATION_SESSION_SCHEMA: incompatible columns');
  }
  const fences = await pool.query(
    `SELECT 1 FROM pg_trigger WHERE tgrelid=ANY($1::regclass[]) AND NOT tgisinternal
       AND tgname='mio_closed_account_write' AND tgenabled='O'`,
    [tables],
  );
  if (fences.rowCount !== tables.length)
    throw new Error('CREATION_SESSION_SCHEMA: account closure fences required');
  const constraints = await pool.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid=ANY($1::regclass[]) AND convalidated`,
    [tables],
  );
  for (const key of [
    "CHECK ((session_type = ANY (ARRAY['normal'::text, 'daily_edit'::text])))",
    "CHECK ((((session_type = 'normal'::text) AND (business_date IS NULL)) OR ((session_type = 'daily_edit'::text) AND (business_date IS NOT NULL))))",
    "CHECK ((task_kind = ANY (ARRAY['image'::text, 'video'::text, 'audio'::text, 'compute.media'::text, 'local'::text])))",
    'UNIQUE (owner_id, request_id)',
    'UNIQUE (session_id, sequence)',
    'FOREIGN KEY (session_id) REFERENCES mio_creation_sessions(id)',
  ]) {
    if (!constraints.rows.some((row) => row.definition === key))
      throw new Error('CREATION_SESSION_SCHEMA: missing turn identity');
  }
  const columns = await pool.query(
    `SELECT 1 FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attnotnull AND NOT a.attisdropped AND (
      (a.attrelid='mio_creation_sessions'::regclass AND a.attname='session_type' AND pg_get_expr(d.adbin,d.adrelid)=$1)
      OR (a.attrelid='mio_creation_sessions'::regclass AND a.attname='title_customized' AND pg_get_expr(d.adbin,d.adrelid)='false')
      OR (a.attrelid='mio_creation_turns'::regclass AND a.attname='task_kind'))`,
    ["'normal'::text"],
  );
  if (columns.rowCount !== 3)
    throw new Error('CREATION_SESSION_SCHEMA: invalid session or task columns');
  const indexes = await pool.query<{ definition: string }>(
    `SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_index
      WHERE indrelid=ANY($1::regclass[]) AND indisvalid AND indisready`,
    [tables],
  );
  if (
    !indexes.rows.some(
      (row) =>
        row.definition.startsWith('CREATE UNIQUE INDEX ') &&
        row.definition.endsWith(
          "mio_creation_sessions USING btree (owner_id, business_date) WHERE ((session_type = 'daily_edit'::text) AND (deleted_at IS NULL))",
        ),
    )
  )
    throw new Error('CREATION_SESSION_SCHEMA: missing daily session uniqueness');
  for (const index of [
    'mio_creation_sessions USING btree (owner_id, last_accepted_at DESC, id DESC) WHERE (deleted_at IS NULL)',
    'mio_creation_turns USING btree (session_id, sequence DESC)',
    'mio_creation_turns USING btree (owner_id, created_at DESC)',
  ]) {
    if (!indexes.rows.some((row) => row.definition.endsWith(index)))
      throw new Error('CREATION_SESSION_SCHEMA: missing pagination index');
  }
}
