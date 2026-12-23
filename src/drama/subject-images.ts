import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { aggregateMedia } from './media-dispatch.ts';
import { DramaError } from './contracts.ts';
import { checkRevision } from './database.ts';
import type { SubjectStore } from './subjects.ts';
import { subjectColumns, syncSubjectReferences } from './subjects.ts';
import { appendCandidate } from './subject-media.ts';
import { taskColumns, taskView } from './tasks.ts';
import { compileSubjectPrompt } from './subject-compiler.ts';
import { syncDramaReferences } from './references.ts';
import { markHistorySourceDeleted } from '../asset-library/history.ts';
import type { GenerationService } from '../generations/image/service.ts';
import { preflightBusinessImageRoute } from '../generations/image/admission.ts';
import { assertSceneRouteAvailable } from '../providers/service.ts';
import type { ProviderService, SceneRouteProvider } from '../providers/service.ts';
import { dramaImageTaskRoute } from './script-contracts.ts';
import { candidateEditReplayInput } from './subject-contracts.ts';
import type {
  CandidateRow,
  CandidateEditInput,
  SubjectBatchGenerationInput,
  SubjectGenerationInput,
  SubjectImageTarget,
  SubjectImageResult,
  SubjectImageTaskRow,
  SubjectRow,
} from './subject-contracts.ts';

export type DramaImages = Pick<
  GenerationService,
  'createBusinessImage' | 'getBusinessImage' | 'findImage'
>;
export type DramaImageReceipt = Awaited<
  ReturnType<DramaImages['createBusinessImage' | 'getBusinessImage']>
>;

/** Durable domain admission freezes business prompts/references; the existing image service owns all provider work. */
export class SubjectImageStore {
  readonly subjects: SubjectStore;
  constructor(subjects: SubjectStore) {
    this.subjects = subjects;
  }

