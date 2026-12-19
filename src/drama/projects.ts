import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import type {
  OverviewMediaQuery,
  ProjectCreate,
  ProjectPatch,
  ProjectQuery,
  ProjectRow,
} from './contracts.ts';
import type { DramaDatabase } from './database.ts';
import { checkRevision, projectColumns } from './database.ts';
import type { EpisodeRow } from './contracts.ts';
import type { ShotAudioClipRow, ShotCandidate } from './storyboard-contracts.ts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type { RevisionInput } from './script-contracts.ts';
import { SCRIPT_EPISODES_INCOMPLETE } from './script-contracts.ts';
import { scriptProgressView } from './script-progress.ts';
import type { ScriptEpisodeProgress } from './script-contracts.ts';
import { markDramaProjectDeleted } from '../asset-library/history.ts';
import { hasImageObservation } from './image-observation.ts';
import { canRecoverResult } from '../generations/video/store.ts';
import { imageRecoverableSQL } from '../generations/image/store.ts';
import { positionId, releaseDramaReferences, syncDramaReferences } from './references.ts';
import type { SubjectKind } from './subject-contracts.ts';

// PostgreSQL's default btrim only removes spaces; overview uses JavaScript trim semantics.
const scriptWhitespace =
  ' \t\n\v\f\r\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF';

const currentShots = `FROM mio_drama_storyboard_sets v JOIN mio_drama_episodes e ON e.id=v.episode_id
  JOIN mio_drama_shots s ON s.set_id=v.id`;
const currentProject = `v.owner_id=$1 AND e.project_id=$2 AND v.project_id=$2 AND v.is_current`;
const successfulFilms = `FROM mio_drama_composition_renders r JOIN mio_drama_episodes e
  ON e.id=r.episode_id AND e.owner_id=r.owner_id AND e.project_id=r.project_id
  WHERE r.owner_id=$1 AND r.project_id=$2 AND r.state='succeeded'`;

