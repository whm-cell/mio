import type { Pool } from 'pg';

/** Installed by auth:migrate after the nullable column exists. Startup only reads this shape. */
export const trialSchemaSQL = `
UPDATE "user" SET "isNewUser" = false WHERE "isNewUser" IS NULL;
ALTER TABLE "user" ALTER COLUMN "isNewUser" SET DEFAULT true;
ALTER TABLE "user" ALTER COLUMN "isNewUser" SET NOT NULL;
CREATE TABLE IF NOT EXISTS mio_user_trial_claims (
  user_id text PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  claimed_at timestamptz NOT NULL,
  claimed_by_admin_id text NOT NULL,
  claimed_by_name text NOT NULL
);
CREATE TABLE IF NOT EXISTS mio_user_trial_idempotency (
  idempotency_key text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  phone_digest text NOT NULL,
  outcome text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT mio_user_trial_idempotency_outcome CHECK (outcome IN ('claimed', 'not_claimable'))
);
CREATE INDEX IF NOT EXISTS mio_user_trial_idempotency_user_idx
  ON mio_user_trial_idempotency (user_id);
CREATE TABLE IF NOT EXISTS mio_user_trial_flag_events (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  actor_kind text NOT NULL,
  actor_id text NOT NULL,
  before_value boolean NOT NULL,
  after_value boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT mio_user_trial_flag_events_actor CHECK (actor_kind IN ('admin', 'user'))
);
CREATE INDEX IF NOT EXISTS mio_user_trial_flag_events_user_idx
  ON mio_user_trial_flag_events (user_id, created_at DESC);`;

export async function checkTrialSchema(pool: Pick<Pool, 'query'>) {
  const column = await pool.query<{
    data_type: string;
    is_nullable: string;
    column_default: string | null;
  }>(
    `SELECT data_type, is_nullable, column_default
     FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'user'
       AND column_name = 'isNewUser'`,
  );
  const tables = await pool.query<{ ready: boolean }>(
    `SELECT to_regclass('mio_user_trial_claims') IS NOT NULL
      AND to_regclass('mio_user_trial_idempotency') IS NOT NULL
      AND to_regclass('mio_user_trial_flag_events') IS NOT NULL AS ready`,
  );
  const row = column.rows[0];
  const defaultValue = row?.column_default ?? '';
  if (
    row?.data_type !== 'boolean' ||
    row.is_nullable !== 'NO' ||
    !/\btrue\b/.test(defaultValue) ||
    tables.rows[0]?.ready !== true
  )
    throw new Error('AUTH_SCHEMA: run auth:migrate --apply');
}
