import type { Pool } from 'pg';

/** Explicit migration installs collection guards; normal startup remains read-only. */
export const assetGcSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_library_gc_fixture_objects (
  asset_id uuid PRIMARY KEY REFERENCES mio_assets(id),
  owner_id text NOT NULL, object_key text NOT NULL UNIQUE,
  object_version text NOT NULL CHECK(object_version<>'' AND object_version<>'null'),
  etag text NOT NULL CHECK(etag<>''), size_bytes bigint NOT NULL CHECK(size_bytes>0),
  content_type text NOT NULL,
  manifest_sha256 text NOT NULL CHECK(manifest_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS mio_library_gc_claims (
  id uuid PRIMARY KEY, asset_id uuid NOT NULL UNIQUE REFERENCES mio_assets(id),
  owner_id text NOT NULL, approval_id uuid NOT NULL,
  object_key text NOT NULL CHECK(object_key<>''),
  object_version text NOT NULL CHECK(object_version<>'' AND object_version<>'null'),
  etag text NOT NULL CHECK(etag<>''), size_bytes bigint NOT NULL CHECK(size_bytes>0),
  content_type text NOT NULL,
  state text NOT NULL CHECK(state IN ('claimed','deleting','completed')),
  lease_id uuid NOT NULL, lease_until timestamptz NOT NULL,
  error_code text, attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(), completed_at timestamptz,
  CHECK ((state='completed')=(completed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS mio_library_gc_due ON mio_library_gc_claims(lease_until,id)
  WHERE state<>'completed';
CREATE OR REPLACE FUNCTION mio_library_gc_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM mio_assets WHERE id=NEW.asset_id FOR UPDATE;
  IF EXISTS(SELECT 1 FROM mio_library_gc_claims WHERE asset_id=NEW.asset_id) THEN
    RAISE EXCEPTION 'GC_ASSET_BUSY' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS mio_library_gc_reference_guard ON mio_library_references;
CREATE TRIGGER mio_library_gc_reference_guard BEFORE INSERT OR UPDATE OF asset_id ON mio_library_references
  FOR EACH ROW EXECUTE FUNCTION mio_library_gc_guard();
DROP TRIGGER IF EXISTS mio_library_gc_history_guard ON mio_library_history;
CREATE TRIGGER mio_library_gc_history_guard BEFORE INSERT OR UPDATE OF asset_id ON mio_library_history
  FOR EACH ROW EXECUTE FUNCTION mio_library_gc_guard();
`;

export async function checkAssetGcSchema(database: Pick<Pool, 'query'>): Promise<void> {
  await database.query(
    'SELECT asset_id,owner_id,object_key,object_version,etag,size_bytes,content_type,manifest_sha256 FROM mio_library_gc_fixture_objects LIMIT 0',
  );
  await database.query(
    'SELECT id,asset_id,owner_id,approval_id,object_key,object_version,etag,size_bytes,content_type,state,lease_id,lease_until,error_code,attempts,completed_at FROM mio_library_gc_claims LIMIT 0',
  );
  const result = await database.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM pg_trigger WHERE tgname IN ('mio_library_gc_reference_guard','mio_library_gc_history_guard') AND tgrelid IN ('mio_library_references'::regclass,'mio_library_history'::regclass) AND tgenabled='O' AND NOT tgisinternal",
  );
  if (result.rows[0]?.n !== '2') throw new Error('GC_GUARDS_REQUIRED');
}
