import type { PoolClient } from 'pg';
import { createLogger } from '@mio/foundation/logging';
import { markHistorySourceDeleted } from '../asset-library/history.ts';
import { holdRenderInputs, renderColumns } from './composition-media-plan.ts';
import type { CompositionRenderRow } from './composition-media-plan.ts';
import type { DramaDatabase } from './database.ts';
import { observeMediaDispatch, outputUnavailable } from './media-dispatch.ts';
import { withDramaTaskLock } from './media-task-lock.ts';
import { syncDramaReferences } from './references.ts';
import type { DramaMedia } from './shot-media-contracts.ts';

const log = createLogger('app', 'drama');
type MediaJob = NonNullable<Awaited<ReturnType<DramaMedia['findForBusiness']>>>;
type RenderState = CompositionRenderRow['state'];

async function scope(client: PoolClient, row: CompositionRenderRow) {
  const { rows } = await client.query<{ active: boolean; episode: boolean; composition: boolean }>(
    `SELECT p.status='active' AS active,
      EXISTS(SELECT 1 FROM mio_drama_episodes e WHERE e.owner_id=p.owner_id AND e.project_id=p.id
        AND e.id=$3) AS episode,
      EXISTS(SELECT 1 FROM mio_drama_compositions c WHERE c.owner_id=p.owner_id AND c.project_id=p.id
        AND c.episode_id=$3 AND c.id=$4) AS composition
     FROM mio_drama_projects p WHERE p.owner_id=$1 AND p.id=$2`,
    [row.ownerId, row.projectId, row.episodeId, row.compositionId],
  );
  return rows[0]!;
}

async function save(
  client: PoolClient,
  row: CompositionRenderRow,
  state: RenderState,
  errorCode: string | null,
  nativeJobId: string | null = null,
  assetId: string | null = null,
  completedAt: string | null = null,
) {
  const terminal = state === 'succeeded' || state === 'failed' || state === 'conflicted';
  await client.query(
    `UPDATE mio_drama_composition_renders SET state=$3,error_code=$4,
      native_job_id=COALESCE($5,native_job_id),asset_id=$6,
      completed_at=CASE WHEN $7::boolean THEN COALESCE($8::timestamptz,clock_timestamp()) ELSE NULL END
     WHERE owner_id=$1 AND id=$2`,
    [row.ownerId, row.id, state, errorCode, nativeJobId, assetId, terminal, completedAt],
  );
  if (terminal) await holdRenderInputs(client, row, true);
}

async function dropRender(client: PoolClient, row: CompositionRenderRow) {
  await holdRenderInputs(client, row, true);
  await client.query('DELETE FROM mio_drama_composition_renders WHERE owner_id=$1 AND id=$2', [
    row.ownerId,
    row.id,
  ]);
}

async function markDispatch(db: DramaDatabase, session: PoolClient, row: CompositionRenderRow) {
  return db.writeOnSession(session, row.ownerId, async (client) => {
    const current = await scope(client, row);
    if (!current.episode) {
      await dropRender(client, row);
      return false;
    }
    if (!current.active || !current.composition) {
      await save(
        client,
        row,
        'conflicted',
        current.active ? 'COMPOSITION_NOT_FOUND' : 'PROJECT_ARCHIVED',
      );
      return false;
    }
    if (row.state !== 'running') await save(client, row, 'running', null);
    return true;
  });
}

async function finish(
  db: DramaDatabase,
  session: PoolClient,
  row: CompositionRenderRow,
  job: MediaJob,
) {
  await db.writeOnSession(session, row.ownerId, async (client) => {
    const current = await scope(client, row);
    if (job.status === 'succeeded' && !current.composition)
      await markHistorySourceDeleted(client, row.ownerId, row.snapshot.business.context!);
    if (!current.episode) {
      await dropRender(client, row);
      return;
    }
    if (job.status !== 'succeeded') {
      await save(client, row, 'failed', job.errorCode, job.jobId, null, job.updatedAt);
      return;
    }
    const assetId = job.outputs[0]!.assetId;
    await syncDramaReferences(
      client,
      row.ownerId,
      row.projectId,
      [
        {
          position: { kind: 'render', id: row.id, episodeId: row.episodeId },
          assetIds: [assetId],
        },
      ],
      'video',
      { ownerLocked: true },
    );
    await save(client, row, 'succeeded', null, job.jobId, assetId, job.updatedAt);
  });
}

async function advance(
  db: DramaDatabase,
  session: PoolClient,
  row: CompositionRenderRow,
  media: DramaMedia,
) {
  const actor = { userId: row.ownerId };
  const lookup = () => media.findForBusiness(actor, row.nativeRequestId);
  let job =
    row.nativeJobId === null ? await lookup() : await media.getForBusiness(actor, row.nativeJobId);
  if (job === null) {
    if (row.state === 'unknown' || !(await markDispatch(db, session, row))) return;
    const found = await observeMediaDispatch(
      async () =>
        (await media.createForBusiness(actor, row.snapshot.request, row.snapshot.business)).job,
      lookup,
      'COMPOSITION_RENDER_ADMISSION_UNKNOWN',
    );
    if (found.job === null) {
      await db.writeOnSession(session, row.ownerId, async (client) => {
        const current = await scope(client, row);
        if (!current.episode && found.status !== 'unknown') await dropRender(client, row);
        else await save(client, row, found.status, found.errorCode);
      });
      return;
    }
    job = found.job;
  }
  if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') {
    try {
      await finish(db, session, row, job);
    } catch (error) {
      if (!outputUnavailable(error)) throw error;
      await db.writeOnSession(session, row.ownerId, (client) =>
        save(client, row, 'failed', error.code, job.jobId, null, job.updatedAt),
      );
    }
    return;
  }
  const state = job.status === 'reconciling' ? 'unknown' : 'running';
  if (row.state !== state || row.errorCode !== job.errorCode || row.nativeJobId !== job.jobId)
    await db.writeOnSession(session, row.ownerId, (client) =>
      save(client, row, state, job.errorCode, job.jobId),
    );
}

export async function roundCompositionRenders(db: DramaDatabase, media: DramaMedia): Promise<void> {
  const { rows } = await db.pool.query<{ id: string }>(
    `SELECT id FROM (SELECT DISTINCT ON (r.owner_id) r.id,r.created_at
      FROM mio_drama_composition_renders r WHERE
      (r.state IN ('pending','running') OR (r.state='unknown' AND EXISTS(
        SELECT 1 FROM mio_media_jobs j WHERE j.owner_id=r.owner_id AND j.request_id=r.native_request_id
        AND j.state<>'reconciling')))
      AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=r.owner_id)
      ORDER BY r.owner_id,r.created_at,r.id) tasks ORDER BY created_at,id LIMIT 20`,
  );
  for (const { id } of rows) {
    try {
      await withDramaTaskLock(db.pool, id, async (client) => {
        const row = (
          await client.query<CompositionRenderRow>(
            `SELECT ${renderColumns} FROM mio_drama_composition_renders
           WHERE id=$1 AND state IN ('pending','running','unknown')`,
            [id],
          )
        ).rows[0];
        if (row !== undefined) await advance(db, client, row, media);
      });
    } catch {
      log.error('DRAMA_COMPOSITION_RENDER_ROUND_FAILED');
    }
  }
}
