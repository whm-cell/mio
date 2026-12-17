import { accountClosureSchemaSQL } from '../account-deletion/domain-schema.ts';
import type { Pool } from 'pg';
import { audioSchemaSQL, checkAudioSchema } from '../audio/jobs/schema.ts';
import { voiceSchemaSQL, checkVoiceSchema } from '../audio/voices/schema.ts';
import { categories } from './contracts.ts';
import {
  checkProviderOperations,
  providerOperationCheck,
  upgradeProviderOperationSQL,
} from './operation-schema.ts';
import {
  legacyProviderUpgradeSQL,
  providerCatalogUpgradeSQL,
  providerModelKeysCheckSQL,
  providerModelKeysUpgradeSQL,
} from './schema-migration.ts';
export { providerReferencesSQL } from './schema-migration.ts';

const platformDefaultUsageValues = categories.map((usage) => `'${usage}'`);
const platformDefaultUsageCheck = `CHECK (usage IN (${platformDefaultUsageValues.join(',')}))`;
const platformDefaultUsageDefinition = `CHECK ((usage = ANY (ARRAY[${platformDefaultUsageValues.map((value) => `${value}::text`).join(', ')}])))`;
const currentPlatformDefaultUsageSQL = `
  SELECT 1 FROM pg_constraint
  WHERE conrelid='mio_provider_platform_defaults'::regclass
    AND contype='c' AND convalidated AND conenforced
    AND conname='mio_provider_platform_defaults_usage_check'
    AND pg_get_constraintdef(oid)=$usage_definition$${platformDefaultUsageDefinition}$usage_definition$`;

