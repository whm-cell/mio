import { createId } from '@mio/foundation/identifiers';
import type { PoolClient } from 'pg';
import type { MediaType } from '../asset-library/contracts.ts';
import type { CopySnapshot, ProjectRow } from './contracts.ts';
import {
  latestShotSpeechClips,
  projectMediaSubjects,
  shotMediaDialogues,
} from './shot-media-plan.ts';
import { publicDialogues } from './storyboard-contracts.ts';
import type {
  ShotAudioClipRow,
  ShotCandidate,
  ShotRow,
  StoryboardSetRow,
} from './storyboard-contracts.ts';
import {
  insertShotRows,
  insertStoryboardSets,
  shotSelect,
  storyboardSetColumns,
} from './storyboard-persistence.ts';
import type { ShotSeed, StoryboardSetSeed } from './storyboard-persistence.ts';
import { shotAudioColumns, shotCandidateColumns } from './storyboard-store.ts';
import { creationAssets, mapShotReferences } from './storyboard-references.ts';
import type { ShotIdentity } from './storyboard-references.ts';
import { syncDramaReferences } from './references.ts';

interface CopiedShotMedia {
  readonly candidates: readonly ShotCandidate[];
  readonly clips: readonly ShotAudioClipRow[];
}

export interface StoryboardCopySnapshot {
  readonly sets: readonly StoryboardSetSeed[];
  readonly shots: readonly ShotSeed[];
  // Previously admitted D2b copies lack the D4 media collections.
  readonly media?: CopiedShotMedia;
}

export async function copiedShotMedia(
  client: PoolClient,
  shots: readonly ShotRow[],
  shotIds: ReadonlyMap<string, string>,
  selection: 'adopted' | 'all' = 'adopted',
) {
  const selected =
    selection === 'all'
      ? [...shotIds.keys()]
      : shots.flatMap(({ finalImageCandidateId, finalVideoCandidateId }) =>
          [finalImageCandidateId, finalVideoCandidateId].filter((id) => id !== null),
        );
  const candidates = (
    await client.query<ShotCandidate>(
      `SELECT ${shotCandidateColumns} FROM mio_drama_shot_candidates WHERE ${selection === 'all' ? 'shot_id' : 'id'}=ANY($1::uuid[])`,
      [selected],
    )
  ).rows;
  const clips = (
    await client.query<ShotAudioClipRow>(
      `SELECT ${shotAudioColumns} FROM mio_drama_shot_audio_clips clip
      WHERE clip.shot_id=ANY($1::uuid[]) ORDER BY clip.shot_id,clip.dialogue_index,clip.id`,
      [shots.map(({ id }) => id)],
    )
  ).rows;
  const candidateIds = new Map(candidates.map(({ id }) => [id, createId()]));
  const media: CopiedShotMedia = {
    candidates: candidates.map((candidate) => ({
      ...candidate,
      id: candidateIds.get(candidate.id)!,
      shotId: shotIds.get(candidate.shotId)!,
      taskId: null,
      outputIndex: null,
    })),
    clips: clips.map((clip) => ({
      ...clip,
      id: createId(),
      shotId: shotIds.get(clip.shotId)!,
      taskId: null,
      outputIndex: null,
    })),
  };
  return { ...media, candidateIds };
}

export async function insertCopiedShotMedia(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  media: CopiedShotMedia,
): Promise<void> {
  if (media.candidates.length !== 0)
    await client.query(
      `INSERT INTO mio_drama_shot_candidates(id,owner_id,project_id,shot_id,asset_id,media_type,
        source,display_prompt,generation_snapshot)
      SELECT id,$1,$2,"shotId","assetId","mediaType",source,"displayPrompt",generation
      FROM jsonb_to_recordset($3::jsonb) AS c(id uuid,"shotId" uuid,"assetId" uuid,"mediaType" text,source text,"displayPrompt" text,generation jsonb)`,
      [ownerId, projectId, JSON.stringify(media.candidates)],
    );
  if (media.clips.length !== 0)
    await client.query(
      `INSERT INTO mio_drama_shot_audio_clips(id,owner_id,project_id,shot_id,asset_id,
        dialogue_index,voice_ref,transcript,duration_ms,speed,dialogue_speed)
      SELECT id,$1,$2,"shotId","assetId","dialogueIndex","voiceRef",transcript,"durationMs",speed,"dialogueSpeed"
      FROM jsonb_to_recordset($3::jsonb) AS c(id uuid,"shotId" uuid,"assetId" uuid,"dialogueIndex" integer,
        "voiceRef" uuid,transcript text,"durationMs" integer,speed double precision,"dialogueSpeed" double precision)`,
      [ownerId, projectId, JSON.stringify(media.clips)],
    );
}

