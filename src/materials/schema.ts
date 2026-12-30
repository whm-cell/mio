import { accountClosureSchemaSQL } from '../account-deletion/domain-schema.ts';
import type { Pool } from 'pg';

/** Source assets stay held while a live material owns the original object. */
export const materialStorageSchemaSQL = `
CREATE OR REPLACE FUNCTION mio_storage_material_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE','DELETE') THEN
    DELETE FROM mio_asset_holders WHERE owner_id=OLD.owner_id AND holder_type='material' AND holder_id=OLD.id::text
      AND (TG_OP='DELETE' OR NEW.state='deleted' OR OLD.source_asset_id IS DISTINCT FROM NEW.source_asset_id);
  END IF;
  IF TG_OP<>'DELETE' AND NEW.state<>'deleted' AND NEW.source_asset_id IS NOT NULL THEN
    INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      SELECT NEW.owner_id,a.id,'material',NEW.id::text FROM mio_assets a
      WHERE a.id=NEW.source_asset_id AND a.owner_id=NEW.owner_id ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS mio_storage_material_changed ON mio_materials;
CREATE TRIGGER mio_storage_material_changed AFTER INSERT OR UPDATE OF state,source_asset_id OR DELETE
  ON mio_materials FOR EACH ROW EXECUTE FUNCTION mio_storage_material_changed();
INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
  SELECT m.owner_id,a.id,'material',m.id::text FROM mio_materials m JOIN mio_assets a
    ON a.id=m.source_asset_id AND a.owner_id=m.owner_id WHERE m.state<>'deleted' ON CONFLICT DO NOTHING;
`;

const materialTypes = "asset_type IN ('image','video')";
const materialTypePredicate = "(asset_type = ANY (ARRAY['image'::text, 'video'::text]))";

/**
 * The binding tables are the only durable supplier identity. The old upstream columns
 * are removed in-place so a stale line can never be mistaken for the current account.
 */
