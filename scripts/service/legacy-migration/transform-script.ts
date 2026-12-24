import {
  emptyEpisodeDetails,
  emptyScriptDesign,
  structureFitsBudget,
} from '../../../src/drama/script-contracts.ts';
import type { LegacyDrama, LegacyStructure } from './extract-drama.ts';
import { invalid } from './input-primitives.ts';
import type { MigrationDrama, MigrationScriptSource } from './load-model.ts';
import { requiredTime } from './time.ts';
import {
  archive,
  identity,
  issue,
  nativeId,
  orderedText,
  stableId,
  unique,
} from './transform-core.ts';
import type { TransformEvidence } from './transform-core.ts';
import type { MigrationMedia } from './transform-media.ts';

type Episode = MigrationDrama['episodes'][number];
type Workspace = MigrationDrama['workspace'];
type Structure = NonNullable<MigrationDrama['structure']>['data'];

function requireStructureBudget(value: Structure, anchor: string): Structure {
  if (value !== null && !structureFitsBudget(value))
    return invalid(anchor, 'SCRIPT_STRUCTURE_TOO_LARGE');
  return value;
}

function normalizedStructure(shape: LegacyStructure | null, anchor: string): Structure {
  if (shape === null) return null;
  unique(shape.items, (item) => item.itemId, anchor);
  return {
    schema: 'mio.drama.structure.v1',
    scriptDesign: {
      ...emptyScriptDesign,
      storySynopsis: shape.scriptDesign,
      worldSetting: shape.worldbuilding,
    },
    subjects: shape.subjects.map((subject) => ({ ...subject, displayRole: '' })),
    items: shape.items.map((item) => ({
      ...item,
      ...emptyEpisodeDetails,
      itemId: nativeId('structure-item', item.itemId),
    })),
  };
}
function asStructure(episodes: readonly Episode[]): NonNullable<Structure> {
  return {
    schema: 'mio.drama.structure.v1',
    scriptDesign: emptyScriptDesign,
    subjects: [],
    items: episodes.map((episode) => ({
      ...emptyEpisodeDetails,
      itemId: episode.itemId!,
      title: episode.title,
      summary: episode.summary,
      text: episode.text,
    })),
  };
}

function prepareEpisodes(project: LegacyDrama, projectId: string, evidence: TransformEvidence) {
  const source = project.episodes;
  const explicitVersions = unique(project.storyboardVersions, (row) => row.id, project.id);
  unique(source, (row) => row.id, project.id);
  const distinctNumbers = new Set(source.map((row) => row.episodeNumber));
  const renumber = distinctNumbers.size !== source.length;
  const sorted = renumber
    ? source
        .map((row) => ({ row, createdAt: requiredTime(row.createdAt, row.id) }))
        .sort((a, b) => orderedText(a.createdAt, b.createdAt) || orderedText(a.row.id, b.row.id))
        .map(({ row }) => row)
    : [...source].sort((a, b) => a.episodeNumber - b.episodeNumber);
  const episodes = sorted.map((row, index): Episode => {
    const episodeNumber = renumber ? index + 1 : row.episodeNumber;
    if (episodeNumber !== row.episodeNumber)
      issue(evidence.adjustments, 'EPISODE_NUMBER_REASSIGNED', row.id);
    return {
      ...identity('drama-episode', row),
      projectId,
      episodeNumber,
      title: row.title,
      summary: row.summary,
      text: row.text,
      status: row.status,
      revision: row.revision,
      itemId: row.itemId === null ? null : nativeId('structure-item', row.itemId),
    };
  });
  const unattached = project.shots.some(
    (shot) =>
      shot.episodeId === null && (shot.versionId === null || !explicitVersions.has(shot.versionId)),
  );
  if (!unattached) return { episodes, orphanEpisodeId: null };
  if (episodes.length === 1) return { episodes, orphanEpisodeId: episodes[0]!.id };
  const existing = episodes.length > 1;
  const sourceId = stableId('unassigned-episode', project.id);
  const episodeNumber = (episodes.at(-1)?.episodeNumber ?? 0) + 1;
  if (episodeNumber > 2147483647) return invalid(project.id, 'EPISODE_NUMBER_EXHAUSTED');
  episodes.push({
    ...identity('drama-episode', { id: sourceId }, project.id),
    projectId,
    episodeNumber,
    title: existing ? '未归属分镜（迁移）' : '第 1 集（迁移）',
    summary: '',
    text: '',
    status: 'storyboarded',
    revision: 1,
    itemId: null,
  });
  issue(
    evidence.adjustments,
    existing ? 'UNASSIGNED_EPISODE_CREATED' : 'FIRST_EPISODE_CREATED',
    sourceId,
  );
  return { episodes, orphanEpisodeId: sourceId };
}

