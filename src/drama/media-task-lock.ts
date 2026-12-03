import type { Pool, PoolClient } from 'pg';

export type DramaTaskClient = PoolClient;

/** Failed transaction cleanup invalidates the checkout until the lock owner releases it. */
export const unusableDramaTaskClients = new WeakSet<PoolClient>();

/** Hold one session across execution and settlement, without keeping a write transaction open during I/O. */
export async function withDramaTaskLock(
  pool: Pool,
  id: string,
  run: (client: DramaTaskClient) => Promise<void>,
): Promise<void> {
  const client = await pool.connect();
  const disconnected = () => {
    unusableDramaTaskClients.add(client);
  };
  client.on('error', disconnected);
  let locked = false;
  try {
    const { rows } = await client
      .query<{ locked: boolean }>('SELECT pg_try_advisory_lock(7401,hashtext($1)) AS locked', [id])
      .catch((error: unknown) => {
        // An interrupted acquisition may have taken effect without a reply.
        unusableDramaTaskClients.add(client);
        throw error;
      });
    locked = rows[0]!.locked;
    if (locked && !unusableDramaTaskClients.has(client)) await run(client);
  } finally {
    if (locked && !unusableDramaTaskClients.has(client)) {
      try {
        const { rows } = await client.query<{ unlocked: boolean }>(
          'SELECT pg_advisory_unlock(7401,hashtext($1)) AS unlocked',
          [id],
        );
        if (!rows[0]!.unlocked) unusableDramaTaskClients.add(client);
      } catch {
        unusableDramaTaskClients.add(client);
      }
    }
    client.removeListener('error', disconnected);
    client.release(unusableDramaTaskClients.has(client));
  }
}
