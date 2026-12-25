import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { markHistorySourceDeleted, markHistorySourcesDeleted } from '../asset-library/history.ts';
import { handoffAssetBootstrap } from '../asset-library/references.ts';
import type { ExpectedReferenceMedia } from '../asset-library/references.ts';
import { compositionAssetIds } from './composition-model.ts';
import type {
  CompositionCopy,
  CompositionCreate,
  CompositionPatch,
  CompositionRow,
} from './composition-contracts.ts';
import { DramaError } from './contracts.ts';
import type { EpisodeRow } from './contracts.ts';
import { checkRevision, episodeColumns } from './database.ts';
import type { DramaDatabase } from './database.ts';
import { syncDramaReferences } from './references.ts';
import type { RevisionInput } from './script-contracts.ts';

export const compositionColumns = `id,owner_id AS "ownerId",project_id AS "projectId",episode_id AS "episodeId",
  revision,draft,created_at AS "createdAt",updated_at AS "updatedAt"`;
type CompositionSeed = Pick<CompositionRow, 'id' | 'episodeId' | 'draft'>;

export function compositionView(row: CompositionRow) {
  return {
    id: row.id,
    projectId: row.projectId,
    episodeId: row.episodeId,
    revision: row.revision,
    ...row.draft,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function compositionContext(projectId: string, compositionId: string) {
  return { contextType: 'drama_composition', projectId, contextId: compositionId };
}

export async function markEpisodeCompositionsDeleted(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  episodeIds: readonly string[],
) {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM mio_drama_compositions
      WHERE owner_id=$1 AND project_id=$2 AND episode_id=ANY($3::uuid[])
    UNION SELECT composition_id AS id FROM mio_drama_composition_renders
      WHERE owner_id=$1 AND project_id=$2 AND episode_id=ANY($3::uuid[])`,
    [ownerId, projectId, episodeIds],
  );
  await markHistorySourcesDeleted(
    client,
    ownerId,
    { contextType: 'drama_composition', projectId },
    rows.map(({ id }) => id),
  );
  // Preserve actively observed native work so a late history receipt can still be marked.
  await client.query(
    `DELETE FROM mio_drama_composition_renders WHERE owner_id=$1 AND project_id=$2
      AND episode_id=ANY($3::uuid[]) AND state IN ('succeeded','failed','conflicted')`,
    [ownerId, projectId, episodeIds],
  );
  // Keep the durable key while a private PUT may still settle. Its claimant will retire it via U1 GC.
  await client.query(
    `DELETE FROM mio_drama_exports WHERE owner_id=$1 AND project_id=$2
      AND episode_id=ANY($3::uuid[]) AND (prepared IS NULL OR state NOT IN ('running','unknown'))`,
    [ownerId, projectId, episodeIds],
  );
}

export async function keepComposition(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  seed: CompositionSeed,
) {
  const assetIds = compositionAssetIds(seed.draft);
  const expected: ExpectedReferenceMedia[] = seed.draft.libraryAssetIds.map((assetId) => ({
    assetId,
    mediaTypes: ['image', 'video', 'audio'],
  }));
  for (const item of seed.draft.timeline) {
    if (item.kind === 'subtitle') continue;
    expected.push(
      item.kind === 'audio'
        ? { assetId: item.assetId!, mediaTypes: ['audio', 'video'] }
        : { assetId: item.assetId!, mediaType: item.kind },
    );
  }
  await syncDramaReferences(
    client,
    ownerId,
    projectId,
    [{ position: { kind: 'composition', episodeId: seed.episodeId, id: seed.id }, assetIds }],
    expected,
  );
  await handoffAssetBootstrap(client, ownerId, assetIds);
}

export async function insertCompositions(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  drafts: readonly CompositionSeed[],
): Promise<CompositionRow[]> {
  if (drafts.length === 0) return [];
  return (
    await client.query<CompositionRow>(
      `INSERT INTO mio_drama_compositions(id,owner_id,project_id,episode_id,draft)
     SELECT id,$1,$2,"episodeId",draft
     FROM jsonb_to_recordset($3::jsonb) AS s(id uuid,"episodeId" uuid,draft jsonb)
     RETURNING ${compositionColumns}`,
      [ownerId, projectId, JSON.stringify(drafts)],
    )
  ).rows;
}

/** Each draft owns exactly the saved timeline and library shelf, independently of producer history. */
export class CompositionStore {
  readonly db: DramaDatabase;
  constructor(db: DramaDatabase) {
    this.db = db;
  }

  startEdit(ownerId: string, episodeId: string, input: RevisionInput) {
    return this.db.write(ownerId, (client) =>
      this.db.replay(
        client,
        ownerId,
        `start-edit:${episodeId}`,
        input.requestId,
        input,
        async () => {
          const episode = await this.db.episode(client, ownerId, episodeId);
          if (episode.status === 'editing' || episode.status === 'edited') return episode;
          checkRevision(episode.revision, input.baseRevision);
          const board = (
            await client.query<{ hasShots: boolean }>(
              `SELECT EXISTS(SELECT 1 FROM mio_drama_storyboard_sets v JOIN mio_drama_shots s ON s.set_id=v.id
            WHERE v.episode_id=$1 AND v.is_current) AS "hasShots"`,
              [episodeId],
            )
          ).rows[0]!;
          if (episode.status !== 'storyboarded' || !board.hasShots)
            throw new DramaError(HTTP_STATUS.CONFLICT, 'STORYBOARD_REQUIRED');
          await this.db.recordContentEdit(client, ownerId, episode.projectId);
          return (
            await client.query<EpisodeRow>(
              `UPDATE mio_drama_episodes SET status='editing',revision=revision+1 WHERE id=$1 RETURNING ${episodeColumns}`,
              [episodeId],
            )
          ).rows[0]!;
        },
      ),
    );
  }

  async load(
    client: Pick<PoolClient, 'query'>,
    ownerId: string,
    id: string,
    writing = false,
  ): Promise<CompositionRow> {
    const row = (
      await client.query<CompositionRow>(
        `SELECT ${compositionColumns} FROM mio_drama_compositions
       WHERE owner_id=$1 AND id=$2${writing ? ' FOR UPDATE' : ''}`,
        [ownerId, id],
      )
    ).rows[0];
    if (row === undefined) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'COMPOSITION_NOT_FOUND');
    if (writing) await this.db.project(client, ownerId, row.projectId, true);
    return row;
  }

  list(ownerId: string, episodeId: string) {
    return this.db.read(async (client) => {
      const episode = await this.db.findEpisode(client, ownerId, episodeId);
      if (!episode) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
      const { rows } = await client.query<CompositionRow>(
        `SELECT ${compositionColumns} FROM mio_drama_compositions
         WHERE owner_id=$1 AND episode_id=$2 ORDER BY created_at DESC,id DESC`,
        [ownerId, episodeId],
      );
      return { items: rows.map(compositionView) };
    });
  }

  async get(ownerId: string, id: string) {
    return compositionView(await this.load(this.db.pool, ownerId, id));
  }

  create(ownerId: string, episodeId: string, input: CompositionCreate) {
    return this.db.write(ownerId, (client) =>
      this.db.replay(
        client,
        ownerId,
        `compositions:${episodeId}`,
        input.requestId,
        input,
        async () => {
          const episode = await this.db.findEpisode(client, ownerId, episodeId, true);
          if (!episode) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
          const project = await this.db.project(client, ownerId, episode.projectId, true);
          if (episode.status !== 'editing' && episode.status !== 'edited')
            throw new DramaError(HTTP_STATUS.CONFLICT, 'EDITING_REQUIRED');
          const seed = {
            id: createId(),
            episodeId,
            draft: {
              name: input.name,
              resolution: input.resolution ?? '1080p',
              aspectRatio: input.aspectRatio ?? project.aspectRatio,
              timeline: [],
              libraryAssetIds: [],
              trackSettings: [],
              subtitleStyle: null,
            },
          };
          await this.db.recordContentEdit(client, ownerId, project.id);
          return compositionView(
            (await insertCompositions(client, ownerId, project.id, [seed]))[0]!,
          );
        },
      ),
    );
  }

  patch(ownerId: string, id: string, input: CompositionPatch) {
    return this.db.write(ownerId, (client) =>
      this.db.replay(client, ownerId, `composition:${id}`, input.requestId, input, async () => {
        const row = await this.load(client, ownerId, id, true);
        checkRevision(row.revision, input.baseRevision);
        const draft = { ...row.draft, ...input.fields };
        if (input.fields.timeline !== undefined || input.fields.libraryAssetIds !== undefined)
          await keepComposition(client, ownerId, row.projectId, { ...row, draft });
        const updated = (
          await client.query<CompositionRow>(
            `UPDATE mio_drama_compositions SET draft=$2,revision=revision+1,updated_at=clock_timestamp()
           WHERE id=$1 RETURNING ${compositionColumns}`,
            [id, JSON.stringify(draft)],
          )
        ).rows[0]!;
        await this.db.recordContentEdit(client, ownerId, row.projectId);
        return compositionView(updated);
      }),
    );
  }

  copy(ownerId: string, id: string, input: CompositionCopy) {
    return this.db.write(ownerId, (client) =>
      this.db.replay(
        client,
        ownerId,
        `composition-copy:${id}`,
        input.requestId,
        input,
        async () => {
          const row = await this.load(client, ownerId, id, true);
          checkRevision(row.revision, input.baseRevision);
          const seed = {
            id: createId(),
            episodeId: row.episodeId,
            draft: { ...row.draft, name: input.name ?? row.draft.name },
          };
          await keepComposition(client, ownerId, row.projectId, seed);
          await this.db.recordContentEdit(client, ownerId, row.projectId);
          return compositionView(
            (await insertCompositions(client, ownerId, row.projectId, [seed]))[0]!,
          );
        },
      ),
    );
  }

  remove(ownerId: string, id: string, input: RevisionInput) {
    return this.db.write(ownerId, (client) =>
      this.db.replay(
        client,
        ownerId,
        `composition-delete:${id}`,
        input.requestId,
        input,
        async () => {
          const row = await this.load(client, ownerId, id, true);
          checkRevision(row.revision, input.baseRevision);
          await syncDramaReferences(client, ownerId, row.projectId, [
            { position: { kind: 'composition', episodeId: row.episodeId, id }, assetIds: [] },
          ]);
          await markHistorySourceDeleted(client, ownerId, compositionContext(row.projectId, id));
          await client.query('DELETE FROM mio_drama_compositions WHERE owner_id=$1 AND id=$2', [
            ownerId,
            id,
          ]);
          await this.db.recordContentEdit(client, ownerId, row.projectId);
          return { id, deleted: true as const };
        },
      ),
    );
  }
}
