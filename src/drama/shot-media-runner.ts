import type { DramaTaskClient } from './media-task-lock.ts';
import { HttpError } from '@mio/foundation/errors';
import { createLogger } from '@mio/foundation/logging';
import { AssetLibraryError } from '../asset-library/contracts.ts';
import { hasImageObservation, imageObservations } from './image-observation.ts';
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
import type { DramaImages } from './subject-images.ts';
import { taskColumns } from './tasks.ts';

const log = createLogger('app', 'drama');
const waiting: MediaDispatch = { jobId: null, status: 'pending', errorCode: null };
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

/** A crash or ambiguous admission leaves only an observation path through the frozen request ID. */
export async function observeMediaDispatch<T>(
  start: (() => Promise<T>) | undefined,
  lookup: () => Promise<T | null>,
  unknownCode: string,
): Promise<{ job: T } | { job: null; status: 'failed' | 'unknown'; errorCode: string }> {
  let failure: unknown;
  if (start !== undefined) {
    try {
      return { job: await start() };
    } catch (error) {
      failure = error;
    }
  }
  const job = await lookup();
  if (job !== null) return { job };
  return failure instanceof HttpError
    ? { job: null, status: 'failed', errorCode: failure.code }
    : { job: null, status: 'unknown', errorCode: unknownCode };
}

function outputUnavailable(error: unknown): error is AssetLibraryError {
  return error instanceof AssetLibraryError && error.code === 'ASSET_NOT_FOUND';
}

