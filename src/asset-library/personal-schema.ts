import type { Pool } from 'pg';

/** Personal directory metadata is separate from physical media. */
export const personalLibrarySchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_personal_folders (
  id uuid PRIMARY KEY, owner_id text NOT NULL, parent_id uuid,
  name text NOT NULL, name_key text NOT NULL,
  display_depth integer NOT NULL CHECK (display_depth BETWEEN 2 AND 10),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE(id,owner_id),
  FOREIGN KEY(parent_id,owner_id) REFERENCES mio_personal_folders(id,owner_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS mio_personal_folders_active_name
  ON mio_personal_folders(owner_id,parent_id,name_key) NULLS NOT DISTINCT WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS mio_personal_folders_active_parent
  ON mio_personal_folders(owner_id,parent_id,name_key,id) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS mio_personal_items (
  id uuid PRIMARY KEY, owner_id text NOT NULL, folder_id uuid,
  name text NOT NULL, name_key text NOT NULL,
  asset_id uuid NOT NULL REFERENCES mio_assets(id),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE(id,owner_id),
  FOREIGN KEY(folder_id,owner_id) REFERENCES mio_personal_folders(id,owner_id)
);
CREATE INDEX IF NOT EXISTS mio_personal_items_active_parent
  ON mio_personal_items(owner_id,folder_id,name_key,id) WHERE deleted_at IS NULL;
-- Use the same JS-normalized name_key as directory ordering, including Unicode case expansion.
CREATE OR REPLACE FUNCTION mio_personal_search_tokens(value text) RETURNS text[]
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $tokens$
  SELECT coalesce(array_agg(DISTINCT substring(value FROM pos FOR width)),ARRAY[]::text[])
  FROM generate_series(1,char_length(value)) AS pos
  CROSS JOIN generate_series(1,2) AS width WHERE pos+width-1<=char_length(value)
$tokens$;
ALTER TABLE mio_personal_items ADD COLUMN IF NOT EXISTS search_tokens text[]
  GENERATED ALWAYS AS (mio_personal_search_tokens(name_key)) STORED;
CREATE INDEX IF NOT EXISTS mio_personal_items_active_search_tokens
  ON mio_personal_items USING gin(search_tokens) WHERE deleted_at IS NULL;
-- Provenance is not a foreign key: source history may be purged independently.
ALTER TABLE mio_personal_items ADD COLUMN IF NOT EXISTS source_kind text;
ALTER TABLE mio_personal_items ADD COLUMN IF NOT EXISTS source_id uuid;
CREATE TABLE IF NOT EXISTS mio_personal_save_requests (
  owner_id text NOT NULL, request_id uuid NOT NULL, input_hash text NOT NULL,
  response jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner_id,request_id)
);
CREATE TABLE IF NOT EXISTS mio_personal_deletion_requests (
  owner_id text NOT NULL, request_id uuid NOT NULL,
  input_hash text NOT NULL CHECK(input_hash ~ '^[0-9a-f]{64}$'),
  response_body text NOT NULL, deleted_at timestamptz NOT NULL, expires_at timestamptz NOT NULL,
  PRIMARY KEY(owner_id,request_id), CHECK(expires_at=deleted_at+interval '30 days')
);
CREATE TABLE IF NOT EXISTS mio_personal_operation_requests (
  owner_id text NOT NULL, request_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('move','copy')), input_hash text NOT NULL,
  response jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner_id,request_id)
);
CREATE TABLE IF NOT EXISTS mio_personal_uploads (
  asset_id uuid PRIMARY KEY REFERENCES mio_asset_upload_policies(asset_id), owner_id text NOT NULL,
  folder_id uuid, state text NOT NULL DEFAULT 'pending'
    CHECK(state IN ('pending','completed','cancelled','failed','expired')),
  response jsonb, error_code text, error_status integer,
  FOREIGN KEY(folder_id,owner_id) REFERENCES mio_personal_folders(id,owner_id)
);
CREATE TABLE IF NOT EXISTS mio_personal_upload_requests (
  owner_id text NOT NULL, request_id uuid NOT NULL, input_hash text NOT NULL,
  response jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner_id,request_id)
);
CREATE TABLE IF NOT EXISTS mio_personal_folder_requests (
  owner_id text NOT NULL, request_id uuid NOT NULL, input_hash text NOT NULL,
  response jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner_id,request_id)
);
-- Frozen identities are separate from the mutable personal tree. No deletion endpoint is enabled here.
CREATE TABLE IF NOT EXISTS mio_personal_recycle_batches (
  id uuid PRIMARY KEY, owner_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('file','folder')),
  root_item_id uuid, root_folder_id uuid, original_parent_id uuid,
  state text NOT NULL DEFAULT 'open', deleted_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL, restored_at timestamptz,
  UNIQUE(id,owner_id),
  FOREIGN KEY(root_item_id,owner_id) REFERENCES mio_personal_items(id,owner_id),
  FOREIGN KEY(root_folder_id,owner_id) REFERENCES mio_personal_folders(id,owner_id),
  CHECK ((kind='file' AND root_item_id IS NOT NULL AND root_folder_id IS NULL)
      OR (kind='folder' AND root_folder_id IS NOT NULL AND root_item_id IS NULL)),
  CHECK (expires_at=deleted_at+interval '30 days'),
  CHECK ((state='open' AND restored_at IS NULL) OR (state='restored' AND restored_at IS NOT NULL))
);
ALTER TABLE mio_personal_recycle_batches ADD COLUMN IF NOT EXISTS finalized_at timestamptz;
ALTER TABLE mio_personal_recycle_batches ADD COLUMN IF NOT EXISTS finalize_retry_at timestamptz;
ALTER TABLE mio_personal_recycle_batches ADD COLUMN IF NOT EXISTS finalize_error text;
DO $lifecycle$
DECLARE old_check record;
BEGIN
  FOR old_check IN SELECT conname FROM pg_constraint
    WHERE conrelid='mio_personal_recycle_batches'::regclass AND contype='c'
      AND pg_get_constraintdef(oid) LIKE '%restored_at%'
  LOOP EXECUTE format('ALTER TABLE mio_personal_recycle_batches DROP CONSTRAINT %I',old_check.conname); END LOOP;