/** Explicit migration only. Startup runs the read-only check below. */
export const providerSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_provider_configs (
  id uuid PRIMARY KEY, owner_id text NOT NULL UNIQUE,
  provider_type text NOT NULL DEFAULT 'onelink' CHECK(provider_type='onelink'),
  enabled boolean NOT NULL DEFAULT true,
  default_image_watermark boolean NOT NULL DEFAULT false,
  default_video_watermark boolean NOT NULL DEFAULT false,
  revision integer NOT NULL CHECK(revision>0), credential_version integer NOT NULL CHECK(credential_version>0),
  cipher_format smallint NOT NULL CHECK(cipher_format=1), master_key_id text NOT NULL,
  nonce bytea NOT NULL CHECK(octet_length(nonce)=12), ciphertext bytea NOT NULL,
  auth_tag bytea NOT NULL CHECK(octet_length(auth_tag)=16), discovery jsonb,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
DO $$ BEGIN
  IF (SELECT count(*) FROM pg_attribute
    WHERE attrelid='mio_provider_configs'::regclass AND attnum>0 AND NOT attisdropped
      AND attname IN ('catalog_version','catalog_credential_version','catalog_succeeded_at',
        'latest_refresh_seq','last_attempt_seq','last_attempt_credential_version','last_attempt_started_at',
        'last_attempt_finished_at','last_attempt_status','last_attempt_error_code','credential_auth_state')) <> 11 THEN
    ALTER TABLE mio_provider_configs
      ADD COLUMN IF NOT EXISTS catalog_version integer CHECK(catalog_version>0),
      ADD COLUMN IF NOT EXISTS catalog_credential_version integer CHECK(catalog_credential_version>0),
      ADD COLUMN IF NOT EXISTS catalog_succeeded_at timestamptz,
      ADD COLUMN IF NOT EXISTS latest_refresh_seq integer NOT NULL DEFAULT 0 CHECK(latest_refresh_seq>=0),
      ADD COLUMN IF NOT EXISTS last_attempt_seq integer,
      ADD COLUMN IF NOT EXISTS last_attempt_credential_version integer,
      ADD COLUMN IF NOT EXISTS last_attempt_started_at timestamptz,
      ADD COLUMN IF NOT EXISTS last_attempt_finished_at timestamptz,
      ADD COLUMN IF NOT EXISTS last_attempt_status text CHECK(last_attempt_status IN ('running','connected','failed')),
      ADD COLUMN IF NOT EXISTS last_attempt_error_code text,
      ADD COLUMN IF NOT EXISTS credential_auth_state text NOT NULL DEFAULT 'unchecked'
        CHECK(credential_auth_state IN ('unchecked','valid','rejected'));
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS mio_provider_models (
  model_key uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES mio_provider_configs(id),
  raw_model_id text COLLATE "C", legacy_ref text, unavailable_reason text,
  supplier_metadata jsonb NOT NULL DEFAULT '{}',
  metadata_source text, credential_version integer, catalog_version integer,
  first_seen_at timestamptz, last_seen_at timestamptz,
  membership_state text NOT NULL DEFAULT 'historical' CHECK(membership_state IN ('current','removed','historical')),
  UNIQUE(provider_id,model_key), UNIQUE(provider_id,raw_model_id), UNIQUE(provider_id,legacy_ref),
  CHECK(raw_model_id IS NOT NULL OR (legacy_ref IS NOT NULL AND membership_state='historical')),
  CHECK(raw_model_id IS NULL OR (octet_length(raw_model_id) BETWEEN 1 AND 256 AND raw_model_id !~ '[[:cntrl:]]')),
  CHECK((credential_version IS NULL AND catalog_version IS NULL AND first_seen_at IS NULL AND last_seen_at IS NULL)
    OR (credential_version>0 AND catalog_version>0 AND first_seen_at IS NOT NULL AND last_seen_at IS NOT NULL)),
  CHECK(membership_state<>'current' OR (credential_version IS NOT NULL AND catalog_version IS NOT NULL))
);
DO $$ BEGIN
  IF (SELECT count(*) FROM pg_attribute
    WHERE attrelid='mio_provider_models'::regclass AND attnum>0 AND NOT attisdropped
      AND attname IN ('display_name','description_override')) <> 2 THEN
    ALTER TABLE mio_provider_models
      ADD COLUMN IF NOT EXISTS display_name text,
      ADD COLUMN IF NOT EXISTS description_override text;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute
    WHERE attrelid='mio_provider_models'::regclass AND attnum>0 AND NOT attisdropped
      AND attname IN ('classification','classification_source')) THEN
    ALTER TABLE mio_provider_models
      DROP COLUMN IF EXISTS classification,
      DROP COLUMN IF EXISTS classification_source;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='mio_provider_models'::regclass
    AND conname='mio_provider_models_display_name_length') THEN
    ALTER TABLE mio_provider_models ADD CONSTRAINT mio_provider_models_display_name_length
      CHECK(char_length(display_name)<=100) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='mio_provider_models'::regclass
    AND conname='mio_provider_models_description_override_length') THEN
    ALTER TABLE mio_provider_models ADD CONSTRAINT mio_provider_models_description_override_length
      CHECK(char_length(description_override)<=500) NOT VALID;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='mio_provider_models'::regclass
    AND conname='mio_provider_models_display_name_length' AND contype='c' AND conenforced
    AND pg_get_expr(conbin,conrelid)='(char_length(display_name) <= 100)' AND NOT convalidated) THEN
    ALTER TABLE mio_provider_models VALIDATE CONSTRAINT mio_provider_models_display_name_length;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='mio_provider_models'::regclass
    AND conname='mio_provider_models_description_override_length' AND contype='c' AND conenforced
    AND pg_get_expr(conbin,conrelid)='(char_length(description_override) <= 500)' AND NOT convalidated) THEN
    ALTER TABLE mio_provider_models VALIDATE CONSTRAINT mio_provider_models_description_override_length;
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS mio_provider_model_routes (
  provider_type text NOT NULL DEFAULT 'onelink'
    CHECK (provider_type = 'onelink'),
  raw_model_id text COLLATE "C" NOT NULL
    CHECK (octet_length(raw_model_id) BETWEEN 1 AND 256 AND raw_model_id !~ '[[:cntrl:]]'),
  operation text NOT NULL
    CHECK (${providerOperationCheck}),
  vendor text NOT NULL
    CHECK (char_length(vendor) BETWEEN 1 AND 64 AND vendor ~ '^[a-z0-9-]+$'),
  driver text NOT NULL
    CHECK (char_length(driver) BETWEEN 1 AND 64 AND driver ~ '^[a-z0-9-]+$'),
  classification text NOT NULL
    CHECK (classification IN ('chat', 'image', 'video', 'voice', 'music')),
  submit_path text NOT NULL
    CHECK (
      char_length(submit_path) BETWEEN 2 AND 256
      AND submit_path ~ '^/[A-Za-z0-9._/{}-]+$'
      AND position('..' in submit_path) = 0
      AND position('//' in submit_path) = 0
    ),
  edit_path text
    CHECK (
      edit_path IS NULL OR (
        char_length(edit_path) BETWEEN 2 AND 256
        AND edit_path ~ '^/[A-Za-z0-9._/{}-]+$'
        AND position('..' in edit_path) = 0
        AND position('//' in edit_path) = 0
      )
    ),
  query_path_template text
    CHECK (
      query_path_template IS NULL OR (
        char_length(query_path_template) BETWEEN 2 AND 256
        AND query_path_template ~ '^/[A-Za-z0-9._/{}-]+$'
        AND position('..' in query_path_template) = 0
        AND position('//' in query_path_template) = 0
        AND position('{task_id}' in query_path_template) > 0
      )
    ),
  param_spec jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(param_spec) = 'object'),
  request_defaults jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(request_defaults) = 'object'),
  output_spec jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(output_spec) = 'object'),
  capability_metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(capability_metadata) = 'object'),
  source_kind text NOT NULL
    CHECK (source_kind IN ('protocol-reference', 'runtime-observation')),
  source text NOT NULL
    CHECK (char_length(btrim(source)) BETWEEN 1 AND 500),
  source_version text NOT NULL
    CHECK (char_length(btrim(source_version)) BETWEEN 1 AND 200),
  declaration_version integer NOT NULL DEFAULT 1
    CHECK (declaration_version >= 1),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_type, raw_model_id, operation)
);
DO $$
DECLARE
  target_table regclass;
  rec record;
