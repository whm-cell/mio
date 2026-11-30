import { HttpError } from '@mio/foundation/errors';
import { createLogger } from '@mio/foundation/logging';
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
      (state IN ('pending','running') OR (state='unknown' AND EXISTS(
        SELECT 1 FROM jsonb_array_elements(output) item
        JOIN mio_image_jobs job ON job.id=(item->>'jobId')::uuid AND job.owner_id=t.owner_id
        WHERE item->>'status'='unknown' AND job.state NOT IN ('unknown','materialization_failed'))))
      AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=t.owner_id)
      ORDER BY created_at,id LIMIT 20`);
    for (const { id } of tasks.rows) {
      const client = await db.pool.connect();
      let locked = false;
      try {
        locked = (
          await client.query<{ locked: boolean }>(
            'SELECT pg_try_advisory_lock(7401,hashtext($1)) AS locked',
            [id],
          )
        ).rows[0]!.locked;
        if (!locked) continue;
        const task = (
          await client.query<SubjectImageTaskRow>(
            `SELECT ${taskColumns} FROM mio_drama_tasks WHERE id=$1 AND state IN ('pending','running','unknown')`,
            [id],
          )
        ).rows[0];
        if (task !== undefined) await this.execute(task, images);
      } catch {
        // Persisted dispatch/progress remains authoritative when observation or settlement is lost.
        log.error('DRAMA_IMAGE_ROUND_FAILED');
      } finally {
        let broken = false;
        if (locked) {
          try {
            await client.query('SELECT pg_advisory_unlock(7401,hashtext($1))', [id]);
          } catch {
            // A connection that cannot unlock must be discarded, not returned with a session lock.
            broken = true;
          }
        }
        client.release(broken);
      }
    }
  }

  private async execute(task: SubjectImageTaskRow, images: DramaImages) {
    let progress: readonly SubjectImageResult[] =
      task.output ??
      task.input.map((target) => ({
        subjectId: target.subjectId,
        jobId: null,
        status: 'pending',
        candidateIds: [],
        errorCode: null,
      }));
    for (const target of task.input) {
      const current = progress.find((item) => item.subjectId === target.subjectId)!;
      const observingUnknown = current.status === 'unknown' && current.jobId !== null;
      if (current.status !== 'pending' && current.status !== 'processing' && !observingUnknown)
        continue;
      let job: Awaited<ReturnType<DramaImages['getImage']>> | null;
      if (current.status === 'pending') {
        progress = await this.store.startTarget(task, target, progress);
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
            await this.store.saveProgress(task, progress);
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
          await this.store.saveProgress(task, progress);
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
          await this.store.saveProgress(task, progress);
        } else progress = await this.store.finishTarget(task, target, job, progress);
      } else {
        progress = progress.map((item) =>
          item.subjectId === target.subjectId ? { ...item, jobId: job.jobId } : item,
        );
        await this.store.saveProgress(task, progress);
      }
    }
    await this.store.saveProgress(task, progress);
  }
}