END $lifecycle$;
ALTER TABLE mio_personal_recycle_batches ADD CONSTRAINT mio_personal_recycle_lifecycle_state
  CHECK ((state IN ('open','emptying') AND restored_at IS NULL AND finalized_at IS NULL)
    OR (state='restored' AND restored_at IS NOT NULL AND finalized_at IS NULL)
    OR (state IN ('purged','expired') AND restored_at IS NULL AND finalized_at IS NOT NULL));
CREATE UNIQUE INDEX IF NOT EXISTS mio_personal_recycle_open_item
  ON mio_personal_recycle_batches(root_item_id) WHERE state='open' AND kind='file';
CREATE UNIQUE INDEX IF NOT EXISTS mio_personal_recycle_open_folder
  ON mio_personal_recycle_batches(root_folder_id) WHERE state='open' AND kind='folder';
CREATE INDEX IF NOT EXISTS mio_personal_recycle_owner_page
  ON mio_personal_recycle_batches(owner_id,deleted_at DESC,id DESC) WHERE state='open';
CREATE TABLE IF NOT EXISTS mio_personal_recycle_folders (
  batch_id uuid NOT NULL, owner_id text NOT NULL, folder_id uuid NOT NULL,
  parent_id uuid, name text NOT NULL, name_key text NOT NULL,
  display_depth integer NOT NULL CHECK (display_depth BETWEEN 2 AND 10),
  PRIMARY KEY(batch_id,folder_id),
  FOREIGN KEY(batch_id,owner_id) REFERENCES mio_personal_recycle_batches(id,owner_id),
  FOREIGN KEY(folder_id,owner_id) REFERENCES mio_personal_folders(id,owner_id)
);
CREATE TABLE IF NOT EXISTS mio_personal_recycle_items (
  batch_id uuid NOT NULL, owner_id text NOT NULL, item_id uuid NOT NULL,
  folder_id uuid, asset_id uuid NOT NULL REFERENCES mio_assets(id),
  name text NOT NULL, name_key text NOT NULL,
  PRIMARY KEY(batch_id,item_id),
  FOREIGN KEY(batch_id,owner_id) REFERENCES mio_personal_recycle_batches(id,owner_id),
  FOREIGN KEY(item_id,owner_id) REFERENCES mio_personal_items(id,owner_id)
);
CREATE INDEX IF NOT EXISTS mio_personal_recycle_folder_membership
  ON mio_personal_recycle_folders(folder_id,batch_id);
CREATE INDEX IF NOT EXISTS mio_personal_recycle_item_membership
  ON mio_personal_recycle_items(item_id,batch_id);
-- Completeness checks include same-deletion and unexpectedly active children, not only active rows.
CREATE INDEX IF NOT EXISTS mio_personal_folders_recycle_parent
  ON mio_personal_folders(parent_id,deleted_at,id);
