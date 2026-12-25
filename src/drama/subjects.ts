import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { DramaError } from './contracts.ts';
import type { DramaDatabase } from './database.ts';
import { checkRevision } from './database.ts';
import type { CopyInput } from './contracts.ts';
import type {
  CandidateRow,
  MaterialCheck,
  SubjectAppearance,
  SubjectCreate,
  SubjectPatch,
  SubjectQuery,
  SubjectRow,
  SubjectWithPrimaryAsset,
} from './subject-contracts.ts';
import { subjectView } from './subject-contracts.ts';
import { syncDramaReferences } from './references.ts';
import { markHistorySourceDeleted } from '../asset-library/history.ts';
import { editedSubjectMetadata } from './subject-facts.ts';
import { flattenSubjectReferences } from './storyboard-references.ts';

export const subjectColumns = `id,owner_id AS "ownerId",project_id AS "projectId",kind,name,description,attributes,
  display_prompt AS "displayPrompt",art_style AS "artStyle",constraint_text AS "constraint",
  generation_mode AS "generationMode",voice_ref AS "voiceRef",material_id AS "materialId",
  primary_candidate_id AS "primaryCandidateId",revision,extraction`;

const subjectsWithPrimary = `SELECT s.*,c.asset_id AS "primaryAssetId"
  FROM mio_drama_subjects s LEFT JOIN mio_drama_subject_candidates c ON c.id=s.primary_candidate_id`;

export class SubjectStore {
  readonly db: DramaDatabase;
  private readonly checkMaterial: MaterialCheck;
  constructor(db: DramaDatabase, checkMaterial: MaterialCheck) {
    this.db = db;
    this.checkMaterial = checkMaterial;
  }

