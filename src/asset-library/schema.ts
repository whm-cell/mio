import type { Pool } from 'pg';
import { recycleLifecycleSchemaSQL } from './recycle-lifecycle-schema.ts';

/** Additive media-library tables; provenance does not hold the physical asset alive. */
export const assetLibrarySchemaSQL = `
CREATE SEQUENCE IF NOT EXISTS mio_library_display_name_sequence;
CREATE TABLE IF NOT EXISTS mio_library_asset_integrity (
  asset_id uuid PRIMARY KEY REFERENCES mio_assets(id),
  owner_id text NOT NULL, object_key text NOT NULL CHECK (object_key <> ''),
  content_type text NOT NULL, size_bytes bigint NOT NULL CHECK (size_bytes BETWEEN 1 AND 1073741824),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  verified_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS mio_library_outputs (
  id uuid PRIMARY KEY, owner_id text NOT NULL, source_kind text NOT NULL,
  business_task_id uuid NOT NULL, output_index integer NOT NULL CHECK (output_index >= 0), asset_id uuid NOT NULL,
  completed_at timestamptz,
  UNIQUE (source_kind, business_task_id, output_index), UNIQUE (id, owner_id)
);
CREATE TABLE IF NOT EXISTS mio_library_history (
  id uuid PRIMARY KEY, owner_id text NOT NULL, output_id uuid NOT NULL UNIQUE,
  asset_id uuid NOT NULL REFERENCES mio_assets(id), display_name text NOT NULL,
  media_type text NOT NULL, completed_at timestamptz, source_snapshot jsonb NOT NULL,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0), deleted_at timestamptz,
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  FOREIGN KEY (output_id, owner_id) REFERENCES mio_library_outputs(id, owner_id)
);
CREATE INDEX IF NOT EXISTS mio_library_history_page
  ON mio_library_history(owner_id, completed_at DESC NULLS LAST, sequence DESC)
  WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS mio_library_history_tombstones (
  output_id uuid PRIMARY KEY REFERENCES mio_library_outputs(id), deleted_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS mio_library_references (
  id uuid PRIMARY KEY, owner_id text NOT NULL, asset_id uuid NOT NULL REFERENCES mio_assets(id),
  consumer_kind text NOT NULL, resource_id text NOT NULL, position_key text NOT NULL,
  UNIQUE (owner_id, consumer_kind, resource_id, position_key)
);
CREATE INDEX IF NOT EXISTS mio_library_references_asset ON mio_library_references(owner_id, asset_id);
-- Ancillary playback files follow their source's lifetime; this relation is not a root hold.
CREATE TABLE IF NOT EXISTS mio_library_media_dependencies (
  id uuid PRIMARY KEY, owner_id text NOT NULL,
  source_asset_id uuid NOT NULL REFERENCES mio_assets(id),
  asset_id uuid NOT NULL REFERENCES mio_assets(id), media_job_id uuid NOT NULL,
  position_key text NOT NULL, CHECK (source_asset_id <> asset_id),
  UNIQUE(owner_id,media_job_id,position_key)
);
CREATE INDEX IF NOT EXISTS mio_library_media_dependencies_source
  ON mio_library_media_dependencies(owner_id,source_asset_id,asset_id);
CREATE UNIQUE INDEX IF NOT EXISTS mio_library_history_identity
  ON mio_library_history(id, owner_id);
CREATE TABLE IF NOT EXISTS mio_library_deletion_requests (
  owner_id text NOT NULL, request_id uuid NOT NULL,
  input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  response_body text NOT NULL, deleted_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  PRIMARY KEY (owner_id, request_id),
  CHECK (expires_at = deleted_at + interval '30 days')
);
CREATE TABLE IF NOT EXISTS mio_library_recycle_batches (
  id uuid PRIMARY KEY, owner_id text NOT NULL, history_id uuid NOT NULL,
  state text NOT NULL CHECK (state = 'open'),
  deleted_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  UNIQUE (id, owner_id),
  FOREIGN KEY (history_id, owner_id) REFERENCES mio_library_history(id, owner_id)
    DEFERRABLE INITIALLY DEFERRED,
  CHECK (expires_at = deleted_at + interval '30 days')
);
-- Reversible history restoration retains batch and frozen member evidence.
ALTER TABLE mio_library_recycle_batches ADD COLUMN IF NOT EXISTS restored_at timestamptz;
ALTER TABLE mio_library_recycle_batches ADD COLUMN IF NOT EXISTS finalized_at timestamptz;
ALTER TABLE mio_library_recycle_batches ADD COLUMN IF NOT EXISTS finalize_retry_at timestamptz;
ALTER TABLE mio_library_recycle_batches ADD COLUMN IF NOT EXISTS finalize_error text;
ALTER TABLE mio_library_recycle_batches DROP CONSTRAINT IF EXISTS mio_library_recycle_batches_state_check;
ALTER TABLE mio_library_recycle_batches ADD CONSTRAINT mio_library_recycle_batches_state_check
  CHECK ((state IN ('open','emptying') AND restored_at IS NULL AND finalized_at IS NULL)
    OR (state='restored' AND restored_at IS NOT NULL AND finalized_at IS NULL)
    OR (state IN ('purged','expired') AND restored_at IS NULL AND finalized_at IS NOT NULL));
CREATE TABLE IF NOT EXISTS mio_library_restore_requests (
  owner_id text NOT NULL, request_id uuid NOT NULL,
  input_hash text NOT NULL CHECK(input_hash ~ '^[0-9a-f]{64}$'), response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner_id,request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS mio_library_recycle_batches_open_history
  ON mio_library_recycle_batches(history_id) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS mio_library_recycle_batches_owner_page
  ON mio_library_recycle_batches(owner_id,deleted_at DESC,id DESC) WHERE state='open';
CREATE INDEX IF NOT EXISTS mio_library_recycle_batches_due
  ON mio_library_recycle_batches(expires_at) WHERE state = 'open';
CREATE TABLE IF NOT EXISTS mio_library_recycle_batch_items (
  id uuid PRIMARY KEY, batch_id uuid NOT NULL, owner_id text NOT NULL, history_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  UNIQUE (batch_id, history_id), UNIQUE (batch_id, ordinal),
  FOREIGN KEY (batch_id, owner_id) REFERENCES mio_library_recycle_batches(id, owner_id)
    DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (history_id, owner_id) REFERENCES mio_library_history(id, owner_id)
    DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX IF NOT EXISTS mio_library_recycle_batch_items_history
  ON mio_library_recycle_batch_items(history_id,batch_id);
${recycleLifecycleSchemaSQL}
`;

