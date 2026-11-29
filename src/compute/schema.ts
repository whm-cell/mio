import type { Pool } from 'pg';
import { accountClosureSchemaSQL } from '../account-deletion/domain-schema.ts';
import { checkAssetLibrarySchema } from '../asset-library/schema.ts';
import { checkStorageSchema } from '../assets/storage-schema.ts';
import { checkAssetGcSchema } from '../assets/gc-schema.ts';
import { checkMediaSchema, mediaSchemaSQL } from './media/schema.ts';
import {
  checkWorkerObservabilitySchema,
  workerObservabilitySchemaSQL,
} from './observability/schema.ts';

/** Incremental media-domain migration; existing original assets remain intact. */
export const computeSchemaSQL = `
ALTER TABLE mio_assets ALTER COLUMN staging_key DROP NOT NULL;
ALTER TABLE mio_assets ADD COLUMN IF NOT EXISTS asset_kind text NOT NULL DEFAULT 'original'
  CHECK (asset_kind IN ('original','derived'));
CREATE TABLE IF NOT EXISTS mio_compute_jobs (
  id uuid PRIMARY KEY, owner_id text NOT NULL, request_id uuid NOT NULL,
  input_asset_id uuid NOT NULL REFERENCES mio_assets(id),
  input_key text NOT NULL, input_size bigint NOT NULL, input_etag text NOT NULL,
  state text NOT NULL CHECK (state IN ('accepted','queued','running','succeeded','failed')),
  attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 3),
  attempt_id uuid NOT NULL, command_id uuid NOT NULL,
  result_asset_id uuid REFERENCES mio_assets(id), error_code text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(owner_id,request_id)
);
CREATE INDEX IF NOT EXISTS mio_compute_jobs_created_idx ON mio_compute_jobs(created_at DESC);
CREATE INDEX IF NOT EXISTS mio_compute_jobs_unfinished ON mio_compute_jobs(owner_id)
  WHERE state IN ('accepted','queued','running');
CREATE TABLE IF NOT EXISTS mio_compute_outbox (
  id uuid PRIMARY KEY, job_id uuid NOT NULL REFERENCES mio_compute_jobs(id),
  command jsonb NOT NULL, lease_id uuid, lease_until timestamptz, sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mio_compute_outbox_pending ON mio_compute_outbox(created_at)
  WHERE sent_at IS NULL;
CREATE TABLE IF NOT EXISTS mio_compute_inbox (
  id uuid PRIMARY KEY, payload jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
${mediaSchemaSQL}
${workerObservabilitySchemaSQL}
${accountClosureSchemaSQL([
  ['mio_compute_jobs', 'owner_id'],
  ['mio_compute_outbox', 'mio_compute_jobs', 'job_id'],
  ['mio_media_jobs', 'owner_id'],
  ['mio_media_outbox', 'mio_media_jobs', 'job_id'],
  ['mio_media_retries', 'owner_id'],
  ['mio_media_files', 'mio_media_jobs', 'job_id'],
  ['mio_media_controls', 'mio_media_jobs', 'job_id'],
])}`;

export async function checkComputeSchema(
  database: Pick<Pool, 'query'>,
  verifyObservations = false,
): Promise<void> {
  await checkStorageSchema(database);
  await checkAssetGcSchema(database);
  await checkAssetLibrarySchema(database);
  await database.query('SELECT asset_kind FROM mio_assets LIMIT 0');
  await database.query(
    'SELECT id,owner_id,request_id,input_asset_id,input_key,input_size,input_etag,state,attempt,attempt_id,command_id,result_asset_id,error_code,created_at,updated_at FROM mio_compute_jobs LIMIT 0',
  );
  await database.query(
    'SELECT id,job_id,command,lease_id,lease_until,sent_at,created_at FROM mio_compute_outbox LIMIT 0',
  );
  await database.query('SELECT id,payload,created_at FROM mio_compute_inbox LIMIT 0');
  await checkMediaSchema(database);
  if (verifyObservations) await checkWorkerObservabilitySchema(database);
}
