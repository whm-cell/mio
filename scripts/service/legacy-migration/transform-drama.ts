import type { LegacyDrama } from './extract-drama.ts';
import { invalid, legacyUuid } from './input-primitives.ts';
import type { MigrationDrama, MigrationMaterial, MigrationStyle } from './load-model.ts';
import { requiredTime } from './time.ts';
import { holdDrama, validMedia } from './drama-media.ts';
import type { DramaScope } from './drama-media.ts';
import { transformCompositions } from './transform-compositions.ts';
import { archive, identity } from './transform-core.ts';
import type { SourceIndex, TransformEvidence } from './transform-core.ts';
import type { MigrationMedia } from './transform-media.ts';
import { transformBoards } from './transform-boards.ts';
import { transformScript } from './transform-script.ts';
import { transformShots } from './transform-shots.ts';
import { episodeSubjects, transformSubjects, voiceRef } from './transform-subjects.ts';

export function transformStyles(input: SourceIndex): MigrationStyle[] {
  return input.all('style').map((row) => {
    input.owner(row.ownerId, row.id);
    return {
      ...identity('style', row),
      ownerId: row.ownerId,
      name: row.name,
      profile: row.profile,
      revision: row.revision,
    };
  });
}

function visualStyle(project: LegacyDrama, styles: ReadonlyMap<string, MigrationStyle>) {
  if (!project.visualStyle.startsWith('custom:')) return project.visualStyle;
  const sourceId = project.visualStyle.slice(7);
  const entry = styles.get(sourceId);
  if (!legacyUuid.test(sourceId) || !entry || entry.ownerId !== project.ownerId)
    return invalid(project.id, 'CUSTOM_STYLE_BINDING');
  return 'custom:' + entry.id;
}

function projectDrama(
  project: LegacyDrama,
  input: SourceIndex,
  media: MigrationMedia,
  evidence: TransformEvidence,
  styles: ReadonlyMap<string, MigrationStyle>,
  materials: ReadonlyMap<string, MigrationMaterial>,
): MigrationDrama {
  const id = identity('drama-project', project);
  const ownerId = project.ownerId;
  input.owner(ownerId, project.id);
  const scope: DramaScope = { ownerId, projectId: id.id, sourceId: project.id, evidence, media };
  const createdAt = requiredTime(project.createdAt, project.id);
  const cover = validMedia(scope, project.cover, 'image');
  if (cover !== null) holdDrama(scope, 'cover', [cover.id]);
  const narratorVoiceRef = voiceRef(project.narratorVoiceRef);
  if (project.narratorVoiceRef !== null && narratorVoiceRef === null)
    archive(evidence, ownerId, id.id, project.id, 'project-narrator-voice', {
      voiceRef: project.narratorVoiceRef,
    });
  const { episodeMap, orphanEpisodeId, ...script } = transformScript(
    project,
    id.id,
    media,
    evidence,
  );
  const { storyboardSets, placedShots } = transformBoards(
    project,
    id.id,
    episodeMap,
    orphanEpisodeId,
    script.scriptSources,
    evidence,
  );
  const shots = transformShots(project, placedShots, scope);
  const links = episodeSubjects(
    project,
    episodeMap,
    shots.map(({ shot, sourceSubjectIds }) => ({
      episodeId: shot.episodeId,
      sourceSubjectIds,
    })),
  );
  return {
    ...id,
    ownerId,
    name: project.name,
    description: project.description,
    coverAssetId: cover?.id ?? null,
    narratorVoiceRef,
    aspectRatio: project.aspectRatio,
    creationMode: project.creationMode,
    visualStyle: visualStyle(project, styles),
    language: project.language,
    notes: project.notes,
    status: project.status,
    revision: project.revision,
    createdAt,
    updatedAt: requiredTime(project.updatedAt, project.id),
    ...script,
    storyboardSets,
    shots: shots.map(({ shot }) => shot),
    subjects: transformSubjects(project, scope, links, materials, createdAt),
    ...transformCompositions(project, scope, input, episodeMap),
  };
}

export function transformDrama(
  input: SourceIndex,
  media: MigrationMedia,
  styles: readonly MigrationStyle[],
  materials: readonly MigrationMaterial[],
  evidence: TransformEvidence,
) {
  const styleMap = new Map(styles.map((row) => [row.sourceId, row]));
  const materialMap = new Map(materials.map((row) => [row.sourceId, row]));
  return input
    .all('dramaProject')
    .map((project) => projectDrama(project, input, media, evidence, styleMap, materialMap));
}
