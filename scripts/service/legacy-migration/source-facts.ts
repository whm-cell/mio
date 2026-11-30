import type { LegacyCanvas } from './extract-canvas.ts';
import type { LegacyComposition, LegacyDrama } from './extract-drama.ts';
import type { LegacyMediaLink } from './extract-media.ts';
import type { LegacyRecord } from './extract-format.ts';
import { stableId } from './transform-core.ts';
import type { SourceIndex } from './transform-core.ts';
import type { MigrationMedia, SourceLink } from './transform-media.ts';

function compositionMediaLinks(composition: Pick<LegacyComposition, 'libraryAssets' | 'timeline'>) {
  return [
    ...composition.libraryAssets,
    ...composition.timeline.flatMap(({ asset }) => (asset === null ? [] : [asset])),
  ];
}

/** A position can persist across revisions while its media selection changes. */
export function renderMediaLinks(
  renderId: string,
  draft: NonNullable<LegacyComposition['renders'][number]['frozenDraft']>['draft'],
) {
  return compositionMediaLinks(draft).map((source) => ({
    sourceLinkId: source.id,
    link: { ...source, id: stableId('render-snapshot-link', renderId, source.id) },
  }));
}

function dramaLinks(project: LegacyDrama): (LegacyMediaLink | null)[] {
  const { workspace, scriptSources, subjects, shots, compositions } = project;
  return [
    project.cover,
    workspace?.lastUploadedFile?.asset ?? null,
    ...scriptSources.map((entry) => entry.asset),
    ...subjects.flatMap((subject) => [
      subject.primaryImage,
      ...subject.candidates.map((entry) => entry.asset),
      ...subject.references.map((entry) => entry.asset),
    ]),
    ...shots.flatMap((shot) => [
      shot.finalImage,
      shot.finalVideo,
      ...shot.candidates.map((entry) => entry.asset),
      ...shot.audioClips.map((entry) => entry.asset),
      shot.creationForm?.firstFrame ?? null,
      shot.creationForm?.lastFrame ?? null,
      ...(shot.creationForm?.references.map((entry) => entry.asset) ?? []),
    ]),
    ...compositions.flatMap(compositionMediaLinks),
  ];
}

function canvasLinks(canvas: LegacyCanvas): (LegacyMediaLink | null)[] {
  return [
    ...canvas.attachments.map((item) => item.asset),
    ...canvas.batches.flatMap((batch) => batch.outputs.map((output) => output.asset)),
  ];
}

export function* declaredMediaLinks(index: SourceIndex): Iterable<SourceLink> {
  for (const project of index.all('dramaProject')) {
    for (const link of dramaLinks(project))
      if (link !== null)
        yield {
          ownerId: project.ownerId,
          scopeId: project.id,
          link,
          business: true,
          context: 'drama_project',
        };
    for (const { renders } of project.compositions) {
      for (const { id, state, frozenDraft } of renders) {
        if (state !== 'succeeded' || frozenDraft === null) continue;
        for (const { link } of renderMediaLinks(id, frozenDraft.draft))
          yield { ownerId: project.ownerId, scopeId: id, link, business: false };
      }
    }
  }
  for (const canvas of index.all('canvas'))
    for (const link of canvasLinks(canvas))
      if (link !== null)
        yield {
          ownerId: canvas.ownerId,
          scopeId: canvas.id,
          link,
          business: true,
          context: 'canvas',
        };
  for (const user of index.all('user')) {
    if (user.avatar !== null)
      yield { ownerId: user.id, scopeId: user.id, link: user.avatar, business: false };
  }
  for (const material of index.all('material')) {
    if (material.source !== null)
      yield {
        ownerId: material.ownerId,
        scopeId: material.id,
        link: material.source,
        business: false,
      };
  }
}

export function declareSourceFacts(index: SourceIndex, media: MigrationMedia): void {
  for (const entry of declaredMediaLinks(index)) media.declare(entry);
  for (const result of index.all('result')) media.noteResult(result);
}

export function sourceFacts(records: readonly LegacyRecord[], input: SourceIndex) {
  const counts: Record<string, number> = {
    user: 0,
    provider: 0,
    storageObject: 0,
    asset: 0,
    style: 0,
    dramaProject: 0,
    materialGroup: 0,
    material: 0,
    canvasProject: 0,
    canvas: 0,
    workbenchSession: 0,
    workbenchShot: 0,
    result: 0,
    scriptWorkspace: 0,
    scriptRevision: 0,
    scriptSource: 0,
    episode: 0,
    subject: 0,
    subjectCandidate: 0,
    storyboardVersion: 0,
    shot: 0,
    shotCandidate: 0,
    audioClip: 0,
    composition: 0,
    render: 0,
    renderSnapshotAvailable: 0,
    renderSnapshotUnknown: 0,
    retiredStars: 0,
    retiredCanvasDirectories: 0,
  };
  for (const { kind } of records) counts[kind]!++;
  for (const project of input.all('dramaProject')) {
    counts.scriptWorkspace! += Number(project.workspace !== null);
    counts.scriptRevision! += project.scriptRevisions.length;
    counts.scriptSource! +=
      project.scriptSources.length + Number(project.workspace?.lastUploadedFile != null);
    counts.episode! += project.episodes.length;
    counts.subject! += project.subjects.length;
    counts.storyboardVersion! += project.storyboardVersions.length;
    counts.composition! += project.compositions.length;
    counts.shot! += project.shots.length;
    for (const subject of project.subjects) counts.subjectCandidate! += subject.candidates.length;
    for (const shot of project.shots) {
      counts.shotCandidate! += shot.candidates.length;
      counts.audioClip! += shot.audioClips.length;
    }
    for (const { renders } of project.compositions) {
      counts.render! += renders.length;
      for (const row of renders) {
        if (row.state !== 'succeeded') continue;
        const name = row.frozenDraft === null ? 'renderSnapshotUnknown' : 'renderSnapshotAvailable';
        counts[name]!++;
      }
    }
  }
  for (const asset of input.all('asset'))
    counts.retiredStars! += Number(asset.isFavorite || asset.isStarred);
  for (const canvas of input.all('canvas')) {
    counts.retiredStars! += Number(canvas.isStarred);
    counts.retiredCanvasDirectories! += canvas.retiredDirectoryCount ?? 0;
  }
  return counts;
}
