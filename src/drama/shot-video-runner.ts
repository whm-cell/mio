import { createLogger } from '@mio/foundation/logging';
import { AssetLibraryError } from '../asset-library/contracts.ts';
import { withMediaTaskLock } from './media-task-lock.ts';
import { observeMediaDispatch } from './shot-media-runner.ts';
import type { DramaVideos, ShotVideoResult, ShotVideoTaskRow } from './shot-video-contracts.ts';
import { ShotVideoResults } from './shot-video-results.ts';
import type { ShotVideoStore } from './shot-videos.ts';
import { taskColumns } from './tasks.ts';

const log = createLogger('app', 'drama');
const terminal = new Set(['completed', 'partial', 'failed', 'rejected', 'cancelled']);

export class ShotVideoRunner {
  private readonly store: ShotVideoStore;
  private readonly videos: () => DramaVideos | undefined;
  private readonly results: ShotVideoResults;

  constructor(store: ShotVideoStore, videos: () => DramaVideos | undefined) {
    this.store = store;
    this.videos = videos;
    this.results = new ShotVideoResults(store.storyboard);
  }

  async round(): Promise<void> {
    const videos = this.videos();
    if (videos === undefined) return;
    const { pool } = this.store.storyboard.db;
    // The native producer limits each owner to five jobs. One lane handles a full episode
    // without treating its other shots as excess simultaneous admissions.
    const tasks = await pool.query<{ id: string }>(
      `SELECT id FROM (SELECT DISTINCT ON (t.owner_id) t.id,t.created_at
       FROM mio_drama_tasks t WHERE t.action='shot_video'
       AND (t.state IN ('pending','running') OR (t.state='unknown' AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(t.input->'targets') WITH ORDINALITY v(target,position)
         JOIN mio_video_jobs j ON j.owner_id=t.owner_id AND j.request_id=(v.target#>>'{request,requestId}')::uuid
         WHERE t.output->(v.position::integer-1)->>'status'='unknown'
         AND (t.output->(v.position::integer-1)->>'jobId' IS NULL OR j.state NOT IN ('unknown','materialization_failed')))))
       AND NOT EXISTS (SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=t.owner_id)
       ORDER BY t.owner_id,t.created_at,t.id) eligible ORDER BY created_at,id LIMIT 20`,
    );
    for (const { id } of tasks.rows) {
      try {
        await withMediaTaskLock(pool, id, async (client) => {
          const task = (
            await client.query<ShotVideoTaskRow>(
              `SELECT ${taskColumns} FROM mio_drama_tasks WHERE id=$1 AND state IN ('pending','running','unknown')`,
              [id],
            )
          ).rows[0];
          if (task === undefined) return;
          const active = task.output.findIndex(
            (item) => item.status === 'pending' || item.status === 'processing',
          );
          if (active >= 0) await this.advance(task, active, videos);
          else {
            for (const [index, result] of task.output.entries())
              if (result.status === 'unknown' && (await this.advance(task, index, videos))) break;
          }
        });
      } catch {
        log.error('DRAMA_SHOT_VIDEO_ROUND_FAILED');
      }
    }
  }

  private async advance(
    task: ShotVideoTaskRow,
    index: number,
    videos: DramaVideos,
  ): Promise<boolean> {
    const { request } = task.input.targets[index]!;
    if (request === null) return false;
    const result = task.output[index]!;
    const dispatch = result.status === 'pending';
    if (dispatch && !(await this.results.start(task, index, videos))) return true;
    const actor = { userId: task.ownerId };
    const found = await observeMediaDispatch(
      dispatch
        ? async () => (await videos.createForBusiness(actor, request, task.input.preflight!)).job
        : undefined,
      () =>
        result.jobId === null
          ? videos.findByRequest(actor, request.requestId)
          : videos.get(actor, result.jobId),
      'VIDEO_ADMISSION_UNKNOWN',
    );
    if (found.job === null) {
      if (result.status === found.status && result.errorCode === found.errorCode) return false;
      await this.results.save(
        task,
        index,
        { ...result, status: found.status, errorCode: found.errorCode },
        videos,
      );
      return true;
    }
    const job = found.job;
    const finished = terminal.has(job.state);
    const status =
      job.state === 'unknown' || job.state === 'materialization_failed'
        ? 'unknown'
        : !finished
          ? 'processing'
          : job.state === 'completed'
            ? 'succeeded'
            : 'failed';
    const errorCode =
      job.error?.code ?? job.outputs.find((item) => item.errorCode !== null)?.errorCode ?? null;
    const next: ShotVideoResult = { ...result, jobId: job.id, status, errorCode };
    if (!finished) {
      if (
        result.jobId === next.jobId &&
        result.status === next.status &&
        result.errorCode === next.errorCode
      )
        return false;
      await this.results.save(
        task,
        index,
        next,
        videos,
        job.outputs.some((item) => item.status === 'registered'),
      );
      return true;
    }
    try {
      await this.results.finish(task, index, next, videos, job);
    } catch (error) {
      if (!(error instanceof AssetLibraryError) || error.code !== 'ASSET_NOT_FOUND') throw error;
      await this.results.save(
        task,
        index,
        { ...next, status: 'failed', errorCode: error.code },
        videos,
      );
    }
    return true;
  }
}
