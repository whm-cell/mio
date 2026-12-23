import { createLogger } from '@mio/foundation/logging';
import { DRAMA_SUBJECT_IMAGE_CONCURRENCY_DEFAULT } from '../admin/drama-settings.ts';
import {
  hasImageObservation,
  imageObservations,
  legacySubjectImageTask,
} from './image-observation.ts';
import { observeMediaDispatch, outputUnavailable } from './media-dispatch.ts';
import { withDramaTaskLock } from './media-task-lock.ts';
import type { DramaTaskClient } from './media-task-lock.ts';
import type { SubjectImageStore, DramaImages, DramaImageReceipt } from './subject-images.ts';
import type { SubjectImageResult, SubjectImageTaskRow } from './subject-contracts.ts';
import { taskColumns } from './tasks.ts';

const log = createLogger('app', 'drama');
const finished = new Set(['completed', 'partial', 'failed', 'rejected']);

type SubjectImageWork = SubjectImageTaskRow & {
  observationJobs: string[];
  legacySettlement: boolean;
};

/** A persisted dispatch marker permits observation only after interruption. */
export class SubjectImageRunner {
  private readonly store: SubjectImageStore;
  private readonly images: () => DramaImages | undefined;
  private readonly subjectImageConcurrency: () => number;
  constructor(
    store: SubjectImageStore,
    images: () => DramaImages | undefined,
    subjectImageConcurrency = () => DRAMA_SUBJECT_IMAGE_CONCURRENCY_DEFAULT,
  ) {
    this.store = store;
    this.images = images;
    this.subjectImageConcurrency = subjectImageConcurrency;
  }

  async round(): Promise<void> {
    const images = this.images();
    if (images === undefined) return;
    const { db } = this.store.subjects;
    const tasks = await db.pool.query<{ id: string; activeIds: string[] }>(`SELECT s.id,ARRAY(
        SELECT a.id FROM mio_drama_tasks a WHERE a.owner_id=s.owner_id AND a.id<>s.id
          AND a.action IN ('subject_image','subject_edit') AND a.state IN ('pending','running')
          AND a.output @? '$[*] ? (@.status == "processing")'
        ORDER BY a.created_at,a.id
      ) AS "activeIds"
      FROM (
        SELECT id,owner_id,created_at FROM (
          SELECT DISTINCT ON (t.owner_id) t.id,t.owner_id,t.created_at FROM mio_drama_tasks t
          WHERE t.action IN ('subject_image','subject_edit')
            AND (t.state IN ('pending','running') OR (${hasImageObservation('t')}))
            AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=t.owner_id)
          ORDER BY t.owner_id,t.created_at,t.id
        ) eligible ORDER BY created_at,id LIMIT 20
      ) s ORDER BY s.created_at,s.id`);
    for (const { id, activeIds } of tasks.rows) {
      // Older or concurrently admitted rows may already own slots. Observe them even when the
      // selected task cannot dispatch, and keep the single new-admission choice per owner.
      for (const activeId of activeIds) await this.runTask(activeId, images, false);
      await this.runTask(id, images, true);
    }
  }

  private async runTask(id: string, images: DramaImages, dispatch: boolean): Promise<void> {
    const { pool } = this.store.subjects.db;
    try {
      await withDramaTaskLock(pool, id, async (client) => {
        const task = (
          await client.query<SubjectImageWork>(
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
          await this.execute(client, task, images, dispatch);
      });
    } catch {
      // Persisted dispatch/progress remains authoritative when observation or settlement is lost.
      log.error('DRAMA_IMAGE_ROUND_FAILED');
    }
  }

  private async execute(
    client: DramaTaskClient,
    task: SubjectImageWork,
    images: DramaImages,
    dispatch: boolean,
  ) {
    let progress: readonly SubjectImageResult[] =
      task.output ??
      task.input.map((target) => ({
        subjectId: target.subjectId,
        jobId: null,
        status: 'pending',
        candidateIds: [],
        errorCode: null,
        errorMessage: null,
      }));
    if (progress.length === 0) {
      await this.store.saveProgress(client, task, progress);
      return;
    }
    const positions = new Map(progress.map(({ subjectId }, index) => [subjectId, index]));
    const observed = new Set(task.observationJobs);
    const actor = { userId: task.ownerId };
    let canStart = dispatch;
    let started = 0;
    let processing = progress.filter(({ status }) => status === 'processing').length;
    for (const target of task.input) {
      const index = positions.get(target.subjectId)!;
      const current = progress[index]!;
      const start = current.status === 'pending';
      if (start) {
        if (!canStart) continue;
        const concurrency = this.subjectImageConcurrency();
        if (started >= concurrency || processing >= concurrency) continue;
        const next = await this.store.startTarget(
          client,
          task,
          target,
          progress,
          concurrency,
          this.subjectImageConcurrency,
        );
        if (next === progress) {
          canStart = false;
          continue;
        }
        progress = next;
        if (progress[index]!.status === 'conflicted') continue;
        started++;
        processing++;
      } else if (
        current.status !== 'processing' &&
        (current.jobId === null || !observed.has(current.jobId))
      ) {
        continue;
      }

      const wasProcessing = start || current.status === 'processing';
      const result = await observeMediaDispatch<DramaImageReceipt>(
        start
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
          current.jobId === null
            ? images.findImage(actor, target.requestId)
            : images.getBusinessImage(actor, current.jobId),
        'IMAGE_ADMISSION_UNKNOWN',
      );
      const { job } = result;
      let errorCode: string | null;
      let errorMessage: string | null = null;
      let status: SubjectImageResult['status'];
      let releaseTarget: string | undefined;
      if (job === null) {
        ({ status, errorCode, errorMessage } = result);
      } else if (finished.has(job.status)) {
        try {
          const receipt =
            'execution' in job ? job : await images.getBusinessImage(actor, job.jobId);
          progress = await this.store.finishTarget(client, task, target, receipt, progress);
          if (wasProcessing) processing--;
          continue;
        } catch (error) {
          if (!outputUnavailable(error)) throw error;
          status = 'failed';
          errorCode = error.code;
          errorMessage = error.publicMessage ?? null;
          releaseTarget = target.subjectId;
        }
      } else {
        status =
          job.status === 'unknown' || job.status === 'materialization_failed'
            ? 'unknown'
            : 'processing';
        errorCode = job.errorCode;
      }

      const jobId = job?.jobId ?? current.jobId;
      if (
        !start &&
        current.status === status &&
        current.jobId === jobId &&
        current.errorCode === errorCode &&
        (current.errorMessage ?? null) === errorMessage
      )
        continue;
      if (wasProcessing) processing--;
      if (status === 'processing') processing++;
      progress = progress.map((item) =>
        item.subjectId === target.subjectId
          ? { ...item, jobId, status, errorCode, errorMessage }
          : item,
      );
      await this.store.saveProgress(client, task, progress, releaseTarget);
    }
    if (
      progress === task.output &&
      (task.legacySettlement || task.state === 'running') &&
      progress.every(({ status }) => status !== 'pending' && status !== 'processing')
    )
      await this.store.saveProgress(client, task, progress);
  }
}
