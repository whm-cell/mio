import { accountClosureSchemaSQL } from '../../account-deletion/domain-schema.ts';
import type { Pool } from 'pg';

/** Incremental provider-pool migration. */
export const audioSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_audio_jobs (
 id uuid PRIMARY KEY, owner_id text NOT NULL, request_id uuid NOT NULL, digest text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('tts','clone')),
 status text NOT NULL CHECK(status IN ('queued','submitted','unknown','materializing','ready','failed','cancelled')),
 input jsonb NOT NULL, admission jsonb NOT NULL,
 upstream_voice_id text, voice_ref uuid, output_bytes bytea, output_url text,
 output_asset_id uuid NOT NULL, output_key text NOT NULL, output_etag text, output_sha256 text,
 inspection jsonb, record_id uuid, error_code text,
 cancel_requested boolean NOT NULL DEFAULT false,
 lease_id uuid, lease_until timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(owner_id,request_id), CHECK(octet_length(output_bytes)<=104857600)
);
ALTER TABLE mio_audio_jobs ADD COLUMN IF NOT EXISTS error_message text;
ALTER TABLE mio_audio_jobs ADD COLUMN IF NOT EXISTS segment_progress jsonb;
CREATE INDEX IF NOT EXISTS mio_audio_jobs_pending ON mio_audio_jobs(created_at) WHERE status IN ('queued','submitted','materializing');
CREATE INDEX IF NOT EXISTS mio_audio_jobs_owner ON mio_audio_jobs(owner_id,created_at DESC,id DESC);
CREATE TABLE IF NOT EXISTS mio_audio_records (
 id uuid PRIMARY KEY, job_id uuid NOT NULL UNIQUE REFERENCES mio_audio_jobs(id), owner_id text NOT NULL,
 asset_id uuid NOT NULL, kind text NOT NULL, text text NOT NULL, parameters jsonb,
 voice_ref uuid, voice_snapshot jsonb NOT NULL, model_ref text NOT NULL,
 duration_ms integer NOT NULL CHECK(duration_ms>0 AND duration_ms<=3600000), format text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mio_audio_records_owner ON mio_audio_records(owner_id,created_at DESC,id DESC);
-- Legacy records have no asserted completion time; only new verified publications fill this column.
ALTER TABLE mio_audio_records ADD COLUMN IF NOT EXISTS completed_at timestamptz;
CREATE TABLE IF NOT EXISTS mio_audio_creation_outbox (
 event_id uuid PRIMARY KEY, owner_id text NOT NULL,
 job_id uuid NOT NULL REFERENCES mio_audio_jobs(id) ON DELETE CASCADE,
 event_kind text NOT NULL CHECK(event_kind IN ('completed','failed')),
 occurred_at timestamptz NOT NULL, payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
 next_attempt_at timestamptz NOT NULL DEFAULT now(),
 lease_id uuid, lease_until timestamptz, delivered_at timestamptz, dead_lettered_at timestamptz,
 UNIQUE(job_id,event_kind)
);
CREATE INDEX IF NOT EXISTS mio_audio_creation_outbox_pending
 ON mio_audio_creation_outbox(occurred_at,event_id) WHERE delivered_at IS NULL AND dead_lettered_at IS NULL;
CREATE TABLE IF NOT EXISTS mio_audio_asset_outbox (
 event_id uuid PRIMARY KEY, event_seq bigserial NOT NULL UNIQUE, owner_id text NOT NULL,
 payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object'),
 next_attempt_at timestamptz NOT NULL DEFAULT now(),
 lease_id uuid, lease_until timestamptz, delivered_at timestamptz
);
CREATE INDEX IF NOT EXISTS mio_audio_asset_outbox_pending
 ON mio_audio_asset_outbox(owner_id,event_seq) WHERE delivered_at IS NULL;

${accountClosureSchemaSQL([
  ['mio_audio_jobs', 'owner_id'],
  ['mio_audio_records', 'owner_id'],
  ['mio_audio_creation_outbox', 'owner_id'],
  ['mio_audio_asset_outbox', 'owner_id'],
])}
-- Protect existing provider-local facts without inventing legacy production history or timestamps.
-- Stable identities preserve acknowledgement across migration reruns; live replacements use new events.
INSERT INTO mio_audio_asset_outbox(event_id,owner_id,payload)
 SELECT j.id,j.owner_id,jsonb_build_object('ownerId',j.owner_id,'holders',jsonb_build_array(
   jsonb_build_object('holderType','audio_job','holderId',j.id,'assetIds',jsonb_build_array(j.input->>'sampleAssetId'))))
 FROM mio_audio_jobs j WHERE j.kind='clone' AND j.input->>'sampleAssetId' IS NOT NULL
 AND (j.status IN ('queued','submitted','materializing')
   OR ((j.status='unknown' OR j.status IN ('failed','cancelled') AND j.upstream_voice_id IS NOT NULL)
     AND NOT EXISTS(SELECT 1 FROM mio_provider_voices v WHERE v.local_clone_job_id=j.id AND v.deleted_at IS NOT NULL)))
 AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=j.owner_id)
 ORDER BY j.created_at,j.id ON CONFLICT(event_id) DO NOTHING;
INSERT INTO mio_audio_asset_outbox(event_id,owner_id,payload)
 SELECT md5('mio:audio-record-holder:'||r.id::text)::uuid,r.owner_id,
   jsonb_build_object('ownerId',r.owner_id,'holders',jsonb_build_array(
     jsonb_build_object('holderType','audio_record','holderId',r.id,'assetIds',jsonb_build_array(r.asset_id))))
 FROM mio_audio_records r WHERE r.completed_at IS NULL
 AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=r.owner_id)
 ORDER BY r.created_at,r.id ON CONFLICT(event_id) DO NOTHING;
