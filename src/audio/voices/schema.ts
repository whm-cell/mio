const currentVideoReferenceConstraint = `CHECK ((((video_reference_asset_id IS NULL) = (video_reference_duration_ms IS NULL)) AND ((video_reference_duration_ms >= 2000) AND (video_reference_duration_ms <= 5000))))`;

/** Owned by the provider pool/migration: upstream voice identities are account resources. */
export const voiceSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_official_voices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  upstream_id text COLLATE "C" NOT NULL UNIQUE CHECK(octet_length(upstream_id) BETWEEN 1 AND 256 AND upstream_id !~ '[[:cntrl:]]'),
  name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 100),
  language text, accent text, gender text, age text, style text, description text,
  tags jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(tags)='array'),
  published boolean NOT NULL DEFAULT false,
  preview_version uuid, preview_key text, preview_etag text, preview_sha256 text,
  preview_size integer, preview_duration_ms integer,
  sample_key text, sample_etag text, sample_sha256 text, sample_size integer, sample_duration_ms integer,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT official_recordings CHECK (
    num_nonnulls(preview_version,preview_key,preview_etag,preview_sha256,preview_size,preview_duration_ms) IN (0,6)
    AND preview_size BETWEEN 1 AND 5242880 AND preview_duration_ms BETWEEN 1 AND 300000
    AND num_nonnulls(sample_key,sample_etag,sample_sha256,sample_size,sample_duration_ms) IN (0,5)
    AND sample_size>0 AND sample_duration_ms BETWEEN 2000 AND 5000
    AND (sample_key IS NOT NULL)=COALESCE(preview_duration_ms>=2000,false)
  )
);
CREATE TABLE IF NOT EXISTS mio_provider_voice_catalogs (
  provider_id uuid PRIMARY KEY REFERENCES mio_provider_configs(id),
  latest_seq integer NOT NULL DEFAULT 0 CHECK(latest_seq>=0),
  last_status text NOT NULL CHECK(last_status IN ('running','connected','failed')),
  last_error text, started_at timestamptz NOT NULL, finished_at timestamptz,
  lease_until timestamptz NOT NULL,
  succeeded_seq integer, succeeded_at timestamptz,
  credential_version integer, catalog_version integer,
  model_key uuid, raw_model_id text COLLATE "C", declaration_version integer,
  CHECK ((succeeded_seq IS NULL AND succeeded_at IS NULL AND credential_version IS NULL
    AND catalog_version IS NULL AND model_key IS NULL AND raw_model_id IS NULL AND declaration_version IS NULL)
    OR (succeeded_seq>0 AND succeeded_at IS NOT NULL AND credential_version>0
    AND catalog_version>0 AND model_key IS NOT NULL AND raw_model_id IS NOT NULL AND declaration_version>0))
);
CREATE TABLE IF NOT EXISTS mio_provider_voices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id uuid NOT NULL REFERENCES mio_provider_configs(id),
  source text NOT NULL CHECK(source IN ('system','voice_cloning','voice_generation')),
  upstream_id text COLLATE "C" NOT NULL CHECK(octet_length(upstream_id) BETWEEN 1 AND 256 AND upstream_id !~ '[[:cntrl:]]'),
  name text NOT NULL CHECK(char_length(name) BETWEEN 1 AND 100),
  descriptions jsonb NOT NULL CHECK(jsonb_typeof(descriptions)='array'),
  favorite boolean NOT NULL DEFAULT false,
  present boolean NOT NULL DEFAULT true,
  seen_seq integer NOT NULL CHECK(seen_seq>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(provider_id,source,upstream_id)
);
ALTER TABLE mio_provider_voices
  ALTER COLUMN upstream_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS clone_status text NOT NULL DEFAULT 'ready'
    CHECK(clone_status IN ('pending','ready','failed')),
  ADD COLUMN IF NOT EXISTS tags jsonb NOT NULL DEFAULT '[]' CHECK(jsonb_typeof(tags)='array'),
  ADD COLUMN IF NOT EXISTS notes text CHECK(char_length(notes)<=200),
  ADD COLUMN IF NOT EXISTS error_code text,
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz,
  ADD COLUMN IF NOT EXISTS local_clone_job_id uuid,
  ADD COLUMN IF NOT EXISTS preview_asset_id uuid,
  ADD COLUMN IF NOT EXISTS video_reference_asset_id uuid,
  ADD COLUMN IF NOT EXISTS video_reference_duration_ms integer,
  ADD COLUMN IF NOT EXISTS registration_model_key uuid,
  ADD COLUMN IF NOT EXISTS registration_evidence text,
  ADD COLUMN IF NOT EXISTS official_voice_id uuid REFERENCES mio_official_voices(id) CHECK(official_voice_id IS NULL OR source='system'),
  ADD COLUMN IF NOT EXISTS sample_preview_version uuid;
