import type { DramaTaskClient } from './media-task-lock.ts';
import { HttpError } from '@mio/foundation/errors';
import { createLogger } from '@mio/foundation/logging';
import { withDramaTaskLock } from './media-task-lock.ts';
import { observeMediaDispatch, outputUnavailable, retryableAdmission } from './media-dispatch.ts';
import type { DramaMedia } from './shot-media-contracts.ts';
import type { DramaVideos, ShotVideoResult, ShotVideoTaskRow } from './shot-video-contracts.ts';
import { finishShotVideoEdit, probeShotVideoEdit } from './shot-video-edit.ts';
import { ShotVideoResults } from './shot-video-results.ts';
import type { ShotVideoStore } from './shot-videos.ts';
import { taskColumns } from './tasks.ts';

const log = createLogger('app', 'drama');
const terminal = new Set(['completed', 'partial', 'failed', 'rejected', 'cancelled']);

export class ShotVideoRunner {
  private readonly store: ShotVideoStore;
  private readonly videos: () => DramaVideos | undefined;
  private readonly media: (() => DramaMedia | undefined) | undefined;
  private readonly results: ShotVideoResults;

  constructor(
    store: ShotVideoStore,
    videos: () => DramaVideos | undefined,
    media?: () => DramaMedia | undefined,
  ) {
    this.store = store;
    this.videos = videos;
    this.media = media;
    this.results = new ShotVideoResults(store.storyboard);
  }

  async round(): Promise<void> {
    const videos = this.videos();
    if (videos === undefined) return;
    const { pool } = this.store.storyboard.db;
    const mediaReceiptChanged = this.media?.()
      ? `COALESCE((SELECT m.state<>'reconciling' FROM mio_media_jobs m WHERE m.owner_id=t.owner_id
          AND m.request_id IN (j.request_id,(t.input#>>'{edit,postprocessRequestId}')::uuid)
          ORDER BY (m.request_id=j.request_id) LIMIT 1),false)`
      : 'false';
    // The native producer limits each owner to five jobs. One lane handles a full episode
    // without treating its other shots as excess simultaneous admissions.
    const tasks = await pool.query<{ id: string }>(
      `SELECT id FROM (SELECT DISTINCT ON (t.owner_id) t.id,t.created_at
       FROM mio_drama_tasks t WHERE t.action='shot_video'
       AND (t.state IN ('pending','running') OR (
         (t.state='unknown' OR (t.state IN ('failed','conflicted') AND t.output @? '$[*].recovery'))
         AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(t.input->'targets') WITH ORDINALITY v(target,position)
           JOIN mio_video_jobs j ON j.owner_id=t.owner_id AND j.request_id=(v.target#>>'{request,requestId}')::uuid
           CROSS JOIN LATERAL (SELECT t.output->(v.position::integer-1) AS data) r
           WHERE (r.data->>'status'='unknown' AND CASE
             WHEN r.data->>'errorCode'='SHOT_VIDEO_EDIT_MEDIA_UNKNOWN' THEN ${mediaReceiptChanged}
             ELSE r.data->>'jobId' IS NULL OR j.state NOT IN ('unknown','materialization_failed') END)
           OR (r.data ? 'recovery' AND (
             j.state<>r.data#>>'{recovery,nativeState}'
             OR EXISTS (SELECT 1 FROM mio_video_outputs o WHERE o.job_id=j.id AND o.phase='registered'
               AND NOT (r.data#>'{recovery,observedIndexes}' @> jsonb_build_array(o.output_index)))
           ))
         )
       ))
       AND NOT EXISTS (SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=t.owner_id)
       ORDER BY t.owner_id,t.created_at,t.id) eligible ORDER BY created_at,id LIMIT 20`,
    );
    for (const { id } of tasks.rows) {
      try {
        await withDramaTaskLock(pool, id, async (client) => {
          const task = (
            await client.query<ShotVideoTaskRow>(
              `SELECT ${taskColumns} FROM mio_drama_tasks WHERE id=$1 AND action='shot_video'`,
              [id],
            )
          ).rows[0];
          if (task === undefined) return;
          const active = task.output.findIndex(
            (item) => item.status === 'pending' || item.status === 'processing',
          );
          if (active >= 0) await this.advance(client, task, active, videos);
          else {
            for (const [index, result] of task.output.entries())
              if (
                (result.status === 'unknown' || result.recovery !== undefined) &&
                (await this.advance(client, task, index, videos))
              )
                break;
          }
        });
      } catch {
        log.error('DRAMA_SHOT_VIDEO_ROUND_FAILED');
      }
    }
  }

