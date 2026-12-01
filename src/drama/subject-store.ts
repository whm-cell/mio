import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { Pool } from 'pg';
import {
  DramaError,
  DramaNotFound,
  DramaRevisionConflict,
  mediaSourceKind,
  type MediaSource,
  type SubjectType,
} from './contracts.ts';
import {
  bindReference,
  cursorPage,
  lockAsset,
  lockAssets,
  releaseReference,
  requireEpisode,
  requireProject,
  requireWritableProject,
  locateSelectionSource,
  lockSelectionSource,
  requireProjectHeldAsset,
  requireSubject,
  resolveLockedSelection,
  subjectColumns,
  subjectView,
  transaction,
  writeOnce,
  type SubjectRow,
} from './support.ts';

const nameKey = (name: string) => name.normalize('NFC').toLowerCase();
const sourceKey = (source: MediaSource) =>
  source.kind === 'generation_history'
    ? `generation_history:${source.historyId}`
    : source.kind === 'personal_library'
      ? `personal_library:${source.libraryItemId}`
      : `direct_upload:${source.assetId}`;

type CandidateRow = {
  id: string;
  subject_id: string;
  asset_id: string;
  source: string;
  created_at: Date;
};

export function createSubjectStore(pool: Pool, secret: string) {
  async function candidateList(owner: string, subjectId: string) {
    const subject = await requireSubject(pool, owner, subjectId);
    const rows = await pool.query<CandidateRow>(
      'SELECT id,subject_id,asset_id,source,created_at FROM mio_drama_subject_candidates WHERE subject_id=$1 AND owner_id=$2 ORDER BY sequence',
      [subjectId, owner],
    );
    return { subject, candidates: rows.rows };
  }

  return {
    async listSubjects(
      owner: string,
      projectId: string,
      page: {
        q: string;
        cursor: string | null;
        limit: number;
        type?: SubjectType;
        episodeId?: string;
      },
    ) {
      await requireProject(pool, owner, projectId);
      const pages = cursorPage(
        secret,
        owner,
        ['subjects', projectId, page.type ?? '', page.episodeId ?? '', page.q].join(':'),
      );
      const anchor = pages.decode(page.cursor);
      const rows = await pool.query<
        SubjectRow & { primary_asset_id: string | null; episode_ids: string[] | null }
      >(
        `SELECT ${subjectColumns},
           (SELECT c.asset_id FROM mio_drama_subject_candidates c WHERE c.id=primary_candidate_id AND c.owner_id=$2) AS primary_asset_id,
           (SELECT array_agg(es.episode_id::text) FROM mio_drama_episode_subjects es WHERE es.subject_id=mio_drama_subjects.id AND es.owner_id=$2) AS episode_ids
         FROM mio_drama_subjects
         WHERE project_id=$1 AND owner_id=$2 AND ($3='' OR name_key LIKE '%'||$3||'%')
           AND ($4::text IS NULL OR type=$4)
           AND ($5::uuid IS NULL OR EXISTS (
             SELECT 1 FROM mio_drama_episode_subjects es WHERE es.subject_id=mio_drama_subjects.id AND es.owner_id=$2 AND es.episode_id=$5))
           AND ($6::bigint IS NULL OR sequence>$6)
         ORDER BY sequence LIMIT $7`,
        [
          projectId,
          owner,
          page.q,
          page.type ?? null,
          page.episodeId ?? null,
          anchor,
          page.limit + 1,
        ],
      );
      const more = rows.rows.length > page.limit;
      const items = rows.rows.slice(0, page.limit);
      return {
        items: items.map((row) =>
          subjectView(row, {
            primaryAssetId: row.primary_asset_id,
            episodeIds: row.episode_ids ?? [],
          }),
        ),
        nextCursor: more && items.length ? pages.encode(items.at(-1)!.sequence) : null,
      };
    },

    async createSubject(
      owner: string,
      projectId: string,
      input: {
        requestId: string;
        type: SubjectType;
        name: string;
        description?: string;
        fields?: Record<string, unknown>;
        episodeIds?: string[];
      },
    ) {
      return writeOnce(pool, owner, 'subject-create', { ...input, projectId }, async (client) => {
        await requireWritableProject(client, owner, projectId);
        for (const episodeId of input.episodeIds ?? []) {
          const episode = await requireEpisode(client, owner, episodeId);
          if (episode.project_id !== projectId)
            throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'EPISODE_SCOPE_INVALID');
        }
        let row: SubjectRow;
        try {
          row = (
            await client.query<SubjectRow>(
              `INSERT INTO mio_drama_subjects(id,project_id,owner_id,type,name,name_key,description,fields)
               VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${subjectColumns}`,
              [
                createId(),
                projectId,
                owner,
                input.type,
                input.name,
                nameKey(input.name),
                input.description ?? '',
                JSON.stringify(input.fields ?? {}),
              ],
            )
          ).rows[0]!;
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === '23505')
            throw new DramaError(HTTP_STATUS.CONFLICT, 'SUBJECT_NAME_CONFLICT');
          throw error;
        }
        for (const episodeId of input.episodeIds ?? [])
          await client.query(
            'INSERT INTO mio_drama_episode_subjects(episode_id,subject_id,owner_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
            [episodeId, row.id, owner],
          );
        const episodeIds = (
          await client.query<{ episode_id: string }>(
            'SELECT episode_id FROM mio_drama_episode_subjects WHERE subject_id=$1 AND owner_id=$2',
            [row.id, owner],
          )
        ).rows.map((item) => item.episode_id);
        return subjectView(row, { primaryAssetId: null, episodeIds });
      });
    },

    async getSubject(owner: string, subjectId: string) {
      const { subject, candidates } = await candidateList(owner, subjectId);
      const references = await pool.query<{ asset_id: string }>(
        'SELECT asset_id FROM mio_drama_subject_references WHERE subject_id=$1 AND owner_id=$2 ORDER BY ordinal',
        [subjectId, owner],
      );
      const episodes = await pool.query<{ episode_id: string }>(
        'SELECT episode_id FROM mio_drama_episode_subjects WHERE subject_id=$1 AND owner_id=$2',
        [subjectId, owner],
      );
      const primary = candidates.find((candidate) => candidate.id === subject.primary_candidate_id);
      return subjectView(subject, {
        primaryAssetId: primary?.asset_id ?? null,
        episodeIds: episodes.rows.map((row) => row.episode_id),
        candidates: candidates.map((candidate) => ({
          candidateId: candidate.id,
          assetId: candidate.asset_id,
          source: candidate.source,
          final: candidate.id === subject.primary_candidate_id,
          createdAt: candidate.created_at.toISOString(),
        })),
        referenceAssetIds: references.rows.map((row) => row.asset_id),
      });
    },

    async patchSubject(
      owner: string,
      subjectId: string,
      input: {
        baseRevision: string;
        name?: string;
        description?: string;
        fields?: Record<string, unknown>;
      },
    ) {
      return transaction(pool, async (client) => {
        const subjectRef = await requireSubject(client, owner, subjectId);
        await requireWritableProject(client, owner, subjectRef.project_id);
        const subject = await requireSubject(client, owner, subjectId, true);
        if (subject.revision !== input.baseRevision)
          throw new DramaRevisionConflict(subject.revision);
        try {
          const row = (
            await client.query<SubjectRow>(
              `UPDATE mio_drama_subjects SET name=coalesce($3,name),name_key=coalesce($4,name_key),
                 description=coalesce($5,description),fields=coalesce($6::jsonb,fields),
                 revision=revision+1,updated_at=clock_timestamp()
               WHERE id=$1 AND owner_id=$2 RETURNING ${subjectColumns}`,
              [
                subjectId,
                owner,
                input.name ?? null,
                input.name === undefined ? null : nameKey(input.name),
                input.description ?? null,
                input.fields === undefined ? null : JSON.stringify(input.fields),
              ],
            )
          ).rows[0]!;
          return subjectView(row);
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === '23505')
            throw new DramaError(HTTP_STATUS.CONFLICT, 'SUBJECT_NAME_CONFLICT');
          throw error;
        }
      });
    },

    async deleteSubject(owner: string, subjectId: string, input: { requestId: string }) {
      return writeOnce(
        pool,
        owner,
        'subject-delete',
        { ...input, subjectId },
        async (client) => {
          const subjectRef = await requireSubject(client, owner, subjectId);
          await requireWritableProject(client, owner, subjectRef.project_id);
          const candidates = await client.query<{ id: string; asset_id: string }>(
            'SELECT id,asset_id FROM mio_drama_subject_candidates WHERE subject_id=$1 AND owner_id=$2',
            [subjectId, owner],
          );
          const references = await client.query<{ asset_id: string }>(
            'SELECT asset_id FROM mio_drama_subject_references WHERE subject_id=$1 AND owner_id=$2',
            [subjectId, owner],
          );
          await lockAssets(client, owner, [
            ...candidates.rows.map((item) => item.asset_id),
            ...references.rows.map((item) => item.asset_id),
          ]);
          const subject = await requireSubject(client, owner, subjectId, true);
          for (const candidate of candidates.rows)
            await releaseReference(
              client,
              owner,
              candidate.asset_id,
              'drama-subject-candidate',
              subjectId,
              candidate.id,
            );
          if (subject.primary_candidate_id) {
            const primary = candidates.rows.find(
              (item) => item.id === subject.primary_candidate_id,
            );
            if (primary)
              await releaseReference(
                client,
                owner,
                primary.asset_id,
                'drama-subject-final',
                subjectId,
                'final',
              );
          }
          for (const reference of references.rows)
            await releaseReference(
              client,
              owner,
              reference.asset_id,
              'drama-subject-reference',
              subjectId,
              reference.asset_id,
            );
          await client.query('DELETE FROM mio_drama_subjects WHERE id=$1 AND owner_id=$2', [
            subjectId,
            owner,
          ]);
          return { deleted: true, subjectId };
        },
        { input, matches: (body) => body.subjectId === subjectId },
      );
    },

    async setEpisodeSubjects(
      owner: string,
      episodeId: string,
      input: { requestId: string; subjectIds: string[] },
    ) {
      return writeOnce(pool, owner, 'episode-subjects', { ...input, episodeId }, async (client) => {
        const episodeRef = await requireEpisode(client, owner, episodeId);
        await requireWritableProject(client, owner, episodeRef.project_id);
        const episode = await requireEpisode(client, owner, episodeId);
        for (const subjectId of input.subjectIds) {
          const subject = await requireSubject(client, owner, subjectId);
          if (subject.project_id !== episode.project_id)
            throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'SUBJECT_SCOPE_INVALID');
        }
        await client.query(
          'DELETE FROM mio_drama_episode_subjects WHERE episode_id=$1 AND owner_id=$2',
          [episodeId, owner],
        );
        for (const subjectId of input.subjectIds)
          await client.query(
            'INSERT INTO mio_drama_episode_subjects(episode_id,subject_id,owner_id) VALUES($1,$2,$3)',
            [episodeId, subjectId, owner],
          );
        return { episodeId, subjectIds: input.subjectIds };
      });
    },

    async listSubjectCandidates(owner: string, subjectId: string) {
      const { subject, candidates } = await candidateList(owner, subjectId);
      return {
        items: candidates.map((candidate) => ({
          candidateId: candidate.id,
          assetId: candidate.asset_id,
          source: candidate.source,
          final: candidate.id === subject.primary_candidate_id,
          createdAt: candidate.created_at.toISOString(),
        })),
      };
    },

    async addSubjectCandidate(
      owner: string,
      subjectId: string,
      input: { requestId: string; source: MediaSource },
    ) {
      return writeOnce(
        pool,
        owner,
        'subject-candidate-add',
        { ...input, subjectId },
        async (client) => {
          const subjectRef = await requireSubject(client, owner, subjectId);
          await requireWritableProject(client, owner, subjectRef.project_id);
          const selection = await resolveLockedSelection(client, owner, input.source);
          if (!selection.contentType.startsWith('image/'))
            throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'SUBJECT_MEDIA_TYPE_INVALID');
          await lockAsset(client, owner, selection.assetId);
          await requireSubject(client, owner, subjectId, true);
          const id = createId();
          const row = (
            await client.query<CandidateRow>(
              `INSERT INTO mio_drama_subject_candidates(id,subject_id,owner_id,asset_id,source)
             VALUES($1,$2,$3,$4,$5) RETURNING id,subject_id,asset_id,source,created_at`,
              [id, subjectId, owner, selection.assetId, mediaSourceKind(input.source)],
            )
          ).rows[0]!;
          await bindReference(
            client,
            owner,
            selection.assetId,
            'drama-subject-candidate',
            subjectId,
            id,
          );
          return {
            candidateId: row.id,
            assetId: row.asset_id,
            source: row.source,
            final: false,
            createdAt: row.created_at.toISOString(),
          };
        },
      );
    },

    async deleteSubjectCandidate(
      owner: string,
      subjectId: string,
      candidateId: string,
      input: { requestId: string },
    ) {
      return writeOnce(
        pool,
        owner,
        'subject-candidate-delete',
        { ...input, subjectId, candidateId },
        async (client) => {
          const subjectRef = await requireSubject(client, owner, subjectId);
          await requireWritableProject(client, owner, subjectRef.project_id);
          const candidateRef = (
            await client.query<CandidateRow>(
              'SELECT id,subject_id,asset_id,source,created_at FROM mio_drama_subject_candidates WHERE id=$1 AND subject_id=$2 AND owner_id=$3',
              [candidateId, subjectId, owner],
            )
          ).rows[0];
          if (!candidateRef) throw new DramaNotFound('CANDIDATE_NOT_FOUND');
          await lockAsset(client, owner, candidateRef.asset_id);
          const subject = await requireSubject(client, owner, subjectId, true);
          const candidate = (
            await client.query<CandidateRow>(
              'SELECT id,subject_id,asset_id,source,created_at FROM mio_drama_subject_candidates WHERE id=$1 AND subject_id=$2 AND owner_id=$3 FOR UPDATE',
              [candidateId, subjectId, owner],
            )
          ).rows[0];
          if (!candidate) throw new DramaNotFound('CANDIDATE_NOT_FOUND');
          await releaseReference(
            client,
            owner,
            candidate.asset_id,
            'drama-subject-candidate',
            subjectId,
            candidateId,
          );
          let clearedFinal = false;
          if (subject.primary_candidate_id === candidateId) {
            await releaseReference(
              client,
              owner,
              candidate.asset_id,
              'drama-subject-final',
              subjectId,
              'final',
            );
            await client.query(
              'UPDATE mio_drama_subjects SET primary_candidate_id=NULL,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2',
              [subjectId, owner],
            );
            clearedFinal = true;
          }
          await client.query(
            'DELETE FROM mio_drama_subject_candidates WHERE id=$1 AND owner_id=$2',
            [candidateId, owner],
          );
          return { deleted: true, candidateId, clearedFinal };
        },
      );
    },

    async setSubjectPrimary(
      owner: string,
      subjectId: string,
      input: { candidateId: string; baseRevision: string },
    ) {
      return transaction(pool, async (client) => {
        const subjectRef = await requireSubject(client, owner, subjectId);
        await requireWritableProject(client, owner, subjectRef.project_id);
        const candidateRef = (
          await client.query<CandidateRow>(
            'SELECT id,subject_id,asset_id,source,created_at FROM mio_drama_subject_candidates WHERE id=$1 AND subject_id=$2 AND owner_id=$3',
            [input.candidateId, subjectId, owner],
          )
        ).rows[0];
        if (!candidateRef) throw new DramaNotFound('CANDIDATE_NOT_FOUND');
        const assets = [candidateRef.asset_id];
        if (
          subjectRef.primary_candidate_id &&
          subjectRef.primary_candidate_id !== candidateRef.id
        ) {
          const previous = (
            await client.query<{ asset_id: string }>(
              'SELECT asset_id FROM mio_drama_subject_candidates WHERE id=$1 AND owner_id=$2',
              [subjectRef.primary_candidate_id, owner],
            )
          ).rows[0];
          if (previous) assets.push(previous.asset_id);
        }
        await lockAssets(client, owner, assets);
        const subject = await requireSubject(client, owner, subjectId, true);
        if (subject.revision !== input.baseRevision)
          throw new DramaRevisionConflict(subject.revision);
        const candidate = (
          await client.query<CandidateRow>(
            'SELECT id,subject_id,asset_id,source,created_at FROM mio_drama_subject_candidates WHERE id=$1 AND subject_id=$2 AND owner_id=$3 FOR UPDATE',
            [input.candidateId, subjectId, owner],
          )
        ).rows[0];
        if (!candidate) throw new DramaNotFound('CANDIDATE_NOT_FOUND');
        if (subject.primary_candidate_id && subject.primary_candidate_id !== candidate.id) {
          const previous = (
            await client.query<{ asset_id: string }>(
              'SELECT asset_id FROM mio_drama_subject_candidates WHERE id=$1 AND owner_id=$2',
              [subject.primary_candidate_id, owner],
            )
          ).rows[0];
          if (previous)
            await releaseReference(
              client,
              owner,
              previous.asset_id,
              'drama-subject-final',
              subjectId,
              'final',
            );
        }
        await client.query(
          'UPDATE mio_drama_subjects SET primary_candidate_id=$3,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2',
          [subjectId, owner, candidate.id],
        );
        await bindReference(
          client,
          owner,
          candidate.asset_id,
          'drama-subject-final',
          subjectId,
          'final',
        );
        const row = await requireSubject(client, owner, subjectId);
        return subjectView(row, { primaryAssetId: candidate.asset_id });
      });
    },

    async cancelSubjectPrimary(owner: string, subjectId: string, input: { baseRevision: string }) {
      return transaction(pool, async (client) => {
        const subjectRef = await requireSubject(client, owner, subjectId);
        await requireWritableProject(client, owner, subjectRef.project_id);
        if (subjectRef.primary_candidate_id) {
          const candidateRef = (
            await client.query<{ asset_id: string }>(
              'SELECT asset_id FROM mio_drama_subject_candidates WHERE id=$1 AND owner_id=$2',
              [subjectRef.primary_candidate_id, owner],
            )
          ).rows[0];
          if (candidateRef) await lockAsset(client, owner, candidateRef.asset_id);
        }
        const subject = await requireSubject(client, owner, subjectId, true);
        if (subject.revision !== input.baseRevision)
          throw new DramaRevisionConflict(subject.revision);
        if (!subject.primary_candidate_id) return subjectView(subject);
        const candidate = (
          await client.query<{ asset_id: string }>(
            'SELECT asset_id FROM mio_drama_subject_candidates WHERE id=$1 AND owner_id=$2',
            [subject.primary_candidate_id, owner],
          )
        ).rows[0];
        if (candidate)
          await releaseReference(
            client,
            owner,
            candidate.asset_id,
            'drama-subject-final',
            subjectId,
            'final',
          );
        await client.query(
          'UPDATE mio_drama_subjects SET primary_candidate_id=NULL,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2',
          [subjectId, owner],
        );
        return subjectView(await requireSubject(client, owner, subjectId), {
          primaryAssetId: null,
        });
      });
    },

    async setSubjectReferences(
      owner: string,
      subjectId: string,
      input: {
        baseRevision: string;
        items?: MediaSource[];
        assetIds?: string[];
        primaryAssetId?: string | null;
      },
    ) {
      return transaction(pool, async (client) => {
        const subjectRef = await requireSubject(client, owner, subjectId);
        await requireWritableProject(client, owner, subjectRef.project_id);
        if (!input.items === !input.assetIds)
          throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'REFERENCES_REQUIRED');
        const orderedSources = input.items
          ? [...input.items].sort((left, right) => sourceKey(left).localeCompare(sourceKey(right)))
          : undefined;
        const located = orderedSources
          ? await Promise.all(
              orderedSources.map((source) => locateSelectionSource(client, owner, source)),
            )
          : undefined;
        const assetIds = located
          ? [...new Set(located.map((selection) => selection.assetId))]
          : (input.assetIds ?? []);
        if (new Set(assetIds).size !== assetIds.length)
          throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'ASSET_IDS_INVALID');
        if (input.primaryAssetId && !assetIds.includes(input.primaryAssetId))
          throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'PRIMARY_REFERENCE_INVALID');
        if (input.assetIds)
          for (const assetId of assetIds)
            await requireProjectHeldAsset(client, owner, subjectRef.project_id, assetId);
        await lockAssets(client, owner, assetIds);
        if (orderedSources && located)
          for (const [index, source] of orderedSources.entries()) {
            const locked = await lockSelectionSource(client, owner, source);
            if (locked.assetId !== located[index]!.assetId)
              throw new DramaError(HTTP_STATUS.CONFLICT, 'SOURCE_CHANGED');
          }
        if (input.assetIds)
          for (const assetId of assetIds)
            await requireProjectHeldAsset(client, owner, subjectRef.project_id, assetId);
        const subject = await requireSubject(client, owner, subjectId, true);
        if (subject.revision !== input.baseRevision)
          throw new DramaRevisionConflict(subject.revision);
        for (const assetId of assetIds) {
          const existing = await client.query(
            `SELECT 1 FROM mio_library_references WHERE owner_id=$1 AND asset_id=$2 AND consumer_kind='drama-subject-reference'
             AND resource_id=$3::text AND position_key=$2::text`,
            [owner, assetId, subjectId],
          );
          if (!existing.rowCount)
            await bindReference(
              client,
              owner,
              assetId,
              'drama-subject-reference',
              subjectId,
              assetId,
            );
        }
        const existing = await client.query<{ asset_id: string }>(
          'SELECT asset_id FROM mio_drama_subject_references WHERE subject_id=$1 AND owner_id=$2',
          [subjectId, owner],
        );
        for (const row of existing.rows)
          if (!assetIds.includes(row.asset_id))
            await releaseReference(
              client,
              owner,
              row.asset_id,
              'drama-subject-reference',
              subjectId,
              row.asset_id,
            );
        await client.query(
          'DELETE FROM mio_drama_subject_references WHERE subject_id=$1 AND owner_id=$2',
          [subjectId, owner],
        );
        for (const [ordinal, assetId] of assetIds.entries())
          await client.query(
            'INSERT INTO mio_drama_subject_references(subject_id,owner_id,asset_id,ordinal) VALUES($1,$2,$3,$4)',
            [subjectId, owner, assetId, ordinal],
          );
        await client.query(
          'UPDATE mio_drama_subjects SET revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2',
          [subjectId, owner],
        );
        return {
          subjectId,
          referenceAssetIds: assetIds,
          primaryAssetId: input.primaryAssetId ?? null,
        };
      });
    },
  };
}

export type SubjectStore = ReturnType<typeof createSubjectStore>;