export class ShotMediaRunner {
  private readonly media: ShotMediaStore;
  private readonly images: (() => DramaImages | undefined) | undefined;
  private readonly audio: (() => DramaAudio | undefined) | undefined;
  private readonly results: ShotMediaResults;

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
    const actions = shotMediaActions.filter((action) =>
      action === 'shot_audio' ? audio !== undefined : images !== undefined,
    );
    if (actions.length === 0) return;
    const { pool } = this.media.storyboard.db;
    const recoveredImages = images === undefined ? '' : `OR (${hasImageObservation('t')})`;
    // Keep one outstanding job per owner in each media lane. An episode can contain
    // more targets than either producer's concurrent admission limit.
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM (SELECT DISTINCT ON (t.owner_id,(t.action='shot_audio')) id,created_at
         FROM mio_drama_tasks t WHERE action=ANY($1::text[]) AND
         (state IN ('pending','running') ${recoveredImages})
         AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=t.owner_id)
         ORDER BY t.owner_id,(t.action='shot_audio'),created_at,id) eligible
       ORDER BY created_at,id LIMIT 20`,
      [actions],
    );
    for (const { id } of rows) {
      try {
        await withDramaTaskLock(pool, id, async (client) => {
          const observationJobs =
            images === undefined
              ? "'{}'::uuid[]"
              : `CASE WHEN t.action='shot_audio' THEN '{}'::uuid[] ELSE ARRAY(${imageObservations('t')}) END`;
          const task = (
            await client.query<ShotMediaTaskRow & { observationJobs: string[] }>(
              `SELECT ${taskColumns},${observationJobs} AS "observationJobs"
               FROM mio_drama_tasks t WHERE id=$1 AND action=ANY($2::text[])`,
              [id, actions],
            )
          ).rows[0];
          if (task !== undefined)
            await this.execute(client, task, images, audio, new Set(task.observationJobs));
        });
      } catch {
        log.error('DRAMA_SHOT_MEDIA_ROUND_FAILED');
      }
    }
  }

  private async execute(
    client: DramaTaskClient,
    task: ShotMediaTaskRow,
    images: DramaImages | undefined,
    audio: DramaAudio | undefined,
    observationJobs: ReadonlySet<string>,
  ) {
    const progress = task.output ?? initialize(task);
    const index = progress.findIndex((item) => active(item.status));
    if (index === -1) {
      if (images === undefined) return;
      for (const [position, item] of progress.entries()) {
        const target = task.input.targets[position]!;
        if (
          target.kind === 'image' &&
          item.kind === 'image' &&
          item.jobId !== null &&
          observationJobs.has(item.jobId)
        ) {
          if (await this.advanceImage(client, task, progress, position, target, item, images))
            return;
        }
      }
      return;
    }
    const target = task.input.targets[index]!;
    const current = progress[index]!;
    if (target.kind === 'image' && current.kind === 'image' && images !== undefined)
      await this.advanceImage(client, task, progress, index, target, current, images);
    if (target.kind === 'audio' && current.kind === 'audio' && audio !== undefined)
      await this.advanceAudio(client, task, progress, index, target, current, audio);
  }

  private async advanceImage(
    client: DramaTaskClient,
    task: ShotMediaTaskRow,
    progress: readonly ShotMediaResult[],
    index: number,
    target: ShotImageTarget,
    result: ShotImageResult,
    images: DramaImages,
  ): Promise<boolean> {
    const actor = { userId: task.ownerId };
    const dispatch = result.status === 'pending';
    if (dispatch) {
      progress = await this.results.start(client, task, progress, index, {
        ...result,
        status: 'processing',
      });
      if (progress[index]!.status === 'conflicted') return true;
    }
    const found = await observeMediaDispatch(
      dispatch
        ? () =>
            images.createBusinessImage(
              actor,
              target.requestId,
              task.modelRef,
              target.parameters,
              target.history,
            )
        : undefined,
      () =>
        result.jobId === null
          ? images.findImage(actor, target.requestId)
          : images.getImage(actor, result.jobId),
      'IMAGE_ADMISSION_UNKNOWN',
    );
    if (found.job === null) {
      await this.results.save(client, task, progress, index, {
        ...result,
        status: found.status,
        errorCode: found.errorCode,
      });
      return true;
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
    const next: ShotImageResult = { ...result, jobId: job.jobId, status, errorCode: job.errorCode };
    if (!settled) {
      if (
        next.status === result.status &&
        next.jobId === result.jobId &&
        next.errorCode === result.errorCode
      )
        return false;
      await this.results.save(
        client,
        task,
        progress,
        index,
        next,
        unknown && job.outputs.length > 0 ? target : undefined,
      );
      return true;
    }
    try {
      await this.results.finishImage(client, task, progress, index, target, next, job);
    } catch (error) {
      if (!outputUnavailable(error)) throw error;
      await this.results.save(client, task, progress, index, {
        ...next,
        status: 'failed',
        errorCode: error.code,
      });
    }
    return true;
  }

  private async advanceAudio(
    client: DramaTaskClient,
    task: ShotMediaTaskRow,
    progress: readonly ShotMediaResult[],
    index: number,
    target: ShotAudioTarget,
    result: ShotAudioResult,
    audio: DramaAudio,
  ): Promise<void> {
    const lineIndex = result.lines.findIndex((line) => active(line.status));
    const line = result.lines[lineIndex]!;
    const input = target.lines[lineIndex]!;
    const lines = Array.from(result.lines);
    const dispatch = line.status === 'pending';
    if (dispatch) {
      lines[lineIndex] = { ...line, status: 'processing' };
      progress = await this.results.start(client, task, progress, index, {
        ...result,
        status: 'processing',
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
                ...(target.parameters === undefined ? {} : { parameters: target.parameters }),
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
      lines[lineIndex] = { ...line, status: found.status, errorCode: found.errorCode };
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
      if (job.jobId === line.jobId && status === line.status && job.errorCode === line.errorCode)
        return;
      lines[lineIndex] = {
        ...line,
        jobId: job.jobId,
        status,
        errorCode: job.errorCode,
        assetId: confirmed ? job.outputs[0]!.assetId : null,
        durationMs: confirmed ? job.outputs[0]!.durationMs : null,
      };
    }
    const next: ShotAudioResult = { ...result, status: 'processing', lines };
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
      });
    }
  }
}
