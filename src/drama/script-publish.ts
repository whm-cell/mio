import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import type { PoolClient } from 'pg';
import { DramaError } from './contracts.ts';
import type { EpisodeRow } from './contracts.ts';
import { episodeColumns } from './database.ts';
import { businessHolderType } from '../asset-library/references.ts';
import { releaseEpisodeReferences } from './references.ts';
import { markEpisodeShotsDeleted } from './storyboard-references.ts';
import { markEpisodeCompositionsDeleted } from './composition-store.ts';
import type { PublishInput } from './script-contracts.ts';
import type { ScriptWorkspace } from './script-workspace.ts';

/** D1 downstream seam: progressed episodes and all nine holder positions are protected. */
async function removeEpisodes(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  removed: readonly EpisodeRow[],
  policy: PublishInput['impactPolicy'],
) {
  if (removed.length === 0) return;
  const removedIds = removed.map(({ id }) => id);
  const holds = await client.query<{ id: string }>(
    `SELECT DISTINCT split_part(holder_id,'/',2) AS id FROM mio_asset_holders
    WHERE owner_id=$1 AND holder_type=$2 AND split_part(holder_id,'/',1)='episode' AND split_part(holder_id,'/',2)=ANY($3::text[])`,
    [ownerId, businessHolderType({ type: 'drama_project', id: projectId }), removedIds],
  );
  if (
    policy === 'preserve_downstream' &&
    (holds.rowCount !== 0 ||
      removed.some((episode) => episode.status !== 'draft' && episode.status !== 'scripted'))
  )
    throw new DramaError(HTTP_STATUS.CONFLICT, 'STRUCTURE_DOWNSTREAM_CONFLICT');
  for (const episode of removed)
    await releaseEpisodeReferences(client, ownerId, projectId, episode.id);
  await markEpisodeShotsDeleted(client, ownerId, projectId, removedIds);
  await markEpisodeCompositionsDeleted(client, ownerId, projectId, removedIds);
  await client.query('DELETE FROM mio_drama_episodes WHERE project_id=$1 AND id=ANY($2::uuid[])', [
    projectId,
    removedIds,
  ]);
}

export function publishStructure(
  store: ScriptWorkspace,
  ownerId: string,
  projectId: string,
  input: PublishInput,
) {
  const { db } = store;
  return db.write(ownerId, (client) =>
    db.replay(client, ownerId, `publish:${projectId}`, input.requestId, input, async () => {
      const workspace = await store.lock(client, ownerId, projectId, input.baseRevision);
      if (workspace.stage !== 'structured')
        throw new DramaError(HTTP_STATUS.CONFLICT, 'STRUCTURE_REQUIRED');
      const structure = await store.requireStructure(client, projectId);
      const episodes = (
        await client.query<EpisodeRow>(
          `SELECT ${episodeColumns} FROM mio_drama_episodes WHERE project_id=$1 ORDER BY episode_number,id FOR UPDATE`,
          [projectId],
        )
      ).rows;
      const ids = new Set(structure.data.items.map((item) => item.itemId));
      await removeEpisodes(
        client,
        ownerId,
        projectId,
        episodes.filter((episode) => episode.itemId === null || !ids.has(episode.itemId)),
        input.impactPolicy,
      );
      const existing = new Map(episodes.map((episode) => [episode.itemId, episode]));
      // Move old positive numbers out of the API's 1..100000 range before swapping order.
      await client.query(
        'UPDATE mio_drama_episodes SET episode_number=episode_number+100000 WHERE project_id=$1',
        [projectId],
      );
      const published = structure.data.items.map((item, index) => ({
        ...item,
        id: existing.get(item.itemId)?.id ?? createId(),
        episodeNumber: index + 1,
      }));
      await client.query(
        `INSERT INTO mio_drama_episodes(id,owner_id,project_id,episode_number,title,summary,text,item_id,status)
      SELECT e.id,$1,$2,e."episodeNumber",e.title,e.summary,e.text,e."itemId",'scripted'
      FROM jsonb_to_recordset($3::jsonb) AS e(id uuid,"episodeNumber" integer,title text,summary text,text text,"itemId" uuid)
      ON CONFLICT(id) DO UPDATE SET episode_number=EXCLUDED.episode_number,title=EXCLUDED.title,summary=EXCLUDED.summary,text=EXCLUDED.text,
        status=CASE WHEN mio_drama_episodes.status='draft' THEN 'scripted' ELSE mio_drama_episodes.status END,revision=mio_drama_episodes.revision+1`,
        [ownerId, projectId, JSON.stringify(published)],
      );
      await db.recordContentEdit(client, ownerId, projectId);
      return store.save(client, ownerId, projectId, {
        text: workspace.text,
        stage: 'published',
        source: 'publish',
        structure: structure.data,
        publish: true,
      });
    }),
  );
}
