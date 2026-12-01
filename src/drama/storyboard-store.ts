import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { Pool } from 'pg';
import type { PoolClient } from 'pg';
import {
  DramaError,
  DramaNotFound,
  DramaRevisionConflict,
  mediaSourceKind,
  type MediaSource,
} from './contracts.ts';
import {
  bindReference,
  cursorPage,
  lockAsset,
  lockAssets,
  releaseReference,
  requireEpisode,
  requireWritableProject,
  requireSet,
  resolveLockedSelection,
  requireShot,
  requireSubject,
  setColumns,
  setView,
  shotColumns,
  shotView,
  transaction,
  writeOnce,
  type EpisodeRow,
  type SetRow,
  type ShotRow,
} from './support.ts';

type CandidateRow = {
  id: string;
  shot_id: string;
  media_type: 'image' | 'video';
  asset_id: string;
  source: string;
  created_at: Date;
};

export function createStoryboardStore(pool: Pool, secret: string) {
  async function currentSet(client: PoolClient | Pool, owner: string, episodeId: string) {
    return (
      await client.query<SetRow>(
        `SELECT ${setColumns} FROM mio_drama_storyboard_sets WHERE episode_id=$1 AND owner_id=$2 AND is_current`,
        [episodeId, owner],
      )
    ).rows[0];
  }

  async function ensureSet(client: PoolClient, owner: string, episode: EpisodeRow) {
    const current = await currentSet(client, owner, episode.id);
    if (current) return current;
    return (
      await client.query<SetRow>(
        `INSERT INTO mio_drama_storyboard_sets(id,episode_id,project_id,owner_id,version,source,is_current)
         VALUES($1,$2,$3,$4,1,'manual',true) RETURNING ${setColumns}`,
        [createId(), episode.id, episode.project_id, owner],
      )
    ).rows[0]!;
  }

  async function candidateRows(client: PoolClient | Pool, owner: string, shotId: string) {
    return (
      await client.query<CandidateRow>(
        'SELECT id,shot_id,media_type,asset_id,source,created_at FROM mio_drama_shot_candidates WHERE shot_id=$1 AND owner_id=$2 ORDER BY sequence',
        [shotId, owner],
      )
    ).rows;
  }

  async function shotViewFull(client: PoolClient | Pool, owner: string, shot: ShotRow) {
    const candidates = await candidateRows(client, owner, shot.id);
    const subjects = (
      await client.query<{ subject_id: string; role: string }>(
        'SELECT subject_id,role FROM mio_drama_shot_subjects WHERE shot_id=$1 AND owner_id=$2 ORDER BY subject_id,role',
        [shot.id, owner],
      )
    ).rows;
    return shotView(
      shot,
      candidates.map((candidate) => ({
        candidateId: candidate.id,
        mediaType: candidate.media_type,
        assetId: candidate.asset_id,
        source: candidate.source,
        final:
          candidate.id === shot.primary_image_candidate_id ||
          candidate.id === shot.primary_video_candidate_id,
        createdAt: candidate.created_at.toISOString(),
      })),
      subjects,
    );
  }

  async function markStoryboarded(client: PoolClient, owner: string, episodeId: string) {
    const episode = await requireEpisode(client, owner, episodeId, true);
    const order = ['draft', 'scripted', 'extracted', 'storyboarded'];
    if (
      order.includes(episode.status) &&
      order.indexOf(episode.status) < order.indexOf('storyboarded')
    )
      await client.query(
        'UPDATE mio_drama_episodes SET status=$3,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2',
        [episodeId, owner, 'storyboarded'],
      );
  }

  async function insertShot(
    client: PoolClient,
    owner: string,
    set: SetRow,
    input: { ordinal?: number; content: Record<string, unknown>; subjectIds?: string[] },
  ) {
    let ordinal = input.ordinal;
    if (ordinal === undefined)
      ordinal = Number(
        (
          await client.query<{ next: string }>(
            'SELECT coalesce(max(ordinal)+1,0) AS next FROM mio_drama_shots WHERE set_id=$1 AND owner_id=$2',
            [set.id, owner],
          )
        ).rows[0]!.next,
      );
    else
      await client.query(
        'UPDATE mio_drama_shots SET ordinal=ordinal+1 WHERE set_id=$1 AND owner_id=$2 AND ordinal>=$3',
        [set.id, owner, ordinal],
      );
    const row = (
      await client.query<ShotRow>(
        `INSERT INTO mio_drama_shots(id,set_id,owner_id,ordinal,content)
         VALUES($1,$2,$3,$4,$5::jsonb) RETURNING ${shotColumns}`,
        [createId(), set.id, owner, ordinal, JSON.stringify(input.content)],
      )
    ).rows[0]!;
    for (const subjectId of input.subjectIds ?? [])
      await client.query(
        'INSERT INTO mio_drama_shot_subjects(shot_id,subject_id,owner_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [row.id, subjectId, owner],
      );
    return row;
  }

  return {
    async getStoryboard(
      owner: string,
      episodeId: string,
      page: { cursor: string | null; limit: number },
    ) {
      const episode = await requireEpisode(pool, owner, episodeId);
      const set = await currentSet(pool, owner, episodeId);
      if (!set)
        return {
          episode: { episodeId, number: episode.number },
          set: null,
          items: [],
          nextCursor: null,
        };
      const shotPages = cursorPage(secret, owner, `shots:${episodeId}`);
      const anchor = shotPages.decode(page.cursor);
      const rows = await pool.query<ShotRow>(
        `SELECT ${shotColumns} FROM mio_drama_shots
         WHERE set_id=$1 AND owner_id=$2 AND ($3::bigint IS NULL OR sequence>$3)
         ORDER BY ordinal LIMIT $4`,
        [set.id, owner, anchor, page.limit + 1],
      );
      const more = rows.rows.length > page.limit;
      const items = rows.rows.slice(0, page.limit);
      return {
        episode: { episodeId, number: episode.number },
        set: setView(set, episodeId),
        items: await Promise.all(items.map((shot) => shotViewFull(pool, owner, shot))),
        nextCursor: more && items.length ? shotPages.encode(items.at(-1)!.sequence) : null,
      };
    },

    async createShot(
      owner: string,
      episodeId: string,
      input: {
        requestId: string;
        ordinal?: number;
        content: Record<string, unknown>;
        subjectIds?: string[];
        afterShotId?: string;
      },
    ) {
      return writeOnce(pool, owner, 'shot-create', { ...input, episodeId }, async (client) => {
        const episodeRef = await requireEpisode(client, owner, episodeId);
        await requireWritableProject(client, owner, episodeRef.project_id);
        const episode = await requireEpisode(client, owner, episodeId);
        const set = await ensureSet(client, owner, episode);
        for (const subjectId of input.subjectIds ?? []) {
          const subject = await requireSubject(client, owner, subjectId);
          if (subject.project_id !== episode.project_id)
            throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'SUBJECT_SCOPE_INVALID');
        }
        let ordinal = input.ordinal;
        if (input.afterShotId) {
          const previous = await requireShot(client, owner, input.afterShotId);
          if (previous.set_id !== set.id)
            throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'SHOT_SCOPE_INVALID');
          ordinal = previous.ordinal + 1;
        }
        const row = await insertShot(client, owner, set, {
          ...(ordinal === undefined ? {} : { ordinal }),
          content: input.content,
          subjectIds: input.subjectIds ?? [],
        });
        await markStoryboarded(client, owner, episodeId);
        return shotViewFull(client, owner, row);
      });
    },

    async patchShot(
      owner: string,
      shotId: string,
      input: { baseRevision: string; content?: Record<string, unknown> },
    ) {
      return transaction(pool, async (client) => {
        const shotRef = await requireShot(client, owner, shotId);
        const setRef = await requireSet(client, owner, shotRef.set_id);
        await requireWritableProject(client, owner, setRef.project_id);
        const shot = await requireShot(client, owner, shotId, true);
        if (shot.revision !== input.baseRevision) throw new DramaRevisionConflict(shot.revision);
        const merged = { ...shot.content, ...(input.content ?? {}) };
        const row = (
          await client.query<ShotRow>(
            `UPDATE mio_drama_shots SET content=$3::jsonb,revision=revision+1,updated_at=clock_timestamp()
             WHERE id=$1 AND owner_id=$2 RETURNING ${shotColumns}`,
            [shotId, owner, JSON.stringify(merged)],
          )
        ).rows[0]!;
        return shotViewFull(client, owner, row);
      });
    },

    async deleteShot(owner: string, shotId: string, input: { requestId: string }) {
      return writeOnce(pool, owner, 'shot-delete', { ...input, shotId }, async (client) => {
        const shotRef = await requireShot(client, owner, shotId);
        const setRef = await requireSet(client, owner, shotRef.set_id);
        await requireWritableProject(client, owner, setRef.project_id);
        const candidates = await candidateRows(client, owner, shotId);
        await lockAssets(
          client,
          owner,
          candidates.map((item) => item.asset_id),
        );
        const shot = await requireShot(client, owner, shotId, true);
        for (const candidate of candidates)
          await releaseReference(
            client,
            owner,
            candidate.asset_id,
            'drama-shot-candidate',
            shotId,
            candidate.id,
          );
        for (const [candidateId, consumer] of [
          [shot.primary_image_candidate_id, 'drama-shot-image-final'],
          [shot.primary_video_candidate_id, 'drama-shot-video-final'],
        ] as const) {
          if (!candidateId) continue;
          const candidate = candidates.find((item) => item.id === candidateId);
          if (candidate)
            await releaseReference(client, owner, candidate.asset_id, consumer, shotId, 'final');
        }
        await client.query('DELETE FROM mio_drama_shots WHERE id=$1 AND owner_id=$2', [
          shotId,
          owner,
        ]);
        await client.query(
          'UPDATE mio_drama_shots SET ordinal=ordinal-1 WHERE set_id=$1 AND owner_id=$2 AND ordinal>$3',
          [shot.set_id, owner, shot.ordinal],
        );
        return { deleted: true, shotId };
      });
    },

    async copyShot(owner: string, shotId: string, input: { requestId: string }) {
      return writeOnce(pool, owner, 'shot-copy', { ...input, shotId }, async (client) => {
        const shotRef = await requireShot(client, owner, shotId);
        const set = await requireSet(client, owner, shotRef.set_id);
        await requireWritableProject(client, owner, set.project_id);
        const shot = await requireShot(client, owner, shotId);
        const subjects = (
          await client.query<{ subject_id: string }>(
            'SELECT subject_id FROM mio_drama_shot_subjects WHERE shot_id=$1 AND owner_id=$2',
            [shotId, owner],
          )
        ).rows.map((row) => row.subject_id);
        const row = await insertShot(client, owner, set, {
          ordinal: shot.ordinal + 1,
          content: { ...shot.content },
          subjectIds: subjects,
        });
        return shotViewFull(client, owner, row);
      });
    },

    async reorder(
      owner: string,
      episodeId: string,
      input: { requestId: string; baseRevision: string; shotIds: string[] },
    ) {
      return writeOnce(pool, owner, 'storyboard-order', { ...input, episodeId }, async (client) => {
        const episodeRef = await requireEpisode(client, owner, episodeId);
        await requireWritableProject(client, owner, episodeRef.project_id);
        await requireEpisode(client, owner, episodeId);
        const set = await currentSet(client, owner, episodeId);
        if (!set) throw new DramaNotFound('STORYBOARD_NOT_FOUND');
        if (set.revision !== input.baseRevision) throw new DramaRevisionConflict(set.revision);
        const existing = await client.query<{ id: string }>(
          'SELECT id FROM mio_drama_shots WHERE set_id=$1 AND owner_id=$2',
          [set.id, owner],
        );
        const ids = existing.rows.map((row) => row.id).sort();
        const requested = [...input.shotIds].sort();
        if (
          ids.length !== requested.length ||
          new Set(input.shotIds).size !== input.shotIds.length ||
          ids.some((id, index) => id !== requested[index])
        )
          throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'SHOT_ORDER_INCOMPLETE');
        for (const [ordinal, shotId] of input.shotIds.entries())
          await client.query(
            'UPDATE mio_drama_shots SET ordinal=$3,updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2',
            [shotId, owner, ordinal],
          );
        const updated = (
          await client.query<SetRow>(
            `UPDATE mio_drama_storyboard_sets SET revision=revision+1,updated_at=clock_timestamp()
             WHERE id=$1 AND owner_id=$2 RETURNING ${setColumns}`,
            [set.id, owner],
          )
        ).rows[0]!;
        const rows = await client.query<ShotRow>(
          `SELECT ${shotColumns} FROM mio_drama_shots WHERE set_id=$1 AND owner_id=$2 ORDER BY ordinal`,
          [set.id, owner],
        );
        return {
          set: setView(updated, episodeId),
          items: await Promise.all(rows.rows.map((shot) => shotViewFull(client, owner, shot))),
        };
      });
    },

    async listShotCandidates(owner: string, shotId: string) {
      const shot = await requireShot(pool, owner, shotId);
      const candidates = await candidateRows(pool, owner, shotId);
      return {
        shotId: shot.id,
        items: candidates.map((candidate) => ({
          candidateId: candidate.id,
          mediaType: candidate.media_type,
          assetId: candidate.asset_id,
          source: candidate.source,
          final:
            candidate.id === shot.primary_image_candidate_id ||
            candidate.id === shot.primary_video_candidate_id,
          createdAt: candidate.created_at.toISOString(),
        })),
      };
    },

    async addShotCandidate(
      owner: string,
      shotId: string,
      input: { requestId: string; source: MediaSource; mediaType?: 'image' | 'video' },
    ) {
      return writeOnce(pool, owner, 'shot-candidate-add', { ...input, shotId }, async (client) => {
        const shotRef = await requireShot(client, owner, shotId);
        const setRef = await requireSet(client, owner, shotRef.set_id);
        await requireWritableProject(client, owner, setRef.project_id);
        const selection = await resolveLockedSelection(client, owner, input.source);
        const mediaType =
          input.mediaType ??
          (selection.contentType.startsWith('video/')
            ? ('video' as const)
            : selection.contentType.startsWith('image/')
              ? ('image' as const)
              : undefined);
        if (!mediaType || !selection.contentType.startsWith(`${mediaType}/`))
          throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'MEDIA_TYPE_MISMATCH');
        await lockAsset(client, owner, selection.assetId);
        await requireShot(client, owner, shotId, true);
        const id = createId();
        const row = (
          await client.query<CandidateRow>(
            `INSERT INTO mio_drama_shot_candidates(id,shot_id,owner_id,media_type,asset_id,source)
             VALUES($1,$2,$3,$4,$5,$6) RETURNING id,shot_id,media_type,asset_id,source,created_at`,
            [id, shotId, owner, mediaType, selection.assetId, mediaSourceKind(input.source)],
          )
        ).rows[0]!;
        await bindReference(client, owner, selection.assetId, 'drama-shot-candidate', shotId, id);
        return {
          candidateId: row.id,
          mediaType: row.media_type,
          assetId: row.asset_id,
          source: row.source,
          final: false,
          createdAt: row.created_at.toISOString(),
        };
      });
    },

    async deleteShotCandidate(
      owner: string,
      shotId: string,
      candidateId: string,
      input: { requestId: string },
    ) {
      return writeOnce(
        pool,
        owner,
        'shot-candidate-delete',
        { ...input, shotId, candidateId },
        async (client) => {
          const shotRef = await requireShot(client, owner, shotId);
          const setRef = await requireSet(client, owner, shotRef.set_id);
          await requireWritableProject(client, owner, setRef.project_id);
          const candidateRef = (
            await client.query<CandidateRow>(
              'SELECT id,shot_id,media_type,asset_id,source,created_at FROM mio_drama_shot_candidates WHERE id=$1 AND shot_id=$2 AND owner_id=$3',
              [candidateId, shotId, owner],
            )
          ).rows[0];
          if (!candidateRef) throw new DramaNotFound('CANDIDATE_NOT_FOUND');
          await lockAsset(client, owner, candidateRef.asset_id);
          const shot = await requireShot(client, owner, shotId, true);
          const candidate = (
            await client.query<CandidateRow>(
              'SELECT id,shot_id,media_type,asset_id,source,created_at FROM mio_drama_shot_candidates WHERE id=$1 AND shot_id=$2 AND owner_id=$3 FOR UPDATE',
              [candidateId, shotId, owner],
            )
          ).rows[0];
          if (!candidate) throw new DramaNotFound('CANDIDATE_NOT_FOUND');
          await releaseReference(
            client,
            owner,
            candidate.asset_id,
            'drama-shot-candidate',
            shotId,
            candidateId,
          );
          const finalConsumer =
            candidate.media_type === 'image' ? 'drama-shot-image-final' : 'drama-shot-video-final';
          const finalId =
            candidate.media_type === 'image'
              ? shot.primary_image_candidate_id
              : shot.primary_video_candidate_id;
          let clearedFinal = false;
          if (finalId === candidateId) {
            await releaseReference(
              client,
              owner,
              candidate.asset_id,
              finalConsumer,
              shotId,
              'final',
            );
            await client.query(
              `UPDATE mio_drama_shots SET ${candidate.media_type === 'image' ? 'primary_image_candidate_id' : 'primary_video_candidate_id'}=NULL,
               revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2`,
              [shotId, owner],
            );
            clearedFinal = true;
          }
          await client.query('DELETE FROM mio_drama_shot_candidates WHERE id=$1 AND owner_id=$2', [
            candidateId,
            owner,
          ]);
          return { deleted: true, candidateId, clearedFinal };
        },
      );
    },

    async setShotFinal(
      owner: string,
      shotId: string,
      input: { candidateId: string; baseRevision: string },
    ) {
      return transaction(pool, async (client) => {
        const shotRef = await requireShot(client, owner, shotId);
        const setRef = await requireSet(client, owner, shotRef.set_id);
        await requireWritableProject(client, owner, setRef.project_id);
        const candidateRef = (
          await client.query<CandidateRow>(
            'SELECT id,shot_id,media_type,asset_id,source,created_at FROM mio_drama_shot_candidates WHERE id=$1 AND shot_id=$2 AND owner_id=$3',
            [input.candidateId, shotId, owner],
          )
        ).rows[0];
        if (!candidateRef) throw new DramaNotFound('CANDIDATE_NOT_FOUND');
        const lockIds = [candidateRef.asset_id];
        const previousIdRef =
          candidateRef.media_type === 'image'
            ? shotRef.primary_image_candidate_id
            : shotRef.primary_video_candidate_id;
        if (previousIdRef && previousIdRef !== candidateRef.id) {
          const previous = (
            await client.query<{ asset_id: string }>(
              'SELECT asset_id FROM mio_drama_shot_candidates WHERE id=$1 AND owner_id=$2',
              [previousIdRef, owner],
            )
          ).rows[0];
          if (previous) lockIds.push(previous.asset_id);
        }
        await lockAssets(client, owner, lockIds);
        const shot = await requireShot(client, owner, shotId, true);
        if (shot.revision !== input.baseRevision) throw new DramaRevisionConflict(shot.revision);
        const candidate = (
          await client.query<CandidateRow>(
            'SELECT id,shot_id,media_type,asset_id,source,created_at FROM mio_drama_shot_candidates WHERE id=$1 AND shot_id=$2 AND owner_id=$3 FOR UPDATE',
            [input.candidateId, shotId, owner],
          )
        ).rows[0];
        if (!candidate) throw new DramaNotFound('CANDIDATE_NOT_FOUND');
        const field =
          candidate.media_type === 'image'
            ? 'primary_image_candidate_id'
            : 'primary_video_candidate_id';
        const consumer =
          candidate.media_type === 'image' ? 'drama-shot-image-final' : 'drama-shot-video-final';
        const previousId = shot[field];
        if (previousId && previousId !== candidate.id) {
          const previous = (
            await client.query<{ asset_id: string }>(
              'SELECT asset_id FROM mio_drama_shot_candidates WHERE id=$1 AND owner_id=$2',
              [previousId, owner],
            )
          ).rows[0];
          if (previous)
            await releaseReference(client, owner, previous.asset_id, consumer, shotId, 'final');
        }
        await client.query(
          `UPDATE mio_drama_shots SET ${field}=$3,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2`,
          [shotId, owner, candidate.id],
        );
        await bindReference(client, owner, candidate.asset_id, consumer, shotId, 'final');
        return shotViewFull(client, owner, await requireShot(client, owner, shotId));
      });
    },

    async cancelShotFinal(
      owner: string,
      shotId: string,
      mediaType: 'image' | 'video',
      input: { baseRevision: string },
    ) {
      return transaction(pool, async (client) => {
        const shotRef = await requireShot(client, owner, shotId);
        const setRef = await requireSet(client, owner, shotRef.set_id);
        await requireWritableProject(client, owner, setRef.project_id);
        const fieldRef =
          mediaType === 'image'
            ? shotRef.primary_image_candidate_id
            : shotRef.primary_video_candidate_id;
        if (fieldRef) {
          const candidateRef = (
            await client.query<{ asset_id: string }>(
              'SELECT asset_id FROM mio_drama_shot_candidates WHERE id=$1 AND owner_id=$2',
              [fieldRef, owner],
            )
          ).rows[0];
          if (candidateRef) await lockAsset(client, owner, candidateRef.asset_id);
        }
        const shot = await requireShot(client, owner, shotId, true);
        if (shot.revision !== input.baseRevision) throw new DramaRevisionConflict(shot.revision);
        const field =
          mediaType === 'image' ? 'primary_image_candidate_id' : 'primary_video_candidate_id';
        const consumer =
          mediaType === 'image' ? 'drama-shot-image-final' : 'drama-shot-video-final';
        const candidateId = shot[field];
        if (candidateId) {
          const candidate = (
            await client.query<{ asset_id: string }>(
              'SELECT asset_id FROM mio_drama_shot_candidates WHERE id=$1 AND owner_id=$2',
              [candidateId, owner],
            )
          ).rows[0];
          if (candidate)
            await releaseReference(client, owner, candidate.asset_id, consumer, shotId, 'final');
          await client.query(
            `UPDATE mio_drama_shots SET ${field}=NULL,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2`,
            [shotId, owner],
          );
        }
        return shotViewFull(client, owner, await requireShot(client, owner, shotId));
      });
    },

    async shot(owner: string, shotId: string) {
      return shotViewFull(pool, owner, await requireShot(pool, owner, shotId));
    },
  };
}

export type StoryboardStore = ReturnType<typeof createStoryboardStore>;