INSERT INTO mio_audio_asset_outbox(event_id,owner_id,payload)
 SELECT md5('mio:audio-voice-holder:'||v.id::text)::uuid,p.owner_id,
   jsonb_build_object('ownerId',p.owner_id,'bootstrapAssetIds',
     to_jsonb(refs.published),'holders',jsonb_build_array(
     jsonb_build_object('holderType','provider_voice','holderId',v.id,'assetIds',
       to_jsonb(refs.published ||
         CASE WHEN j.input->>'sampleAssetId'=ANY(refs.published) OR j.input->>'sampleAssetId' IS NULL
           THEN ARRAY[]::text[] ELSE ARRAY[j.input->>'sampleAssetId'] END))))
 FROM mio_provider_voices v JOIN mio_provider_configs p ON p.id=v.provider_id
 LEFT JOIN mio_audio_jobs j ON j.id=v.local_clone_job_id AND j.owner_id=p.owner_id
 CROSS JOIN LATERAL (SELECT array_remove(ARRAY[v.preview_asset_id::text,
   CASE WHEN v.video_reference_asset_id IS DISTINCT FROM v.preview_asset_id
     THEN v.video_reference_asset_id::text END],NULL) AS published) refs
 WHERE (cardinality(refs.published)>0 OR j.input->>'sampleAssetId' IS NOT NULL)
 AND v.clone_status='ready' AND v.deleted_at IS NULL
 AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=p.owner_id)
 ORDER BY v.created_at,v.id ON CONFLICT(event_id) DO NOTHING;`;

export async function checkAudioSchema(database: Pick<Pool, 'query'>): Promise<void> {
  for (const [sql, types] of [
    [
      'SELECT id,owner_id,request_id,digest,kind,status,input,admission,upstream_voice_id,voice_ref,output_bytes,output_url,output_asset_id,output_key,output_etag,output_sha256,inspection,record_id,error_code,error_message,cancel_requested,lease_id,lease_until,created_at,updated_at,segment_progress FROM mio_audio_jobs LIMIT 0',
      [
        2950, 25, 2950, 25, 25, 25, 3802, 3802, 25, 2950, 17, 25, 2950, 25, 25, 25, 3802, 2950, 25,
        25, 16, 2950, 1184, 1184, 1184, 3802,
      ],
    ],
    [
      'SELECT id,job_id,owner_id,asset_id,kind,text,parameters,voice_ref,voice_snapshot,model_ref,duration_ms,format,created_at,completed_at FROM mio_audio_records LIMIT 0',
      [2950, 2950, 25, 2950, 25, 25, 3802, 2950, 3802, 25, 23, 25, 1184, 1184],
    ],
    [
      'SELECT event_id,owner_id,job_id,event_kind,occurred_at,payload,next_attempt_at,lease_id,lease_until,delivered_at,dead_lettered_at FROM mio_audio_creation_outbox LIMIT 0',
      [2950, 25, 2950, 25, 1184, 3802, 1184, 2950, 1184, 1184, 1184],
    ],
    [
      'SELECT event_id,event_seq,owner_id,payload,next_attempt_at,lease_id,lease_until,delivered_at FROM mio_audio_asset_outbox LIMIT 0',
      [2950, 20, 25, 3802, 1184, 2950, 1184, 1184],
    ],
  ] as const) {
    const result = await database.query(sql);
    if (
      result.fields.length !== types.length ||
      result.fields.some((f, i) => f.dataTypeID !== types[i])
    )
      throw new Error('PROVIDER_SCHEMA: incompatible audio task columns');
  }
  const constraints = await database.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='mio_audio_creation_outbox'::regclass`,
  );
  for (const definition of ['PRIMARY KEY (event_id)', 'UNIQUE (job_id, event_kind)']) {
    if (!constraints.rows.some((row) => row.definition === definition))
      throw new Error('PROVIDER_SCHEMA: missing audio creation event identity');
  }
  const indexes = await database.query<{ definition: string; valid: boolean }>(
    `SELECT pg_get_indexdef(indexrelid) AS definition,indisvalid AS valid FROM pg_index
     WHERE indrelid='mio_audio_creation_outbox'::regclass`,
  );
  if (
    !indexes.rows.some(
      (row) =>
        row.valid &&
        row.definition.includes('(occurred_at, event_id)') &&
        row.definition.endsWith('WHERE ((delivered_at IS NULL) AND (dead_lettered_at IS NULL))'),
    )
  )
    throw new Error('PROVIDER_SCHEMA: missing audio creation outbox index');
  const assetConstraints = await database.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='mio_audio_asset_outbox'::regclass`,
  );
  for (const definition of ['PRIMARY KEY (event_id)', 'UNIQUE (event_seq)']) {
    if (!assetConstraints.rows.some((row) => row.definition === definition))
      throw new Error('PROVIDER_SCHEMA: missing audio asset event identity');
  }
  const assetIndexes = await database.query<{ definition: string; valid: boolean }>(
    `SELECT pg_get_indexdef(indexrelid) AS definition,indisvalid AS valid FROM pg_index
     WHERE indrelid='mio_audio_asset_outbox'::regclass`,
  );
  if (
    !assetIndexes.rows.some(
      (row) =>
        row.valid &&
        row.definition.includes('(owner_id, event_seq)') &&
        row.definition.endsWith('WHERE (delivered_at IS NULL)'),
    )
  )
    throw new Error('PROVIDER_SCHEMA: missing audio asset outbox index');
}