function revisionSource(
  source: LegacyDrama['scriptRevisions'][number]['source'],
): MigrationDrama['scriptRevisions'][number]['source'] {
  switch (source) {
    case 'chat':
      return 'dialogue';
    case 'xlsx_upload':
      return 'xlsx_import';
    case 'finalize':
      return 'confirm';
    case 'reopen':
      return 'migration';
    default:
      return source;
  }
}

function scriptRevisions(
  project: LegacyDrama,
  projectId: string,
  episodes: ReadonlyMap<string, Episode>,
  evidence: TransformEvidence,
): MigrationDrama['scriptRevisions'] {
  const entries = unique(project.scriptRevisions, (row) => row.id, project.id);
  unique(project.scriptRevisions, (row) => String(row.revision), project.id);
  return project.scriptRevisions
    .map((row) => {
      const episode = row.episodeId === null ? undefined : episodes.get(row.episodeId);
      if (row.episodeId !== null && episode === undefined)
        return invalid(row.id, 'SCRIPT_REVISION_EPISODE_BINDING');
      if (row.restoredFrom !== null && !entries.has(row.restoredFrom))
        return invalid(row.id, 'SCRIPT_REVISION_RESTORE_BINDING');
      const source = revisionSource(row.source);
      if (source !== row.source || episode !== undefined)
        archive(evidence, project.ownerId, projectId, row.id, 'script-revision-origin', {
          source: row.source,
          episodeId: episode?.id ?? null,
        });
      return {
        ...identity('script-revision', row),
        revision: row.revision,
        source,
        text: row.text,
        stage: row.stage,
        structure: requireStructureBudget(normalizedStructure(row.structure, row.id), row.id),
        restoredFrom:
          row.restoredFrom === null ? null : nativeId('script-revision', row.restoredFrom),
        createdAt: requiredTime(row.createdAt, row.id),
      };
    })
    .sort((a, b) => a.revision - b.revision || orderedText(a.createdAt, b.createdAt));
}

function scriptSources(
  project: LegacyDrama,
  projectId: string,
  episodes: ReadonlyMap<string, Episode>,
  media: MigrationMedia,
  evidence: TransformEvidence,
): MigrationScriptSource[] {
  const uploaded = project.workspace?.lastUploadedFile;
  const rows = [...project.scriptSources];
  if (uploaded) rows.push({ ...uploaded, id: stableId('workspace-script-source', project.id) });
  unique(rows, (row) => row.id, project.id);
  return rows
    .flatMap((row): MigrationScriptSource[] => {
      const episodeId = row.episodeId === null ? null : episodes.get(row.episodeId)?.id;
      if (episodeId === undefined) return invalid(row.id, 'SCRIPT_SOURCE_EPISODE_BINDING');
      const file = media.resolve(project.ownerId, row.asset);
      if (file === null) {
        archive(evidence, project.ownerId, projectId, row.id, 'script-source-unavailable', {
          episodeId,
          sourceAssetId: row.asset.assetId,
          kind: row.kind,
          summary: row.summary,
        });
        return [];
      }
      const id = identity('script-source', row);
      evidence.references.push({
        ownerId: project.ownerId,
        context: { type: 'drama_project', id: projectId },
        positionId: (episodeId === null ? '' : `episode/${episodeId}/`) + `source/${id.id}`,
        assetIds: [file.id],
      });
      const parsedText = project.workspace?.parsedText ?? project.workspace?.text;
      return [
        {
          ...id,
          assetId: file.id,
          kind: row.kind,
          episodeId,
          summary:
            row.kind === 'upload' && Object.keys(row.summary).length === 0 && parsedText != null
              ? { textBytes: Buffer.byteLength(parsedText) }
              : row.summary,
          createdAt: requiredTime(row.createdAt, row.id),
        },
      ];
    })
    .sort((a, b) => orderedText(a.createdAt, b.createdAt) || orderedText(a.id, b.id));
}