CREATE INDEX IF NOT EXISTS mio_provider_voices_official ON mio_provider_voices(official_voice_id) WHERE official_voice_id IS NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='mio_provider_voices'::regclass
      AND conname='mio_provider_voices_upstream_id_ready') THEN
    ALTER TABLE mio_provider_voices ADD CONSTRAINT mio_provider_voices_upstream_id_ready
      CHECK(upstream_id IS NOT NULL OR (source='voice_cloning' AND clone_status IN ('pending','failed')));
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='mio_provider_voices'::regclass
      AND conname='mio_provider_voices_video_reference') THEN
    ALTER TABLE mio_provider_voices ADD CONSTRAINT mio_provider_voices_video_reference
      CHECK ((video_reference_asset_id IS NULL) = (video_reference_duration_ms IS NULL)
        AND video_reference_duration_ms BETWEEN 2000 AND 5000);
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS mio_provider_voices_local_clone_job_id_key
  ON mio_provider_voices(local_clone_job_id);
CREATE INDEX IF NOT EXISTS mio_provider_voices_page ON mio_provider_voices(provider_id,created_at DESC,id DESC);
`;

export async function checkVoiceSchema(database: {
  query(
    sql: string,
  ): Promise<{ fields: { dataTypeID: number }[]; rows: Record<string, unknown>[] }>;
}): Promise<void> {
  for (const [sql, types] of [
    [
      'SELECT id,upstream_id,name,language,accent,gender,age,style,description,tags,published,preview_key,preview_etag,preview_sha256,preview_size,preview_duration_ms,preview_version,sample_key,sample_etag,sample_sha256,sample_size,sample_duration_ms,created_at,updated_at FROM mio_official_voices LIMIT 0',
      [
        2950, 25, 25, 25, 25, 25, 25, 25, 25, 3802, 16, 25, 25, 25, 23, 23, 2950, 25, 25, 25, 23,
        23, 1184, 1184,
      ],
    ],
    [
      'SELECT official_voice_id,sample_preview_version FROM mio_provider_voices LIMIT 0',
      [2950, 2950],
    ],
    [
      'SELECT provider_id,latest_seq,last_status,last_error,started_at,finished_at,lease_until,succeeded_seq,succeeded_at,credential_version,catalog_version,model_key,raw_model_id,declaration_version FROM mio_provider_voice_catalogs LIMIT 0',
      [2950, 23, 25, 25, 1184, 1184, 1184, 23, 1184, 23, 23, 2950, 25, 23],
    ],
    [
      'SELECT id,provider_id,source,upstream_id,name,descriptions,favorite,present,seen_seq,created_at,updated_at,local_clone_job_id,preview_asset_id,registration_model_key,registration_evidence,clone_status,tags,notes,error_code,deleted_at,video_reference_asset_id,video_reference_duration_ms FROM mio_provider_voices LIMIT 0',
      [
        2950, 2950, 25, 25, 25, 3802, 16, 16, 23, 1184, 1184, 2950, 2950, 2950, 25, 25, 3802, 25,
        25, 1184, 2950, 23,
      ],
    ],
  ] as const) {
    const result = await database.query(sql);
    if (
      result.fields.length !== types.length ||
      result.fields.some((field, index) => field.dataTypeID !== types[index])
    )
      throw new Error('PROVIDER_SCHEMA: incompatible voice columns');
  }
  const { rows } = await database.query(
    `SELECT attnotnull FROM pg_attribute WHERE attrelid='mio_provider_voices'::regclass
      AND attname='upstream_id' AND NOT attisdropped`,
  );
  if (rows[0]?.attnotnull !== false)
    throw new Error('PROVIDER_SCHEMA: clone placeholders require nullable upstream_id');
  const constraint = await database.query(
    `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid='mio_provider_voices'::regclass
      AND conname='mio_provider_voices_video_reference' AND contype='c'
      AND convalidated AND conenforced`,
  );
  if (constraint.rows[0]?.definition !== currentVideoReferenceConstraint)
    throw new Error('PROVIDER_SCHEMA: incompatible voice reference constraint');
}
