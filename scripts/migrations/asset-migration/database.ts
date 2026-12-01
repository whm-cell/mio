import type { Pool } from 'pg';
import { assetSchemaSQL, checkAssetSchema } from '../../../src/assets/schema.ts';
import {
  assetLibrarySchemaSQL,
  checkAssetLibrarySchema,
} from '../../../src/asset-library/schema.ts';

export const migrationSchemaSQL = `

CREATE TABLE IF NOT EXISTS mio_migration_object_mappings (
  source_object_id text PRIMARY KEY,
  owner_id text NOT NULL,
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  filename text NOT NULL,
  content_type text NOT NULL,
  target_asset_id uuid NOT NULL UNIQUE,
  raw_key text UNIQUE,
  attempt_id uuid NOT NULL,
  object_etag text,
  state text NOT NULL CHECK (state IN ('reserved','uploaded','registered')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS mio_migration_record_mappings (
  kind text NOT NULL,
  source_id text NOT NULL,
  owner_id text NOT NULL,
  input_sha256 text NOT NULL CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
  target_id text,
  target_output_id uuid,
  target_history_id uuid,
  loaded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (kind, source_id)
);

CREATE TABLE IF NOT EXISTS mio_migration_generated_tombstones (
  dedupe_key text NOT NULL,
  source_id text NOT NULL,
  owner_id text NOT NULL,
  deleted_at timestamptz NOT NULL,
  input_sha256 text NOT NULL CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
  loaded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (owner_id, dedupe_key)
);
-- Existing snapshots created before owner-scoped tombstones must be upgraded explicitly.
DO $$
DECLARE current_name text;
DECLARE current_columns text[];
BEGIN
  SELECT c.conname,array_agg(a.attname ORDER BY k.ord)
    INTO current_name,current_columns
    FROM pg_constraint c
    JOIN LATERAL unnest(c.conkey) WITH ORDINALITY k(attnum,ord) ON true
    JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum
    WHERE c.conrelid='mio_migration_generated_tombstones'::regclass AND c.contype='p'
    GROUP BY c.conname;
  IF current_columns IS DISTINCT FROM ARRAY['owner_id','dedupe_key'] THEN
    IF current_name IS NOT NULL THEN
      EXECUTE format('ALTER TABLE mio_migration_generated_tombstones DROP CONSTRAINT %I',current_name);
    END IF;
    ALTER TABLE mio_migration_generated_tombstones
      ADD CONSTRAINT mio_migration_generated_tombstones_owner_dedupe_key
      PRIMARY KEY (owner_id,dedupe_key);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS mio_migration_missing_references (
  source_id text PRIMARY KEY,
  object_id text NOT NULL,
  owner_id text NOT NULL,
  path text NOT NULL,
  input_sha256 text NOT NULL CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS mio_migration_deferred_records (
  source_id text PRIMARY KEY,
  domain text NOT NULL,
  reason text NOT NULL,
  input_sha256 text NOT NULL CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS mio_migration_deferred_resolutions (
  source_id text PRIMARY KEY,
  old_domain text NOT NULL,
  old_reason text NOT NULL,
  old_input_sha256 text NOT NULL,
  new_input_sha256 text NOT NULL,
  target_output_id uuid NOT NULL,
  resolved_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
`;

export class MigrationConflictError extends Error {
  readonly code = 'MIGRATION_CONFLICT';
  readonly detail: string;

  constructor(detail: string) {
    super(`MIGRATION_CONFLICT: ${detail}`);
    this.name = 'MigrationConflictError';
    this.detail = detail;
  }
}

export function assertAbsoluteTargetDatabase(databaseURL: string): void {
  let parsed: URL;
  try {
    parsed = new URL(databaseURL);
  } catch {
    throw new Error('MIGRATION_TARGET_URL_INVALID');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:')
    throw new Error('MIGRATION_TARGET_URL_INVALID');
  const database = parsed.pathname.replace(/^\//, '');
  if (!database) throw new Error('MIGRATION_TARGET_DATABASE_REQUIRED');
  if (
    !/^mio_[a-z0-9_]*(?:migration|rehearsal)$/.test(database) &&
    !/^mio_[a-z0-9_]+_test$/.test(database)
  )
    throw new Error(`MIGRATION_TARGET_NOT_ISOLATED: ${database}`);
}

export interface MigrationTargetIdentity {
  database: string;
  schema: string;
  comment: string | null;
}

/** Dedicated migration/rehearsal targets require a non-public schema; test targets require authDatabase ownership. */
export function validateMigrationTargetIdentity(identity: MigrationTargetIdentity): void {
  const dedicated = /^mio_[a-z0-9_]*(?:migration|rehearsal)$/.test(identity.database);
  const authTest =
    /^mio_[a-z0-9_]+_test$/.test(identity.database) &&
    /^mio_auth_[0-9a-f]{32}$/.test(identity.schema) &&
    typeof identity.comment === 'string' &&
    /^mio-auth-fixture:[0-9a-f]{64}$/.test(identity.comment);
  if (identity.schema === 'public' || !identity.schema)
    throw new Error(`MIGRATION_TARGET_PUBLIC_SCHEMA: ${identity.schema || 'unknown'}`);
  if (dedicated) return;
  if (!authTest)
    throw new Error(`MIGRATION_TARGET_NOT_ISOLATED: ${identity.database}.${identity.schema}`);
}

export async function prepareTarget(pool: Pool): Promise<void> {
  await assertIsolatedTarget(pool);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(assetSchemaSQL);
    await client.query(assetLibrarySchemaSQL);
    await client.query(migrationSchemaSQL);
    await checkAssetSchema(client);
    await checkAssetLibrarySchema(client);
    await client.query(`
      SELECT source_object_id,owner_id,source_sha256,size_bytes,filename,content_type,
        target_asset_id,raw_key,attempt_id,object_etag,state
      FROM mio_migration_object_mappings LIMIT 0;
      SELECT kind,source_id,owner_id,input_sha256,target_id,target_output_id,target_history_id
      FROM mio_migration_record_mappings LIMIT 0;
      SELECT dedupe_key,source_id,owner_id,deleted_at,input_sha256
      FROM mio_migration_generated_tombstones LIMIT 0;
      SELECT source_id,object_id,owner_id,path,input_sha256
      FROM mio_migration_missing_references LIMIT 0;
      SELECT source_id,domain,reason,input_sha256 FROM mio_migration_deferred_records LIMIT 0;
      SELECT source_id,old_domain,old_reason,old_input_sha256,new_input_sha256,target_output_id FROM mio_migration_deferred_resolutions LIMIT 0;
    `);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function assertIsolatedTarget(pool: Pool): Promise<void> {
  const row = (
    await pool.query<{
      database: string;
      schema: string;
      comment: string | null;
    }>(
      `SELECT current_database() AS database,current_schema() AS schema,
        obj_description(n.oid,'pg_namespace') AS comment
       FROM pg_namespace n WHERE n.nspname=current_schema()`,
    )
  ).rows[0];
  if (!row) throw new Error('MIGRATION_TARGET_DATABASE_UNKNOWN');
  validateMigrationTargetIdentity(row);
}
