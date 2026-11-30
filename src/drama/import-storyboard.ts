import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DramaError } from './contracts.ts';
import type { EpisodeRow } from './contracts.ts';
import { episodeColumns } from './database.ts';
import type { ImportedEpisode, ImportedShot } from './imports/index.ts';
import type { ScriptStructure, StructureItem, StructureRow } from './script-contracts.ts';
import { structureFitsBudget } from './structure-limits.ts';

interface StoryboardSetRow {
  readonly id: string;
  readonly episodeId: string;
  readonly sourceId: string | null;
  readonly version: number;
}

interface StoryboardShotRow extends ImportedShot {
  readonly id: string;
  readonly setId: string;
  readonly sortOrder: number;
}

const storyboardSetColumns = 'id,episode_id AS "episodeId",source_id AS "sourceId",version';
const shotColumns = `id,set_id AS "setId",sort_order AS "sortOrder",shot_number AS "shotNumber",
  description,framing,camera_motion AS "cameraMotion",angle,composition,lighting,
  ambient_sound AS "ambientSound",dialogues,duration_seconds AS "durationSeconds"`;

interface WorkbookEpisode extends StructureItem {
  readonly id: string;
  readonly episodeNumber: number;
  readonly shots: readonly ImportedShot[];
}

function episodeText(shots: readonly ImportedShot[]): string {
  return shots
    .map((shot) =>
      [
        shot.description,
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
    worldbuilding: previous?.worldbuilding ?? '',
    scriptDesign: previous?.scriptDesign ?? '',
    subjects: previous?.subjects ?? [],
    items: [
      ...importedEpisodes.map(({ itemId, title, summary, text }) => ({
        itemId,
        title,
        summary,
        text,
      })),
      ...retained,
    ],
  };
  if (structure.items.length > 10)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'STRUCTURE_EPISODE_LIMIT');
  if (!structureFitsBudget(structure))
    throw new DramaError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'IMPORT_TOO_LARGE');
  return { structure, importedEpisodes };
}

async function insertSetsAndShots(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  sets: readonly StoryboardSetRow[],
  shots: readonly StoryboardShotRow[],
): Promise<void> {
  if (sets.length === 0) return;
  await client.query(
    `INSERT INTO mio_drama_storyboard_sets(id,owner_id,project_id,episode_id,source_id,version)
    SELECT id,$1,$2,"episodeId","sourceId",version
    FROM jsonb_to_recordset($3::jsonb) AS v(id uuid,"episodeId" uuid,"sourceId" uuid,version integer)`,
    [ownerId, projectId, JSON.stringify(sets)],
  );
  await client.query(
    `INSERT INTO mio_drama_shots(id,owner_id,project_id,set_id,sort_order,shot_number,description,
      framing,camera_motion,angle,composition,lighting,ambient_sound,dialogues,duration_seconds)
    SELECT id,$1,$2,"setId","sortOrder","shotNumber",description,framing,"cameraMotion",angle,
      composition,lighting,"ambientSound",dialogues,"durationSeconds"
    FROM jsonb_to_recordset($3::jsonb) AS s(id uuid,"setId" uuid,"sortOrder" integer,
      "shotNumber" integer,description text,framing text,"cameraMotion" text,angle text,
      composition text,lighting text,"ambientSound" text,dialogues jsonb,"durationSeconds" integer)`,
    [ownerId, projectId, JSON.stringify(shots)],
  );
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
  const nextVersions = await client.query<{ episodeId: string; version: number }>(
    `SELECT id AS "episodeId",COALESCE((
      SELECT version FROM mio_drama_storyboard_sets WHERE episode_id=requested.id
      ORDER BY version DESC LIMIT 1
    ),0)+1 AS version FROM unnest($1::uuid[]) AS requested(id)`,
    [episodeIds],
  );
  const versions = new Map(nextVersions.rows.map((row) => [row.episodeId, row.version]));
  const sets = episodeIds.map((episodeId) => ({
    id: createId(),
    episodeId,
    sourceId,
    version: versions.get(episodeId)!,
  }));
  await client.query(
    'UPDATE mio_drama_storyboard_sets SET is_current=false WHERE episode_id=ANY($1::uuid[]) AND is_current',
    [episodeIds],
  );
  await insertSetsAndShots(
    client,
    ownerId,
    projectId,
    sets,
    importedEpisodes.flatMap((episode, index) =>
      episode.shots.map((shot, sortOrder) => ({
        ...shot,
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

export interface StoryboardCopySnapshot {
  readonly sets: readonly StoryboardSetRow[];
  readonly shots: readonly StoryboardShotRow[];
}

export async function snapshotStoryboards(client: PoolClient, ownerId: string, projectId: string) {
  const sets = (
    await client.query<StoryboardSetRow>(
      `SELECT ${storyboardSetColumns} FROM mio_drama_storyboard_sets
      WHERE owner_id=$1 AND project_id=$2 AND is_current ORDER BY episode_id`,
      [ownerId, projectId],
    )
  ).rows;
  const shots =
    sets.length === 0
      ? []
      : (
          await client.query<StoryboardShotRow>(
            `SELECT ${shotColumns} FROM mio_drama_shots
          WHERE set_id=ANY($1::uuid[]) ORDER BY set_id,sort_order`,
            [sets.map((set) => set.id)],
          )
        ).rows;
  return { sets, shots } satisfies StoryboardCopySnapshot;
}

export function copyStoryboards(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  snapshot: StoryboardCopySnapshot,
): Promise<void> {
  return insertSetsAndShots(client, ownerId, projectId, snapshot.sets, snapshot.shots);
}
