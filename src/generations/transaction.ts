import type { Pool, PoolClient } from 'pg';

/** An application may include the final job write in its own media database transaction. */
export type AdmissionTransaction<T> = (
  write: (client: PoolClient) => Promise<T>,
  signal?: AbortSignal,
) => Promise<T>;

/** Keep admission locks and writes in a short database transaction. */
export async function transaction<T>(
  pool: Pool,
  run: (client: PoolClient) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  const disconnected = () => {
    discard = true;
  };
  // The pool handles errors only while this client is idle.
  client.on('error', disconnected);
  try {
    await client.query('BEGIN');
    signal?.throwIfAborted();
    const result = await run(client);
    // Once COMMIT is sent, PostgreSQL decides whether the durable job exists.
    signal?.throwIfAborted();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (!discard) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
    }
    throw error;
  } finally {
    client.removeListener('error', disconnected);
    client.release(discard);
  }
}