export const materialSchemaSQL = `
ALTER TABLE IF EXISTS mio_material_references ADD COLUMN IF NOT EXISTS supplier_id text;
DO $$ BEGIN
  IF to_regclass('mio_material_groups') IS NOT NULL THEN
    DROP INDEX IF EXISTS mio_material_groups_upstream_unique;
    ALTER TABLE mio_material_groups DROP COLUMN IF EXISTS upstream_scope;
    ALTER TABLE mio_material_groups DROP COLUMN IF EXISTS upstream_group_id;
    ALTER TABLE mio_material_groups DROP CONSTRAINT IF EXISTS mio_material_groups_state_check;
    UPDATE mio_material_groups SET state='unknown' WHERE state IN ('deleting','failed');
    ALTER TABLE mio_material_groups ADD CONSTRAINT mio_material_groups_state_check
      CHECK(state IN ('creating','ready','unknown','invalidated','deleted'));
  END IF;
  IF to_regclass('mio_materials') IS NOT NULL THEN
    DROP INDEX IF EXISTS mio_materials_upstream_unique;
    ALTER TABLE mio_materials DROP CONSTRAINT IF EXISTS mio_materials_state_check;
    UPDATE mio_materials SET state='unknown' WHERE state='deleting';
    ALTER TABLE mio_materials DROP COLUMN IF EXISTS upstream_asset_id;
    ALTER TABLE mio_materials ADD CONSTRAINT mio_materials_state_check
      CHECK(state IN ('registering','processing','active','rejected','unknown','deleted','failed'));
  END IF;
  IF to_regclass('mio_material_group_bindings') IS NOT NULL THEN
    ALTER TABLE mio_material_group_bindings DROP CONSTRAINT IF EXISTS mio_material_group_bindings_owner_id_id_key;
  END IF;
  IF to_regclass('mio_material_asset_bindings') IS NOT NULL THEN
    ALTER TABLE mio_material_asset_bindings DROP CONSTRAINT IF EXISTS mio_material_asset_bindings_owner_id_id_key;
  END IF;
  IF to_regclass('mio_material_references') IS NOT NULL THEN
    ALTER TABLE mio_material_references ALTER COLUMN upstream_asset_id DROP NOT NULL;
    ALTER TABLE mio_material_references ALTER COLUMN upstream_group_id DROP NOT NULL;
    ALTER TABLE mio_material_references ALTER COLUMN provider_config_id DROP NOT NULL;
    ALTER TABLE mio_material_references DROP CONSTRAINT IF EXISTS mio_material_references_check;
    ALTER TABLE mio_material_references DROP CONSTRAINT IF EXISTS mio_material_references_supplier_triplet_check;
    -- Legacy rows had the two upstream IDs without a supplier identity. They
    -- cannot be safely attributed to a line, so normalize only those rows.
    UPDATE mio_material_references
      SET upstream_group_id=NULL, upstream_asset_id=NULL
      WHERE supplier_id IS NULL
        AND (upstream_group_id IS NOT NULL OR upstream_asset_id IS NOT NULL);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS mio_material_groups (
 id uuid PRIMARY KEY, owner_id text NOT NULL, provider_type text NOT NULL CHECK(provider_type='onelink'),
 provider_config_id uuid NOT NULL,
 group_type text NOT NULL CHECK(group_type IN ('real','aigc')),
 name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 100),
 auth_status text NOT NULL CHECK(auth_status IN ('not_applicable','verified')),
 state text NOT NULL CHECK(state IN ('creating','ready','unknown','invalidated','deleted')),
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0), sync_cursor text,
 sync_lease_id uuid, sync_lease_until timestamptz, last_sync_attempt_at timestamptz,
 last_sync_status text CHECK(last_sync_status IN ('running','succeeded','failed')),
 last_sync_error_code text, last_synced_at timestamptz, source_session_id uuid UNIQUE,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
 UNIQUE(owner_id,id), UNIQUE(owner_id,provider_type,id),
 CHECK((group_type='aigc' AND auth_status='not_applicable') OR (group_type='real' AND auth_status='verified'))
);
ALTER TABLE mio_material_groups DROP COLUMN IF EXISTS upstream_scope;
ALTER TABLE mio_material_groups DROP COLUMN IF EXISTS upstream_group_id;
ALTER TABLE mio_material_groups DROP CONSTRAINT IF EXISTS mio_material_groups_state_check;
ALTER TABLE mio_material_groups ADD CONSTRAINT mio_material_groups_state_check
  CHECK(state IN ('creating','ready','unknown','invalidated','deleted'));
CREATE INDEX IF NOT EXISTS mio_material_groups_live_page ON mio_material_groups(owner_id,created_at DESC,id DESC) WHERE state<>'deleted';
CREATE INDEX IF NOT EXISTS mio_material_groups_live_type_page ON mio_material_groups(owner_id,group_type,created_at DESC,id DESC) WHERE state<>'deleted';
DROP INDEX IF EXISTS mio_material_groups_owner_page;

CREATE TABLE IF NOT EXISTS mio_materials (
 id uuid PRIMARY KEY, owner_id text NOT NULL, provider_type text NOT NULL CHECK(provider_type='onelink'),
 group_id uuid NOT NULL, source_asset_id uuid REFERENCES mio_assets(id),
 asset_type text NOT NULL CHECK(${materialTypes}), name text NOT NULL CHECK(char_length(name)<=100),
 state text NOT NULL CHECK(state IN ('registering','processing','active','rejected','unknown','deleted','failed')),
 upstream_status text, raw_snapshot jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(raw_snapshot)='object' AND octet_length(raw_snapshot::text)<=4096),
 registration_credential_version integer NOT NULL CHECK(registration_credential_version>0),
 last_synced_at timestamptz,next_query_at timestamptz,error_code text,error_message text,revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),deleted_at timestamptz,
 FOREIGN KEY(owner_id,provider_type,group_id) REFERENCES mio_material_groups(owner_id,provider_type,id)
);
ALTER TABLE mio_materials DROP COLUMN IF EXISTS upstream_asset_id;
ALTER TABLE mio_materials DROP CONSTRAINT IF EXISTS mio_materials_asset_type_check;
ALTER TABLE mio_materials ADD CONSTRAINT mio_materials_asset_type_check CHECK(${materialTypes});
CREATE INDEX IF NOT EXISTS mio_materials_live_group_page ON mio_materials(owner_id,group_id,created_at DESC,id DESC) WHERE state<>'deleted';
DROP INDEX IF EXISTS mio_materials_group_page;

CREATE TABLE IF NOT EXISTS mio_material_group_bindings (
 id uuid PRIMARY KEY, owner_id text NOT NULL, provider_type text NOT NULL CHECK(provider_type='onelink'),
 group_id uuid NOT NULL, supplier_id text NOT NULL CHECK(char_length(supplier_id) BETWEEN 1 AND 127 AND supplier_id !~ '[[:cntrl:]]'),
 upstream_group_id text, state text NOT NULL CHECK(state IN ('creating','ready','unknown','invalidated','deleted')),
 lease_id uuid, lease_until timestamptz, last_synced_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
 FOREIGN KEY(owner_id,provider_type,group_id) REFERENCES mio_material_groups(owner_id,provider_type,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS mio_material_group_bindings_group_supplier
  ON mio_material_group_bindings(group_id,supplier_id) WHERE state NOT IN ('invalidated','deleted');
CREATE UNIQUE INDEX IF NOT EXISTS mio_material_group_bindings_supplier_upstream
  ON mio_material_group_bindings(provider_type,supplier_id,upstream_group_id) WHERE upstream_group_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS mio_material_asset_bindings (
 id uuid PRIMARY KEY, owner_id text NOT NULL, provider_type text NOT NULL CHECK(provider_type='onelink'),
 material_id uuid NOT NULL, group_binding_id uuid NOT NULL REFERENCES mio_material_group_bindings(id),
 supplier_id text NOT NULL CHECK(char_length(supplier_id) BETWEEN 1 AND 127 AND supplier_id !~ '[[:cntrl:]]'),
 upstream_asset_id text, upstream_status text,
 state text NOT NULL CHECK(state IN ('certifying','processing','active','rejected','failed','unknown','invalidated','deleted')),
 error_code text, error_message text, lease_id uuid, lease_until timestamptz, next_query_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
 FOREIGN KEY(owner_id,material_id) REFERENCES mio_materials(owner_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS mio_material_asset_bindings_material_supplier
  ON mio_material_asset_bindings(material_id,supplier_id) WHERE state NOT IN ('invalidated','deleted');
CREATE UNIQUE INDEX IF NOT EXISTS mio_material_asset_bindings_supplier_upstream
  ON mio_material_asset_bindings(provider_type,supplier_id,upstream_asset_id) WHERE upstream_asset_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS mio_material_operations (
 id uuid PRIMARY KEY,owner_id text NOT NULL,request_id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('create_group','register_material','delete_material_upstream','delete_group_upstream')),
 target_group_id uuid,target_material_id uuid,input_hash text NOT NULL CHECK(length(input_hash)=64),
 state text NOT NULL CHECK(state IN ('creating','deleting','succeeded','failed','unknown')),
 provider_config_id uuid NOT NULL,credential_version integer NOT NULL CHECK(credential_version>0),
 protocol_snapshot jsonb NOT NULL CHECK(jsonb_typeof(protocol_snapshot)='object' AND protocol_snapshot->>'version'='1' AND octet_length(protocol_snapshot::text)<=1024),
 upstream_request_id text,attempt integer NOT NULL DEFAULT 1 CHECK(attempt=1),lease_id uuid,lease_until timestamptz,
 next_query_at timestamptz,result_local_id uuid,error_code text,error_message text,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(owner_id,kind,request_id),
 FOREIGN KEY(owner_id,target_group_id) REFERENCES mio_material_groups(owner_id,id),
 FOREIGN KEY(owner_id,target_material_id) REFERENCES mio_materials(owner_id,id)
);
CREATE INDEX IF NOT EXISTS mio_material_operations_recovery ON mio_material_operations(next_query_at,lease_until) WHERE state IN ('creating','deleting','unknown');

CREATE TABLE IF NOT EXISTS mio_material_references (
 owner_id text NOT NULL,request_id uuid NOT NULL,input_index integer NOT NULL CHECK(input_index BETWEEN 0 AND 15),
 material_id uuid NOT NULL,group_id uuid NOT NULL,provider_config_id uuid,
 supplier_id text,upstream_asset_id text,upstream_group_id text,source_asset_id uuid,video_job_id uuid,
 asset_type text NOT NULL DEFAULT 'image' CHECK(${materialTypes}),
 state text NOT NULL DEFAULT 'reserved' CHECK(state IN ('reserved','attached','released')),
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(owner_id,request_id,input_index),
 FOREIGN KEY(owner_id,material_id) REFERENCES mio_materials(owner_id,id),
 FOREIGN KEY(owner_id,group_id) REFERENCES mio_material_groups(owner_id,id),
 CHECK(state='released' OR (state='attached')=(video_job_id IS NOT NULL))
);
ALTER TABLE mio_material_references ADD COLUMN IF NOT EXISTS supplier_id text;
ALTER TABLE mio_material_references ALTER COLUMN upstream_asset_id DROP NOT NULL;
ALTER TABLE mio_material_references ALTER COLUMN upstream_group_id DROP NOT NULL;
ALTER TABLE mio_material_references ALTER COLUMN provider_config_id DROP NOT NULL;
ALTER TABLE mio_material_references DROP CONSTRAINT IF EXISTS mio_material_references_supplier_triplet_check;
ALTER TABLE mio_material_references ADD CONSTRAINT mio_material_references_supplier_triplet_check
  CHECK(num_nonnulls(supplier_id,upstream_group_id,upstream_asset_id) IN (0,3));

${materialStorageSchemaSQL}
${accountClosureSchemaSQL([
  ['mio_material_auth_sessions', 'owner_id'],
  ['mio_material_operations', 'owner_id'],
  ['mio_material_references', 'owner_id'],
  ['mio_material_asset_bindings', 'owner_id'],
  ['mio_materials', 'owner_id'],
  ['mio_material_group_bindings', 'owner_id'],
  ['mio_material_groups', 'owner_id'],
])}`;

