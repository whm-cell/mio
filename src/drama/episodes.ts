import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type { EpisodeCreate, EpisodePatch, EpisodeRow, ScriptInput } from './contracts.ts';
import type { DramaDatabase, PoolClient } from './database.ts';
import { checkRevision, episodeColumns } from './database.ts';
import { releaseEpisodeReferences } from './references.ts';
import { markEpisodeShotsDeleted } from './storyboard-references.ts';
import { markEpisodeCompositionsDeleted } from './composition-store.ts';

const stages = ['draft', 'scripted', 'extracted', 'storyboarded', 'editing', 'edited'] as const;

export class EpisodeStore {
  private readonly db: DramaDatabase;
  constructor(db: DramaDatabase) {
    this.db = db;
  }

  async list(ownerId: string, projectId: string) {
    await this.db.project(this.db.pool, ownerId, projectId);
    return {
      items: (
        await this.db.pool.query<EpisodeRow>(
          `SELECT ${episodeColumns} FROM mio_drama_episodes
      WHERE owner_id=$1 AND project_id=$2 ORDER BY episode_number,id`,
          [ownerId, projectId],
        )
      ).rows,
    };
  }

  create(ownerId: string, projectId: string, input: EpisodeCreate) {
    return this.db.write(ownerId, (client) =>
      this.db.replay(client, ownerId, `episodes:${projectId}`, input.requestId, input, async () => {
        await this.db.project(client, ownerId, projectId, true);
        await this.db.recordContentEdit(client, ownerId, projectId);
        return (
          await client.query<EpisodeRow>(
            `INSERT INTO mio_drama_episodes(owner_id,project_id,episode_number,title,summary)
        VALUES($1,$2,$3,$4,$5) RETURNING ${episodeColumns}`,
            [ownerId, projectId, input.episodeNumber, input.title, input.summary],
          )
        ).rows[0]!;
      }),
    );
  }

  patch(ownerId: string, id: string, input: EpisodePatch) {
    return this.db.write(ownerId, async (client) => {
      const episode = await this.db.episode(client, ownerId, id);
      checkRevision(episode.revision, input.baseRevision);
      if (input.status !== undefined && input.status !== episode.status) {
        const previous = stages.indexOf(episode.status);
        const next = stages.indexOf(input.status);
        // Reaching editing (or skipping across it) requires the dedicated composition endpoint.
        if (next !== previous + 1 || input.status === 'editing')
          throw new DramaError(HTTP_STATUS.CONFLICT, 'EPISODE_STATUS_CONFLICT');
        if (input.status === 'scripted' && episode.text.trim().length === 0)
          throw new DramaError(HTTP_STATUS.CONFLICT, 'SCRIPT_REQUIRED');
      }
      const fields = { ...episode, ...input };
      await this.db.recordContentEdit(client, ownerId, episode.projectId);
      return (
        await client.query<EpisodeRow>(
          `UPDATE mio_drama_episodes SET episode_number=$3,title=$4,summary=$5,
        status=$6,revision=revision+1 WHERE owner_id=$1 AND id=$2 RETURNING ${episodeColumns}`,
          [ownerId, id, fields.episodeNumber, fields.title, fields.summary, fields.status],
        )
      ).rows[0]!;
    });
  }

  remove(ownerId: string, id: string, baseRevision: number) {
    return this.db.write(ownerId, async (client) => {
      const episode = await this.db.episode(client, ownerId, id);
      checkRevision(episode.revision, baseRevision);
      await releaseEpisodeReferences(client, ownerId, episode.projectId, id);
      await markEpisodeShotsDeleted(client, ownerId, episode.projectId, [id]);
      await markEpisodeCompositionsDeleted(client, ownerId, episode.projectId, [id]);
      await client.query('DELETE FROM mio_drama_episodes WHERE owner_id=$1 AND id=$2', [
        ownerId,
        id,
      ]);
      await this.db.recordContentEdit(client, ownerId, episode.projectId);
      return { id, deleted: true };
    });
  }

  script(ownerId: string, id: string, input: ScriptInput) {
    return this.db.write(ownerId, (client) =>
      this.db.replay(client, ownerId, `script:${id}`, input.requestId, input, async () => {
        const episode = await this.db.episode(client, ownerId, id);
        checkRevision(episode.revision, input.baseRevision);
        await this.db.recordContentEdit(client, ownerId, episode.projectId);
        return writeEpisodeScript(client, ownerId, id, input.text);
      }),
    );
  }
}

export async function writeEpisodeScript(
  client: PoolClient,
  ownerId: string,
  id: string,
  text: string,
) {
  return (
    await client.query<EpisodeRow>(
      `UPDATE mio_drama_episodes SET text=$3,
       status=CASE WHEN status='draft' AND $4 THEN 'scripted' ELSE status END,
       revision=revision+1 WHERE owner_id=$1 AND id=$2 RETURNING ${episodeColumns}`,
      [ownerId, id, text, text.trim().length > 0],
    )
  ).rows[0]!;
}