BEGIN
  FOREACH target_table IN ARRAY ARRAY['mio_provider_model_routes'::regclass] LOOP
    FOR rec IN
      SELECT conname FROM pg_constraint
      WHERE conrelid = target_table AND contype = 'c'
        AND conname <> 'mio_provider_model_routes_submit_path_safe_check'
        AND position('operation' in pg_get_constraintdef(oid)) > 0
        AND position('image.generate' in pg_get_constraintdef(oid)) > 0
        AND position('video.generate' in pg_get_constraintdef(oid)) = 0
    LOOP
      EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', target_table, rec.conname);
    END LOOP;
  END LOOP;
  FOR rec IN
    SELECT conname FROM pg_constraint
    WHERE conrelid='mio_provider_model_routes'::regclass AND contype='c'
      AND (conname='mio_provider_model_routes_submit_path_check'
        OR (conname='mio_provider_model_routes_submit_path_safe_check' AND
          position('generateContent' in pg_get_constraintdef(oid))=0))
  LOOP
    EXECUTE format('ALTER TABLE mio_provider_model_routes DROP CONSTRAINT %I', rec.conname);
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid='mio_provider_model_routes'::regclass
      AND conname='mio_provider_model_routes_submit_path_safe_check'
  ) THEN
    ALTER TABLE mio_provider_model_routes ADD CONSTRAINT mio_provider_model_routes_submit_path_safe_check
      CHECK (
        char_length(submit_path) BETWEEN 2 AND 256
        AND submit_path ~ '^/[A-Za-z0-9._:/{}-]+$'
        AND position('..' in submit_path) = 0
        AND position('//' in submit_path) = 0
        AND (position(':' in submit_path) = 0 OR submit_path = '/v1beta/models/{model}:predictLongRunning'
          OR (operation='image.generate' AND driver='gemini-images'
            AND submit_path = '/v1beta/models/{model}:generateContent'))
      ) NOT VALID;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid='mio_provider_model_routes'::regclass
      AND conname='mio_provider_model_routes_video_route_check'
      AND position('wanxiang-videos' in pg_get_constraintdef(oid))=0
  ) THEN
    ALTER TABLE mio_provider_model_routes DROP CONSTRAINT mio_provider_model_routes_video_route_check;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid='mio_provider_model_routes'::regclass
      AND conname='mio_provider_model_routes_video_route_check'
  ) THEN
    ALTER TABLE mio_provider_model_routes ADD CONSTRAINT mio_provider_model_routes_video_route_check
      CHECK (
        operation <> 'video.generate' OR (
          classification = 'video'
          AND driver IN ('volcengine-ark-videos','kling-videos','vidu-videos','veo-videos','happyhorse-videos','wanxiang-videos')
          AND edit_path IS NULL
          AND CASE driver
            WHEN 'volcengine-ark-videos' THEN
              submit_path = '/volc/api/v3/contents/generations/tasks'
              AND query_path_template = '/volc/api/v3/contents/generations/tasks/{task_id}'
            WHEN 'kling-videos' THEN
              submit_path IN (
                '/kling/v1/videos/text2video','/kling/v1/videos/image2video',
                '/kling/v1/videos/multi-image2video','/kling/v1/videos/omni-video','/kling/v1/videos/avatar/image2video'
              )
              AND query_path_template = submit_path || '/{task_id}'
            WHEN 'vidu-videos' THEN
              submit_path IN (
                '/vidu/ent/v2/text2video','/vidu/ent/v2/img2video',
                '/vidu/ent/v2/start-end2video','/vidu/ent/v2/reference2video'
              )
              AND query_path_template = '/vidu/ent/v2/tasks/{task_id}/creations'
            WHEN 'veo-videos' THEN
              submit_path = '/v1beta/models/{model}:predictLongRunning'
              AND query_path_template = '/v1beta/operations/{task_id}'
            WHEN 'wanxiang-videos' THEN
              submit_path = '/wanxiang/v1/services/aigc/video-generation/video-synthesis'
              AND query_path_template = '/wanxiang/v1/tasks/{task_id}'
            WHEN 'happyhorse-videos' THEN
              submit_path = '/happyhorse/v1/services/aigc/video-generation/video-synthesis'
              AND query_path_template = '/happyhorse/v1/tasks/{task_id}'
            ELSE false
          END
          AND jsonb_typeof(param_spec) = 'object'
          AND param_spec - 'parameters' = jsonb_build_object('supportedModes', param_spec->'supportedModes')
          AND (NOT (param_spec ? 'parameters') OR jsonb_typeof(param_spec->'parameters')='object')
          AND jsonb_typeof(param_spec->'supportedModes') = 'array'
          AND jsonb_array_length(param_spec->'supportedModes') BETWEEN 1 AND 8
          AND param_spec->'supportedModes' <@
            '["text_to_video","first_frame","last_frame","start_end","reference_subjects","full","video_ref","video_edit","avatar"]'::jsonb
          AND CASE WHEN submit_path='/kling/v1/videos/avatar/image2video'
            THEN param_spec->'supportedModes'='["avatar"]'::jsonb
            ELSE NOT ((param_spec->'supportedModes') ? 'avatar') END
          AND request_defaults = '{}'::jsonb
          AND output_spec = '{}'::jsonb
          AND capability_metadata = jsonb_build_object(
            'video', jsonb_build_object(
              'modes', param_spec->'supportedModes',
              'cancellation', jsonb_build_object('supported', false)
            )
          )
        )
      ) NOT VALID;
  END IF;
  FOR rec IN
    SELECT conname FROM pg_constraint
    WHERE conrelid='mio_provider_model_routes'::regclass AND contype='c'
      AND NOT convalidated AND conname IN (
        'mio_provider_model_routes_submit_path_safe_check',
        'mio_provider_model_routes_video_route_check'
      )
  LOOP
    EXECUTE format('ALTER TABLE mio_provider_model_routes VALIDATE CONSTRAINT %I', rec.conname);
  END LOOP;
