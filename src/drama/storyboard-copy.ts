import { createId } from '@mio/foundation/identifiers';
import type { PoolClient } from 'pg';
import type { MediaType } from '../asset-library/contracts.ts';
import type { CopySnapshot } from './contracts.ts';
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
) {
  const selected = shots.flatMap(({ finalImageCandidateId, finalVideoCandidateId }) =>
    [finalImageCandidateId, finalVideoCandidateId].filter((id) => id !== null),
  );
  const candidates = (
    await client.query<ShotCandidate>(
      `SELECT ${shotCandidateColumns} FROM mio_drama_shot_candidates WHERE id=ANY($1::uuid[])`,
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

export async function snapshotStoryboards(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  episodeIds: ReadonlyMap<string, string>,
  sourceIds: ReadonlyMap<string, string>,
  subjectIds: ReadonlyMap<string, string>,
) {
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
  const { candidateIds, ...media } = await copiedShotMedia(client, originalShots, shotIds);
  const sets = originalSets.map((set) => ({
    id: setIds.get(set.id)!,
    episodeId: episodeIds.get(set.episodeId)!,
    sourceId: set.sourceId === null ? null : sourceIds.get(set.sourceId)!,
    version: 1,
  }));
  const shots = originalShots.map((shot) => ({
    ...mapShotReferences(shot, (id) => subjectIds.get(id)),
    id: shotIds.get(shot.id)!,
    setId: setIds.get(shot.setId)!,
    sortOrder: shot.sortOrder,
    finalImageCandidateId: candidateIds.get(shot.finalImageCandidateId ?? '') ?? null,
    finalVideoCandidateId: candidateIds.get(shot.finalVideoCandidateId ?? '') ?? null,
  }));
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
