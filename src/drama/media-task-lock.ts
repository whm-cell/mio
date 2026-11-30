import type { Pool, PoolClient } from 'pg';

/** Serialize observation and settlement across service instances without locking a business row during I/O. */
export async function withMediaTaskLock(
  pool: Pool,
  id: string,
  run: (client: PoolClient) => Promise<void>,
): Promise<void> {
  const client = await pool.connect();
  let locked = false;
  try {
    const { rows } = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock(7401,hashtext($1)) AS locked',
      [id],
    );
    locked = rows[0]!.locked;
    if (locked) await run(client);
  } finally {
    let broken = false;
    if (locked) {
      try {
        await client.query('SELECT pg_advisory_unlock(7401,hashtext($1))', [id]);
      } catch {
        // Discard a connection whose session lock could not be cleared.
        broken = true;
      }
    }
    client.release(broken);
  }
}
