import type { DramaTaskClient } from './media-task-lock.ts';
import { createLogger } from '@mio/foundation/logging';
import { IMAGE_GLOBAL_QUOTA, IMAGE_USER_QUOTA } from '../generations/image/contracts.ts';
import { hasImageObservation, imageObservations } from './image-observation.ts';
import { observeMediaDispatch, outputUnavailable } from './media-dispatch.ts';
import { withDramaTaskLock } from './media-task-lock.ts';
import { shotMediaActions } from './shot-media-contracts.ts';
import type {
  DramaAudio,
  MediaDispatch,
  MediaStatus,
  ShotAudioResult,
  ShotAudioTarget,
  ShotImageResult,
  ShotImageTarget,
  ShotMediaResult,
  ShotMediaTaskRow,
} from './shot-media-contracts.ts';
import { ShotMediaResults } from './shot-media-results.ts';
import type { ShotMediaStore } from './shot-media.ts';
import type { DramaImages, DramaImageReceipt } from './subject-images.ts';
import { taskColumns } from './tasks.ts';

const log = createLogger('app', 'drama');
const shotImageConcurrency = 5;
const observationBatchSize = 50;
const imageActions = shotMediaActions.filter((action) => action !== 'shot_audio');
type ObservationPosition = { id: string; createdAt: string };
const waiting: MediaDispatch = {
  jobId: null,
  status: 'pending',
  errorCode: null,
  errorMessage: null,
};
const terminalImages = new Set([
  'completed',
  'partial',
  'failed',
  'rejected',
  'unknown',
  'materialization_failed',
]);

function active(status: MediaStatus): boolean {
  return status === 'pending' || status === 'processing';
}

function initialize(task: ShotMediaTaskRow): ShotMediaResult[] {
  return task.input.targets.map((target): ShotMediaResult =>
    target.kind === 'image'
      ? { ...waiting, kind: 'image', shotId: target.shotId, candidateIds: [] }
      : {
          kind: 'audio',
          shotId: target.shotId,
          status: 'pending',
          errorCode: null,
          errorMessage: null,
          lines: target.lines.map(({ dialogueIndex }) => ({
            ...waiting,
            dialogueIndex,
            clipId: null,
            assetId: null,
            durationMs: null,
          })),
        },
  );
}

export class ShotMediaRunner {
  private readonly media: ShotMediaStore;
  private readonly images: (() => DramaImages | undefined) | undefined;
  private readonly audio: (() => DramaAudio | undefined) | undefined;
  private readonly results: ShotMediaResults;
  private observationPosition: ObservationPosition | undefined;

  constructor(
    media: ShotMediaStore,
    images?: () => DramaImages | undefined,
    audio?: () => DramaAudio | undefined,
  ) {
    this.media = media;
    this.images = images;
    this.audio = audio;
    this.results = new ShotMediaResults(media.storyboard);
  }

  async round(): Promise<void> {
    const images = this.images?.();
    const audio = this.audio?.();
    if (images) await this.observeImages(images);
    if (audio) await this.runAudio(audio);
    if (images) await this.admitImages(images);
  }