  /** One owned subject load; writers pass this snapshot down rather than reauthorizing it. */
  async snapshot(
    client: Pick<PoolClient, 'query'>,
    ownerId: string,
    id: string,
    access: boolean | 'active' = false,
  ) {
    const subject = (
      await client.query<SubjectWithPrimaryAsset>(
        `SELECT ${subjectColumns},"primaryAssetId" FROM (${subjectsWithPrimary}
          WHERE s.owner_id=$1 AND s.id=$2${access === true ? ' FOR UPDATE OF s' : ''}) subject`,
        [ownerId, id],
      )
    ).rows[0];
    if (!subject) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'SUBJECT_NOT_FOUND');
    const project = await this.db.project(client, ownerId, subject.projectId, access);
    return { subject, project };
  }

  async load(
    client: Pick<PoolClient, 'query'>,
    ownerId: string,
    id: string,
    writing = false,
  ): Promise<SubjectWithPrimaryAsset> {
    return (await this.snapshot(client, ownerId, id, writing)).subject;
  }

  async list(ownerId: string, projectId: string, query: SubjectQuery) {
    await this.db.project(this.db.pool, ownerId, projectId);
    return {
      items: (
        await this.db.pool.query<SubjectWithPrimaryAsset>(
          `SELECT ${subjectColumns},"primaryAssetId" FROM (${subjectsWithPrimary}) s WHERE owner_id=$1 AND project_id=$2
       AND ($3::text IS NULL OR kind=$3) AND ($4::uuid IS NULL OR EXISTS(
       SELECT 1 FROM mio_drama_episode_subjects e WHERE e.subject_id=s.id AND e.episode_id=$4)) ORDER BY kind,name,id`,
          [ownerId, projectId, query.kind, query.episodeId],
        )
      ).rows.map(subjectView),
    };
  }

  async get(ownerId: string, id: string) {
    const row = await this.load(this.db.pool, ownerId, id);
    const [references, episodes] = await Promise.all([
      this.db.pool.query<{ assetId: string; primary: boolean }>(
        `SELECT asset_id AS "assetId",is_primary AS "primary" FROM mio_drama_subject_references WHERE subject_id=$1 ORDER BY position`,
        [id],
      ),
      this.db.pool.query<{ id: string; extraction: SubjectAppearance | null }>(
        'SELECT episode_id AS id,extraction FROM mio_drama_episode_subjects WHERE subject_id=$1 ORDER BY episode_id',
        [id],
      ),
    ]);
    return {
      ...subjectView(row),
      references: references.rows,
      episodeIds: episodes.rows.map((item) => item.id),
      appearances: episodes.rows.flatMap(({ id, extraction }) =>
        extraction === null
          ? []
          : [
              {
                episodeId: id,
                episodeRevision: extraction.episodeRevision,
                facts: extraction.facts.map(
                  ({ evidence, description, attributes, displayPrompt }) => ({
                    evidence,
                    description,
                    attributes,
                    displayPrompt,
                  }),
                ),
              },
            ],
      ),
    };
  }

  private async bindings(
    ownerId: string,
    kind: SubjectRow['kind'],
    fields: Pick<SubjectPatch, 'voiceRef' | 'materialId'>,
    original?: string | null,
  ) {
    if (kind !== 'character' && (fields.voiceRef != null || fields.materialId != null))
      throw new DramaError(HTTP_STATUS.CONFLICT, 'CHARACTER_BINDING_REQUIRED');
    if (fields.voiceRef != null)
      await this.db.checkVoice(
        ownerId,
        fields.voiceRef,
        fields.voiceRef === original ? 'retain-official' : undefined,
      );
    if (fields.materialId !== undefined && fields.materialId !== null)
      await this.checkMaterial(ownerId, fields.materialId);
  }

  create(ownerId: string, projectId: string, input: SubjectCreate) {
    return this.db.write(ownerId, (client) =>
      this.db.replay(client, ownerId, `subjects:${projectId}`, input.requestId, input, async () => {
        await this.db.project(client, ownerId, projectId, true);
        await this.bindings(ownerId, input.kind, input);
        await this.db.recordContentEdit(client, ownerId, projectId);
        return subjectView(
          await insertSubject(client, ownerId, projectId, createId(), {
            ...input,
            artStyle: '',
            constraint: '',
          }),
        );
      }),
    );
  }

  patch(ownerId: string, id: string, input: SubjectPatch) {
    return this.db.write(ownerId, async (client) => {
      const row = await this.load(client, ownerId, id, true);
      checkRevision(row.revision, input.baseRevision);
      await this.bindings(ownerId, row.kind, input, row.voiceRef);
      const fields = { ...row, ...input };
      const updated = (
        await client.query<SubjectRow>(
          `UPDATE mio_drama_subjects SET name=$3,description=$4,attributes=$5,display_prompt=$6,generation_mode=$7,
        voice_ref=$8,material_id=$9,extraction=$10,revision=revision+1 WHERE owner_id=$1 AND id=$2 RETURNING ${subjectColumns}`,
          [
            ownerId,
            id,
            fields.name,
            fields.description,
            JSON.stringify(fields.attributes),
            fields.displayPrompt,
            fields.generationMode,
            fields.voiceRef,
            fields.materialId,
            JSON.stringify(editedSubjectMetadata(row, fields)),
          ],
        )
      ).rows[0]!;
      await this.db.recordContentEdit(client, ownerId, row.projectId);
      return subjectView({ ...updated, primaryAssetId: row.primaryAssetId });
    });
  }

  remove(ownerId: string, id: string, baseRevision: number) {
    return this.db.write(ownerId, async (client) => {
      const row = await this.load(client, ownerId, id, true);
      checkRevision(row.revision, baseRevision);
      await flattenSubjectReferences(client, row);
      await syncDramaReferences(client, ownerId, row.projectId, [
        { position: { kind: 'subject', id }, assetIds: [] },
      ]);
      await markHistorySourceDeleted(client, ownerId, {
        projectId: row.projectId,
        contextType: 'drama_subject',
        contextId: id,
      });
      await client.query('DELETE FROM mio_drama_subjects WHERE id=$1', [id]);
      await this.db.recordContentEdit(client, ownerId, row.projectId);
      return { id, deleted: true };
    });
  }

  copy(ownerId: string, id: string, input: CopyInput) {
    return this.db.write(ownerId, (client) =>
      this.db.replay(client, ownerId, `subject-copy:${id}`, input.requestId, input, async () => {
        const row = await this.load(client, ownerId, id, true);
        checkRevision(row.revision, input.baseRevision);
        if (row.voiceRef) await this.db.checkVoice(ownerId, row.voiceRef);
        if (!(await this.db.portraitBindingsCurrent(client, ownerId, [row])))
          throw new DramaError(HTTP_STATUS.CONFLICT, 'MATERIAL_NOT_ACTIVE');
        const target = createId();
        const sources = (
          await client.query<Pick<CandidateRow, 'id'>>(
            `SELECT id
        FROM mio_drama_subject_candidates WHERE subject_id=$1 ORDER BY created_at,id`,
            [id],
          )
        ).rows;
        const candidateIds = new Map(sources.map((candidate) => [candidate.id, createId()]));
        const copied = await insertSubject(client, ownerId, row.projectId, target, {
          ...row,
          name: input.name ?? `${Array.from(row.name).slice(0, 97).join('')} 副本`,
          extraction: {},
        });
        await client.query(
          `INSERT INTO mio_drama_subject_candidates(id,owner_id,project_id,subject_id,asset_id,source,display_prompt,generation_snapshot)
        SELECT copy.id,$1,$2,$3,c.asset_id,c.source,c.display_prompt,c.generation_snapshot
        FROM unnest($4::uuid[],$5::uuid[]) AS copy(original_id,id)
        JOIN mio_drama_subject_candidates c ON c.id=copy.original_id`,
          [ownerId, row.projectId, target, [...candidateIds.keys()], [...candidateIds.values()]],
        );
        await client.query(
          `INSERT INTO mio_drama_subject_references(owner_id,project_id,subject_id,asset_id,position,is_primary)
        SELECT owner_id,project_id,$2,asset_id,position,is_primary FROM mio_drama_subject_references WHERE subject_id=$1`,
          [id, target],
        );
        const primaryCandidateId =
          row.primaryCandidateId === null ? null : candidateIds.get(row.primaryCandidateId)!;
        await client.query('UPDATE mio_drama_subjects SET primary_candidate_id=$2 WHERE id=$1', [
          target,
          primaryCandidateId,
        ]);
        await syncSubjectReferences(client, ownerId, row.projectId, target);
        await this.db.recordContentEdit(client, ownerId, row.projectId);
        return subjectView({ ...copied, primaryCandidateId, primaryAssetId: row.primaryAssetId });
      }),
    );
  }

  replaceEpisode(
    ownerId: string,
    episodeId: string,
    baseRevision: number,
    subjectIds: readonly string[],
  ) {
    return this.db.write(ownerId, async (client) => {
      const episode = await this.db.episode(client, ownerId, episodeId);
      checkRevision(episode.revision, baseRevision);
      const subjects = await client.query(
        'SELECT id FROM mio_drama_subjects WHERE project_id=$1 AND id=ANY($2::uuid[])',
        [episode.projectId, subjectIds],
      );
      if (subjects.rowCount !== subjectIds.length)
        throw new DramaError(HTTP_STATUS.NOT_FOUND, 'SUBJECT_NOT_FOUND');
      await client.query(
        'DELETE FROM mio_drama_episode_subjects WHERE episode_id=$1 AND subject_id<>ALL($2::uuid[])',
        [episodeId, subjectIds],
      );
      await client.query(
        `INSERT INTO mio_drama_episode_subjects(owner_id,project_id,episode_id,subject_id)
        SELECT $1,$2,$3,id FROM unnest($4::uuid[]) id ON CONFLICT(episode_id,subject_id) DO NOTHING`,
        [ownerId, episode.projectId, episodeId, subjectIds],
      );
      await client.query('UPDATE mio_drama_episodes SET revision=revision+1 WHERE id=$1', [
        episodeId,
      ]);
      await this.db.recordContentEdit(client, ownerId, episode.projectId);
      return { episodeId, subjectIds, revision: episode.revision + 1 };
    });
  }
}

