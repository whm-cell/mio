/** Explicit transactional upgrade; old discovery never implies a protocol declaration. */
export const legacyProviderUpgradeSQL = `
DO $upgrade$
DECLARE c record; d jsonb; ids jsonb; valid boolean;
BEGIN
  IF EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema()
    AND table_name='mio_provider_model_preferences' AND column_name='category') THEN
    FOR c IN SELECT * FROM mio_provider_configs FOR UPDATE LOOP
      d := c.discovery; ids := d->'ids';
      valid := d->>'status'='connected' AND d->>'scope'='models-only'
        AND d->>'credentialVersion'=c.credential_version::text
        AND jsonb_typeof(ids)='array' AND d->>'checkedAt' ~ '^\\d{4}-\\d{2}-\\d{2}T';
      IF valid THEN
        valid := jsonb_array_length(ids)<=5000 AND NOT EXISTS(
          SELECT 1 FROM jsonb_array_elements(ids) x WHERE jsonb_typeof(x)<>'string'
            OR octet_length(x#>>'{}') NOT BETWEEN 1 AND 256 OR (x#>>'{}') ~ '[[:cntrl:]]');
      END IF;
      IF valid THEN
        UPDATE mio_provider_configs SET catalog_version=1,catalog_credential_version=credential_version,
          catalog_succeeded_at=(d->>'checkedAt')::timestamptz,credential_auth_state='valid' WHERE id=c.id;
        INSERT INTO mio_provider_models(provider_id,raw_model_id,supplier_metadata,metadata_source,
          credential_version,catalog_version,first_seen_at,last_seen_at,membership_state)
          SELECT c.id,x#>>'{}','{}'::jsonb,'legacy-complete-discovery',c.credential_version,1,
            (d->>'checkedAt')::timestamptz,(d->>'checkedAt')::timestamptz,'current'
          FROM jsonb_array_elements(ids) x ON CONFLICT(provider_id,raw_model_id) DO NOTHING;
      ELSIF d->>'credentialVersion'=c.credential_version::text
        AND d->>'error'='UPSTREAM_AUTH_REJECTED' THEN
        UPDATE mio_provider_configs SET credential_auth_state='rejected' WHERE id=c.id;
      END IF;
    END LOOP;
    INSERT INTO mio_provider_models(provider_id,raw_model_id,legacy_ref,unavailable_reason)
      SELECT DISTINCT provider_id,
        CASE WHEN model_ref ~ '^onelink:(chat|image|video|voice|music):.+'
          THEN regexp_replace(model_ref,'^onelink:[^:]+:','') END,
        CASE WHEN model_ref !~ '^onelink:(chat|image|video|voice|music):.+' THEN model_ref END,
        CASE WHEN model_ref !~ '^onelink:(chat|image|video|voice|music):.+' THEN 'LEGACY_MODEL_REF_INVALID' END
      FROM mio_provider_model_preferences ON CONFLICT DO NOTHING;
    ALTER TABLE mio_provider_model_preferences ADD COLUMN model_key uuid;
    UPDATE mio_provider_model_preferences p SET model_key=m.model_key FROM mio_provider_models m
      WHERE m.provider_id=p.provider_id AND
        ((p.model_ref ~ '^onelink:(chat|image|video|voice|music):.+'
          AND m.raw_model_id=regexp_replace(p.model_ref,'^onelink:[^:]+:','') COLLATE "C")
        OR m.legacy_ref=p.model_ref);
    ALTER TABLE mio_provider_model_preferences ALTER COLUMN model_key SET NOT NULL;
    ALTER TABLE mio_provider_model_preferences DROP CONSTRAINT mio_provider_model_preferences_pkey;
    ALTER TABLE mio_provider_model_preferences DROP CONSTRAINT IF EXISTS mio_provider_model_preferences_check;
    DROP INDEX IF EXISTS mio_provider_category_default;
    ALTER TABLE mio_provider_model_preferences RENAME COLUMN category TO usage;
    ALTER TABLE mio_provider_model_preferences ALTER COLUMN model_ref DROP NOT NULL;
    ALTER TABLE mio_provider_model_preferences ADD PRIMARY KEY(provider_id,model_key,usage);
    ALTER TABLE mio_provider_model_preferences ADD FOREIGN KEY(provider_id,model_key)
      REFERENCES mio_provider_models(provider_id,model_key);
    ALTER TABLE mio_provider_model_preferences ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
  END IF;
END $upgrade$;
`;

