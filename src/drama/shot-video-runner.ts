import type { DramaTaskClient } from './media-task-lock.ts';
import { HttpError } from '@mio/foundation/errors';
import { createLogger } from '@mio/foundation/logging';
import { VIDEO_GLOBAL_QUOTA, VIDEO_USER_QUOTA } from '../generations/video/contracts.ts';
import { withDramaTaskLock } from './media-task-lock.ts';
import { observeMediaDispatch, outputUnavailable, retryableAdmission } from './media-dispatch.ts';
import type { DramaMedia } from './shot-media-contracts.ts';
import type { DramaVideos, ShotVideoResult } from './shot-video-contracts.ts';
import { finishShotVideoEdit, probeShotVideoEdit } from './shot-video-edit.ts';
import { ShotVideoResults } from './shot-video-results.ts';
import type { ShotVideoTaskProgress } from './shot-video-results.ts';
import type { ShotVideoStore } from './shot-videos.ts';
import { taskColumns } from './tasks.ts';

const log = createLogger('app', 'drama');
const terminal = new Set(['completed', 'partial', 'failed', 'rejected', 'cancelled']);
const observationBatchSize = 50;
type ObservationPosition = { id: string; createdAt: string };

export class ShotVideoRunner {
  private readonly store: ShotVideoStore;
  private readonly videos: () => DramaVideos | undefined;
  private readonly media: (() => DramaMedia | undefined) | undefined;
  private readonly results: ShotVideoResults;
  private observationPosition: ObservationPosition | undefined;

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
    const observeAfter = (position: ObservationPosition | undefined) =>
      pool.query<ObservationPosition>(
        `SELECT t.id,t.created_at::text AS "createdAt" FROM mio_drama_tasks t WHERE t.action='shot_video'
       AND ((t.state IN ('pending','running') AND t.output @? '$[*] ? (@.status == "processing")') OR (
         (t.state='unknown' OR (t.state IN ('failed','conflicted') AND t.output @? '$[*].recovery')
           OR (t.state IN ('pending','running') AND t.output @? '$[*] ? (@.status == "unknown" || exists(@.recovery))'))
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
       AND ($1::timestamptz IS NULL OR (t.created_at,t.id)>($1::timestamptz,$2::uuid))
       ORDER BY t.created_at,t.id LIMIT $3`,
        [position?.createdAt ?? null, position?.id ?? null, observationBatchSize + 1],
      );
    let { rows: observing } = await observeAfter(this.observationPosition);
    if (this.observationPosition && observing.length === 0)
      ({ rows: observing } = await observeAfter(undefined));
    // Continue beyond a full page only when there is more work. Keep PG's timestamp precision.
    this.observationPosition =
      observing.length > observationBatchSize ? observing[observationBatchSize - 1] : undefined;
    for (const { id } of observing.slice(0, observationBatchSize)) {
      await this.runTask(id, async (client, task) => {
        for (const [index, result] of task.output.entries()) {
          if (result.status === 'processing' || result.status === 'unknown' || result.recovery)
            await this.advance(client, task, index, videos);
        }
      });
    }