/** Kept as a separate migration entry for callers that apply video support explicitly. */
export const materialVideoSchemaSQL = `
ALTER TABLE mio_materials DROP CONSTRAINT IF EXISTS mio_materials_asset_type_check;
ALTER TABLE mio_materials ADD CONSTRAINT mio_materials_asset_type_check CHECK(${materialTypes});
ALTER TABLE mio_material_references DROP CONSTRAINT IF EXISTS mio_material_references_asset_type_check;
ALTER TABLE mio_material_references ADD CONSTRAINT mio_material_references_asset_type_check CHECK(${materialTypes});
`;

export async function checkMaterialSchema(pool: Pick<Pool, 'query'>): Promise<void> {
  const storage = await pool.query(`SELECT 1 FROM pg_trigger WHERE tgrelid='mio_materials'::regclass
    AND tgname='mio_storage_material_changed' AND NOT tgisinternal AND tgenabled='O'`);
  if (storage.rowCount !== 1)
    throw new Error('MATERIAL_SCHEMA: storage reference trigger required');
  await pool.query(
    'SELECT id,owner_id,provider_type,provider_config_id,group_type,name,auth_status,state,revision,sync_cursor,sync_lease_id,sync_lease_until,last_sync_attempt_at,last_sync_status,last_sync_error_code,last_synced_at,source_session_id,created_at,updated_at,deleted_at FROM mio_material_groups LIMIT 0',
  );
  await pool.query(
    'SELECT id,owner_id,provider_type,group_id,source_asset_id,asset_type,name,state,upstream_status,raw_snapshot,registration_credential_version,last_synced_at,next_query_at,error_code,error_message,revision,created_at,updated_at,deleted_at FROM mio_materials LIMIT 0',
  );
  await pool.query(
    'SELECT id,owner_id,provider_type,group_id,supplier_id,upstream_group_id,state,lease_id,lease_until,last_synced_at,created_at,updated_at,deleted_at FROM mio_material_group_bindings LIMIT 0',
  );
  await pool.query(
    'SELECT id,owner_id,provider_type,material_id,group_binding_id,supplier_id,upstream_asset_id,upstream_status,state,error_code,error_message,lease_id,lease_until,next_query_at,created_at,updated_at,deleted_at FROM mio_material_asset_bindings LIMIT 0',
  );
  await pool.query(
    'SELECT owner_id,request_id,input_index,material_id,group_id,provider_config_id,supplier_id,upstream_asset_id,upstream_group_id,source_asset_id,video_job_id,state,created_at,asset_type FROM mio_material_references LIMIT 0',
  );
  const types = await pool.query<{
    relname: string;
    conname: string;
    convalidated: boolean;
    predicate: string;
  }>(`
    SELECT t.relname,c.conname,c.convalidated,pg_get_expr(c.conbin,c.conrelid) AS predicate
    FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid
    WHERE c.conrelid IN ('mio_materials'::regclass,'mio_material_references'::regclass)
      AND c.contype='c' AND c.conname IN ('mio_materials_asset_type_check','mio_material_references_asset_type_check')
  `);
  if (
    types.rowCount !== 2 ||
    !['mio_materials', 'mio_material_references'].every((table) =>
      types.rows.some(
        (row) =>
          row.relname === table && row.convalidated && row.predicate === materialTypePredicate,
      ),
    )
  )
    throw new Error('MATERIAL_SCHEMA: image/video asset type constraints required');
  const indexes = await pool.query<{
    name: string;
    columns: string[];
    unique: boolean;
    valid: boolean;
    predicate: string | null;
  }>(`
    SELECT ix.relname AS name,i.indisunique AS unique,i.indisvalid AS valid,
      ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum,ord)
        JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum ORDER BY k.ord) AS columns
      ,pg_get_expr(i.indpred,i.indrelid) AS predicate
    FROM pg_index i JOIN pg_class ix ON ix.oid=i.indexrelid
    WHERE i.indrelid IN ('mio_material_group_bindings'::regclass,'mio_material_asset_bindings'::regclass)
      AND ix.relname IN ('mio_material_group_bindings_group_supplier','mio_material_group_bindings_supplier_upstream',
        'mio_material_asset_bindings_material_supplier','mio_material_asset_bindings_supplier_upstream')
  `);
  const required: readonly [string, string[], string][] = [
    [
      'mio_material_group_bindings_group_supplier',
      ['group_id', 'supplier_id'],
      "(state <> ALL (ARRAY['invalidated'::text, 'deleted'::text]))",
    ],
    [
      'mio_material_group_bindings_supplier_upstream',
      ['provider_type', 'supplier_id', 'upstream_group_id'],
      '(upstream_group_id IS NOT NULL)',
    ],
    [
      'mio_material_asset_bindings_material_supplier',
      ['material_id', 'supplier_id'],
      "(state <> ALL (ARRAY['invalidated'::text, 'deleted'::text]))",
    ],
    [
      'mio_material_asset_bindings_supplier_upstream',
      ['provider_type', 'supplier_id', 'upstream_asset_id'],
      '(upstream_asset_id IS NOT NULL)',
    ],
  ];
  for (const [name, columns, predicate] of required) {
    const row = indexes.rows.find((item) => item.name === name);
    if (
      !row ||
      !row.unique ||
      !row.valid ||
      row.columns.join(',') !== columns.join(',') ||
      row.predicate !== predicate
    )
      throw new Error('MATERIAL_SCHEMA: exact supplier binding indexes required');
  }
}