  private async advance(
    client: DramaTaskClient,
    task: ShotVideoTaskRow,
    index: number,
    videos: DramaVideos,
  ): Promise<boolean> {
    if (task.input.edit && !task.input.edit.source) {
      const media = this.media?.();
      if (!media) return false;
      try {
        const prepared = await probeShotVideoEdit(media, task.ownerId, task.input);
        if (!prepared) return false;
        await this.store.storyboard.db.writeOnSession(client, task.ownerId, (tx) =>
          tx.query('UPDATE mio_drama_tasks SET input=$2 WHERE id=$1', [
            task.id,
            JSON.stringify(prepared),
          ]),
        );
        task = { ...task, input: prepared };
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        if (retryableAdmission(error)) return false;
        await this.results.save(
          client,
          task,
          index,
          {
            ...task.output[index]!,
            status: 'failed',
            errorCode: error.code,
          },
          videos,
        );
        return true;
      }
    }
    const { request } = task.input.targets[index]!;
    if (request === null) return false;
    const result = task.output[index]!;
    const dispatch = result.status === 'pending';
    if (dispatch && !(await this.results.start(client, task, index, videos))) return true;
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
      if (!dispatch && result.status === found.status && result.errorCode === found.errorCode)
        return false;
      await this.results.save(
        client,
        task,
        index,
        { ...result, status: found.status, errorCode: found.errorCode },
        videos,
      );
      return true;
    }
    const job = found.job;
    const finished = terminal.has(job.state);
    const recovered = result.recovery;
    const registered = job.outputs.filter(({ status }) => status === 'registered');
    const seen = new Set(recovered?.observedIndexes);
    const fresh = registered.some(({ index }) => !seen.has(index));
    if (job.state === 'partial' && recovered?.nativeState === 'partial' && !fresh) return false;
    const conflict = result.status === 'conflicted';
    const status = conflict
      ? 'conflicted'
      : job.state === 'unknown' || job.state === 'materialization_failed'
        ? 'unknown'
        : !finished
          ? 'processing'
          : job.state === 'completed'
            ? 'succeeded'
            : 'failed';
    const errorCode = conflict
      ? result.errorCode
      : (job.error?.code ?? job.outputs.find((item) => item.errorCode !== null)?.errorCode ?? null);
    const next: ShotVideoResult = {
      ...result,
      jobId: job.id,
      status,
      errorCode,
      ...(recovered === undefined
        ? {}
        : {
            recovery: {
              ...recovered,
              nativeState: job.state,
              observedIndexes:
                conflict && !finished
                  ? registered.map(({ index }) => index)
                  : recovered.observedIndexes,
            },
          }),
    };
    if (!finished) {
      if (
        result.jobId === next.jobId &&
        result.status === next.status &&
        result.errorCode === next.errorCode &&
        (recovered === undefined || recovered.nativeState === job.state) &&
        (!conflict || !fresh)
      )
        return false;
      await this.results.save(client, task, index, next, videos, fresh);
      return true;
    }
    try {
      const edit = task.input.edit;
      if (edit && (next.status !== 'succeeded' || registered.length !== 1)) {
        await this.results.save(
          client,
          task,
          index,
          next.status === 'succeeded'
            ? { ...next, status: 'failed', errorCode: 'SHOT_VIDEO_EDIT_OUTPUT_INVALID' }
            : next,
          videos,
        );
        return true;
      }
      const media = this.media?.();
      const final =
        edit && request.parameters.mode === 'video_ref'
          ? media && (await finishShotVideoEdit(media, task.ownerId, edit, request, job))
          : job;
      if (!final) {
        if (result.jobId !== job.id || result.status !== 'processing')
          await this.results.save(client, task, index, { ...next, status: 'processing' }, videos);
        return false;
      }
      const publishHistory =
        edit !== undefined &&
        request.history.publish === false &&
        final.outputs[0]?.assetId === registered[0]?.assetId;
      await this.results.finish(client, task, index, next, videos, final, publishHistory);
    } catch (error) {
      if (task.input.edit && error instanceof HttpError && !outputUnavailable(error)) {
        if (retryableAdmission(error)) return false;
        const status = error.code === 'SHOT_VIDEO_EDIT_MEDIA_UNKNOWN' ? 'unknown' : 'failed';
        if (result.status !== status || result.errorCode !== error.code)
          await this.results.save(
            client,
            task,
            index,
            { ...next, status, errorCode: error.code },
            videos,
          );
        return false;
      }
      if (!outputUnavailable(error)) throw error;
      const { recovery: discarded, ...unrecoverable } = next;
      void discarded;
      await this.results.save(
        client,
        task,
        index,
        { ...unrecoverable, status: 'failed', errorCode: error.code },
        videos,
      );
    }
    return true;
  }
}
