import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import type { ProjectCreate, ProjectPatch, ProjectQuery, ProjectRow } from './contracts.ts';
import type { DramaDatabase } from './database.ts';
import { checkRevision, projectColumns, episodeColumns } from './database.ts';
import type { EpisodeRow } from './contracts.ts';
import { syncDramaReferences } from './references.ts';
import type { SubjectKind } from './subject-contracts.ts';

export class ProjectStore {
  private readonly db: DramaDatabase;
  constructor(db: DramaDatabase) {
    this.db = db;
  }

  create(ownerId: string, input: ProjectCreate) {
    return this.db.write(ownerId, (client) =>
      this.db.replay(client, ownerId, 'projects', input.requestId, input, async () => {
        await this.db.style(client, ownerId, input.visualStyle);
        if (input.narratorVoiceRef !== null)
          await this.db.checkVoice(ownerId, input.narratorVoiceRef);
        const id = createId();
        await syncDramaReferences(client, ownerId, id, [
          {
            position: { kind: 'cover' },
            assetIds: input.coverAssetId === null ? [] : [input.coverAssetId],
          },
        ]);
        const project = await insertProject(client, ownerId, input, id);
        await client.query(
          'INSERT INTO mio_drama_script_workspaces(project_id,owner_id) VALUES($1,$2)',
          [project.id, ownerId],
        );
        return project;
      }),
    );
  }

  async list(ownerId: string, input: ProjectQuery) {
    const result = await this.db.pool.query<ProjectRow>(
      `SELECT ${projectColumns} FROM mio_drama_projects
      WHERE owner_id=$1 AND status=$2 AND (name ILIKE $3 ESCAPE '\\' OR description ILIKE $3 ESCAPE '\\')
      AND ($4::uuid IS NULL OR id<$4) ORDER BY id DESC LIMIT $5`,
      [
        ownerId,
        input.status,
        `%${input.q.replace(/[\\%_]/g, '\\$&')}%`,
        input.cursor?.id ?? null,
        input.limit + 1,
      ],
    );
    const items = result.rows.slice(0, input.limit);
    const last = items.at(-1);
    return {
      items,
      nextCursor:
        result.rows.length > input.limit && last !== undefined
          ? Buffer.from(
              JSON.stringify({ ownerId, q: input.q, status: input.status, id: last.id }),
            ).toString('base64url')
          : null,
    };
  }

  get(ownerId: string, id: string) {
    return this.db.project(this.db.pool, ownerId, id);
  }

  patch(ownerId: string, id: string, input: ProjectPatch) {
    return this.db.write(ownerId, async (client) => {
      const project = await this.db.project(client, ownerId, id, true);
      checkRevision(project.revision, input.baseRevision);
      const fields = { ...project, ...input };
      if (input.visualStyle !== undefined) await this.db.style(client, ownerId, input.visualStyle);
      if (input.narratorVoiceRef !== undefined && input.narratorVoiceRef !== null)
        await this.db.checkVoice(ownerId, input.narratorVoiceRef);
      if (input.coverAssetId !== undefined)
        await syncDramaReferences(client, ownerId, id, [
          {
            position: { kind: 'cover' },
            assetIds: input.coverAssetId === null ? [] : [input.coverAssetId],
          },
        ]);
      return (
        await client.query<ProjectRow>(
          `UPDATE mio_drama_projects SET name=$3,description=$4,
        cover_asset_id=$5,narrator_voice_ref=$6,aspect_ratio=$7,creation_mode=$8,visual_style=$9,language=$10,notes=$11,
        revision=revision+1,updated_at=now() WHERE owner_id=$1 AND id=$2 RETURNING ${projectColumns}`,
          [
            ownerId,
            id,
            fields.name,
            fields.description,
            fields.coverAssetId,
            fields.narratorVoiceRef,
            fields.aspectRatio,
            fields.creationMode,
            fields.visualStyle,
            fields.language,
            fields.notes,
          ],
        )
      ).rows[0]!;
    });
  }

  archive(ownerId: string, id: string, baseRevision: number) {
    return this.db.write(ownerId, async (client) => {
      const project = await this.db.project(client, ownerId, id);
      checkRevision(project.revision, baseRevision);
      if (project.status === 'archived') return project;
      return (
        await client.query<ProjectRow>(
          `UPDATE mio_drama_projects SET status='archived',revision=revision+1,updated_at=now()
        WHERE owner_id=$1 AND id=$2 RETURNING ${projectColumns}`,
          [ownerId, id],
        )
      ).rows[0]!;
    });
  }

  async overview(ownerId: string, id: string) {
    const project = await this.get(ownerId, id);
    const [workspace, episodes, subjectRows] = await Promise.all([
      this.db.workspace(this.db.pool, id),
      this.db.pool.query<EpisodeRow>(
        `SELECT ${episodeColumns} FROM mio_drama_episodes WHERE project_id=$1 ORDER BY episode_number,id`,
        [id],
      ),
      this.db.pool.query<{
        id: string;
        kind: SubjectKind;
        name: string;
        candidateId: string | null;
        assetId: string | null;
      }>(
        `SELECT s.id,s.kind,s.name,s.primary_candidate_id AS "candidateId",c.asset_id AS "assetId"
         FROM mio_drama_subjects s LEFT JOIN mio_drama_subject_candidates c ON c.id=s.primary_candidate_id
         WHERE s.project_id=$1 ORDER BY s.kind,s.name,s.id`,
        [id],
      ),
    ]);
    const subjects = {
      character: { total: 0, finalized: 0 },
      scene: { total: 0, finalized: 0 },
      prop: { total: 0, finalized: 0 },
    };
    for (const subject of subjectRows.rows) {
      subjects[subject.kind].total++;
      if (subject.candidateId !== null) subjects[subject.kind].finalized++;
    }
    return {
      project,
      script: {
        stage: workspace.stage,
        revision: workspace.revision,
        hasText: workspace.text.trim().length > 0,
      },
      episodes: episodes.rows.map(({ text, ...episode }) => ({
        ...episode,
        hasScript: text.trim().length > 0,
      })),
      progress: {
        episodes: episodes.rows.length,
        scripted: episodes.rows.filter((episode) => episode.status !== 'draft').length,
        edited: episodes.rows.filter((episode) => episode.status === 'edited').length,
      },
      subjects,
      media: {
        subjects: subjectRows.rows
          .filter((subject) => subject.candidateId !== null)
          .map((subject) => ({
            subjectId: subject.id,
            kind: subject.kind,
            name: subject.name,
            candidateId: subject.candidateId,
            assetId: subject.assetId,
          })),
        shots: [],
        audio: [],
        films: [],
      },
    };
  }
}

export async function insertProject(
  client: PoolClient,
  ownerId: string,
  input: ProjectCreate | ProjectRow,
  id: string,
): Promise<ProjectRow> {
  return (
    await client.query<ProjectRow>(
      `INSERT INTO mio_drama_projects(id,owner_id,name,description,cover_asset_id,
    narrator_voice_ref,aspect_ratio,creation_mode,visual_style,language,notes)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${projectColumns}`,
      [
        id,
        ownerId,
        input.name,
        input.description,
        input.coverAssetId,
        input.narratorVoiceRef,
        input.aspectRatio,
        input.creationMode,
        input.visualStyle,
        input.language,
        input.notes,
      ],
    )
  ).rows[0]!;
}
