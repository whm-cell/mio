import type { LegacyDrama, LegacyShot } from './extract-drama.ts';
import { invalid } from './input-primitives.ts';
import type { MigrationDrama } from './load-model.ts';
import { requiredTime } from './time.ts';
import { identity, issue, orderedText, stableId, unique } from './transform-core.ts';
import type { TransformEvidence } from './transform-core.ts';

type SetRow = MigrationDrama['storyboardSets'][number];
type Episode = MigrationDrama['episodes'][number];
type ScriptSource = MigrationDrama['scriptSources'][number];
export interface PlacedShot {
  readonly shot: LegacyShot;
  readonly set: SetRow;
  readonly sortOrder: number;
  readonly shotNumber: number;
}

function sourceSet(
  projectId: string,
  row: LegacyDrama['storyboardVersions'][number],
  episodes: ReadonlyMap<string, Episode>,
  knownSources: ReadonlySet<string>,
  nativeSources: ReadonlyMap<string, ScriptSource>,
): SetRow {
  const episode = episodes.get(row.episodeId);
  if (!episode) return invalid(row.id, 'STORYBOARD_EPISODE_BINDING');
  if (row.sourceId !== null && !knownSources.has(row.sourceId))
    return invalid(row.id, 'STORYBOARD_SOURCE_BINDING');
  return {
    ...identity('storyboard-set', row),
    projectId,
    episodeId: episode.id,
    scriptSourceId: row.sourceId === null ? null : (nativeSources.get(row.sourceId)?.id ?? null),
    revision: row.revision,
    version: row.version,
    isCurrent: row.isCurrent,
    createdAt: requiredTime(row.createdAt, row.id),
  };
}

function placeShot(
  shot: LegacyShot,
  byId: ReadonlyMap<string, SetRow>,
  episodes: ReadonlyMap<string, Episode>,
  orphanEpisodeId: string | null,
) {
  const oldSet = shot.versionId === null ? undefined : byId.get(shot.versionId);
  if (shot.versionId !== null && oldSet === undefined)
    return invalid(shot.id, 'SHOT_STORYBOARD_BINDING');
  const explicitEpisode = shot.episodeId === null ? undefined : episodes.get(shot.episodeId);
  if (shot.episodeId !== null && !explicitEpisode) return invalid(shot.id, 'SHOT_EPISODE_BINDING');
  if (
    explicitEpisode !== undefined &&
    oldSet !== undefined &&
    explicitEpisode.id !== oldSet.episodeId
  )
    return invalid(shot.id, 'SHOT_EPISODE_STORYBOARD_CONFLICT');
  const episodeId = explicitEpisode?.id ?? oldSet?.episodeId ?? orphanEpisodeId;
  if (episodeId === null) return invalid(shot.id, 'SHOT_EPISODE_MISSING');
  return { shot, oldSet, episodeId };
}

function orderShots(
  shots: readonly LegacyShot[],
  set: SetRow,
  evidence: TransformEvidence,
): PlacedShot[] {
  const ordered = [...shots].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.shotNumber - b.shotNumber || orderedText(a.id, b.id),
  );
  const renumber = new Set(ordered.map((item) => item.shotNumber)).size < ordered.length;
  const reorder = new Set(ordered.map((item) => item.sortOrder)).size < ordered.length;
  return ordered.map((shot, index) => {
    const shotNumber = renumber ? index + 1 : shot.shotNumber;
    const sortOrder = reorder ? index : shot.sortOrder;
    if (shotNumber !== shot.shotNumber || sortOrder !== shot.sortOrder)
      issue(evidence.adjustments, 'SHOT_ORDER_REASSIGNED', shot.id);
    return { shot, set, sortOrder, shotNumber };
  });
}

export function transformBoards(
  project: LegacyDrama,
  projectId: string,
  episodes: ReadonlyMap<string, Episode>,
  orphanEpisodeId: string | null,
  sources: readonly ScriptSource[],
  evidence: TransformEvidence,
) {
  const knownSources = new Set(project.scriptSources.map((row) => row.id));
  const nativeSources = new Map(sources.map((row) => [row.sourceId, row]));
  const sets = project.storyboardVersions.map((row) =>
    sourceSet(projectId, row, episodes, knownSources, nativeSources),
  );
  unique(sets, (row) => JSON.stringify([row.episodeId, row.version]), project.id);
  const byId = unique(sets, (row) => row.sourceId, project.id);
  const active = unique(
    sets.filter((row) => row.isCurrent),
    (row) => row.episodeId,
    project.id,
  );
  const versioned = new Set(sets.map((row) => row.episodeId));
  unique(project.shots, (row) => row.id, project.id);
  const placed = project.shots.map((shot) => placeShot(shot, byId, episodes, orphanEpisodeId));
  const sourceTime = new Map<string, string>();
  for (const { shot, oldSet, episodeId } of placed) {
    if (oldSet !== undefined || active.has(episodeId)) continue;
    if (versioned.has(episodeId)) return invalid(shot.id, 'CURRENT_STORYBOARD_MISSING');
    const first = sourceTime.get(episodeId);
    const createdAt = requiredTime(shot.createdAt, shot.id);
    if (first === undefined || createdAt < first) sourceTime.set(episodeId, createdAt);
  }
  for (const [episodeId, createdAt] of sourceTime) {
    const id = stableId('initial-storyboard', episodeId);
    const set = {
      ...identity('storyboard-set', { id }, [episodeId, createdAt]),
      projectId,
      scriptSourceId: null,
      episodeId,
      createdAt,
      version: 1,
      revision: 1,
      isCurrent: true,
    };
    sets.push(set);
    active.set(episodeId, set);
    issue(evidence.adjustments, 'STORYBOARD_VERSION_CREATED', id);
  }
  const bySet = new Map<SetRow, LegacyShot[]>();
  for (const { shot, episodeId, oldSet } of placed) {
    const set = oldSet ?? active.get(episodeId)!;
    const shots = bySet.get(set) ?? [];
    shots.push(shot);
    bySet.set(set, shots);
  }
  return {
    storyboardSets: sets.sort(
      (a, b) => orderedText(a.episodeId, b.episodeId) || a.version - b.version,
    ),
    placedShots: [...bySet].flatMap(([set, shots]) => orderShots(shots, set, evidence)),
  };
}
