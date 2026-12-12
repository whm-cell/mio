import type { Pool } from 'pg';
import {
  accountClosureTriggersSQL,
  checkAccountClosureSchema,
} from '../../account-deletion/domain-schema.ts';

const businessTables = [
  'mio_custom_provider_configs',
  'mio_custom_provider_models',
  'mio_custom_provider_voices',
  'mio_custom_provider_active_defaults',
] as const;
const schemaTables = ['mio_custom_provider_policy', ...businessTables];

export const customProviderSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_custom_provider_policy (
  id smallint PRIMARY KEY CHECK(id=1),
  enabled boolean NOT NULL DEFAULT false,
  allow_loopback boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE mio_custom_provider_policy ADD COLUMN IF NOT EXISTS allow_loopback boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS mio_custom_provider_configs (
  id uuid PRIMARY KEY,
  owner_id text NOT NULL,
  display_name text NOT NULL,
  base_url text NOT NULL,
  auth_mode text NOT NULL CHECK(auth_mode IN ('bearer','x-api-key','token')),
  default_protocol text NOT NULL CHECK(default_protocol IN ('openai-chat','anthropic-messages','openai-responses')),
  sort_order integer NOT NULL DEFAULT 0,
  enabled boolean NOT NULL DEFAULT true,
  default_image_watermark boolean NOT NULL DEFAULT false,
  default_video_watermark boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
  credential_version integer NOT NULL DEFAULT 1 CHECK(credential_version>0),
  cipher_format smallint NOT NULL CHECK(cipher_format=1),
  master_key_id text NOT NULL,
  nonce bytea NOT NULL CHECK(octet_length(nonce)=12),
  ciphertext bytea NOT NULL CHECK(octet_length(ciphertext)>0 OR NOT enabled),
  auth_tag bytea NOT NULL CHECK(octet_length(auth_tag)=16),
  last_test_status text CHECK(last_test_status IN ('connected','failed')),
  last_test_at timestamptz,
  last_test_error text CHECK(last_test_error IN ('PROVIDER_TEST_AUTH_FAILED','PROVIDER_TEST_UPSTREAM_ERROR',
    'PROVIDER_TEST_TIMEOUT','PROVIDER_TEST_RESPONSE_TOO_LARGE','PROVIDER_TEST_RESPONSE_INVALID')),
  CHECK (
    (last_test_status IS NULL AND last_test_at IS NULL AND last_test_error IS NULL)
    OR (last_test_status IS NOT NULL AND last_test_at IS NOT NULL
      AND ((last_test_status='failed')=(last_test_error IS NOT NULL)))
  ),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS mio_custom_provider_configs_owner_order
  ON mio_custom_provider_configs(owner_id,sort_order,created_at,id);

CREATE TABLE IF NOT EXISTS mio_custom_provider_models (
  model_key uuid PRIMARY KEY,
  provider_id uuid NOT NULL REFERENCES mio_custom_provider_configs(id) ON DELETE CASCADE,
  owner_id text NOT NULL,
  raw_model_id text COLLATE "C" NOT NULL,
  display_name text NOT NULL,
  usage text NOT NULL CHECK(usage IN ('chat','image','video','voice','music')),
  operation text NOT NULL,
  driver text NOT NULL,
  submit_path text,
  edit_path text,
  query_path_template text,
  param_spec jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(param_spec)='object'),
  request_defaults jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(request_defaults)='object'),
  output_spec jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(output_spec)='object'),
  capability_metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(capability_metadata)='object'),
  declaration_version integer NOT NULL DEFAULT 1 CHECK(declaration_version>0),
  enabled boolean NOT NULL DEFAULT true,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(provider_id,raw_model_id,usage)
);
CREATE UNIQUE INDEX IF NOT EXISTS mio_custom_provider_models_default
  ON mio_custom_provider_models(provider_id,usage) WHERE is_default;
CREATE INDEX IF NOT EXISTS mio_custom_provider_models_owner_batch
  ON mio_custom_provider_models(owner_id,model_key);

CREATE TABLE IF NOT EXISTS mio_custom_provider_voices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES mio_custom_provider_configs(id) ON DELETE CASCADE,
  owner_id text NOT NULL,
  source text NOT NULL CHECK(source IN ('system','voice_cloning','voice_generation')),
  upstream_id text COLLATE "C" NOT NULL CHECK(octet_length(upstream_id) BETWEEN 1 AND 256 AND upstream_id !~ '[[:cntrl:]]'),
  name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 100),
  descriptions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK(jsonb_typeof(descriptions)='array'),
  favorite boolean NOT NULL DEFAULT false,
  present boolean NOT NULL DEFAULT true,
  manual boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(provider_id,source,upstream_id)
);
CREATE INDEX IF NOT EXISTS mio_custom_provider_voices_owner_page
  ON mio_custom_provider_voices(owner_id,created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS mio_custom_provider_active_defaults (
  owner_id text NOT NULL,
  usage text NOT NULL CHECK(usage IN ('chat','image','video','voice','music')),
  provider_kind text NOT NULL CHECK(provider_kind IN ('onelink','custom')),
  provider_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(owner_id,usage)
);
${accountClosureTriggersSQL(businessTables.map((table) => [table, 'owner_id']))}`;

/** All plugin tables are installed together. A partial install requires migration. */
export async function checkCustomProviderSchema(db: Pick<Pool, 'query'>): Promise<void> {
  const { rows } = await db.query<{ count: number; has_loopback_column: boolean }>(
    `SELECT count(*)::int AS count, EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name='mio_custom_provider_policy'
        AND column_name='allow_loopback'
    ) AS has_loopback_column FROM pg_tables
    WHERE schemaname=current_schema() AND tablename=ANY($1::text[])`,
    [schemaTables],
  );
  const { count, has_loopback_column } = rows[0]!;
  if (count !== schemaTables.length || !has_loopback_column)
    throw new Error('CUSTOM_PROVIDER_SCHEMA: run custom-providers:migrate --apply');
  await checkAccountClosureSchema(db);
}