  private async observeImages(images: DramaImages) {
    const { pool } = this.media.storyboard.db;
    const observeAfter = (position?: ObservationPosition) =>
      pool.query<ObservationPosition>(
        `SELECT t.id,t.created_at::text AS "createdAt" FROM mio_drama_tasks t
         WHERE t.action=ANY($1::text[]) AND (
           (t.state IN ('pending','running') AND (
             t.output @? '$[*] ? (@.status == "processing")'
             OR (t.output @? '$[*] ? (@.status == "unknown" || @.status == "failed")'
               AND EXISTS (${imageObservations('t')}))))
           OR (${hasImageObservation('t')}))
         AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=t.owner_id)
         AND ($2::timestamptz IS NULL OR (t.created_at,t.id)>($2::timestamptz,$3::uuid))
         ORDER BY t.created_at,t.id LIMIT $4`,
        [imageActions, position?.createdAt ?? null, position?.id ?? null, observationBatchSize + 1],
      );
    let { rows } = await observeAfter(this.observationPosition);
    if (this.observationPosition && !rows.length) ({ rows } = await observeAfter());
    this.observationPosition =
      rows.length > observationBatchSize ? rows[observationBatchSize - 1] : undefined;
    for (const { id } of rows.slice(0, observationBatchSize)) {
      await this.runTask(
        id,
        async (client, task, observations) => {
          let progress = task.output!;
          for (const [index, result] of progress.entries()) {
            if (
              result.kind !== 'image' ||
              (result.status !== 'processing' &&
                (result.jobId === null || !observations.has(result.jobId)))
            )
              continue;
            const target = task.input.targets[index]!;
            if (target.kind === 'image')
              progress = await this.advanceImage(
                client,
                task,
                progress,
                index,
                target,
                result,
                images,
              );
          }
        },
        true,
      );
    }
  }

  private async admitImages(images: DramaImages) {
    const { pool } = this.media.storyboard.db;
    const { rows: counts } = await pool.query<{ ownerId: string; active: number }>(
      `SELECT owner_id AS "ownerId",count(*)::integer AS active FROM mio_image_jobs
       WHERE state IN ('accepted','materializing') GROUP BY owner_id`,
    );
    let remaining = IMAGE_GLOBAL_QUOTA - counts.reduce((sum, row) => sum + row.active, 0);
    if (remaining <= 0) return;
    const capacity = new Map(
      counts.map(({ ownerId, active }) => [ownerId, IMAGE_USER_QUOTA - active]),
    );
    const exhausted = counts
      .filter(({ active }) => active >= IMAGE_USER_QUOTA)
      .map(({ ownerId }) => ownerId);
    // One episode row can own several slots. Count processing targets across both image actions
    // before filtering out rows that have no more pending work.
    const { rows } = await pool.query<{ id: string; ownerId: string; processing: number }>(
      `SELECT id,owner_id AS "ownerId",processing FROM (
         SELECT t.id,t.owner_id,t.created_at,
           row_number() OVER (PARTITION BY t.owner_id ORDER BY t.created_at,t.id) AS position,
           (t.output IS NULL OR t.output @? '$[*] ? (@.status == "pending")') AS waiting,
           coalesce(sum(jsonb_array_length(jsonb_path_query_array(t.output,'$[*] ? (@.status == "processing")')))
             OVER (PARTITION BY t.owner_id),0)::integer AS processing
         FROM mio_drama_tasks t WHERE t.action=ANY($1::text[]) AND t.state IN ('pending','running')
         AND NOT (t.owner_id=ANY($2::text[]))
         AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=t.owner_id)
       ) ranked WHERE position<=$3 AND processing<$3 AND waiting ORDER BY created_at,id LIMIT 20`,
      [imageActions, exhausted, shotImageConcurrency],
    );
    for (const { id, ownerId, processing } of rows) {
      if (remaining <= 0) break;
      let slots = Math.min(
        shotImageConcurrency - processing,
        capacity.get(ownerId) ?? IMAGE_USER_QUOTA,
      );
      if (slots <= 0) continue;
      await this.runTask(id, async (client, task) => {
        let progress = task.output ?? initialize(task);
        for (const [index, result] of progress.entries()) {
          if (slots <= 0 || remaining <= 0) break;
          const target = task.input.targets[index]!;
          if (target.kind !== 'image' || result.kind !== 'image' || result.status !== 'pending')
            continue;
          // Charge the attempt before I/O. The producer rechecks its quota under lock.
          slots--;
          remaining--;
          progress = await this.advanceImage(client, task, progress, index, target, result, images);
          if (progress[index]!.status === 'pending') slots = 0;
        }
      });
      capacity.set(ownerId, slots);
    }
  }

