import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type { EpisodeRow } from './contracts.ts';
import { episodeColumns } from './database.ts';
import type { ImportedEpisode, WorkbookShot } from './imports/index.ts';
import { workbookShotFields } from './imports/index.ts';
import { emptyEpisodeDetails, emptyScriptDesign, MAX_DRAMA_EPISODES } from './script-contracts.ts';
import type { ScriptStructure, StructureItem, StructureRow } from './script-contracts.ts';
import { structureFitsBudget } from './structure-limits.ts';
import { insertShotRows, insertStoryboardSets } from './storyboard-persistence.ts';

interface WorkbookEpisode extends Pick<StructureItem, 'itemId' | 'title' | 'summary' | 'text'> {
  readonly id: string;
  readonly episodeNumber: number;
  readonly shots: readonly WorkbookShot[];
}

function episodeText(shots: readonly WorkbookShot[]): string {
  return shots
    .map((shot) =>
      [
        shot.description,
        ...Object.entries(shot.subjects).map(([kind, names]) => `${kind}：${names}`),
        ...shot.dialogues.map((dialogue) => `${dialogue.speaker}：${dialogue.text}`),
      ].join('\n'),
    )
    .join('\n\n');
}

function buildStructure(
  current: StructureRow | null,
  episodes: readonly EpisodeRow[],
  imported: readonly ImportedEpisode[],
) {
  const byNumber = new Map(episodes.map((episode) => [episode.episodeNumber, episode]));
  const importedEpisodes: WorkbookEpisode[] = imported.map((episode) => {
    const prior = byNumber.get(episode.episodeNumber);
    return {
      ...episode,
      itemId: prior?.itemId ?? createId(),
      id: prior?.id ?? createId(),
      summary: prior?.summary ?? '',
      text: episodeText(episode.shots),
    };
  });
  const replaced = new Set(importedEpisodes.map((episode) => episode.itemId));
  const existingIds = new Set(episodes.map((episode) => episode.itemId));
  const previous = current?.publishedData ?? current?.data;
  const retained = (current?.publishedData?.items ?? []).filter(
    (item) => existingIds.has(item.itemId) && !replaced.has(item.itemId),
  );
  const structure: ScriptStructure = {
    schema: 'mio.drama.structure.v1',
    scriptDesign: previous?.scriptDesign ?? emptyScriptDesign,
    subjects: previous?.subjects ?? [],
    items: [
      ...importedEpisodes.map(({ itemId, title, summary, text }) => ({
        itemId,
        title,
        ...emptyEpisodeDetails,
        summary,
        text,
      })),
      ...retained,
    ],
  };
  if (structure.items.length > MAX_DRAMA_EPISODES)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'STRUCTURE_EPISODE_LIMIT');
  if (!structureFitsBudget(structure))
    throw new DramaError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'IMPORT_TOO_LARGE');
  return { structure, importedEpisodes };
}

/** Project lock serializes this publication with editing, deletion and other imports. */
export async function publishStoryboardWorkbook(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  sourceId: string,
  current: StructureRow | null,
  imported: readonly ImportedEpisode[],
) {
  const existing = (
    await client.query<EpisodeRow>(
      `SELECT ${episodeColumns} FROM mio_drama_episodes
      WHERE project_id=$1 AND (episode_number=ANY($2::integer[]) OR item_id=ANY($3::uuid[]))
      ORDER BY id FOR UPDATE`,
      [
        projectId,
        imported.map((episode) => episode.episodeNumber),
        current?.publishedData?.items.map((item) => item.itemId) ?? [],
      ],
    )
  ).rows;
  const { structure, importedEpisodes } = buildStructure(current, existing, imported);
  const episodeIds = importedEpisodes.map((episode) => episode.id);
  await client.query(
    `INSERT INTO mio_drama_episodes(id,owner_id,project_id,episode_number,title,summary,text,item_id,status)
    SELECT id,$1,$2,"episodeNumber",title,summary,text,"itemId",'storyboarded'
    FROM jsonb_to_recordset($3::jsonb) AS e(id uuid,"episodeNumber" integer,title text,summary text,text text,"itemId" uuid)
    ON CONFLICT(id) DO UPDATE SET title=EXCLUDED.title,text=EXCLUDED.text,item_id=EXCLUDED.item_id,
      status=CASE WHEN mio_drama_episodes.status IN ('editing','edited') THEN mio_drama_episodes.status ELSE 'storyboarded' END,
      revision=mio_drama_episodes.revision+1`,
    [
      ownerId,
      projectId,
      JSON.stringify(
        importedEpisodes.map(({ id, episodeNumber, title, summary, text, itemId }) => ({
          id,
          episodeNumber,
          title,
          summary,
          text,
          itemId,
        })),
      ),
    ],
  );
  const nextVersions = await client.query<{ episodeId: string; version: number; revision: number }>(
    `SELECT id AS "episodeId",COALESCE((
      SELECT version FROM mio_drama_storyboard_sets WHERE episode_id=requested.id
      ORDER BY version DESC LIMIT 1
    ),0)+1 AS version,COALESCE((
      SELECT revision FROM mio_drama_storyboard_sets WHERE episode_id=requested.id AND is_current
    ),0)+1 AS revision FROM unnest($1::uuid[]) AS requested(id)`,
    [episodeIds],
  );
  const versions = new Map(nextVersions.rows.map((row) => [row.episodeId, row]));
  const sets = episodeIds.map((episodeId) => ({
    id: createId(),
    episodeId,
    sourceId,
    version: versions.get(episodeId)!.version,
    revision: versions.get(episodeId)!.revision,
  }));
  await client.query(
    'UPDATE mio_drama_storyboard_sets SET is_current=false WHERE episode_id=ANY($1::uuid[]) AND is_current',
    [episodeIds],
  );
  await insertStoryboardSets(client, ownerId, projectId, sets);
  await insertShotRows(
    client,
    ownerId,
    projectId,
    importedEpisodes.flatMap((episode, index) =>
      episode.shots.map((shot, sortOrder) => ({
        ...workbookShotFields(shot),
        id: createId(),
        setId: sets[index]!.id,
        sortOrder,
      })),
    ),
  );
  return {
    structure,
    episodes: importedEpisodes.map((episode, index) => ({
      episodeId: episode.id,
      episodeNumber: episode.episodeNumber,
      title: episode.title,
      storyboardSetId: sets[index]!.id,
      version: sets[index]!.version,
      shotCount: episode.shots.length,
    })),
  };
}
