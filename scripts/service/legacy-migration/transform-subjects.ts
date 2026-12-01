import type { LegacyDrama, LegacySubject } from './extract-drama.ts';
import { invalid, legacyUuid } from './input-primitives.ts';
import type { MigrationMaterial, MigrationSubject } from './load-model.ts';
import { requiredTime } from './time.ts';
import { candidate, holdDrama, validMedia } from './drama-media.ts';
import type { DramaScope } from './drama-media.ts';
import { archive, identity, issue, orderedText, stableId, unique } from './transform-core.ts';

type Candidate = MigrationSubject['candidates'][number];

export function voiceRef(value: string | null): string | null {
  return value !== null && legacyUuid.test(value) ? value : null;
}

function subjectCandidates(row: LegacySubject, scope: DramaScope, projectCreatedAt: string) {
  unique(row.candidates, (entry) => entry.id, row.id);
  const candidates: Candidate[] = [];
  let chosen = null as string | null;
  for (const entry of row.candidates) {
    const asset = validMedia(scope, entry.asset, 'image');
    if (asset === null) {
      archive(
        scope.evidence,
        scope.ownerId,
        scope.projectId,
        entry.id,
        'subject-candidate-unavailable',
        entry,
      );
      continue;
    }
    const item = candidate(
      scope,
      'subject-candidate',
      entry,
      asset,
      requiredTime(entry.createdAt, entry.id),
    );
    if (entry.isPrimary) {
      if (chosen) return invalid(row.id, 'SUBJECT_PRIMARY_CANDIDATE_CONFLICT');
      chosen = item.id;
    }
    candidates.push(item);
  }
  if (row.primaryImage !== null) {
    const original = validMedia(scope, row.primaryImage, 'image');
    if (original === null) return { candidates, primaryCandidateId: null };
    const flagged = candidates.find((item) => item.id === chosen);
    if (flagged && flagged.assetId !== original.id)
      issue(scope.evidence.adjustments, 'SUBJECT_PRIMARY_SNAPSHOT_RESOLVED', row.id);
    const prior =
      flagged?.assetId === original.id
        ? flagged
        : candidates.find((stored) => stored.assetId === original.id);
    if (prior) chosen = prior.id;
    else {
      const entry = candidate(
        scope,
        'subject-candidate',
        {
          id: stableId('supplement-subject-candidate', row.id, row.primaryImage.id),
          asset: row.primaryImage,
          displayPrompt: row.displayPrompt || null,
        },
        original,
        row.createdAt?.instant ?? projectCreatedAt,
      );
      candidates.push(entry);
      chosen = entry.id;
      issue(scope.evidence.adjustments, 'SUBJECT_PRIMARY_CANDIDATE_ADDED', row.id);
    }
  }
  unique(
    candidates.filter((item) => item.taskId !== null),
    (item) => JSON.stringify([item.taskId, item.outputIndex]),
    row.id,
  );
  return { candidates, primaryCandidateId: chosen };
}

function subjectReferences(row: LegacySubject, scope: DramaScope) {
  const result: MigrationSubject['references'][number][] = [];
  const assets = new Map<string, number>();
  let primary: string | null = null;
  for (const entry of row.references) {
    const file = validMedia(scope, entry.asset, 'image');
    if (file === null) continue;
    if (entry.isPrimary) {
      if (primary !== null && primary !== file.id)
        return invalid(row.id, 'SUBJECT_PRIMARY_REFERENCE_CONFLICT');
      primary = file.id;
    }
    if (!assets.has(file.id)) {
      assets.set(file.id, result.length);
      result.push({ assetId: file.id, position: result.length, isPrimary: false });
    }
  }
  if (primary !== null) {
    const position = assets.get(primary)!;
    result[position] = { ...result[position]!, isPrimary: true };
  }
  return result;
}

type EpisodeBySource = ReadonlyMap<string, { id: string }>;