export async function insertSubject(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  id: string,
  fields: Omit<
    SubjectRow,
    'id' | 'ownerId' | 'projectId' | 'revision' | 'primaryCandidateId' | 'extraction'
  > &
    Partial<Pick<SubjectRow, 'extraction'>>,
): Promise<SubjectWithPrimaryAsset> {
  return (
    await client.query<SubjectWithPrimaryAsset>(
      `INSERT INTO mio_drama_subjects(id,owner_id,project_id,kind,name,description,attributes,
    display_prompt,art_style,constraint_text,generation_mode,voice_ref,material_id,extraction)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING ${subjectColumns},NULL::uuid AS "primaryAssetId"`,
      [
        id,
        ownerId,
        projectId,
        fields.kind,
        fields.name,
        fields.description,
        JSON.stringify(fields.attributes),
        fields.displayPrompt,
        fields.artStyle,
        fields.constraint,
        fields.generationMode,
        fields.voiceRef,
        fields.materialId,
        JSON.stringify(fields.extraction ?? {}),
      ],
    )
  ).rows[0]!;
}

/** One set query for the whole subject position; references never become candidates. */
export async function syncSubjectReferences(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  id: string,
) {
  const assets = await client.query<{ id: string }>(
    `SELECT asset_id AS id FROM mio_drama_subject_candidates WHERE subject_id=$1
    UNION SELECT asset_id FROM mio_drama_subject_references WHERE subject_id=$1
    UNION SELECT (ref->>'assetId')::uuid FROM mio_drama_subject_candidates c
      CROSS JOIN LATERAL jsonb_array_elements(c.generation_snapshot->'references') ref
      WHERE c.subject_id=$1`,
    [id],
  );
  await syncDramaReferences(
    client,
    ownerId,
    projectId,
    [{ position: { kind: 'subject', id }, assetIds: assets.rows.map((row) => row.id) }],
    'image',
    { ownerLocked: true },
  );
}