CREATE INDEX IF NOT EXISTS mio_personal_items_recycle_parent
  ON mio_personal_items(folder_id,deleted_at,id);`;

export async function checkPersonalLibrarySchema(database: Pick<Pool, 'query'>) {
  await database.query(
    'SELECT asset_id,owner_id,folder_id,state,response,error_code,error_status FROM mio_personal_uploads LIMIT 0',
  );
  await database.query(
    'SELECT owner_id,request_id,input_hash,response,created_at FROM mio_personal_upload_requests LIMIT 0',
  );
  await database.query(
    'SELECT id,owner_id,parent_id,name,name_key,display_depth,revision,created_at,updated_at,deleted_at FROM mio_personal_folders LIMIT 0',
  );
  await database.query(
    'SELECT owner_id,request_id,input_hash,response,created_at FROM mio_personal_folder_requests LIMIT 0',
  );
  await database.query(
    'SELECT id,owner_id,folder_id,name,name_key,search_tokens,asset_id,source_kind,source_id,revision,created_at,updated_at,deleted_at FROM mio_personal_items LIMIT 0',
  );
  await database.query(
    'SELECT owner_id,request_id,input_hash,response,created_at FROM mio_personal_save_requests LIMIT 0',
  );
  await database.query(
    'SELECT owner_id,request_id,kind,input_hash,response,created_at FROM mio_personal_operation_requests LIMIT 0',
  );
  await database.query(
    'SELECT id,owner_id,asset_id,display_name,deleted_at FROM mio_library_history LIMIT 0',
  );
  await database.query(
    'SELECT id,owner_id,asset_id,consumer_kind,resource_id,position_key FROM mio_library_references LIMIT 0',
  );
  const folderNameIndex = await database.query<{ valid: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid
    WHERE t.oid='mio_personal_folders'::regclass AND i.indisunique AND i.indisvalid
      AND i.indnullsnotdistinct AND i.indnkeyatts=3 AND i.indexprs IS NULL
      AND pg_get_expr(i.indpred,i.indrelid)='(deleted_at IS NULL)'
      AND (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum,ord)
           JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum
           WHERE k.ord<=i.indnkeyatts)=ARRAY['owner_id','parent_id','name_key']::text[]
  ) AS valid`);
  if (!folderNameIndex.rows[0]?.valid)
    throw new Error('PERSONAL_LIBRARY_SCHEMA: active folder uniqueness required');
  const folderParentIndex = await database.query<{ valid: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid
    WHERE t.oid='mio_personal_folders'::regclass AND i.indisvalid AND i.indisready
      AND i.indnkeyatts=4 AND i.indexprs IS NULL
      AND pg_get_expr(i.indpred,i.indrelid)='(deleted_at IS NULL)'
      AND (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum,ord)
           JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum
           WHERE k.ord<=i.indnkeyatts)=ARRAY['owner_id','parent_id','name_key','id']::text[]
  ) AS valid`);
  if (!folderParentIndex.rows[0]?.valid)
    throw new Error('PERSONAL_LIBRARY_SCHEMA: active folder parent index required');
  const itemParentIndex = await database.query<{ valid: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid
    WHERE t.oid='mio_personal_items'::regclass AND i.indisvalid AND i.indisready
      AND i.indnkeyatts=4 AND i.indexprs IS NULL
      AND pg_get_expr(i.indpred,i.indrelid)='(deleted_at IS NULL)'
      AND (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum,ord)
           JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum
           WHERE k.ord<=i.indnkeyatts)=ARRAY['owner_id','folder_id','name_key','id']::text[]
  ) AS valid`);
  if (!itemParentIndex.rows[0]?.valid)
    throw new Error('PERSONAL_LIBRARY_SCHEMA: active item parent index required');
  const searchIndex = await database.query<{ valid: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_class ix ON ix.oid=i.indexrelid JOIN pg_am am ON am.oid=ix.relam
    JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attname='search_tokens'
    JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE i.indrelid='mio_personal_items'::regclass AND i.indisvalid AND i.indisready
      AND am.amname='gin' AND i.indnkeyatts=1 AND i.indexprs IS NULL
      AND i.indkey[0]=a.attnum AND a.attgenerated='s'
      AND pg_get_expr(d.adbin,d.adrelid)='mio_personal_search_tokens(name_key)'
      AND pg_get_expr(i.indpred,i.indrelid)='(deleted_at IS NULL)'
  ) AS valid`);
  if (!searchIndex.rows[0]?.valid)
    throw new Error(
      'PERSONAL_LIBRARY_SCHEMA: generated name tokens and active search GIN required',
    );
  const folderReference = await database.query<{ valid: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM pg_constraint c
    WHERE c.contype='f' AND c.convalidated
      AND c.conrelid='mio_personal_items'::regclass
      AND c.confrelid='mio_personal_folders'::regclass
      AND (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum,ord)
           JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum)
          =ARRAY['folder_id','owner_id']::text[]
      AND (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(c.confkey) WITH ORDINALITY AS k(attnum,ord)
           JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.attnum)
          =ARRAY['id','owner_id']::text[]
  ) AS valid`);
  if (!folderReference.rows[0]?.valid)
    throw new Error('PERSONAL_LIBRARY_SCHEMA: item folder ownership reference required');
}