function bindStructure(
  project: LegacyDrama,
  episodes: readonly Episode[],
  evidence: TransformEvidence,
) {
  const workspace = project.workspace;
  let data = normalizedStructure(workspace?.structure ?? null, project.id);
  let published = normalizedStructure(workspace?.publishedStructure ?? null, project.id);
  if (published === null && workspace?.stage === 'published') published = data;
  let stage: Workspace['stage'] = workspace?.stage ?? 'draft';
  const synthesize = published === null && data === null && episodes.length > 0;
  if (synthesize || published !== null) stage = 'published';
  const bind = synthesize || published !== null;
  const taken = new Set<string>();
  const finalEpisodes = episodes.map((episode) => {
    const itemId = episode.itemId ?? (bind ? stableId('episode-item', episode.id) : null);
    if (itemId !== null) {
      if (taken.has(itemId)) return invalid(episode.id, 'STRUCTURE_ITEM_BINDING_CONFLICT');
      taken.add(itemId);
    }
    return { ...episode, itemId };
  });
  if (synthesize) {
    published = asStructure(finalEpisodes);
    data = published;
    issue(evidence.adjustments, 'PUBLISHED_STRUCTURE_SYNTHESIZED', project.id);
  } else if (published !== null) {
    const publishedItems = new Set(published.items.map((item) => item.itemId));
    const missing = finalEpisodes.filter((episode) => !publishedItems.has(episode.itemId!));
    if (missing.length > 0) {
      const previous = published;
      published = { ...previous, items: [...previous.items, ...asStructure(missing).items] };
      if (data === null || workspace?.stage === 'published') data = published;
      issue(evidence.adjustments, 'PUBLISHED_STRUCTURE_ITEMS_COMPLETED', project.id);
    }
  } else if (stage === 'published') return invalid(project.id, 'PUBLISHED_STRUCTURE_MISSING');
  return { data, published, stage, episodes: finalEpisodes };
}

export function transformScript(
  project: LegacyDrama,
  projectId: string,
  media: MigrationMedia,
  evidence: TransformEvidence,
) {
  const prepared = prepareEpisodes(project, projectId, evidence);
  const { data, published, stage, episodes } = bindStructure(project, prepared.episodes, evidence);
  const episodeMap = new Map(episodes.map((episode) => [episode.sourceId, episode]));
  const revisions = scriptRevisions(project, projectId, episodeMap, evidence);
  const source = project.workspace;
  const revision = Math.max(
    source?.revision ?? 1,
    source?.publishedRevision ?? 1,
    revisions.at(-1)?.revision ?? 1,
  );
  if (source?.parsedText != null && source.parsedText !== source.text)
    archive(evidence, project.ownerId, projectId, project.id, 'parsed-script-text', {
      text: source.parsedText,
    });
  return {
    workspace: {
      stage,
      revision,
      text: source?.text ?? '',
      conversationId: null,
    } satisfies Workspace,
    structure:
      data === null && published === null
        ? null
        : {
            revision,
            data: requireStructureBudget(data, project.id),
            publishedData:
              published === data ? data : requireStructureBudget(published, project.id),
            publishedRevision: published === null ? null : (source?.publishedRevision ?? revision),
          },
    scriptSources: scriptSources(project, projectId, episodeMap, media, evidence),
    scriptRevisions: revisions,
    episodes,
    episodeMap,
    orphanEpisodeId: prepared.orphanEpisodeId,
  };
}
