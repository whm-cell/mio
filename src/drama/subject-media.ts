import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { utcISOString } from '@mio/foundation/time';
import { DramaError } from './contracts.ts';
import { checkRevision } from './database.ts';
import type { SubjectStore } from './subjects.ts';
import { syncSubjectReferences } from './subjects.ts';
import type {
  CandidateInput,
  CandidateRow,
  ReferenceInput,
  SubjectRow,
} from './subject-contracts.ts';
import { registerAssetHistory } from '../asset-library/history.ts';
import { handoffAssetBootstrap } from '../asset-library/references.ts';

export const candidateColumns = `id,subject_id AS "subjectId",asset_id AS "assetId",source,
  display_prompt AS "displayPrompt",task_id AS "taskId",output_index AS "outputIndex",
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  generation_snapshot AS generation`;

export class SubjectMediaStore {
  readonly subjects: SubjectStore;
  constructor(subjects: SubjectStore) {
    this.subjects = subjects;
  }

  async list(ownerId: string, id: string) {
    const { db } = this.subjects;
    const subject = await this.subjects.load(db.pool, ownerId, id);
    return {
      revision: subject.revision,
      primaryCandidateId: subject.primaryCandidateId,
      items: (
        await db.pool.query<CandidateRow>(
          `SELECT ${candidateColumns} FROM mio_drama_subject_candidates WHERE subject_id=$1 ORDER BY created_at,id`,
          [id],
        )
      ).rows,
    };
  }