END $$;
CREATE TABLE IF NOT EXISTS mio_provider_model_verifications (
  provider_id uuid NOT NULL REFERENCES mio_provider_configs(id),
  raw_model_id text COLLATE "C" NOT NULL,
  operation text NOT NULL
    CHECK (${providerOperationCheck}),
  declaration_version integer NOT NULL
    CHECK (declaration_version > 0),
  driver text NOT NULL
    CHECK (char_length(driver) BETWEEN 1 AND 64 AND driver ~ '^[a-z0-9-]+$'),
  verification_status text NOT NULL DEFAULT 'unverified'
    CHECK (verification_status IN ('unverified', 'verified')),
  verified_at timestamptz,
  verification_evidence text,
  tested_tuple jsonb,
  PRIMARY KEY (provider_id, raw_model_id, operation)
);
${upgradeProviderOperationSQL('mio_provider_model_routes')}
${upgradeProviderOperationSQL('mio_provider_model_verifications')}
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute
    WHERE attrelid='mio_provider_model_verifications'::regclass AND attnum>0 AND NOT attisdropped
      AND attname='adaptation_origin') THEN
    ALTER TABLE mio_provider_model_verifications DROP COLUMN IF EXISTS adaptation_origin;
  END IF;
END $$;
${legacyProviderUpgradeSQL}
CREATE TABLE IF NOT EXISTS mio_provider_model_preferences (
  provider_id uuid NOT NULL REFERENCES mio_provider_configs(id),
  raw_model_id text COLLATE "C" NOT NULL, model_ref text,
  usage text NOT NULL CHECK(usage IN ('chat','image','video','voice','music')),
  enabled boolean NOT NULL, is_default boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(provider_id,raw_model_id,usage)
);
ALTER TABLE mio_provider_model_preferences
  ADD COLUMN IF NOT EXISTS hidden_credential_version integer;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conrelid='mio_provider_model_preferences'::regclass
      AND conname='mio_provider_model_preferences_hidden_check') THEN
    ALTER TABLE mio_provider_model_preferences ADD CONSTRAINT mio_provider_model_preferences_hidden_check
      CHECK (hidden_credential_version IS NULL OR
        (hidden_credential_version > 0 AND NOT enabled AND NOT is_default)) NOT VALID;
  END IF;
END $$;
ALTER TABLE mio_provider_model_preferences
  VALIDATE CONSTRAINT mio_provider_model_preferences_hidden_check;
${providerModelKeysUpgradeSQL}
CREATE UNIQUE INDEX IF NOT EXISTS mio_provider_usage_default
  ON mio_provider_model_preferences(provider_id,usage) WHERE is_default;