    // A round uses the native job counts to avoid unnecessary attempts. The producer
    // still enforces capacity under its quota lock when other admissions race this snapshot.
    const { rows: counts } = await pool.query<{ ownerId: string; active: number; total: number }>(
      `SELECT owner_id AS "ownerId",count(*) FILTER (WHERE parent_job_id IS NULL)::integer AS active, count(*)::integer AS total FROM mio_video_jobs
       WHERE state IN ('accepted','submitted','processing','materializing') GROUP BY owner_id`,
    );
    let globalActive = counts.reduce((sum, { total }) => sum + total, 0);
    if (globalActive >= VIDEO_GLOBAL_QUOTA) return;
    let globalAttempts = 0;
    const budgets = new Map(
      counts.map(({ ownerId, active }) => [ownerId, { active, attempts: 0 }]),
    );
    const exhausted = new Set(
      counts.filter(({ active }) => active >= VIDEO_USER_QUOTA).map(({ ownerId }) => ownerId),
    );
    // Bound each owner's share of the candidates so one backlog cannot fill the round.
    const waiting = await pool.query<{ id: string; ownerId: string }>(
      `SELECT id,owner_id AS "ownerId" FROM (
         SELECT t.id,t.owner_id,t.created_at,
           row_number() OVER (PARTITION BY t.owner_id ORDER BY t.created_at,t.id) AS position
         FROM mio_drama_tasks t WHERE t.action='shot_video'
         AND t.state IN ('pending','running') AND t.output @? '$[*] ? (@.status == "pending")'
         AND NOT (t.owner_id=ANY($1::text[]))
         AND NOT EXISTS (SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=t.owner_id)
       ) waiting WHERE position<=$2 ORDER BY created_at,id LIMIT $3`,
      [[...exhausted], VIDEO_USER_QUOTA, VIDEO_GLOBAL_QUOTA],
    );
    for (const { id, ownerId } of waiting.rows) {
      if (globalActive >= VIDEO_GLOBAL_QUOTA || globalAttempts >= VIDEO_GLOBAL_QUOTA) break;
      if (exhausted.has(ownerId)) continue;
      await this.runTask(id, async (client, task) => {
        const budget = budgets.get(ownerId) ?? { active: 0, attempts: 0 };
        budgets.set(ownerId, budget);
        const exhaust = () => {
          exhausted.add(ownerId);
        };
        for (const [index, result] of task.output.entries()) {
          if (
            globalActive >= VIDEO_GLOBAL_QUOTA ||
            globalAttempts >= VIDEO_GLOBAL_QUOTA ||
            exhausted.has(ownerId)
          )
            break;
          if (result.status !== 'pending') continue;
          // Revision conflicts and refusals take work without occupying a native slot.
          globalAttempts++;
          if (++budget.attempts >= VIDEO_USER_QUOTA) exhaust();
          await this.advance(client, task, index, videos, exhaust);
          if (task.output[index]!.status !== 'processing') continue;
          globalActive++;
          if (++budget.active >= VIDEO_USER_QUOTA) exhaust();
        }
      });
    }
  }

  private async runTask(
    id: string,
    run: (client: DramaTaskClient, task: ShotVideoTaskProgress) => Promise<void>,
  ): Promise<void> {
    const { pool } = this.store.storyboard.db;
    try {
      await withDramaTaskLock(pool, id, async (client) => {
        const task = (
          await client.query<ShotVideoTaskProgress>(
            `SELECT ${taskColumns} FROM mio_drama_tasks WHERE id=$1 AND action='shot_video'`,
            [id],
          )
        ).rows[0];
        if (task !== undefined) await run(client, task);
      });
    } catch {
      log.error('DRAMA_SHOT_VIDEO_ROUND_FAILED');
    }
  }

  private async advance(
    client: DramaTaskClient,
    task: ShotVideoTaskProgress,
    index: number,
    videos: DramaVideos,
    onCapacityRefusal?: () => void,
  ): Promise<void> {
    const edit = task.input.edit;
    if (typeof edit === 'object' && !edit.source) {
      const media = this.media?.();
      if (!media) return;
      try {
        const prepared = await probeShotVideoEdit(media, task.ownerId, task.input, edit);
        if (!prepared) return;
        await this.store.storyboard.db.writeOnSession(client, task.ownerId, (tx) =>
          tx.query('UPDATE mio_drama_tasks SET input=$2 WHERE id=$1', [
            task.id,
            JSON.stringify(prepared),
          ]),
        );
        task = { ...task, input: prepared };
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        if (retryableAdmission(error)) return;
        return this.results.save(
          client,
          task,
          index,
          {
            ...task.output[index]!,
            status: 'failed',
            errorCode: error.code,
            errorMessage: error.publicMessage ?? null,
          },
          videos,
        );
      }
    }
    const { request } = task.input.targets[index]!;
    if (request === null) return;
    const result = task.output[index]!;
    const dispatch = result.status === 'pending';
    if (dispatch && !(await this.results.start(client, task, index, videos))) return;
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
      if (found.status === 'pending') onCapacityRefusal?.();
      if (
        !dispatch &&
        result.status === found.status &&
        result.errorCode === found.errorCode &&
        (result.errorMessage ?? null) === found.errorMessage
      )
        return;
      return this.results.save(
        client,
        task,
        index,
        {
          ...result,
          status: found.status,
          errorCode: found.errorCode,
          errorMessage: found.errorMessage,
        },
        videos,
      );
    }
    const job = found.job;
    const finished = terminal.has(job.state);
    const recovered = result.recovery;
    const registered = job.outputs.filter(({ status }) => status === 'registered');
    const seen = new Set(recovered?.observedIndexes);
    const fresh = registered.some(({ index }) => !seen.has(index));
    if (job.state === 'partial' && recovered?.nativeState === 'partial' && !fresh) return;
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
    const nativeCode = conflict
      ? result.errorCode
      : (job.error?.code ?? job.outputs.find((item) => item.errorCode !== null)?.errorCode ?? null);
    const errorCode =
      edit === 'subtitle_remove' && nativeCode === 'VIDEO_UPSCALE_DURATION_UNSUPPORTED'
        ? 'SHOT_VIDEO_EDIT_DURATION_UNSUPPORTED'
        : edit === 'subtitle_remove' && nativeCode === 'VIDEO_UPSCALE_SOURCE_INVALID'
          ? 'SHOT_VIDEO_EDIT_SOURCE_INVALID'
          : nativeCode;
    const next: ShotVideoResult = {
      ...result,
      jobId: job.id,
      status,
      errorCode,
      errorMessage: status === 'failed' ? (job.error?.message ?? null) : null,
      ...(recovered === undefined
        ? edit === 'subtitle_remove' && job.state === 'failed' && job.recovery.available
          ? { recovery: { nativeState: job.state, observedIndexes: [], candidates: [] } }
          : {}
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
        (result.errorMessage ?? null) === next.errorMessage &&
        (recovered === undefined || recovered.nativeState === job.state) &&
        (!conflict || !fresh)
      )
        return;
      return this.results.save(client, task, index, next, videos, fresh);
    }
    try {
      const edit = task.input.edit;
      if (edit && (next.status !== 'succeeded' || registered.length !== 1)) {
        return await this.results.save(
          client,
          task,
          index,
          next.status === 'succeeded'
            ? { ...next, status: 'failed', errorCode: 'SHOT_VIDEO_EDIT_OUTPUT_INVALID' }
            : next,
          videos,
        );
      }
      const media = this.media?.();
      const final =
        typeof edit === 'object' && request.parameters.mode === 'video_ref'
          ? media && (await finishShotVideoEdit(media, task.ownerId, edit, request, job))
          : job;
      if (!final) {
        if (result.jobId !== job.id || result.status !== 'processing')
          return await this.results.save(
            client,
            task,
            index,
            { ...next, status: 'processing' },
            videos,
          );
        return;
      }
      const publishHistory =
        typeof edit === 'object' &&
        request.history.publish === false &&
        final.outputs[0]?.assetId === registered[0]?.assetId;
      return await this.results.finish(client, task, index, next, videos, final, publishHistory);
    } catch (error) {
      if (task.input.edit && error instanceof HttpError && !outputUnavailable(error)) {
        if (retryableAdmission(error)) return;
        const status = error.code === 'SHOT_VIDEO_EDIT_MEDIA_UNKNOWN' ? 'unknown' : 'failed';
        const errorMessage = status === 'failed' ? (error.publicMessage ?? null) : null;
        if (
          result.status !== status ||
          result.errorCode !== error.code ||
          (result.errorMessage ?? null) !== errorMessage
        )
          return this.results.save(
            client,
            task,
            index,
            { ...next, status, errorCode: error.code, errorMessage },
            videos,
          );
        return;
      }
      if (!outputUnavailable(error)) throw error;
      const { recovery: discarded, ...unrecoverable } = next;
      void discarded;
      return this.results.save(
        client,
        task,
        index,
        {
          ...unrecoverable,
          status: 'failed',
          errorCode: error.code,
          errorMessage: error.publicMessage ?? null,
        },
        videos,
      );
    }
  }
}