  add(ownerId: string, id: string, input: CandidateInput) {
    const { db } = this.subjects;
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, `subject-candidate:${id}`, input.requestId, input, async () => {
        const subject = await this.subjects.load(client, ownerId, id, true);
        checkRevision(subject.revision, input.baseRevision);
        const candidate = await appendCandidate(client, subject, {
          assetId: input.assetId,
          source: input.source,
          displayPrompt: null,
          taskId: null,
          outputIndex: null,
          generation: null,
        });
        await syncSubjectReferences(client, ownerId, subject.projectId, id);
        if (input.source === 'project_upload')
          await handoffAssetBootstrap(client, ownerId, [input.assetId]);
        await client.query('UPDATE mio_drama_subjects SET revision=revision+1 WHERE id=$1', [id]);
        await db.recordContentEdit(client, ownerId, subject.projectId);
        return { ...candidate, revision: subject.revision + 1 };
      }),
    );
  }

  remove(ownerId: string, id: string, candidateId: string, baseRevision: number) {
    const { db } = this.subjects;
    return db.write(ownerId, async (client) => {
      const subject = await this.subjects.load(client, ownerId, id, true);
      checkRevision(subject.revision, baseRevision);
      const deleted = await client.query(
        'DELETE FROM mio_drama_subject_candidates WHERE subject_id=$1 AND id=$2 RETURNING id',
        [id, candidateId],
      );
      if (!deleted.rowCount) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'CANDIDATE_NOT_FOUND');
      // The FK clears only the deleted primary. Other candidates are never promoted.
      await client.query('UPDATE mio_drama_subjects SET revision=revision+1 WHERE id=$1', [id]);
      await syncSubjectReferences(client, ownerId, subject.projectId, id);
      await db.recordContentEdit(client, ownerId, subject.projectId);
      return { id: candidateId, deleted: true, revision: subject.revision + 1 };
    });
  }

  primary(ownerId: string, id: string, candidateId: string | null, baseRevision: number) {
    const { db } = this.subjects;
    return db.write(ownerId, async (client) => {
      const subject = await this.subjects.load(client, ownerId, id, true);
      checkRevision(subject.revision, baseRevision);
      if (
        candidateId !== null &&
        !(
          await client.query(
            'SELECT id FROM mio_drama_subject_candidates WHERE subject_id=$1 AND id=$2',
            [id, candidateId],
          )
        ).rowCount
      )
        throw new DramaError(HTTP_STATUS.NOT_FOUND, 'CANDIDATE_NOT_FOUND');
      await client.query(
        'UPDATE mio_drama_subjects SET primary_candidate_id=$2,revision=revision+1 WHERE id=$1',
        [id, candidateId],
      );
      await db.recordContentEdit(client, ownerId, subject.projectId);
      return { id, primaryCandidateId: candidateId, revision: subject.revision + 1 };
    });
  }

  references(ownerId: string, id: string, input: ReferenceInput) {
    const { db } = this.subjects;
    return db.write(ownerId, async (client) => {
      const subject = await this.subjects.load(client, ownerId, id, true);
      checkRevision(subject.revision, input.baseRevision);
      await client.query('DELETE FROM mio_drama_subject_references WHERE subject_id=$1', [id]);
      await client.query(
        `INSERT INTO mio_drama_subject_references(owner_id,project_id,subject_id,asset_id,position,is_primary)
        SELECT $1,$2,$3,asset_id,ordinality-1,(asset_id=$5::uuid) IS TRUE FROM unnest($4::uuid[]) WITH ORDINALITY a(asset_id,ordinality)`,
        [ownerId, subject.projectId, id, input.assetIds, input.primaryAssetId],
      );
      await syncSubjectReferences(client, ownerId, subject.projectId, id);
      await handoffAssetBootstrap(client, ownerId, input.assetIds);
      await client.query('UPDATE mio_drama_subjects SET revision=revision+1 WHERE id=$1', [id]);
      await db.recordContentEdit(client, ownerId, subject.projectId);
      return {
        id,
        assetIds: input.assetIds,
        primaryAssetId: input.primaryAssetId,
        revision: subject.revision + 1,
      };
    });
  }

  uploadedEdit(
    ownerId: string,
    id: string,
    input: {
      readonly requestId: string;
      readonly baseRevision: number;
      readonly candidateId: string;
      readonly assetId: string;
    },
  ) {
    const { db } = this.subjects;
    return db.write(ownerId, (client) =>
      db.replay(client, ownerId, `subject-edit:${id}`, input.requestId, input, async () => {
        const subject = await this.subjects.load(client, ownerId, id, true);
        checkRevision(subject.revision, input.baseRevision);
        if (
          !(
            await client.query(
              'SELECT id FROM mio_drama_subject_candidates WHERE subject_id=$1 AND id=$2',
              [id, input.candidateId],
            )
          ).rowCount
        )
          throw new DramaError(HTTP_STATUS.NOT_FOUND, 'CANDIDATE_NOT_FOUND');
        const candidate = await appendCandidate(client, subject, {
          assetId: input.assetId,
          source: 'edited',
          displayPrompt: null,
          taskId: null,
          outputIndex: null,
          generation: null,
        });
        await syncSubjectReferences(client, ownerId, subject.projectId, id);
        await registerAssetHistory(client, {
          ownerId,
          producerKind: 'drama_subject_edit',
          businessTaskId: input.requestId,
          outputIndex: 0,
          assetId: input.assetId,
          mediaType: 'image',
          completedAt: utcISOString(),
          outputKind: 'edit',
          displayPrompt: null,
          transcript: null,
          sourceLabel: '主体图片编辑',
          sourceSnapshot: { name: subject.name },
          context: { projectId: subject.projectId, contextType: 'drama_subject', contextId: id },
          width: null,
          height: null,
          durationSeconds: null,
        });
        await handoffAssetBootstrap(client, ownerId, [input.assetId]);
        await client.query('UPDATE mio_drama_subjects SET revision=revision+1 WHERE id=$1', [id]);
        await db.recordContentEdit(client, ownerId, subject.projectId);
        return { ...candidate, revision: subject.revision + 1 };
      }),
    );
  }
}

export async function appendCandidate(
  client: PoolClient,
  subject: SubjectRow,
  input: Omit<CandidateRow, 'id' | 'subjectId' | 'createdAt'>,
): Promise<CandidateRow> {
  return (
    await client.query<CandidateRow>(
      `INSERT INTO mio_drama_subject_candidates(owner_id,project_id,subject_id,asset_id,source,display_prompt,task_id,output_index,generation_snapshot)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${candidateColumns}`,
      [
        subject.ownerId,
        subject.projectId,
        subject.id,
        input.assetId,
        input.source,
        input.displayPrompt,
        input.taskId,
        input.outputIndex,
        input.generation,
      ],
    )
  ).rows[0]!;
}