async function projectBusy(client: PoolClient, ownerId: string, projectId: string) {
  const args = [ownerId, projectId];
  const busy = await client.query(
    `SELECT 1 FROM mio_drama_operations WHERE owner_id=$1 AND source_project_id=$2 AND state='pending'
     UNION ALL SELECT 1 FROM mio_drama_composition_renders WHERE owner_id=$1 AND project_id=$2 AND state IN ('pending','running','unknown')
     UNION ALL SELECT 1 FROM mio_drama_exports WHERE owner_id=$1 AND project_id=$2 AND state IN ('pending','running','unknown')
     UNION ALL SELECT 1 FROM mio_drama_tasks WHERE owner_id=$1 AND project_id=$2 AND (
       state IN ('pending','running') OR
       (state='unknown' AND action IN ('shot_frame','shot_video_trim')))
     LIMIT 1`,
    args,
  );
  if (busy.rowCount) return true;
  const scripts = await client.query<{ progress: ScriptEpisodeProgress }>(
    `SELECT jsonb_build_object('states',script_progress->'states','recoveryUsed',script_progress->'recoveryUsed') AS progress
     FROM mio_drama_tasks WHERE owner_id=$1 AND project_id=$2 AND state='failed' AND error_code=$3
       AND action IN ('script_confirm','script_resplit') AND script_progress IS NOT NULL
       AND EXISTS (SELECT 1 FROM mio_drama_script_workspaces w JOIN mio_drama_projects p ON p.id=w.project_id
           WHERE w.owner_id=$1 AND w.project_id=$2 AND w.revision=mio_drama_tasks.base_revision
             AND w.stage<>'published' AND p.status='active')`,
    [...args, SCRIPT_EPISODES_INCOMPLETE],
  );
  if (
    scripts.rows.some(
      ({ progress }) =>
        scriptProgressView({ state: 'failed', errorCode: SCRIPT_EPISODES_INCOMPLETE }, progress)
          .canRecover,
    )
  )
    return true;
  const installed = await client.query<{ images: boolean }>(
    "SELECT to_regclass('mio_image_jobs') IS NOT NULL AS images",
  );
  if (!installed.rows[0]!.images) return false;
  const images = await client.query(
    `SELECT 1 FROM mio_drama_tasks t WHERE t.owner_id=$1 AND t.project_id=$2
      AND t.action IN ('subject_image','subject_edit','shot_image','shot_image_edit')
      AND t.state IN ('unknown','failed','conflicted') AND jsonb_typeof(t.output)='array'
      AND (${hasImageObservation('t')} OR EXISTS(
        SELECT 1 FROM jsonb_array_elements(t.output) item JOIN mio_image_jobs j ON j.owner_id=t.owner_id AND j.id=(item->>'jobId')::uuid
        LEFT JOIN mio_image_executions e ON e.job_id=j.id
        WHERE ${imageRecoverableSQL} OR j.state IN ('accepted','submitted','processing','materializing')))
      LIMIT 1`,
    args,
  );
  if (images.rowCount) return true;
  // Match the runner by frozen target ordinal. A terminal unknown native receipt may have no recovery left.
  const videos = await client.query<
    Parameters<typeof canRecoverResult>[0] & { registered: number[]; waiting: boolean }
  >(
    `SELECT j.state,e.phase,e.checkpoint,
       ARRAY(SELECT output_index FROM mio_video_outputs o WHERE o.job_id=j.id AND o.phase='registered') registered,
       (j.state IN ('accepted','submitted','processing','materializing')
         OR item->>'errorCode'='SHOT_VIDEO_EDIT_MEDIA_UNKNOWN' OR item->>'jobId' IS NULL
         OR (item->>'status'='unknown' AND j.state NOT IN ('unknown','materialization_failed'))
         OR (j.state='unknown' AND j.error_code='VIDEO_SUBMISSION_UNKNOWN' AND e.checkpoint IS NULL
             AND e.phase='done' AND e.query_attempt<e.async_max_queries AND e.async_deadline>statement_timestamp())
         OR (item ? 'recovery' AND (j.state<>item#>>'{recovery,nativeState}' OR EXISTS(
           SELECT 1 FROM mio_video_outputs o WHERE o.job_id=j.id AND o.phase='registered'
           AND NOT (item#>'{recovery,observedIndexes}' @> jsonb_build_array(o.output_index)))))) waiting
      FROM mio_drama_tasks t CROSS JOIN LATERAL jsonb_array_elements(t.input->'targets') WITH ORDINALITY v(target,pos)
      JOIN mio_video_jobs j ON j.owner_id=t.owner_id AND j.request_id=(target#>>'{request,requestId}')::uuid
      JOIN mio_video_executions e ON e.job_id=j.id
      CROSS JOIN LATERAL (SELECT t.output->(pos::integer-1) item) r
      WHERE t.owner_id=$1 AND t.project_id=$2 AND t.action='shot_video' AND t.state IN ('unknown','failed','conflicted')
        AND (item->>'status'='unknown' OR item ? 'recovery')`,
    args,
  );
  return videos.rows.some((row) => row.waiting || canRecoverResult(row, row.registered));
}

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
      if (input.narratorVoiceRef != null)
        await this.db.checkVoice(
          ownerId,
          input.narratorVoiceRef,
          input.narratorVoiceRef === project.narratorVoiceRef ? 'retain-official' : undefined,
        );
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

  purge(ownerId: string, id: string, input: RevisionInput) {
    return this.db.write(ownerId, (client) =>
      this.db.replay(client, ownerId, 'project-purge:' + id, input.requestId, input, async () => {
        const project = await this.db.project(client, ownerId, id);
        checkRevision(project.revision, input.baseRevision);
        if (await projectBusy(client, ownerId, id))
          throw new DramaError(HTTP_STATUS.CONFLICT, 'PROJECT_BUSY');
        await releaseDramaReferences(client, ownerId, id);
        await markDramaProjectDeleted(client, ownerId, id);
        // Storyboard sets reference source files without a cascade. The other children cascade from the project.
        await client.query(
          'DELETE FROM mio_drama_storyboard_sets WHERE owner_id=$1 AND project_id=$2',
          [ownerId, id],
        );
        await client.query('DELETE FROM mio_drama_projects WHERE owner_id=$1 AND id=$2', [
          ownerId,
          id,
        ]);
        return { id, purged: true };
      }),
    );
  }

  overviewMedia(ownerId: string, projectId: string, input: OverviewMediaQuery) {
    return this.db.read(async (client) => {
      await this.db.project(client, ownerId, projectId);
      const { section, episodeId, limit, afterId } = input;
      const resource = (
        kind: 'shot-candidate' | 'shot-audio' | 'render',
        episodeId: string,
        id: string,
        assetId: string,
      ) => ({
        kind: 'business_reference' as const,
        assetId,
        context: { type: 'drama_project' as const, id: projectId },
        positionId: positionId({ kind, episodeId, id }),
      });
      const page = <T extends { id: string }>(rows: T[]) => ({
        items: rows.slice(0, limit),
        nextCursor:
          rows.length > limit
            ? Buffer.from(
                JSON.stringify([ownerId, projectId, section, episodeId, rows[limit - 1]!.id]),
              ).toString('base64url')
            : null,
      });
      const values = [ownerId, projectId, afterId, limit + 1];
      if (section === 'exports') {
        const { rows } = await client.query<{
          id: string;
          compositionId: string;
          episodeId: string;
          assetId: string;
          version: number;
          name: string | null;
          completedAt: Date;
        }>(
          `SELECT r.id,r.composition_id AS "compositionId",r.episode_id AS "episodeId",r.asset_id AS "assetId",
             r.version,r.snapshot#>>'{business,sourceSnapshot,name}' AS name,r.completed_at AS "completedAt"
           ${successfulFilms}
             AND ($3::uuid IS NULL OR (r.completed_at,r.id)<(
               SELECT r.completed_at,r.id ${successfulFilms} AND r.id=$3))
           ORDER BY r.completed_at DESC,r.id DESC LIMIT $4`,
          values,
        );
        return page(
          rows.map((row) => ({
            ...row,
            versionName: `V${row.version}`,
            mediaType: 'video',
            resource: resource('render', row.episodeId, row.id, row.assetId),
          })),
        );
      }
      if (section === 'audio') {
        const { rows } = await client.query<
          Omit<ShotAudioClipRow, 'taskId' | 'outputIndex' | 'dialogueSpeed'> & {
            episodeId: string;
            name: string;
            recordId: string | null;
          }
        >(
          `WITH clips AS NOT MATERIALIZED (
             SELECT a.id,a.asset_id AS "assetId",v.episode_id AS "episodeId",s.id AS "shotId",
               a.dialogue_index AS "dialogueIndex",a.duration_ms AS "durationMs",a.voice_ref AS "voiceRef",a.speed,a.transcript,
               e.episode_number,s.sort_order,s.shot_number
             ${currentShots} JOIN mio_drama_shot_audio_clips a ON a.shot_id=s.id WHERE ${currentProject}
           )
           SELECT id,"assetId","episodeId","shotId","dialogueIndex","durationMs","voiceRef",speed,transcript,
             format('第%s集 镜头%s 配音%s',episode_number,shot_number,"dialogueIndex"+1) AS name,
             (SELECT min(holder_id) FROM mio_asset_holders WHERE owner_id=$1 AND asset_id="assetId"
               AND holder_type='audio_record' HAVING count(*)=1) AS "recordId"
           FROM clips WHERE $3::uuid IS NULL OR (episode_number,sort_order,"dialogueIndex",id)>
             (SELECT episode_number,sort_order,"dialogueIndex",id FROM clips WHERE id=$3)
           ORDER BY episode_number,sort_order,"dialogueIndex",id LIMIT $4`,
          values,
        );
        return page(
          rows.map((row) => ({
            ...row,
            mediaType: 'audio',
            resource: resource('shot-audio', row.episodeId, row.shotId, row.assetId),
          })),
        );
      }
      const { rows } = await client.query<{
        id: string;
        episodeId: string;
        shotNumber: number;
        sortOrder: number;
        name: string;
        finalizedMedia:
          | (Pick<
              ShotCandidate,
              'assetId' | 'mediaType' | 'displayPrompt' | 'createdAt' | 'generation'
            > & { candidateId: string })
          | null;
      }>(
        `WITH shots AS NOT MATERIALIZED (
           SELECT s.id,v.episode_id AS "episodeId",s.shot_number AS "shotNumber",s.sort_order AS "sortOrder",e.episode_number,
             coalesce(s.final_image_candidate_id,s.final_video_candidate_id) AS candidate
           ${currentShots} WHERE ${currentProject} AND ($5::uuid IS NULL OR v.episode_id=$5)
         )
         SELECT s.id,"episodeId","shotNumber","sortOrder",format('第%s集 镜头%s',episode_number,"shotNumber") AS name,
           CASE WHEN c.id IS NOT NULL THEN jsonb_build_object('candidateId',c.id,'assetId',c.asset_id,'mediaType',c.media_type,
             'displayPrompt',c.display_prompt,'createdAt',to_char(c.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
             'generation',c.generation_snapshot) END AS "finalizedMedia"
         FROM shots s LEFT JOIN mio_drama_shot_candidates c ON c.id=s.candidate
         WHERE $3::uuid IS NULL OR (episode_number,"sortOrder")>
           (SELECT episode_number,"sortOrder" FROM shots WHERE id=$3)
         ORDER BY episode_number,"sortOrder" LIMIT $4`,
        [...values, episodeId],
      );
      return page(
        rows.map(({ finalizedMedia, ...shot }) => ({
          ...shot,
          finalizedMedia: finalizedMedia && {
            ...finalizedMedia,
            resource: resource('shot-candidate', shot.episodeId, shot.id, finalizedMedia.assetId),
          },
        })),
      );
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
        ${currentShots}
          LEFT JOIN mio_drama_shot_candidates i ON i.id=s.final_image_candidate_id
          LEFT JOIN mio_drama_shot_candidates o ON o.id=s.final_video_candidate_id
        WHERE ${currentProject} ORDER BY e.episode_number,s.sort_order`,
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
        ${currentShots} JOIN mio_drama_shot_audio_clips a ON a.shot_id=s.id
        WHERE ${currentProject} ORDER BY e.episode_number,s.sort_order,a.dialogue_index,a.id`,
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
         ${successfulFilms}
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
