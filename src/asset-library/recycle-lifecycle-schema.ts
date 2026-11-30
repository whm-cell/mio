import type { Pool } from 'pg';

/** Logical finalization only. Neither these tables nor the worker authorize COS deletion. */
export const recycleLifecycleSchemaSQL = `
CREATE TABLE IF NOT EXISTS mio_recycle_purge_requests (
  owner_id text NOT NULL, request_id uuid NOT NULL, input_hash text NOT NULL,
  response jsonb NOT NULL, PRIMARY KEY(owner_id,request_id)
);
CREATE TABLE IF NOT EXISTS mio_recycle_operations (
  id uuid PRIMARY KEY, owner_id text NOT NULL, request_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','processing','succeeded')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), completed_at timestamptz,
  UNIQUE(owner_id,request_id), UNIQUE(id,owner_id),
  CHECK((state='succeeded')=(completed_at IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS mio_recycle_operation_batches (
  operation_id uuid NOT NULL, owner_id text NOT NULL, batch_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('history','file','folder')),
  processed_at timestamptz, error_code text, retry_at timestamptz,
  PRIMARY KEY(operation_id,batch_id),
  FOREIGN KEY(operation_id,owner_id) REFERENCES mio_recycle_operations(id,owner_id)
);
CREATE INDEX IF NOT EXISTS mio_recycle_operations_pending
  ON mio_recycle_operations(created_at,id) WHERE state<>'succeeded';
CREATE INDEX IF NOT EXISTS mio_recycle_operation_batches_pending
  ON mio_recycle_operation_batches(operation_id,retry_at,batch_id) WHERE processed_at IS NULL;
`;

export async function checkRecycleLifecycleSchema(pool: Pick<Pool, 'query'>, personal: boolean) {
  await pool.query(
    'SELECT finalized_at,finalize_retry_at,finalize_error FROM mio_library_recycle_batches LIMIT 0',
  );
  if (personal)
    await pool.query(
      'SELECT finalized_at,finalize_retry_at,finalize_error FROM mio_personal_recycle_batches LIMIT 0',
    );
  await pool.query(
    'SELECT owner_id,request_id,input_hash,response FROM mio_recycle_purge_requests LIMIT 0',
  );
  await pool.query(
    'SELECT id,owner_id,request_id,state,created_at,completed_at FROM mio_recycle_operations LIMIT 0',
  );
  await pool.query(
    'SELECT operation_id,owner_id,batch_id,kind,processed_at,error_code,retry_at FROM mio_recycle_operation_batches LIMIT 0',
  );
}