/** Owner/config pairs come from existing conversation metadata, never from a model response. */
export const providerReferencesSQL = `
INSERT INTO mio_provider_models(provider_id,raw_model_id,legacy_ref,unavailable_reason)
SELECT DISTINCT c.id,
  CASE WHEN r."modelRef" ~ '^onelink:(chat|image|video|voice|music):.+'
    THEN regexp_replace(r."modelRef",'^onelink:[^:]+:','') END,
  CASE WHEN r."modelRef" !~ '^onelink:(chat|image|video|voice|music):.+'
    THEN r."modelRef" END,
  CASE WHEN r."modelRef" !~ '^onelink:(chat|image|video|voice|music):.+'
    THEN 'LEGACY_MODEL_REF_INVALID' END
FROM jsonb_to_recordset($1::jsonb) r("ownerId" text,"providerId" text,"modelRef" text)
JOIN mio_provider_configs c ON c.owner_id=r."ownerId" AND c.id::text=r."providerId"
WHERE r."modelRef" IS NOT NULL AND r."modelRef" !~ '^onelink:model:[0-9a-f-]{36}$'
ON CONFLICT DO NOTHING;
`;

export const providerModelKeysUpgradeSQL = `
DO $$
DECLARE target record;
BEGIN
  FOR target IN SELECT * FROM (VALUES
    ('mio_provider_model_preferences', 'usage'),
    ('mio_provider_model_verifications', 'operation')
  ) AS tables(table_name, scope_column) LOOP
    IF EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=target.table_name::regclass
      AND attname='model_key' AND attnum>0 AND NOT attisdropped) THEN
      EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS raw_model_id text COLLATE "C"', target.table_name);
      -- A pre-dynamic, unparseable legacy reference has no raw ID. Reserve its UUID under
      -- an invalid raw ID to retain the record without attaching it to a real model.
      EXECUTE format('UPDATE %I p SET raw_model_id=COALESCE(m.raw_model_id,chr(1)||m.model_key::text)
        FROM mio_provider_models m WHERE m.provider_id=p.provider_id AND m.model_key=p.model_key',
        target.table_name);
      EXECUTE format('ALTER TABLE %I ALTER COLUMN raw_model_id SET NOT NULL, DROP COLUMN model_key',
        target.table_name);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid=target.table_name::regclass AND contype='p') THEN
      EXECUTE format('ALTER TABLE %I ADD PRIMARY KEY (provider_id, raw_model_id, %I)',
        target.table_name, target.scope_column);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid=target.table_name::regclass AND contype='f'
      AND confrelid='mio_provider_configs'::regclass) THEN
      EXECUTE format('ALTER TABLE %I ADD FOREIGN KEY (provider_id) REFERENCES mio_provider_configs(id)',
        target.table_name);
    END IF;
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid='mio_provider_model_routes'::regclass AND contype='p'
  ) THEN
    ALTER TABLE mio_provider_model_routes ADD PRIMARY KEY (provider_type, raw_model_id, operation);
  END IF;
  IF to_regclass('mio_provider_model_adaptations') IS NOT NULL THEN
    INSERT INTO mio_provider_model_verifications (
      provider_id, raw_model_id, operation, declaration_version, driver,
      verification_status, verified_at, verification_evidence, tested_tuple
    )
    SELECT a.provider_id, m.raw_model_id, a.operation, a.declaration_version, a.profile,
      'verified', a.verified_at, a.verification_evidence,
      CASE WHEN jsonb_typeof(a.tested_tuple) = 'object'
        THEN a.tested_tuple - 'adaptationOrigin' ELSE a.tested_tuple END
    FROM mio_provider_model_adaptations a
    JOIN mio_provider_models m ON m.provider_id=a.provider_id AND m.model_key=a.model_key
    JOIN mio_provider_configs c ON c.id=a.provider_id
    JOIN mio_provider_model_routes r
      ON r.provider_type=c.provider_type AND r.raw_model_id=m.raw_model_id
      AND r.operation=a.operation AND r.driver=a.profile AND r.enabled
    WHERE a.verification_status='verified'
    ON CONFLICT (provider_id, raw_model_id, operation) DO NOTHING;
    DROP TABLE mio_provider_model_adaptations;
  END IF;
END $$;
`;

