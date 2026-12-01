import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { Pool } from 'pg';
import type { PoolClient } from 'pg';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { dramaPositionsSQL } from '../asset-library/drama-positions.ts';
import {
  DramaError,
  DramaRevisionConflict,
  statusAdvance,
  type EpisodeStatus,
  type MediaSource,
} from './contracts.ts';
import {
  bindReference,
  cursorPage,
  episodeColumns,
  episodeView,
  projectColumns,
  projectView,
  requireEpisode,
  requireProject,
  requireWritableProject,
  lockAsset,
  lockAssets,
  requireProjectHeldAsset,
  resolveLockedSelection,
  transaction,
  writeOnce,
  type EpisodeRow,
  type ProjectRow,
  type ShotRow,
} from './support.ts';

export type ProjectInput = {
  requestId: string;
  name: string;
  description?: string;
  aspectRatio?: string;
  visualStyle?: Record<string, unknown>;
  creationMode?: 'dialogue' | 'narration';
  language?: string;
  notes?: string;
  coverSource?: MediaSource;
};

export type EpisodeInput = {
  requestId: string;
  number?: number;
  title?: string;
  summary?: string;
  body?: string;
};

const nameKey = (name: string) => name.normalize('NFC').toLowerCase();

export function createProjectStore(
  pool: Pool,
  secret: string,
  objects?: Pick<AssetObjectStore, 'downloadUrl'>,
) {
  async function insertEpisode(
    client: PoolClient,
    owner: string,
    projectId: string,
    input: EpisodeInput,
  ) {
    let number = input.number;
    if (number === undefined)
      number = Number(
        (
          await client.query<{ next: string }>(
            'SELECT coalesce(max(number),0)+1 AS next FROM mio_drama_episodes WHERE project_id=$1 AND owner_id=$2',
            [projectId, owner],
          )
        ).rows[0]!.next,
      );
    const row = (
      await client.query<EpisodeRow>(
        `INSERT INTO mio_drama_episodes(id,project_id,owner_id,number,title,summary,body)
         VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING ${episodeColumns}`,
        [
          createId(),
          projectId,
          owner,
          number,
          input.title ?? `第${number}集`,
          input.summary ?? '',
          input.body ?? '',
        ],
      )
    ).rows[0]!;
    return episodeView(row);
  }

  return {
    async createProject(owner: string, input: ProjectInput) {
      return writeOnce(pool, owner, 'project-create', input, async (client) => {
        const id = createId();
        const coverAssetId = input.coverSource
          ? (await resolveLockedSelection(client, owner, input.coverSource)).assetId
          : null;
        const row = (
          await client.query<ProjectRow>(
            `INSERT INTO mio_drama_projects(id,owner_id,name,name_key,description,cover_asset_id,aspect_ratio,visual_style,creation_mode,language,notes)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${projectColumns}`,
            [
              id,
              owner,
              input.name,
              nameKey(input.name),
              input.description ?? '',
              coverAssetId,
              input.aspectRatio ?? '16:9',
              JSON.stringify(input.visualStyle ?? {}),
              input.creationMode ?? 'dialogue',
              input.language ?? 'zh-CN',
              input.notes ?? '',
            ],
          )
        ).rows[0]!;
        if (coverAssetId)
          await bindReference(client, owner, coverAssetId, 'drama-project-cover', id, 'cover');
        return projectView(row);
      });
    },

    async listProjects(
      owner: string,
      page: { q: string; cursor: string | null; limit: number; status?: 'active' | 'archived' },
    ) {
      const status = page.status ?? 'active';
      if (status !== 'active' && status !== 'archived')
        throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const scope = JSON.stringify(['projects', status, page.q]);
      const anchor = cursorPage(secret, owner, scope).decode(page.cursor);
      const rows = await pool.query<ProjectRow>(
        `SELECT ${projectColumns} FROM mio_drama_projects
         WHERE owner_id=$1 AND (archived_at IS NOT NULL)=$5
           AND ($2='' OR name_key LIKE '%'||$2||'%')
           AND ($3::bigint IS NULL OR sequence<$3)
         ORDER BY sequence DESC LIMIT $4`,
        [owner, page.q, anchor, page.limit + 1, status === 'archived'],
      );
      const more = rows.rows.length > page.limit;
      const items = rows.rows.slice(0, page.limit);
      return {
        items: items.map(projectView),
        nextCursor:
          more && items.length
            ? cursorPage(secret, owner, scope).encode(items.at(-1)!.sequence)
            : null,
      };
    },

    async getProject(owner: string, id: string) {
      return projectView(await requireProject(pool, owner, id));
    },

    async patchProject(
      owner: string,
      id: string,
      input: {
        baseRevision: string;
        name?: string;
        description?: string;
        aspectRatio?: string;
        visualStyle?: Record<string, unknown>;
        creationMode?: 'dialogue' | 'narration';
        language?: string;
        notes?: string;
        coverAssetId?: string | null;
        coverSource?: MediaSource;
      },
    ) {
      return transaction(pool, async (client) => {
        const project = await requireWritableProject(client, owner, id);
        if (project.revision !== input.baseRevision)
          throw new DramaRevisionConflict(project.revision);
        if (input.coverAssetId && input.coverSource)
          throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'COVER_SOURCE_INVALID');
        const nextCover =
          input.coverSource !== undefined
            ? (await resolveLockedSelection(client, owner, input.coverSource)).assetId
            : input.coverAssetId === undefined
              ? project.cover_asset_id
              : input.coverAssetId;
        if (input.coverAssetId) {
          await requireProjectHeldAsset(client, owner, id, input.coverAssetId);
          await lockAsset(client, owner, input.coverAssetId);
          await requireProjectHeldAsset(client, owner, id, input.coverAssetId);
        }
        if (project.cover_asset_id && project.cover_asset_id !== nextCover)
          await client.query(
            `DELETE FROM mio_library_references WHERE owner_id=$1 AND asset_id=$2
             AND consumer_kind='drama-project-cover' AND resource_id=$3 AND position_key='cover'`,
            [owner, project.cover_asset_id, id],
          );
        const row = (
          await client.query<ProjectRow>(
            `UPDATE mio_drama_projects SET
               name=coalesce($3,name), name_key=coalesce($4,name_key),
               description=coalesce($5,description), aspect_ratio=coalesce($6,aspect_ratio),
               visual_style=coalesce($7::jsonb,visual_style), creation_mode=coalesce($8,creation_mode),
               language=coalesce($9,language), notes=coalesce($10,notes),
               cover_asset_id=CASE WHEN $11 THEN $12 ELSE cover_asset_id END,
               revision=revision+1, updated_at=clock_timestamp()
             WHERE id=$1 AND owner_id=$2 RETURNING ${projectColumns}`,
            [
              id,
              owner,
              input.name ?? null,
              input.name === undefined ? null : nameKey(input.name),
              input.description ?? null,
              input.aspectRatio ?? null,
              input.visualStyle === undefined ? null : JSON.stringify(input.visualStyle),
              input.creationMode ?? null,
              input.language ?? null,
              input.notes ?? null,
              input.coverAssetId !== undefined || input.coverSource !== undefined,
              nextCover,
            ],
          )
        ).rows[0]!;
        if (nextCover)
          await bindReference(client, owner, nextCover, 'drama-project-cover', id, 'cover');
        return projectView(row);
      });
    },

    async archiveProject(
      owner: string,
      id: string,
      input: { requestId: string; baseRevision?: string },
    ) {
      return writeOnce(
        pool,
        owner,
        'project-archive',
        { ...input, projectId: id },
        async (client) => {
          const project = await requireProject(client, owner, id, true);
          if (input.baseRevision !== undefined && project.revision !== input.baseRevision)
            throw new DramaRevisionConflict(project.revision);
          if (project.archived_at) return { archived: true, project: projectView(project) };
          const row = (
            await client.query<ProjectRow>(
              `UPDATE mio_drama_projects SET archived_at=coalesce(archived_at,clock_timestamp()),
               revision=revision+1,updated_at=clock_timestamp()
             WHERE id=$1 AND owner_id=$2 RETURNING ${projectColumns}`,
              [id, owner],
            )
          ).rows[0]!;
          return { archived: true, project: projectView(row) };
        },
        { input, matches: (body) => body.project.projectId === id },
      );
    },

    async listEpisodes(
      owner: string,
      projectId: string,
      page: { cursor: string | null; limit: number },
    ) {
      await requireProject(pool, owner, projectId);
      const anchor = cursorPage(secret, owner, `episodes:${projectId}`).decode(page.cursor);
      const rows = await pool.query<EpisodeRow>(
        `SELECT ${episodeColumns} FROM mio_drama_episodes
         WHERE project_id=$1 AND owner_id=$2 AND ($3::bigint IS NULL OR sequence>$3)
         ORDER BY sequence LIMIT $4`,
        [projectId, owner, anchor, page.limit + 1],
      );
      const more = rows.rows.length > page.limit;
      const items = rows.rows.slice(0, page.limit);
      return {
        items: items.map(episodeView),
        nextCursor:
          more && items.length
            ? cursorPage(secret, owner, `episodes:${projectId}`).encode(items.at(-1)!.sequence)
            : null,
      };
    },

    async createEpisode(owner: string, projectId: string, input: EpisodeInput) {
      return writeOnce(pool, owner, 'episode-create', { ...input, projectId }, async (client) => {
        await requireWritableProject(client, owner, projectId);
        try {
          return await insertEpisode(client, owner, projectId, input);
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === '23505')
            throw new DramaError(HTTP_STATUS.CONFLICT, 'EPISODE_NUMBER_CONFLICT');
          throw error;
        }
      });
    },

    async patchEpisode(
      owner: string,
      id: string,
      input: {
        baseRevision: string;
        title?: string;
        summary?: string;
        body?: string;
        status?: EpisodeStatus;
      },
    ) {
      return transaction(pool, async (client) => {
        const episodeRef = await requireEpisode(client, owner, id);
        await requireWritableProject(client, owner, episodeRef.project_id);
        const episode = await requireEpisode(client, owner, id, true);
        if (episode.revision !== input.baseRevision)
          throw new DramaRevisionConflict(episode.revision);
        if (input.status) statusAdvance(episode.status as EpisodeStatus, input.status);
        const row = (
          await client.query<EpisodeRow>(
            `UPDATE mio_drama_episodes SET title=coalesce($3,title),summary=coalesce($4,summary),
               body=coalesce($5,body),status=coalesce($6,status),revision=revision+1,updated_at=clock_timestamp()
             WHERE id=$1 AND owner_id=$2 RETURNING ${episodeColumns}`,
            [
              id,
              owner,
              input.title ?? null,
              input.summary ?? null,
              input.body ?? null,
              input.status ?? null,
            ],
          )
        ).rows[0]!;
        return episodeView(row);
      });
    },

    async deleteEpisode(
      owner: string,
      id: string,
      input: { requestId: string; baseRevision?: string },
    ) {
      return writeOnce(
        pool,
        owner,
        'episode-delete',
        { ...input, episodeId: id },
        async (client) => {
          const episodeRef = await requireEpisode(client, owner, id);
          await requireWritableProject(client, owner, episodeRef.project_id);
          const candidateAssets = await client.query<{ asset_id: string }>(
            `SELECT c.asset_id FROM mio_drama_shot_candidates c
           JOIN mio_drama_shots s ON s.id=c.shot_id AND s.owner_id=c.owner_id
           JOIN mio_drama_storyboard_sets b ON b.id=s.set_id AND b.owner_id=s.owner_id
           WHERE b.episode_id=$1 AND b.owner_id=$2`,
            [id, owner],
          );
          await lockAssets(
            client,
            owner,
            candidateAssets.rows.map((row) => row.asset_id),
          );
          const episode = await requireEpisode(client, owner, id, true);
          if (input.baseRevision !== undefined && episode.revision !== input.baseRevision)
            throw new DramaRevisionConflict(episode.revision);
          const shots = await client.query<ShotRow>(
            `SELECT s.id,s.set_id,s.owner_id,s.ordinal,s.content,s.primary_image_candidate_id,s.primary_video_candidate_id,s.revision,s.sequence,s.created_at,s.updated_at
           FROM mio_drama_shots s JOIN mio_drama_storyboard_sets b ON b.id=s.set_id AND b.owner_id=s.owner_id
           WHERE b.episode_id=$1 AND b.owner_id=$2`,
            [id, owner],
          );
          for (const shot of shots.rows) {
            const candidates = await client.query<{ id: string; asset_id: string }>(
              'SELECT id,asset_id FROM mio_drama_shot_candidates WHERE shot_id=$1 AND owner_id=$2',
              [shot.id, owner],
            );
            for (const candidate of candidates.rows)
              await client.query(
                `DELETE FROM mio_library_references WHERE owner_id=$1 AND asset_id=$2 AND consumer_kind='drama-shot-candidate' AND resource_id=$3 AND position_key=$4`,
                [owner, candidate.asset_id, shot.id, candidate.id],
              );
            for (const [candidate, consumer] of [
              [shot.primary_image_candidate_id, 'drama-shot-image-final'],
              [shot.primary_video_candidate_id, 'drama-shot-video-final'],
            ] as const) {
              if (!candidate) continue;
              const asset = candidates.rows.find((item) => item.id === candidate);
              if (asset)
                await client.query(
                  `DELETE FROM mio_library_references WHERE owner_id=$1 AND asset_id=$2 AND consumer_kind=$3 AND resource_id=$4 AND position_key='final'`,
                  [owner, asset.asset_id, consumer, shot.id],
                );
            }
            await client.query('DELETE FROM mio_drama_shots WHERE id=$1 AND owner_id=$2', [
              shot.id,
              owner,
            ]);
          }
          await client.query(
            'DELETE FROM mio_drama_storyboard_sets WHERE episode_id=$1 AND owner_id=$2',
            [id, owner],
          );
          await client.query(
            'DELETE FROM mio_drama_episode_subjects WHERE episode_id=$1 AND owner_id=$2',
            [id, owner],
          );
          await client.query('DELETE FROM mio_drama_episodes WHERE id=$1 AND owner_id=$2', [
            id,
            owner,
          ]);
          return { deleted: true, episodeId: id };
        },
        { input, matches: (body) => body.episodeId === id },
      );
    },

    async overview(owner: string, id: string) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const project = await requireProject(client, owner, id);
        const episodes = await client.query<EpisodeRow>(
          `SELECT ${episodeColumns} FROM mio_drama_episodes WHERE project_id=$1 AND owner_id=$2 ORDER BY sequence`,
          [id, owner],
        );
        const subjects = await client.query<{
          id: string;
          type: string;
          name: string;
          description: string;
          primary_candidate_id: string | null;
          primary_asset_id: string | null;
        }>(
          `SELECT s.id,s.type,s.name,s.description,s.primary_candidate_id,
             (SELECT c.asset_id FROM mio_drama_subject_candidates c WHERE c.id=s.primary_candidate_id AND c.owner_id=s.owner_id) AS primary_asset_id
           FROM mio_drama_subjects s WHERE s.project_id=$1::uuid AND s.owner_id=$2 ORDER BY s.sequence`,
          [id, owner],
        );
        const candidates = await client.query<{
          id: string;
          subject_id: string;
          asset_id: string;
          source: string;
          created_at: Date;
        }>(
          `SELECT c.id,c.subject_id,c.asset_id,c.source,c.created_at
           FROM mio_drama_subject_candidates c JOIN mio_drama_subjects s ON s.id=c.subject_id AND s.owner_id=c.owner_id
           WHERE s.project_id=$1 AND c.owner_id=$2 ORDER BY c.sequence`,
          [id, owner],
        );
        const selections = await client.query<{
          episode_id: string;
          episode_number: number;
          set_id: string;
          shot_id: string;
          ordinal: number;
          image_asset_id: string | null;
          video_asset_id: string | null;
          image_candidate_id: string | null;
          video_candidate_id: string | null;
        }>(
          `SELECT b.episode_id,e.number AS episode_number,b.id AS set_id,s.id AS shot_id,s.ordinal,
             ic.asset_id AS image_asset_id,vc.asset_id AS video_asset_id,
             s.primary_image_candidate_id AS image_candidate_id,
             s.primary_video_candidate_id AS video_candidate_id
           FROM mio_drama_episodes e
           JOIN mio_drama_storyboard_sets b ON b.episode_id=e.id AND b.owner_id=e.owner_id AND b.is_current
           JOIN mio_drama_shots s ON s.set_id=b.id AND s.owner_id=b.owner_id
           LEFT JOIN mio_drama_shot_candidates ic ON ic.id=s.primary_image_candidate_id AND ic.owner_id=s.owner_id
           LEFT JOIN mio_drama_shot_candidates vc ON vc.id=s.primary_video_candidate_id AND vc.owner_id=s.owner_id
           WHERE e.project_id=$1 AND e.owner_id=$2 ORDER BY e.number,s.ordinal`,
          [id, owner],
        );
        const statusCounts: Record<string, number> = {};
        for (const episode of episodes.rows)
          statusCounts[episode.status] = (statusCounts[episode.status] ?? 0) + 1;
        const subjectCounts = ['character', 'scene', 'prop'].map((type) => {
          const rows = subjects.rows.filter((subject) => subject.type === type);
          return {
            type,
            total: rows.length,
            finalizedCount: rows.filter((subject) => subject.primary_candidate_id).length,
          };
        });
        const bySubject = new Map<string, typeof candidates.rows>();
        for (const candidate of candidates.rows) {
          const list = bySubject.get(candidate.subject_id) ?? [];
          list.push(candidate);
          bySubject.set(candidate.subject_id, list);
        }
        const storyboardEpisodes = new Map<
          string,
          { episodeId: string; episodeNumber: number; storyboardSetId: string; shots: unknown[] }
        >();
        for (const selection of selections.rows) {
          const item = storyboardEpisodes.get(selection.episode_id) ?? {
            episodeId: selection.episode_id,
            episodeNumber: selection.episode_number,
            storyboardSetId: selection.set_id,
            shots: [],
          };
          item.shots.push({
            shotId: selection.shot_id,
            ordinal: selection.ordinal,
            image:
              selection.image_asset_id && selection.image_candidate_id
                ? { candidateId: selection.image_candidate_id, assetId: selection.image_asset_id }
                : null,
            video:
              selection.video_asset_id && selection.video_candidate_id
                ? { candidateId: selection.video_candidate_id, assetId: selection.video_asset_id }
                : null,
          });
          storyboardEpisodes.set(selection.episode_id, item);
        }
        await client.query('COMMIT');
        return {
          project: projectView(project),
          progress: {
            episodeCount: episodes.rows.length,
            statusCounts,
            script: {
              episodeCount: episodes.rows.length,
              draftedCount: episodes.rows.filter((episode) => episode.status !== 'draft').length,
            },
            subjects: subjectCounts,
          },
          assets: {
            subjects: subjects.rows.map((subject) => ({
              subjectId: subject.id,
              type: subject.type,
              name: subject.name,
              description: subject.description,
              primary:
                subject.primary_candidate_id && subject.primary_asset_id
                  ? { candidateId: subject.primary_candidate_id, assetId: subject.primary_asset_id }
                  : null,
              candidates: (bySubject.get(subject.id) ?? []).map((candidate) => ({
                candidateId: candidate.id,
                assetId: candidate.asset_id,
                source: candidate.source,
                createdAt: candidate.created_at.toISOString(),
              })),
            })),
            storyboards: [...storyboardEpisodes.values()],
            audio: [],
            films: [],
          },
          readOnly: true,
        };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },

    async resolveProjectAssets(owner: string, projectId: string, assetIds: string[]) {
      await requireProject(pool, owner, projectId);
      const rows = await pool.query<{
        id: string;
        filename: string;
        content_type: string;
        size_bytes: string;
        raw_key: string;
      }>(
        `WITH positions AS (${dramaPositionsSQL}),
         held AS (
           SELECT DISTINCT pos.asset_id FROM positions pos
           JOIN mio_library_references r ON r.owner_id=pos.owner_id AND r.asset_id=pos.asset_id
             AND r.consumer_kind=pos.kind AND r.resource_id=pos.resource_id
             AND r.position_key=pos.position_key
           WHERE pos.project_id=$1 AND pos.owner_id=$2
         )
         SELECT a.id,a.filename,a.content_type,a.size_bytes,a.raw_key
         FROM mio_assets a JOIN held ON held.asset_id=a.id
         WHERE a.id=ANY($3::uuid[]) AND a.owner_id=$2 AND a.state='ready'
           AND a.raw_key IS NOT NULL AND a.raw_key<>''`,
        [projectId, owner, assetIds],
      );
      const byId = new Map(rows.rows.map((row) => [row.id, row]));
      return {
        items: assetIds.map((assetId) => {
          const row = byId.get(assetId);
          if (!row) return { assetId, available: false as const };
          try {
            if (!objects) return { assetId, available: false as const };
            return {
              assetId,
              available: true as const,
              filename: row.filename,
              contentType: row.content_type,
              size: Number(row.size_bytes),
              downloadUrl: objects.downloadUrl(row.raw_key),
            };
          } catch {
            return { assetId, available: false as const };
          }
        }),
      };
    },
  };
}

export type ProjectStore = ReturnType<typeof createProjectStore>;