export function episodeSubjects(
  project: LegacyDrama,
  episodes: EpisodeBySource,
  shotBindings: readonly { episodeId: string; sourceSubjectIds: readonly string[] }[],
) {
  const sources = unique(project.subjects, (row) => row.id, project.id);
  const bySubject = new Map<string, Set<string>>();
  const connect = (subjectId: string, episodeId: string) => {
    if (!sources.has(subjectId)) return invalid(project.id, 'EPISODE_SUBJECT_BINDING');
    const rows = bySubject.get(subjectId) ?? new Set<string>();
    rows.add(episodeId);
    bySubject.set(subjectId, rows);
  };
  if (project.workflow === 'dialogue_v2') {
    for (const row of project.episodeSubjectLinks) {
      const episode = episodes.get(row.episodeId);
      if (!episode) return invalid(project.id, 'EPISODE_SUBJECT_BINDING');
      connect(row.subjectId, episode.id);
    }
  } else {
    for (const row of project.subjects) {
      if (row.episodeId === null) continue;
      const episode = episodes.get(row.episodeId);
      if (!episode) return invalid(row.id, 'SUBJECT_EPISODE_BINDING');
      connect(row.id, episode.id);
    }
    for (const shot of shotBindings) {
      for (const subjectId of shot.sourceSubjectIds) connect(subjectId, shot.episodeId);
    }
  }
  return bySubject;
}

function bindMaterial(
  scope: DramaScope,
  row: LegacySubject,
  materials: ReadonlyMap<string, MigrationMaterial>,
): string | null {
  if (row.materialId === null) return null;
  const material = materials.get(row.materialId);
  if (material && material.ownerId !== scope.ownerId)
    return invalid(row.id, 'SUBJECT_MATERIAL_OWNER_BINDING');
  if (!material || row.kind !== 'character') {
    issue(scope.evidence.residuals, 'SUBJECT_MATERIAL_UNAVAILABLE', row.id);
    archive(scope.evidence, scope.ownerId, scope.projectId, row.id, 'subject-material', {
      materialId: row.materialId,
    });
    return null;
  }
  return material.id;
}

function keepSubjectName(scope: DramaScope, row: LegacySubject, names: Set<string>): string {
  if (!names.has(`${row.kind}:${row.name}`)) {
    names.add(`${row.kind}:${row.name}`);
    return row.name;
  }
  const name = `${Array.from(row.name).slice(0, 87).join('')}（${row.id.slice(-10)}）`;
  const key = `${row.kind}:${name}`;
  if (names.has(key)) return invalid(row.id, 'SUBJECT_NAME_COLLISION');
  names.add(key);
  issue(scope.evidence.adjustments, 'SUBJECT_NAME_DISAMBIGUATED', row.id);
  archive(scope.evidence, scope.ownerId, scope.projectId, row.id, 'subject-original-name', {
    name: row.name,
  });
  return name;
}

function subjectAttributes(scope: DramaScope, row: LegacySubject) {
  const native: [string, string][] = [];
  const archived: [string, unknown][] = [];
  for (const key of Object.keys(row.attributes).sort()) {
    const value = row.attributes[key];
    if (typeof value === 'string' && key.length <= 50 && value.length <= 1000 && native.length < 32)
      native.push([key, value]);
    else archived.push([key, value]);
  }
  if (archived.length > 0)
    archive(
      scope.evidence,
      scope.ownerId,
      scope.projectId,
      row.id,
      'subject-original-attributes',
      Object.fromEntries(archived),
    );
  return Object.fromEntries(native);
}

export function transformSubjects(
  project: LegacyDrama,
  scope: DramaScope,
  links: ReadonlyMap<string, ReadonlySet<string>>,
  materials: ReadonlyMap<string, MigrationMaterial>,
  createdAt: string,
): MigrationSubject[] {
  const names = new Set<string>();
  return [...project.subjects]
    .sort((a, b) => orderedText(a.id, b.id))
    .map((row) => {
      const id = identity('drama_subject', row);
      const { candidates, primaryCandidateId } = subjectCandidates(row, scope, createdAt);
      const references = subjectReferences(row, scope);
      const chosenVoice = row.kind === 'character' ? voiceRef(row.voiceRef) : null;
      if (row.voiceRef !== null && chosenVoice === null)
        archive(scope.evidence, scope.ownerId, scope.projectId, row.id, 'subject-original-voice', {
          voiceRef: row.voiceRef,
        });
      holdDrama(scope, 'subject/' + id.id, [
        ...candidates.map((item) => item.assetId),
        ...references.map((item) => item.assetId),
      ]);
      return {
        ...id,
        kind: row.kind,
        name: keepSubjectName(scope, row, names),
        description: row.description,
        attributes: subjectAttributes(scope, row),
        displayPrompt: row.displayPrompt,
        artStyle: row.artStyle,
        constraintText: row.constraintText,
        generationMode: row.generationMode,
        voiceRef: chosenVoice,
        materialId: bindMaterial(scope, row, materials),
        primaryCandidateId,
        revision: row.revision,
        episodeIds: [...(links.get(row.id) ?? [])],
        candidates,
        references,
      };
    });
}
