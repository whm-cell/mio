import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import type { ProjectCreate, ProjectPatch, ProjectQuery, ProjectRow } from './contracts.ts';
import type { DramaDatabase } from './database.ts';
import { checkRevision, projectColumns } from './database.ts';
import type { EpisodeRow } from './contracts.ts';
import { syncDramaReferences } from './references.ts';
import type { SubjectKind } from './subject-contracts.ts';

// PostgreSQL's default btrim only removes spaces; overview uses JavaScript trim semantics.
const scriptWhitespace =
  ' \t\n\v\f\r\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF';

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
    const result = await this.db.pool.query<ProjectRow & { lastActivityAt: string }>(
      `WITH candidates AS (
        SELECT ${projectColumns} FROM mio_drama_projects
        WHERE owner_id=$1 AND status=$2 AND (name ILIKE $3 ESCAPE '\\' OR description ILIKE $3 ESCAPE '\\')
          AND ($4::uuid IS NULL OR id<$4) ORDER BY id DESC LIMIT ($5::int + 1)
      ), page AS (
        SELECT id FROM candidates ORDER BY id DESC LIMIT $5
      ), history AS (
        SELECT h.project_id,MAX(h.completed_at) AS completed_at
        FROM page JOIN mio_asset_history h ON h.project_id=page.id
        WHERE h.owner_id=$1 AND h.state='active' GROUP BY h.project_id
      ), tasks AS (
        SELECT t.project_id,MAX(t.created_at) AS created_at
        FROM page JOIN mio_drama_tasks t ON t.project_id=page.id
        WHERE t.owner_id=$1 AND t.state='succeeded' GROUP BY t.project_id
      )
      SELECT p.*,to_char(GREATEST(p."updatedAt",h.completed_at,t.created_at) AT TIME ZONE 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "lastActivityAt"
      FROM candidates p
      LEFT JOIN history h ON h.project_id=p.id
      LEFT JOIN tasks t ON t.project_id=p.id
      ORDER BY p.id DESC`,
      [
        ownerId,
        input.status,
        `%${input.q.replace(/[\\%_]/g, '\\$&')}%`,
        input.cursor?.id ?? null,
        input.limit,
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

  overview(ownerId: string, id: string) {
    return this.db.read(async (client) => {
      const project = await this.db.project(client, ownerId, id);
      const { stage, revision, hasText } = (
        await client.query<{ stage: string; revision: number; hasText: boolean }>(
          `SELECT stage,revision,btrim(text,$2)<>'' AS "hasText"
           FROM mio_drama_script_workspaces WHERE project_id=$1`,
          [id, scriptWhitespace],
        )
      ).rows[0]!;
      const episodes = await client.query<Omit<EpisodeRow, 'text'> & { hasScript: boolean }>(
        `SELECT id,project_id AS "projectId",episode_number AS "episodeNumber",title,summary,
          item_id AS "itemId",status,revision,btrim(text,$2)<>'' AS "hasScript"
         FROM mio_drama_episodes WHERE project_id=$1 ORDER BY episode_number,id`,
        [id, scriptWhitespace],
      );
      const subjectRows = await client.query<{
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
      );
      const shots = await client.query<{
        shotId: string;
        episodeId: string;
        shotNumber: number;
        sortOrder: number;
        imageAssetId: string | null;
        videoAssetId: string | null;
      }>(
        `SELECT s.id AS "shotId",v.episode_id AS "episodeId",s.shot_number AS "shotNumber",
          s.sort_order AS "sortOrder",i.asset_id AS "imageAssetId",o.asset_id AS "videoAssetId"
        FROM mio_drama_storyboard_sets v JOIN mio_drama_episodes e ON e.id=v.episode_id
          JOIN mio_drama_shots s ON s.set_id=v.id
          LEFT JOIN mio_drama_shot_candidates i ON i.id=s.final_image_candidate_id
          LEFT JOIN mio_drama_shot_candidates o ON o.id=s.final_video_candidate_id
        WHERE v.owner_id=$1 AND e.project_id=$2 AND v.project_id=$2 AND v.is_current ORDER BY e.episode_number,s.sort_order`,
        [ownerId, id],
      );
      const audio = await client.query<{
        clipId: string;
        assetId: string;
        episodeId: string;
        shotId: string;
        dialogueIndex: number;
        durationMs: number | null;
      }>(
        `SELECT a.id AS "clipId",a.asset_id AS "assetId",v.episode_id AS "episodeId",
          s.id AS "shotId",a.dialogue_index AS "dialogueIndex",a.duration_ms AS "durationMs"
        FROM mio_drama_storyboard_sets v JOIN mio_drama_episodes e ON e.id=v.episode_id
          JOIN mio_drama_shots s ON s.set_id=v.id JOIN mio_drama_shot_audio_clips a ON a.shot_id=s.id
        WHERE v.owner_id=$1 AND e.project_id=$2 AND v.project_id=$2 AND v.is_current ORDER BY e.episode_number,s.sort_order,a.dialogue_index,a.id`,
        [ownerId, id],
      );
      const films = await client.query<{
        renderId: string;
        compositionId: string;
        episodeId: string;
        version: number;
        assetId: string;
        completedAt: Date;
      }>(
        `SELECT r.id AS "renderId",r.composition_id AS "compositionId",r.episode_id AS "episodeId",
          r.version,r.asset_id AS "assetId",r.completed_at AS "completedAt"
         FROM mio_drama_composition_renders r JOIN mio_drama_episodes e
         ON e.id=r.episode_id AND e.owner_id=r.owner_id AND e.project_id=r.project_id
         WHERE r.owner_id=$1 AND r.project_id=$2 AND r.state='succeeded'
         ORDER BY r.completed_at DESC,r.id DESC`,
        [ownerId, id],
      );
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
        script: { stage, revision, hasText },
        episodes: episodes.rows,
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
          shots: shots.rows,
          audio: audio.rows,
          films: films.rows,
        },
      };
    });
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