function shotCandidateAssets(candidates: readonly ShotCandidate[]) {
  const media = new Map<string, MediaType>();
  for (const candidate of candidates) {
    media.set(candidate.assetId, candidate.mediaType);
    for (const ref of candidate.generation?.references ?? []) {
      if ('assetId' in ref) media.set(ref.assetId, 'mediaType' in ref ? ref.mediaType : 'image');
    }
  }
  return Array.from(media, ([assetId, mediaType]) => ({ assetId, mediaType }));
}

export function syncCopiedShotMedia(
  client: PoolClient,
  ownerId: string,
  shot: ShotIdentity,
  media: CopiedShotMedia,
): Promise<void> {
  const assets = shotCandidateAssets(media.candidates);
  return syncDramaReferences(
    client,
    ownerId,
    shot.projectId,
    [
      {
        position: { kind: 'shot-candidate', id: shot.id, episodeId: shot.episodeId },
        assetIds: assets.map(({ assetId }) => assetId),
      },
      {
        position: { kind: 'shot-audio', id: shot.id, episodeId: shot.episodeId },
        assetIds: media.clips.map(({ assetId }) => assetId),
      },
    ],
    [...assets, ...media.clips.map(({ assetId }) => ({ assetId, mediaType: 'audio' as const }))],
  );
}

// A video snapshot can contain the author's certified portrait ID. Use only the
// underlying image held by that owner. A remote-only portrait has no local file.
async function independentCandidates(
  client: PoolClient,
  ownerId: string,
  candidates: readonly ShotCandidate[],
) {
  const materials = new Set<string>();
  for (const candidate of candidates)
    for (const ref of candidate.generation?.references ?? [])
      if ('materialId' in ref) materials.add(ref.materialId);
  if (materials.size === 0) return candidates;
  const { rows } = await client.query<{ materialId: string; assetId: string }>(
    `SELECT holder_id AS "materialId", asset_id AS "assetId" FROM mio_asset_holders
 WHERE owner_id=$1 AND holder_type='material' AND holder_id=ANY($2::text[])`,
    [ownerId, [...materials]],
  );
  const images = new Map(rows.map(({ materialId, assetId }) => [materialId, assetId]));
  return candidates.map((candidate) => {
    const { generation } = candidate;
    if (!generation || !('mediaType' in generation)) return candidate;
    const references = generation.references.flatMap((ref) => {
      if ('assetId' in ref) return [ref];
      const { materialId, ...fields } = ref;
      const assetId = images.get(materialId);
      return assetId === undefined ? [] : [{ ...fields, assetId }];
    });
    return { ...candidate, generation: { ...generation, references } };
  });
}