export const providerCatalogUpgradeSQL = `
ALTER TABLE mio_provider_catalog_models
  ADD COLUMN IF NOT EXISTS model_key uuid,
  DROP COLUMN IF EXISTS allow_undiscovered,
  ALTER COLUMN user_visible SET DEFAULT false;
UPDATE mio_provider_catalog_models SET model_key=gen_random_uuid() WHERE model_key IS NULL;
ALTER TABLE mio_provider_catalog_models
  ALTER COLUMN model_key SET DEFAULT gen_random_uuid(),
  ALTER COLUMN model_key SET NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='mio_provider_catalog_models'::regclass
    AND conname='mio_provider_catalog_models_model_key_key') THEN
    ALTER TABLE mio_provider_catalog_models ADD UNIQUE(model_key);
  END IF;
  IF to_regclass('mio_provider_model_policies') IS NOT NULL THEN
    INSERT INTO mio_provider_catalog_models (
      provider_type, raw_model_id, display_label, user_visible, call_notes, origin_source, updated_by, created_at, updated_at
    )
    SELECT provider_type, raw_model_id, display_label, user_visible, call_notes, 'admin-manual', updated_by, created_at, updated_at
    FROM mio_provider_model_policies
    ON CONFLICT (provider_type, raw_model_id) DO NOTHING;
    DROP TABLE mio_provider_model_policies;
  END IF;
END $$;
INSERT INTO mio_provider_catalog_models (
  provider_type, raw_model_id, vendor_label, category, user_visible, origin_source, created_at, updated_at
)
SELECT DISTINCT ON (provider_type, raw_model_id)
  provider_type, raw_model_id, vendor, classification,
  bool_or(enabled) OVER (PARTITION BY provider_type, raw_model_id),
  'route-import', created_at, updated_at
FROM mio_provider_model_routes
ORDER BY provider_type, raw_model_id, updated_at DESC, operation COLLATE "C"
ON CONFLICT (provider_type, raw_model_id) DO NOTHING;
UPDATE mio_provider_catalog_models c SET user_visible=false
WHERE c.user_visible AND NOT EXISTS (
  SELECT 1 FROM mio_provider_model_routes r
  WHERE r.provider_type=c.provider_type AND r.raw_model_id=c.raw_model_id AND r.enabled
);
UPDATE mio_provider_model_preferences p SET model_ref='onelink:model:'||c.model_key::text
FROM mio_provider_configs config JOIN mio_provider_catalog_models c USING (provider_type)
WHERE p.provider_id=config.id AND p.raw_model_id=c.raw_model_id AND p.model_ref IS NULL
  AND p.usage IN ('chat','image','video');
UPDATE mio_provider_models SET supplier_metadata='{}',metadata_source=NULL
WHERE metadata_source='admin-curated-hidden';
`;

export const providerModelKeysCheckSQL = `
    SELECT (
      SELECT count(*)=2 AND bool_and(
        a.attnotnull AND a.attcollation='"C"'::regcollation AND
        (SELECT count(*)=1 AND bool_and(
          f.confrelid='mio_provider_configs'::regclass AND f.convalidated AND f.conenforced
          AND pg_get_constraintdef(f.oid)='FOREIGN KEY (provider_id) REFERENCES mio_provider_configs(id)'
        ) FROM pg_constraint f WHERE f.conrelid=a.attrelid AND f.contype='f')
      )
      FROM pg_attribute a WHERE a.attrelid IN (
        'mio_provider_model_preferences'::regclass,'mio_provider_model_verifications'::regclass
      ) AND a.attname='raw_model_id' AND a.attnum>0 AND NOT a.attisdropped
    ) AS keys_valid, (
      SELECT count(*)=2 AND bool_and(a.attnotnull AND CASE a.attname
        WHEN 'model_key' THEN pg_get_expr(d.adbin,d.adrelid)='gen_random_uuid()' AND EXISTS(
          SELECT 1 FROM pg_index i WHERE i.indrelid=a.attrelid AND i.indisunique AND i.indisvalid
            AND i.indisready AND i.indpred IS NULL AND i.indexprs IS NULL AND i.indnkeyatts=1
            AND i.indkey[0]=a.attnum
        )
        ELSE pg_get_expr(d.adbin,d.adrelid)='false' END)
      FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
      WHERE a.attrelid='mio_provider_catalog_models'::regclass
        AND a.attname IN ('model_key','user_visible') AND NOT a.attisdropped
    ) AND NOT EXISTS(
      SELECT 1 FROM pg_attribute WHERE attrelid='mio_provider_catalog_models'::regclass
        AND attname='allow_undiscovered' AND NOT attisdropped
    ) AS catalog_valid`;