export async function checkAssetLibrarySchema(database: Pick<Pool, 'query'>): Promise<void> {
  await database.query("SELECT 'mio_library_display_name_sequence'::regclass");
  await database.query(
    'SELECT asset_id,owner_id,object_key,content_type,size_bytes,sha256,verified_at FROM mio_library_asset_integrity LIMIT 0',
  );

  await database.query(
    'SELECT id,owner_id,source_kind,business_task_id,output_index,asset_id,completed_at FROM mio_library_outputs LIMIT 0',
  );
  await database.query(
    'SELECT id,owner_id,output_id,asset_id,display_name,media_type,completed_at,source_snapshot,revision,deleted_at,sequence FROM mio_library_history LIMIT 0',
  );
  await database.query('SELECT output_id,deleted_at FROM mio_library_history_tombstones LIMIT 0');
  await database.query(
    'SELECT id,owner_id,asset_id,consumer_kind,resource_id,position_key FROM mio_library_references LIMIT 0',
  );
  await database.query(
    'SELECT id,owner_id,source_asset_id,asset_id,media_job_id,position_key FROM mio_library_media_dependencies LIMIT 0',
  );
  await database.query(
    'SELECT owner_id,request_id,input_hash,response_body,deleted_at,expires_at FROM mio_library_deletion_requests LIMIT 0',
  );
  await database.query(
    'SELECT id,owner_id,history_id,state,deleted_at,expires_at,restored_at FROM mio_library_recycle_batches LIMIT 0',
  );
  await database.query(
    'SELECT id,batch_id,owner_id,history_id,ordinal FROM mio_library_recycle_batch_items LIMIT 0',
  );
  await database.query(
    'SELECT owner_id,request_id,input_hash,response,created_at FROM mio_library_restore_requests LIMIT 0',
  );
}