export async function snapshotStoryboards(
  client: PoolClient,
  project: ProjectRow,
  episodeIds: ReadonlyMap<string, string>,
  sourceIds: ReadonlyMap<string, string>,
  subjectIds: ReadonlyMap<string, string>,
  selection: 'adopted' | 'all',
) {
  const { ownerId, id: projectId } = project;
  const originalSets = (
    await client.query<StoryboardSetRow>(
      `SELECT ${storyboardSetColumns} FROM mio_drama_storyboard_sets
      WHERE owner_id=$1 AND project_id=$2 AND is_current ORDER BY episode_id`,
      [ownerId, projectId],
    )
  ).rows;
  if (originalSets.length === 0)
    return {
      storyboard: { sets: [], shots: [] },
      episodesWithStoryboards: new Set<string>(),
      references: [],
    };
  const originalShots = (
    await client.query<ShotRow>(
      `${shotSelect} WHERE s.set_id=ANY($1::uuid[]) ORDER BY s.set_id,s.sort_order`,
      [originalSets.map(({ id }) => id)],
    )
  ).rows;
  const setIds = new Map(originalSets.map(({ id }) => [id, createId()]));
  const shotIds = new Map(originalShots.map(({ id }) => [id, createId()]));
  const { candidateIds, candidates, clips } = await copiedShotMedia(
    client,
    originalShots,
    shotIds,
    selection,
  );
  const media = {
    clips,
    candidates:
      selection === 'all' ? await independentCandidates(client, ownerId, candidates) : candidates,
  };
  // Select with the source task timestamps and effective voices before either is discarded.
  const speech =
    selection === 'all' && clips.length
      ? await latestShotSpeechClips(
          client,
          project,
          shotMediaDialogues(originalShots, project, await projectMediaSubjects(client, project)),
          'export',
        )
      : undefined;
  const sets = originalSets.map((set) => ({
    id: setIds.get(set.id)!,
    episodeId: episodeIds.get(set.episodeId)!,
    sourceId: set.sourceId === null ? null : sourceIds.get(set.sourceId)!,
    version: 1,
  }));
  const shots = originalShots.map((shot) => {
    const fields = mapShotReferences(shot, (id) => subjectIds.get(id));
    const current = speech?.get(shot.id);
    const dialogues =
      selection === 'adopted'
        ? fields.dialogues
        : publicDialogues(fields.dialogues).map((line, index) => {
            const frozenAudioAssetId = current?.get(index)?.assetId;
            return frozenAudioAssetId === undefined ? line : { ...line, frozenAudioAssetId };
          });
    return {
      ...fields,
      dialogues,
      id: shotIds.get(shot.id)!,
      setId: setIds.get(shot.setId)!,
      sortOrder: shot.sortOrder,
      finalImageCandidateId: candidateIds.get(shot.finalImageCandidateId ?? '') ?? null,
      finalVideoCandidateId: candidateIds.get(shot.finalVideoCandidateId ?? '') ?? null,
    };
  });
  const episodesByShot = new Map(
    originalShots.map((shot) => [shotIds.get(shot.id)!, episodeIds.get(shot.episodeId)!]),
  );
  const references: CopySnapshot['references'][number][] = [];
  for (const shot of shots) {
    const positionId = 'episode/' + episodesByShot.get(shot.id) + '/creation-form/' + shot.id;
    for (const { assetId } of creationAssets(shot.creationForm))
      references.push({ positionId, assetId });
  }
  for (const [shotId, candidates] of Map.groupBy(
    media.candidates,
    (candidate) => candidate.shotId,
  )) {
    const positionId = 'episode/' + episodesByShot.get(shotId) + '/shot-candidate/' + shotId;
    for (const { assetId } of shotCandidateAssets(candidates))
      references.push({ positionId, assetId });
  }
  for (const { shotId, assetId } of media.clips)
    references.push({
      positionId: 'episode/' + episodesByShot.get(shotId) + '/shot-audio/' + shotId,
      assetId,
    });
  return {
    storyboard: { sets, shots, media } satisfies StoryboardCopySnapshot,
    episodesWithStoryboards: new Set(originalSets.map(({ episodeId }) => episodeId)),
    references,
  };
}

export async function copyStoryboards(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  snapshot: StoryboardCopySnapshot,
): Promise<void> {
  if (snapshot.sets.length === 0) return;
  await insertStoryboardSets(client, ownerId, projectId, snapshot.sets);
  await insertShotRows(client, ownerId, projectId, snapshot.shots);
  if (snapshot.media !== undefined)
    await insertCopiedShotMedia(client, ownerId, projectId, snapshot.media);
}