CREATE TABLE IF NOT EXISTS mio_provider_catalog_models (
  model_key uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  provider_type text NOT NULL DEFAULT 'onelink'
    CHECK (provider_type = 'onelink'),
  raw_model_id text COLLATE "C" NOT NULL
    CHECK (octet_length(raw_model_id) BETWEEN 1 AND 256 AND raw_model_id !~ '[[:cntrl:]]'),
  display_label text
    CHECK (display_label IS NULL OR char_length(display_label) <= 100),
  vendor_label text
    CHECK (vendor_label IS NULL OR char_length(vendor_label) <= 64),
  category text
    CHECK (category IS NULL OR category IN ('chat', 'image', 'video', 'voice', 'music')),
  description text
    CHECK (description IS NULL OR char_length(description) <= 1000),
  supplier_metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(supplier_metadata) = 'object'),
  user_visible boolean NOT NULL DEFAULT false,
  call_notes text
    CHECK (call_notes IS NULL OR char_length(call_notes) <= 2000),
  origin_source text NOT NULL DEFAULT 'admin-manual'
    CHECK (origin_source IN ('onelink-import', 'admin-manual', 'route-import')),
  updated_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_type, raw_model_id)
);
CREATE TABLE IF NOT EXISTS mio_provider_platform_defaults (
  provider_type text NOT NULL DEFAULT 'onelink' CHECK (provider_type = 'onelink'),
  usage text NOT NULL CONSTRAINT mio_provider_platform_defaults_usage_check ${platformDefaultUsageCheck},
  raw_model_id text COLLATE "C" NOT NULL,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_type, usage),
  CONSTRAINT mio_provider_platform_defaults_catalog_fkey
    FOREIGN KEY (provider_type, raw_model_id)
    REFERENCES mio_provider_catalog_models(provider_type, raw_model_id) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS mio_provider_scene_bindings (
  scene_key text COLLATE "C" PRIMARY KEY
    CHECK (scene_key ~ '^[a-z0-9][a-z0-9._-]{1,63}$'),
  provider_type text NOT NULL DEFAULT 'onelink'
    CHECK (provider_type = 'onelink'),
  enabled boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1
    CHECK (revision >= 1),
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mio_provider_scene_binding_models (
  scene_key text COLLATE "C" NOT NULL
    REFERENCES mio_provider_scene_bindings(scene_key) ON DELETE CASCADE,
  priority smallint NOT NULL
    CHECK (priority BETWEEN 0 AND 5),
  provider_type text NOT NULL DEFAULT 'onelink'
    CHECK (provider_type = 'onelink'),
  raw_model_id text COLLATE "C" NOT NULL,
  PRIMARY KEY (scene_key, priority),
  UNIQUE (scene_key, raw_model_id),
  CONSTRAINT mio_provider_scene_binding_models_catalog_fkey
    FOREIGN KEY (provider_type, raw_model_id)
    REFERENCES mio_provider_catalog_models(provider_type, raw_model_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS mio_provider_scene_binding_models_model_idx
  ON mio_provider_scene_binding_models (provider_type, raw_model_id);
DO $$ BEGIN
  IF NOT EXISTS (${currentPlatformDefaultUsageSQL}) THEN
    ALTER TABLE mio_provider_platform_defaults
      DROP CONSTRAINT IF EXISTS mio_provider_platform_defaults_usage_check,
      ADD CONSTRAINT mio_provider_platform_defaults_usage_check ${platformDefaultUsageCheck};
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS mio_provider_model_route_revisions (
  id uuid PRIMARY KEY,
  provider_type text NOT NULL DEFAULT 'onelink'
    CHECK (provider_type = 'onelink'),
  raw_model_id text COLLATE "C" NOT NULL
    CHECK (octet_length(raw_model_id) BETWEEN 1 AND 256 AND raw_model_id !~ '[[:cntrl:]]'),
  operation text NOT NULL
    CHECK (${providerOperationCheck}),
  declaration_version integer NOT NULL
    CHECK (declaration_version >= 1),
  action text NOT NULL
    CHECK (action IN ('create', 'update', 'enable', 'disable', 'delete', 'rollback', 'cli-import')),
  actor_type text NOT NULL
    CHECK (actor_type IN ('admin', 'cli')),
  actor_id text,
  actor_name text NOT NULL
    CHECK (char_length(btrim(actor_name)) BETWEEN 1 AND 128),
  summary text
    CHECK (summary IS NULL OR char_length(summary) <= 500),
  before_route jsonb
    CHECK (before_route IS NULL OR jsonb_typeof(before_route) = 'object'),
  after_route jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mio_provider_model_route_revisions_after_route_check CHECK (
    (action = 'delete' AND after_route IS NULL)
    OR (action <> 'delete' AND after_route IS NOT NULL AND jsonb_typeof(after_route) = 'object')
  )
);
${upgradeProviderOperationSQL('mio_provider_model_route_revisions')}
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute
    WHERE attrelid='mio_provider_model_route_revisions'::regclass AND attnum>0 AND NOT attisdropped
      AND attname='after_route' AND attnotnull) THEN
    ALTER TABLE mio_provider_model_route_revisions ALTER COLUMN after_route DROP NOT NULL;
  END IF;
END $$;
DO $$
DECLARE
  target_table regclass;
  rec record;
BEGIN
  FOREACH target_table IN ARRAY ARRAY[
    'mio_provider_model_verifications'::regclass,
    'mio_provider_model_route_revisions'::regclass
  ] LOOP
    FOR rec IN
      SELECT conname FROM pg_constraint
      WHERE conrelid=target_table AND contype='c'
        AND position('operation' in pg_get_constraintdef(oid)) > 0
        AND position('image.generate' in pg_get_constraintdef(oid)) > 0
        AND position('video.generate' in pg_get_constraintdef(oid)) = 0
    LOOP
      EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', target_table, rec.conname);
    END LOOP;
  END LOOP;
  FOR rec IN
    SELECT conrelid, conname FROM pg_constraint
    WHERE conrelid IN (
      'mio_provider_model_routes'::regclass,
      'mio_provider_model_verifications'::regclass,
      'mio_provider_model_route_revisions'::regclass
    ) AND contype='c'
      AND conname IN (
        'mio_provider_model_routes_operation_v1_check',
        'mio_provider_model_verifications_operation_v1_check',
        'mio_provider_model_route_revisions_operation_v1_check'
      )
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', rec.conrelid::regclass, rec.conname);
  END LOOP;
  -- Canonical expressions follow pg_get_expr, as with the operation constraint upgrade.
  FOR rec IN SELECT * FROM (VALUES
    ('mio_provider_model_route_revisions_action_check',
      $check$(action = ANY (ARRAY['create'::text, 'update'::text, 'enable'::text, 'disable'::text, 'delete'::text, 'rollback'::text, 'cli-import'::text]))$check$),
    ('mio_provider_model_route_revisions_after_route_check',
      $check$(((action = 'delete'::text) AND (after_route IS NULL)) OR ((action <> 'delete'::text) AND (after_route IS NOT NULL) AND (jsonb_typeof(after_route) = 'object'::text)))$check$)
  ) AS checks(name,expression) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid='mio_provider_model_route_revisions'::regclass
        AND conname=rec.name AND contype='c' AND conenforced
        AND pg_get_expr(conbin,conrelid)=rec.expression) THEN
      EXECUTE format('ALTER TABLE mio_provider_model_route_revisions DROP CONSTRAINT IF EXISTS %I, ADD CONSTRAINT %I CHECK (%s) NOT VALID',
        rec.name,rec.name,rec.expression);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_constraint
      WHERE conrelid='mio_provider_model_route_revisions'::regclass
        AND conname=rec.name AND NOT convalidated) THEN
      EXECUTE format('ALTER TABLE mio_provider_model_route_revisions VALIDATE CONSTRAINT %I',rec.name);
    END IF;
  END LOOP;
