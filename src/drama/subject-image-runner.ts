import type { DramaTaskClient } from './media-task-lock.ts';
import { HttpError } from '@mio/foundation/errors';
import { createLogger } from '@mio/foundation/logging';
import {
  hasImageObservation,
  imageObservations,
  legacySubjectImageTask,
} from './image-observation.ts';
import { withDramaTaskLock } from './media-task-lock.ts';
import type { SubjectImageStore, DramaImages } from './subject-images.ts';
import type { SubjectImageResult, SubjectImageTaskRow } from './subject-contracts.ts';
import { taskColumns } from './tasks.ts';

const log = createLogger('app', 'drama');
const terminal = new Set([
  'completed',
  'partial',
  'failed',
  'rejected',
  'unknown',
  'materialization_failed',
]);

/** A persisted dispatch marker permits observation only after interruption, never a second submission. */
export class SubjectImageRunner {
  private readonly store: SubjectImageStore;
  private readonly images: () => DramaImages | undefined;
  constructor(store: SubjectImageStore, images: () => DramaImages | undefined) {
    this.store = store;
    this.images = images;
  }

  async round(): Promise<void> {
    const images = this.images();
    if (images === undefined) return;
    const { db } = this.store.subjects;
    const tasks = await db.pool.query<{ id: string }>(`SELECT id FROM mio_drama_tasks t
      WHERE action IN ('subject_image','subject_edit') AND
      (state IN ('pending','running') OR (${hasImageObservation('t')}))
      AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=t.owner_id)
      ORDER BY created_at,id LIMIT 20`);
    for (const { id } of tasks.rows) {
      try {
        await withDramaTaskLock(db.pool, id, async (client) => {
          const task = (
            await client.query<
              SubjectImageTaskRow & {
                observationJobs: string[];
                legacySettlement: boolean;
              }
            >(
              `SELECT ${taskColumns},ARRAY(${imageObservations('t')}) AS "observationJobs",
              (${legacySubjectImageTask('t')}) AS "legacySettlement"
              FROM mio_drama_tasks t WHERE id=$1 AND action IN ('subject_image','subject_edit')`,
              [id],
            )
          ).rows[0];
          if (
            task !== undefined &&
            (task.state === 'pending' ||
              task.state === 'running' ||
              task.legacySettlement ||
              task.observationJobs.length > 0)
          )
            await this.execute(client, task, images, new Set(task.observationJobs));
        });
      } catch {
        // Persisted dispatch/progress remains authoritative when observation or settlement is lost.
        log.error('DRAMA_IMAGE_ROUND_FAILED');
      }
    }
  }

  private async execute(
    client: DramaTaskClient,
    task: SubjectImageTaskRow,
    images: DramaImages,
    observationJobs: ReadonlySet<string>,
  ) {
    let progress: readonly SubjectImageResult[] =
      task.output ??
      task.input.map((target) => ({
        subjectId: target.subjectId,
        jobId: null,
        status: 'pending',
        candidateIds: [],
        errorCode: null,
      }));
    let advanced = false;
    for (const target of task.input) {
      const current = progress.find((item) => item.subjectId === target.subjectId)!;
      const observing = current.jobId !== null && observationJobs.has(current.jobId);
      if (current.status !== 'pending' && current.status !== 'processing' && !observing) continue;
      advanced = true;
      let job: Awaited<ReturnType<DramaImages['getImage']>> | null;
      if (current.status === 'pending') {
        progress = await this.store.startTarget(client, task, target, progress);
        if (progress.find((item) => item.subjectId === target.subjectId)!.status === 'conflicted')
          continue;
        try {
          job = await images.createBusinessImage(
            { userId: task.ownerId },
            target.requestId,
            task.modelRef,
            target.parameters,
            target.history,
          );
        } catch (error) {
          // Admission can commit before its receipt is lost. Observe that request once; never submit it again.
          job = await images.findImage({ userId: task.ownerId }, target.requestId);
          if (job === null) {
            progress = progress.map((item) =>
              item.subjectId === target.subjectId
                ? {
                    ...item,
                    status: error instanceof HttpError ? 'failed' : 'unknown',
                    errorCode: error instanceof HttpError ? error.code : 'IMAGE_ADMISSION_UNKNOWN',
                  }
                : item,
            );
            await this.store.saveProgress(client, task, progress);
            continue;
          }
        }
      } else {
        job =
          current.jobId === null
            ? await images.findImage({ userId: task.ownerId }, target.requestId)
            : await images.getImage({ userId: task.ownerId }, current.jobId);
        if (job === null) {
          progress = progress.map((item) =>
            item === current
              ? { ...item, status: 'unknown', errorCode: 'IMAGE_ADMISSION_UNKNOWN' }
              : item,
          );
          await this.store.saveProgress(client, task, progress);
          continue;
        }
      }
      if (terminal.has(job.status)) {
        if (job.status === 'unknown' || job.status === 'materialization_failed') {
          progress = progress.map((item) =>
            item.subjectId === target.subjectId
              ? { ...item, jobId: job.jobId, status: 'unknown', errorCode: job.errorCode }
              : item,
          );
          await this.store.saveProgress(client, task, progress);
        } else progress = await this.store.finishTarget(client, task, target, job, progress);
      } else {
        progress = progress.map((item) =>
          item.subjectId === target.subjectId
            ? { ...item, jobId: job.jobId, status: 'processing', errorCode: job.errorCode }
            : item,
        );
        await this.store.saveProgress(client, task, progress);
      }
    }
    if (!advanced) await this.store.saveProgress(client, task, progress);
  }
}