  create(
    ownerId: string,
    id: string,
    input: SubjectGenerationInput | SubjectBatchGenerationInput,
    providers?: Pick<ProviderService, 'snapshotImage'>,
  ) {
    const { db } = this.subjects;
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, `subject-images:${id}`, input.requestId, input, async () => {
        const batch = 'onlyWithoutPrimary' in input;
        const single = batch ? null : await this.subjects.snapshot(client, ownerId, id, true);
        const project = single?.project ?? (await db.project(client, ownerId, id, true));
        checkRevision(single?.subject.revision ?? project.revision, input.baseRevision);
        const all =
          single === null
            ? (
                await client.query<SubjectRow>(
                  `SELECT ${subjectColumns} FROM mio_drama_subjects WHERE project_id=$1 ORDER BY kind,name,id`,
                  [id],
                )
              ).rows
            : [single.subject];
        const requested = batch && input.subjectIds !== null ? new Set(input.subjectIds) : null;
        if (
          requested !== null &&
          all.filter((subject) => requested.has(subject.id)).length !== requested.size
        )
          throw new DramaError(HTTP_STATUS.NOT_FOUND, 'SUBJECT_NOT_FOUND');
        const selected = all.filter(
          (subject) =>
            (requested === null || requested.has(subject.id)) &&
            (!batch || !input.onlyWithoutPrimary || subject.primaryCandidateId === null),
        );
        const references = (
          await client.query<{ subjectId: string; assetId: string }>(
            `SELECT subject_id AS "subjectId",asset_id AS "assetId"
        FROM mio_drama_subject_references WHERE subject_id=ANY($1::uuid[]) ORDER BY subject_id,is_primary DESC,position`,
            [selected.map((subject) => subject.id)],
          )
        ).rows;
        const bySubject = new Map<string, string[]>();
        for (const reference of references) {
          const ids = bySubject.get(reference.subjectId) ?? [];
          ids.push(reference.assetId);
          bySubject.set(reference.subjectId, ids);
        }
        const style = await db.style(client, ownerId, project.visualStyle);
        const targets = selected.map((subject): SubjectImageTarget => {
          const imageAssetIds = bySubject.get(subject.id) ?? [];
          const generationMode = input.generationMode ?? subject.generationMode;
          return {
            subjectId: subject.id,
            generationMode,
            revision: subject.revision,
            projectRevision: project.revision,
            requestId: createId(),
            parameters: {
              ...input.parameters,
              operation: 'generate',
              prompt: compileSubjectPrompt(
                subject,
                style.spec ?? style.profile,
                generationMode,
                imageAssetIds.length > 0,
              ),
              ...(imageAssetIds.length === 0 ? {} : { imageAssetIds }),
            },
            history: {
              displayPrompt: subject.displayPrompt,
              context: {
                projectId: project.id,
                contextType: 'drama_subject',
                contextId: subject.id,
              },
              sourceLabel: '主体生图',
              sourceSnapshot: { name: subject.name, kind: subject.kind },
            },
          };
        });
        if (providers && targets.length > 0) {
          const snapshot = await providers.snapshotImage({ userId: ownerId }, input.modelRef);
          const count = batch ? 0 : (targets[0]!.parameters.imageAssetIds?.length ?? 0);
          preflightBusinessImageRoute(snapshot, input.parameters, count);
        }
        return this.insert(
          client,
          ownerId,
          project.id,
          single?.subject.id ?? null,
          input,
          'subject_image',
          targets,
        );
      }),
    );
  }

  edit(
    ownerId: string,
    id: string,
    input: Extract<CandidateEditInput, { readonly mode: 'model' }>,
    providers?: Partial<SceneRouteProvider>,
  ) {
    const { db } = this.subjects;
    return db.write(ownerId, (client) =>
      db.replay(
        client,
        ownerId,
        `subject-edit:${id}`,
        input.requestId,
        candidateEditReplayInput(input),
        async () => {
          const { subject, project } = await this.subjects.snapshot(client, ownerId, id, true);
          checkRevision(subject.revision, input.baseRevision);
          const source = (
            await client.query<Pick<CandidateRow, 'assetId'>>(
              `SELECT asset_id AS "assetId" FROM mio_drama_subject_candidates WHERE subject_id=$1 AND id=$2`,
              [id, input.candidateId],
            )
          ).rows[0];
          if (source === undefined)
            throw new DramaError(HTTP_STATUS.NOT_FOUND, 'CANDIDATE_NOT_FOUND');
          if (input.routeTarget.kind === 'scene')
            await assertSceneRouteAvailable(providers, ownerId, input.routeTarget.sceneKey);
          return this.insert(client, ownerId, project.id, id, input, 'subject_edit', [
            {
              subjectId: id,
              revision: subject.revision,
              projectRevision: project.revision,
              requestId: createId(),
              parameters: {
                ...input.parameters,
                prompt: input.instruction,
                ...(input.operation === 'smart_upscale' || input.operation === 'outpaint'
                  ? {}
                  : { operation: 'edit' }),
                imageAssetId: source.assetId,
              },
              history: {
                displayPrompt: null,
                context: { projectId: project.id, contextType: 'drama_subject', contextId: id },
                sourceLabel: '主体图片编辑',
                sourceSnapshot: { name: subject.name, kind: subject.kind },
              },
            },
          ]);
        },
      ),
    );
  }

  private async insert(
    client: PoolClient,
    ownerId: string,
    projectId: string,
    subjectId: string | null,
    input:
      | SubjectGenerationInput
      | SubjectBatchGenerationInput
      | Extract<CandidateEditInput, { readonly mode: 'model' }>,
    action: 'subject_image' | 'subject_edit',
    targets: readonly SubjectImageTarget[],
  ) {
    const id = createId();
    const { modelRef, sceneKey } = dramaImageTaskRoute(input);
    await syncDramaReferences(
      client,
      ownerId,
      projectId,
      targets.map((target) => ({
        position: { kind: 'subject', id: `${target.subjectId}/task/${id}` },
        assetIds: [
          ...(target.parameters.imageAssetIds ??
            (target.parameters.imageAssetId === undefined ? [] : [target.parameters.imageAssetId])),
          ...(target.parameters.maskAssetId === undefined ? [] : [target.parameters.maskAssetId]),
        ],
      })),
      'image',
      { ownerLocked: true },
    );
    return taskView(
      (
        await client.query<SubjectImageTaskRow>(
          `INSERT INTO mio_drama_tasks(id,owner_id,project_id,request_id,base_revision,action,item_id,model_ref,scene_key,template_version,snapshot,credential_snapshot,input)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'{}','{}',$11) RETURNING ${taskColumns}`,
          [
            id,
            ownerId,
            projectId,
            input.requestId,
            input.baseRevision,
            action,
            subjectId,
            modelRef,
            sceneKey,
            `drama.${action}@v1`,
            JSON.stringify(targets),
          ],
        )
      ).rows[0]!,
    );
  }

  startTarget(
    session: PoolClient,
    task: SubjectImageTaskRow,
    target: SubjectImageTarget,
    progress: readonly SubjectImageResult[],
    concurrency: number,
    currentConcurrency = () => concurrency,
  ) {
    const { db } = this.subjects;
    return db.writeOnSession(session, task.ownerId, async (client) => {
      const { rows } = await client.query<{ used: number }>(
        `SELECT count(*)::integer AS used FROM (
          SELECT 1 FROM mio_drama_tasks t
          CROSS JOIN LATERAL jsonb_path_query(t.output, '$[*] ? (@.status == "processing")') AS targets
          WHERE t.owner_id=$1 AND t.action IN ('subject_image','subject_edit')
            AND t.state IN ('pending','running')
          LIMIT $2
        ) active`,
        [task.ownerId, concurrency],
      );
      if (rows[0]!.used >= concurrency) return progress;
      const eligible = await client.query(
        `SELECT 1 FROM mio_drama_subjects s JOIN mio_drama_projects p ON p.id=s.project_id
        WHERE s.owner_id=$1 AND s.id=$2 AND s.revision=$3 AND p.status='active' AND p.revision=$4`,
        [task.ownerId, target.subjectId, target.revision, target.projectRevision],
      );
      // The count is bounded by the admission's original cap. Recheck a lower live cap
      // under the owner lock before recording any new processing slot.
      if (eligible.rowCount && rows[0]!.used >= currentConcurrency()) return progress;
      const next = progress.map((item): SubjectImageResult =>
        item.subjectId !== target.subjectId
          ? item
          : {
              ...item,
              status: eligible.rowCount ? 'processing' : 'conflicted',
              errorCode: eligible.rowCount ? null : 'REVISION_CONFLICT',
              errorMessage: null,
            },
      );
      await this.persist(client, task, next);
      return next;
    });
  }

  /** Idempotent result attachment lives with progress in one transaction; replay never recreates a removed candidate. */
  finishTarget(
    session: PoolClient,
    task: SubjectImageTaskRow,
    target: SubjectImageTarget,
    job: Awaited<ReturnType<DramaImages['getBusinessImage']>>,
    progress: readonly SubjectImageResult[],
  ) {
    const { db } = this.subjects;
    return db.writeOnSession(session, task.ownerId, async (client) => {
      const subject = (
        await client.query<SubjectRow>(
          `SELECT ${subjectColumns} FROM mio_drama_subjects WHERE owner_id=$1 AND id=$2 FOR UPDATE`,
          [task.ownerId, target.subjectId],
        )
      ).rows[0];
      const project = await db.project(client, task.ownerId, task.projectId);
      const candidateIds: string[] = [];
      const conflict =
        subject === undefined ||
        subject.revision !== target.revision ||
        project.status === 'archived' ||
        project.revision !== target.projectRevision;
      if (subject === undefined)
        await markHistorySourceDeleted(client, task.ownerId, target.history.context);
      if (!conflict) {
        const references = (target.parameters.imageAssetIds ?? []).map((assetId) => ({
          assetId,
          role: 'reference_image' as const,
        }));
        for (const output of job.outputs)
          candidateIds.push(
            (
              await appendCandidate(client, subject, {
                assetId: output.assetId,
                source: task.action === 'subject_edit' ? 'edited' : 'generated',
                displayPrompt: task.action === 'subject_edit' ? null : target.history.displayPrompt,
                taskId: task.id,
                outputIndex: output.index,
                generation:
                  target.generationMode === undefined
                    ? null
                    : {
                        ...job.execution,
                        generationMode: target.generationMode,
                        completedAt: output.completedAt,
                        references,
                      },
              })
            ).id,
          );
        if (candidateIds.length > 0) {
          await syncSubjectReferences(client, task.ownerId, task.projectId, subject.id);
          await client.query('UPDATE mio_drama_subjects SET revision=revision+1 WHERE id=$1', [
            subject.id,
          ]);
        }
      }
      const result: SubjectImageResult = {
        subjectId: target.subjectId,
        jobId: job.jobId,
        status: conflict ? 'conflicted' : job.status === 'completed' ? 'succeeded' : 'failed',
        candidateIds,
        errorCode: conflict ? 'REVISION_CONFLICT' : job.errorCode,
        errorMessage:
          !conflict && (job.status === 'rejected' || job.status === 'failed')
            ? (job.errorMessage ?? null)
            : null,
      };
      const next = progress.map((item) => (item.subjectId === target.subjectId ? result : item));
      await this.persist(client, task, next);
      return next;
    });
  }

  saveProgress(
    session: PoolClient,
    task: SubjectImageTaskRow,
    progress: readonly SubjectImageResult[],
    releaseTarget?: string,
  ) {
    const { db } = this.subjects;
    return db.writeOnSession(session, task.ownerId, (client) =>
      this.persist(client, task, progress, releaseTarget),
    );
  }

  private async persist(
    client: PoolClient,
    task: SubjectImageTaskRow,
    progress: readonly SubjectImageResult[],
    releaseTarget?: string,
  ) {
    const { status, errorMessage } = aggregateMedia(progress);
    const state = status === 'pending' || status === 'processing' ? 'running' : status;
    const releaseAll = state !== 'running' && state !== task.state;
    if (releaseAll || releaseTarget !== undefined)
      await syncDramaReferences(
        client,
        task.ownerId,
        task.projectId,
        (releaseAll ? task.input.map(({ subjectId }) => subjectId) : [releaseTarget!]).map(
          (id) => ({
            position: { kind: 'subject', id: `${id}/task/${task.id}` },
            assetIds: [],
          }),
        ),
        undefined,
        { ownerLocked: true },
      );
    await client.query(
      'UPDATE mio_drama_tasks SET state=$2,output=$3,error_code=$4,error_message=$5 WHERE id=$1',
      [
        task.id,
        state,
        JSON.stringify(progress),
        state === 'failed' ? 'SUBJECT_IMAGE_FAILED' : null,
        errorMessage,
      ],
    );
  }
}