END $$;
${providerCatalogUpgradeSQL}
CREATE INDEX IF NOT EXISTS mio_provider_models_metadata_sample
  ON mio_provider_models(raw_model_id COLLATE "C", last_seen_at DESC NULLS LAST)
  WHERE metadata_source='onelink-v1-models';
CREATE INDEX IF NOT EXISTS mio_provider_model_route_revisions_recent_idx
  ON mio_provider_model_route_revisions(provider_type, created_at DESC, declaration_version DESC);
CREATE INDEX IF NOT EXISTS mio_provider_model_route_revisions_lookup
  ON mio_provider_model_route_revisions (provider_type, raw_model_id, operation, created_at DESC);
${voiceSchemaSQL}
${audioSchemaSQL}

${accountClosureSchemaSQL([
  ['mio_provider_configs', 'owner_id'],
  ['mio_provider_models', 'mio_provider_configs', 'provider_id'],
  ['mio_provider_model_preferences', 'mio_provider_configs', 'provider_id'],
  ['mio_provider_model_verifications', 'mio_provider_configs', 'provider_id'],
  ['mio_provider_voice_catalogs', 'mio_provider_configs', 'provider_id'],
  ['mio_provider_voices', 'mio_provider_configs', 'provider_id'],
])}`;

export async function checkProviderSchema(pool: Pick<Pool, 'query'>): Promise<void> {
  await checkProviderOperations(pool, [
    'mio_provider_model_routes',
    'mio_provider_model_verifications',
    'mio_provider_model_route_revisions',
  ]);
  await checkVoiceSchema(pool);
  await checkAudioSchema(pool);
  for (const [sql, types] of [
    [
      'SELECT id,credential_version,catalog_version,catalog_credential_version,catalog_succeeded_at,latest_refresh_seq,last_attempt_seq,last_attempt_credential_version,last_attempt_started_at,last_attempt_finished_at,last_attempt_status,last_attempt_error_code,credential_auth_state FROM mio_provider_configs LIMIT 0',
      [2950, 23, 23, 23, 1184, 23, 23, 23, 1184, 1184, 25, 25, 25],
    ],
    [
      'SELECT model_key,provider_id,raw_model_id,supplier_metadata,metadata_source,credential_version,catalog_version,first_seen_at,last_seen_at,membership_state,display_name,description_override FROM mio_provider_models LIMIT 0',
      [2950, 2950, 25, 3802, 25, 23, 23, 1184, 1184, 25, 25, 25],
    ],
    [
      'SELECT provider_type,raw_model_id,operation,vendor,driver,classification,submit_path,edit_path,query_path_template,param_spec,request_defaults,output_spec,capability_metadata,source_kind,source,source_version,declaration_version,enabled,created_at,updated_at FROM mio_provider_model_routes LIMIT 0',
      [25, 25, 25, 25, 25, 25, 25, 25, 25, 3802, 3802, 3802, 3802, 25, 25, 25, 23, 16, 1184, 1184],
    ],
    [
      'SELECT provider_id,raw_model_id,operation,declaration_version,driver,verification_status,verified_at,verification_evidence,tested_tuple FROM mio_provider_model_verifications LIMIT 0',
      [2950, 25, 25, 23, 25, 25, 1184, 25, 3802],
    ],
    [
      'SELECT provider_id,raw_model_id,usage,enabled,is_default,updated_at,model_ref,hidden_credential_version FROM mio_provider_model_preferences LIMIT 0',
      [2950, 25, 25, 16, 16, 1184, 25, 23],
    ],
    [
      'SELECT model_key,provider_type,raw_model_id,display_label,vendor_label,category,description,supplier_metadata,user_visible,call_notes,origin_source,updated_by,created_at,updated_at FROM mio_provider_catalog_models LIMIT 0',
      [2950, 25, 25, 25, 25, 25, 25, 3802, 16, 25, 25, 25, 1184, 1184],
    ],
    [
      'SELECT provider_type,usage,raw_model_id,updated_by,updated_at FROM mio_provider_platform_defaults LIMIT 0',
      [25, 25, 25, 25, 1184],
    ],
    [
      'SELECT scene_key,provider_type,enabled,revision,updated_by,updated_at FROM mio_provider_scene_bindings LIMIT 0',
      [25, 25, 16, 23, 25, 1184],
    ],
    [
      'SELECT scene_key,priority,provider_type,raw_model_id FROM mio_provider_scene_binding_models LIMIT 0',
      [25, 21, 25, 25],
    ],
    [
      'SELECT id,provider_type,raw_model_id,operation,declaration_version,action,actor_type,actor_id,actor_name,summary,before_route,after_route,created_at FROM mio_provider_model_route_revisions LIMIT 0',
      [2950, 25, 25, 25, 23, 25, 25, 25, 25, 25, 3802, 3802, 1184],
    ],
  ] as const) {
    const result = await pool.query(sql);
    if (result.fields.some((field, index) => field.dataTypeID !== types[index]))
      throw new Error('PROVIDER_SCHEMA: incompatible columns');
  }
  const hiddenConstraint = await pool.query<{ definition: string; valid: boolean }>(`
    SELECT pg_get_constraintdef(oid) AS definition,convalidated AND conenforced AS valid
    FROM pg_constraint WHERE conrelid='mio_provider_model_preferences'::regclass
      AND conname='mio_provider_model_preferences_hidden_check' AND contype='c'`);
  if (
    !hiddenConstraint.rows[0]?.valid ||
    hiddenConstraint.rows[0].definition !==
      'CHECK (((hidden_credential_version IS NULL) OR ((hidden_credential_version > 0) AND (NOT enabled) AND (NOT is_default))))'
  )
    throw new Error('PROVIDER_SCHEMA: hidden preference constraint required');
  const constraints = await pool.query<{ name: string; definition: string; valid: boolean }>(`
    SELECT conname AS name,pg_get_constraintdef(oid) AS definition,convalidated AND conenforced AS valid
    FROM pg_constraint WHERE conrelid='mio_provider_models'::regclass AND contype='c'
      AND conname IN ('mio_provider_models_display_name_length','mio_provider_models_description_override_length')`);
  for (const [name, definition] of [
    ['mio_provider_models_display_name_length', 'CHECK ((char_length(display_name) <= 100))'],
    [
      'mio_provider_models_description_override_length',
      'CHECK ((char_length(description_override) <= 500))',
    ],
  ]) {
    const constraint = constraints.rows.find((item) => item.name === name);
    if (!constraint?.valid || constraint.definition !== definition)
      throw new Error('PROVIDER_SCHEMA: model metadata length constraints required');
  }
  const routeConstraints = await pool.query<{
    table_name: string;
    name: string;
    definition: string;
    valid: boolean;
  }>(`
    SELECT c.relname AS table_name,con.conname AS name,
      pg_get_constraintdef(con.oid) AS definition,con.convalidated AS valid
    FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid
    WHERE con.conrelid IN ('mio_provider_model_routes'::regclass, 'mio_provider_model_verifications'::regclass, 'mio_provider_model_route_revisions'::regclass)
    AND con.conname IN (
      'mio_provider_model_routes_submit_path_safe_check',
      'mio_provider_model_routes_video_route_check'
    )`);
  for (const [table, name, marker] of [
    [
      'mio_provider_model_routes',
      'mio_provider_model_routes_submit_path_safe_check',
      'generateContent',
    ],
    ['mio_provider_model_routes', 'mio_provider_model_routes_video_route_check', 'wanxiang-videos'],
  ] as const) {
    const constraint = routeConstraints.rows.find((item) => item.name === name);
    if (
      !constraint?.valid ||
      constraint.table_name !== table ||
      !constraint.definition.includes(marker)
    )
      throw new Error('PROVIDER_SCHEMA: video route constraints required');
  }
  for (const [table, pkColumns] of [
    ['mio_provider_model_routes', ['provider_type', 'raw_model_id', 'operation']],
    ['mio_provider_model_verifications', ['provider_id', 'raw_model_id', 'operation']],
    ['mio_provider_model_preferences', ['provider_id', 'raw_model_id', 'usage']],
    ['mio_provider_catalog_models', ['provider_type', 'raw_model_id']],
    ['mio_provider_platform_defaults', ['provider_type', 'usage']],
    ['mio_provider_scene_bindings', ['scene_key']],
    ['mio_provider_scene_binding_models', ['scene_key', 'priority']],
    ['mio_provider_model_route_revisions', ['id']],
    ['mio_provider_voice_catalogs', ['provider_id']],
    ['mio_provider_voices', ['id']],
    ['mio_audio_jobs', ['id']],
    ['mio_audio_records', ['id']],
  ] as const) {
    const pk = await pool.query<{
      unique: boolean;
      valid: boolean;
      ready: boolean;
      columns: string[];
    }>(
      `SELECT i.indisunique AS unique,i.indisvalid AS valid,i.indisready AS ready,
         ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(num,position)
           JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.num
           WHERE k.position<=i.indnkeyatts ORDER BY k.position) AS columns
       FROM pg_index i WHERE i.indrelid=$1::regclass AND i.indisprimary`,
      [table],
    );
    const pkRow = pk.rows[0];
    if (
      !pkRow?.unique ||
      !pkRow.valid ||
      !pkRow.ready ||
      JSON.stringify(pkRow.columns) !== JSON.stringify(pkColumns)
    )
      throw new Error(`PROVIDER_SCHEMA: primary key required on ${table}`);
  }
  const defaults = await pool.query<{
    catalog_fk: boolean;
    usage_check: boolean;
    scene_catalog_fk: boolean;
  }>(`
    SELECT EXISTS (SELECT 1 FROM pg_constraint c
    WHERE c.contype='f' AND c.convalidated AND c.conenforced AND c.confdeltype='r'
      AND c.conrelid='mio_provider_platform_defaults'::regclass
      AND c.confrelid='mio_provider_catalog_models'::regclass
      AND ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(num,position)
        JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.num ORDER BY k.position)
        = ARRAY['provider_type','raw_model_id']
      AND ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(num,position)
        JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.num ORDER BY k.position)
        = ARRAY['provider_type','raw_model_id']) AS catalog_fk,
      EXISTS (${currentPlatformDefaultUsageSQL}) AS usage_check,
      EXISTS (SELECT 1 FROM pg_constraint c
      WHERE c.contype='f' AND c.convalidated AND c.conenforced AND c.confdeltype='r'
        AND c.conrelid='mio_provider_scene_binding_models'::regclass
        AND c.confrelid='mio_provider_catalog_models'::regclass
        AND ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(num,position)
          JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.num ORDER BY k.position)
          = ARRAY['provider_type','raw_model_id']
        AND ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(num,position)
          JOIN pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.num ORDER BY k.position)
          = ARRAY['provider_type','raw_model_id']) AS scene_catalog_fk`);
  const defaultConstraints = defaults.rows[0]!;
  if (!defaultConstraints.catalog_fk)
    throw new Error('PROVIDER_SCHEMA: platform default catalog foreign key required');
  if (!defaultConstraints.usage_check)
    throw new Error('PROVIDER_SCHEMA: platform default usage constraint required');
  if (!defaultConstraints.scene_catalog_fk)
    throw new Error('PROVIDER_SCHEMA: scene binding catalog foreign key required');
  const keys = await pool.query<{ keys_valid: boolean; catalog_valid: boolean }>(
    providerModelKeysCheckSQL,
  );
  if (!keys.rows[0]!.keys_valid || !keys.rows[0]!.catalog_valid)
    throw new Error('PROVIDER_SCHEMA: model key and catalog constraints required');
  const index = await pool.query<{
    unique: boolean;
    valid: boolean;
    ready: boolean;
    columns: string[];
    predicate: string;
    plain: boolean;
  }>(`
    SELECT i.indisunique AS unique,i.indisvalid AS valid,i.indisready AS ready,
      ARRAY(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY k(num,position)
        JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.num
           WHERE k.position<=i.indnkeyatts ORDER BY k.position) AS columns,
      pg_get_expr(i.indpred,i.indrelid) AS predicate,i.indexprs IS NULL AS plain
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relname='mio_provider_usage_default' AND n.nspname=current_schema()
      AND i.indrelid='mio_provider_model_preferences'::regclass`);
  const row = index.rows[0];
  if (
    !row?.unique ||
    !row.valid ||
    !row.ready ||
    !row.plain ||
    JSON.stringify(row.columns) !== JSON.stringify(['provider_id', 'usage']) ||
    row.predicate !== 'is_default'
  )
    throw new Error('PROVIDER_SCHEMA: default uniqueness index required');
}
