import type { PoolClient } from 'pg';
import { isVideoJobOperation } from './execution-contracts.ts';
import type { ExecutionRow } from './execution-contracts.ts';

export async function nativeMediaCheckpoint(
  database: Pick<PoolClient, 'query'>,
  row: ExecutionRow,
  downstreamId: string,
): Promise<string | null> {
  if (row.operation === 'audio.generate') return 'audio.materialization';
  const query = isVideoJobOperation(row.operation)
    ? `SELECT extract(epoch FROM x.updated_at)::text AS revision FROM mio_video_executions x
        JOIN mio_video_jobs j ON j.id=x.job_id WHERE j.owner_id=$1 AND j.id=$2`
    : `SELECT concat(j.attempt_id,':',c.message_id) AS revision FROM mio_media_jobs j
        LEFT JOIN mio_media_controls c ON c.job_id=j.id AND c.attempt_id=j.attempt_id AND c.action='recover'
        WHERE j.owner_id=$1 AND j.id=$2 AND j.state='reconciling'`;
  return (
    (await database.query<{ revision: string }>(query, [row.owner_id, downstreamId])).rows[0]
      ?.revision ?? null
  );
}

export async function consumeAudioRecovery(database: Pick<PoolClient, 'query'>, row: ExecutionRow) {
  // Audio may use a separate provider database. Its public recovery rematerializes a durable
  // result. Consume the request before crossing that database boundary.
  const result = await database.query(
    `UPDATE mio_canvas_executions SET recovery_checkpoint=NULL
      WHERE owner_id=$1 AND id=$2 AND lease_id=$3 AND recovery_checkpoint IS NOT NULL`,
    [row.owner_id, row.id, row.lease_id],
  );
  return Boolean(result.rowCount);
}