  private async runAudio(audio: DramaAudio) {
    const { pool } = this.media.storyboard.db;
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM (SELECT DISTINCT ON (t.owner_id) t.id,t.created_at
         FROM mio_drama_tasks t WHERE action='shot_audio' AND state IN ('pending','running')
         AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=t.owner_id)
         ORDER BY t.owner_id,t.created_at,t.id) eligible ORDER BY created_at,id LIMIT 20`,
    );
    for (const { id } of rows) {
      await this.runTask(id, async (client, task) => {
        const progress = task.output ?? initialize(task);
        const index = progress.findIndex((item) => active(item.status));
        const target = task.input.targets[index];
        const current = progress[index];
        if (task.action === 'shot_audio' && target?.kind === 'audio' && current?.kind === 'audio')
          await this.advanceAudio(client, task, progress, index, target, current, audio);
      });
    }
  }

  private async runTask(
    id: string,
    run: (
      client: DramaTaskClient,
      task: ShotMediaTaskRow,
      observations: ReadonlySet<string>,
    ) => Promise<void>,
    observe = false,
  ) {
    const { pool } = this.media.storyboard.db;
    try {
      await withDramaTaskLock(pool, id, async (client) => {
        const jobs = observe ? `ARRAY(${imageObservations('t')})` : "'{}'::uuid[]";
        const task = (
          await client.query<ShotMediaTaskRow & { observationJobs: string[] }>(
            `SELECT ${taskColumns},${jobs} AS "observationJobs"
             FROM mio_drama_tasks t WHERE id=$1`,
            [id],
          )
        ).rows[0];
        if (
          task &&
          (task.state === 'pending' || task.state === 'running' || task.observationJobs.length)
        )
          await run(client, task, new Set(task.observationJobs));
      });
    } catch {
      log.error('DRAMA_SHOT_MEDIA_ROUND_FAILED');
    }
  }

  private async advanceImage(
    client: DramaTaskClient,
    task: ShotMediaTaskRow,
    progress: readonly ShotMediaResult[],
    index: number,
    target: ShotImageTarget,
    result: ShotImageResult,
    images: DramaImages,
  ): Promise<readonly ShotMediaResult[]> {
    const actor = { userId: task.ownerId };
    const dispatch = result.status === 'pending';
    if (dispatch) {
      progress = await this.results.start(client, task, progress, index, {
        ...result,
        status: 'processing',
        errorMessage: null,
      });
      if (progress[index]!.status === 'conflicted') return progress;
    }
    const found = await observeMediaDispatch<DramaImageReceipt>(
      dispatch
        ? () =>
            images.createBusinessImage(
              actor,
              target.requestId,
              task.sceneKey === null ? task.modelRef : { kind: 'scene', sceneKey: task.sceneKey },
              target.parameters,
              target.history,
            )
        : undefined,
      () =>
        result.jobId === null
          ? images.findImage(actor, target.requestId)
          : images.getBusinessImage(actor, result.jobId),
      'IMAGE_ADMISSION_UNKNOWN',
    );
    if (found.job === null) {
      return this.results.save(client, task, progress, index, {
        ...result,
        status: found.status,
        errorCode: found.errorCode,
        errorMessage: found.errorMessage,
      });
    }
    const job = found.job;
    const unknown = job.status === 'unknown' || job.status === 'materialization_failed';
    const settled = terminalImages.has(job.status) && !unknown;
    const status = unknown
      ? 'unknown'
      : !settled
        ? 'processing'
        : job.status === 'completed'
          ? 'succeeded'
          : 'failed';
    const next: ShotImageResult = {
      ...result,
      jobId: job.jobId,
      status,
      errorCode: job.errorCode,
      errorMessage: status === 'failed' ? (job.errorMessage ?? null) : null,
    };
    if (!settled) {
      if (
        next.status === result.status &&
        next.jobId === result.jobId &&
        next.errorCode === result.errorCode &&
        next.errorMessage === (result.errorMessage ?? null)
      )
        return progress;
      return this.results.save(
        client,
        task,
        progress,
        index,
        next,
        unknown && job.outputs.length > 0 ? target : undefined,
      );
    }
    try {
      const receipt = 'execution' in job ? job : await images.getBusinessImage(actor, job.jobId);
      return await this.results.finishImage(client, task, progress, index, target, next, receipt);
    } catch (error) {
      if (!outputUnavailable(error)) throw error;
      return this.results.save(client, task, progress, index, {
        ...next,
        status: 'failed',
        errorCode: error.code,
        errorMessage: error.publicMessage ?? null,
      });
    }
  }

  private async advanceAudio(
    client: DramaTaskClient,
    task: Extract<ShotMediaTaskRow, { action: 'shot_audio' }>,
    progress: readonly ShotMediaResult[],
    index: number,
    target: ShotAudioTarget,
    result: ShotAudioResult,
    audio: DramaAudio,
  ): Promise<void> {
    const lineIndex = result.lines.findIndex((line) => active(line.status));
    const line = result.lines[lineIndex]!;
    const input = target.lines[lineIndex]!;
    const parameters =
      input.speed === undefined ? target.parameters : { speed: input.speed, ...target.parameters };
    const lines = Array.from(result.lines);
    const dispatch = line.status === 'pending';
    if (dispatch) {
      lines[lineIndex] = { ...line, status: 'processing', errorMessage: null };
      progress = await this.results.start(client, task, progress, index, {
        ...result,
        status: 'processing',
        errorMessage: null,
        lines,
      });
      if (progress[index]!.status === 'conflicted') return;
    }
    const actor = { userId: task.ownerId };
    const found = await observeMediaDispatch(
      dispatch
        ? () =>
            audio.createBusinessAudio(
              actor,
              {
                requestId: input.requestId,
                modelRef: task.modelRef,
                voiceRef: input.voiceRef,
                text: input.text,
                ...(parameters === undefined ? {} : { parameters }),
              },
              input.history,
            )
        : undefined,
      () =>
        line.jobId === null
          ? audio.findBusinessAudio(actor, input.requestId)
          : audio.getBusinessAudio(actor, line.jobId),
      'AUDIO_ADMISSION_UNKNOWN',
    );
    if (found.job === null)
      lines[lineIndex] = {
        ...line,
        status: found.status,
        errorCode: found.errorCode,
        errorMessage: found.errorMessage,
      };
    else {
      const job = found.job;
      const confirmed = job.status === 'ready' && job.historyPublished;
      const status = confirmed
        ? 'succeeded'
        : job.status === 'unknown'
          ? 'unknown'
          : job.status === 'failed' || job.status === 'cancelled'
            ? 'failed'
            : 'processing';
      const errorMessage = status === 'failed' ? (job.errorMessage ?? null) : null;
      if (
        job.jobId === line.jobId &&
        status === line.status &&
        job.errorCode === line.errorCode &&
        errorMessage === (line.errorMessage ?? null)
      )
        return;
      lines[lineIndex] = {
        ...line,
        jobId: job.jobId,
        status,
        errorCode: job.errorCode,
        errorMessage,
        assetId: confirmed ? job.outputs[0]!.assetId : null,
        durationMs: confirmed ? job.outputs[0]!.durationMs : null,
        speed: confirmed ? (job.parameters?.speed ?? null) : null,
      };
    }
    const next: ShotAudioResult = {
      ...result,
      status: found.job === null && found.status === 'pending' ? 'pending' : 'processing',
      errorMessage: null,
      lines,
    };
    if (lines.some((item) => active(item.status))) {
      await this.results.save(client, task, progress, index, next);
      return;
    }
    try {
      await this.results.finishAudio(client, task, progress, index, target, next);
    } catch (error) {
      if (!outputUnavailable(error)) throw error;
      await this.results.save(client, task, progress, index, {
        ...next,
        status: 'failed',
        errorCode: error.code,
        errorMessage: error.publicMessage ?? null,
      });
    }
  }
}
