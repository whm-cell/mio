import { compositionAssetIds, compositionDraft } from '../../../src/drama/composition-model.ts';
import type {
  CompositionFields,
  CompositionTimelineItem,
} from '../../../src/drama/composition-contracts.ts';
import type { LegacyComposition, LegacyDrama } from './extract-drama.ts';
import { invalid } from './input-primitives.ts';
import type { MigrationComposition, MigrationRender } from './load-model.ts';
import { requiredTime } from './time.ts';
import { holdDrama } from './drama-media.ts';
import type { DramaScope } from './drama-media.ts';
import { archive, identity, stableId, unique } from './transform-core.ts';
import type { SourceIndex } from './transform-core.ts';
import { reconciledCompletion } from './transform-history.ts';

type Item = LegacyComposition['timeline'][number];
type Style = NonNullable<LegacyComposition['subtitleStyle']>;
type OldRender = LegacyComposition['renders'][number];

function subtitleStyle(raw: Style): NonNullable<CompositionFields['subtitleStyle']> {
  const { font, fontSize, color, background, outlineColor, outline, alignment, margin } = raw;
  return {
    ...(font === null ? {} : { font }),
    ...(fontSize === null ? {} : { fontSize }),
    ...(color === null ? {} : { color }),
    ...(background === null ? {} : { background }),
    ...(outlineColor === null ? {} : { outlineColor }),
    ...(outline === null ? {} : { outline }),
    ...(alignment === null ? {} : { alignment }),
    ...(margin === null ? {} : { margin }),
  };
}

function visualTransform(raw: NonNullable<Item['visualTransform']>, anchor: string) {
  const { width, height, ...base } = raw;
  if (base.fit === 'manual' && (width === null || height === null))
    return invalid(anchor, 'COMPOSITION_TRANSFORM_INVALID');
  return {
    ...base,
    ...(width === null ? {} : { width }),
    ...(height === null ? {} : { height }),
  };
}

function timelineItem(
  scope: DramaScope,
  item: Item,
  compositionId: string,
  index: number,
): CompositionTimelineItem[] {
  const {
    kind,
    track,
    startSeconds,
    durationSeconds,
    hidden,
    sourceStartSeconds,
    speed,
    volume,
    muted,
    hasAudio,
  } = item;
  const presentation = { kind, track, startSeconds, durationSeconds, hidden };
  if (startSeconds + durationSeconds > 3600.000001)
    return invalid(compositionId, 'COMPOSITION_RANGE_INVALID');
  if (item.kind === 'subtitle') {
    if (item.asset !== null || item.text === null)
      return invalid(compositionId, 'COMPOSITION_SUBTITLE_INVALID');
    return [
      {
        ...presentation,
        text: item.text,
        ...(item.style === null ? {} : { style: subtitleStyle(item.style) }),
      },
    ];
  }
  if (item.asset === null) return invalid(compositionId, 'COMPOSITION_ASSET_UNDECLARED');
  const file = scope.media.resolve(
    scope.ownerId,
    item.asset,
    item.kind === 'audio' ? ['audio', 'video'] : item.kind,
  );
  if (file === null) {
    archive(
      scope.evidence,
      scope.ownerId,
      scope.projectId,
      item.asset.id,
      'composition-item-unavailable',
      {
        compositionId,
        index,
        ...item,
      },
    );
    return [];
  }
  return [
    {
      ...presentation,
      assetId: file.id,
      muted,
      ...(sourceStartSeconds === null ? {} : { sourceStartSeconds }),
      ...(speed === null ? {} : { speed }),
      ...(volume === null ? {} : { volume }),
      ...(hasAudio === null || kind !== 'video' ? {} : { hasAudio }),
      ...(item.visualTransform === null || kind === 'audio'
        ? {}
        : {
            visualTransform: visualTransform(item.visualTransform, compositionId),
          }),
    },
  ];
}

function projectDraft(scope: DramaScope, raw: LegacyComposition, id: string): CompositionFields {
  const { name, resolution, aspectRatio } = raw;
  if (raw.trackSettings.length > 18) return invalid(id, 'COMPOSITION_TRACK_LIMIT');
  unique(raw.trackSettings, (row) => JSON.stringify([row.kind, row.index]), id);
  const libraryAssetIds = raw.libraryAssets.flatMap((item) => {
    const file = scope.media.resolve(scope.ownerId, item, ['image', 'video', 'audio']);
    return file === null ? [] : [file.id];
  });
  const timeline = raw.timeline.flatMap((item, index) => timelineItem(scope, item, id, index));
  return {
    name,
    resolution,
    aspectRatio,
    timeline,
    libraryAssetIds: [...new Set(libraryAssetIds)],
    trackSettings: raw.trackSettings.map(({ volume, ...rest }) => ({
      ...rest,
      ...(volume === null ? {} : { volume }),
    })),
    subtitleStyle: raw.subtitleStyle === null ? null : subtitleStyle(raw.subtitleStyle),
  };
}

function renderSnapshot(
  scope: DramaScope,
  composition: MigrationComposition,
  row: OldRender,
  renderId: string,
  nativeRequestId: string,
) {
  const draft = compositionDraft(composition.draft);
  const byAsset = new Map<string, number>();
  let durationSeconds = 0;
  const items = draft.items.map(({ assetId, ...item }) => {
    durationSeconds = Math.max(durationSeconds, item.startSeconds + item.durationSeconds);
    if (assetId === undefined) return item;
    let inputIndex = byAsset.get(assetId);
    if (inputIndex === undefined) {
      inputIndex = byAsset.size;
      byAsset.set(assetId, inputIndex);
    }
    return { ...item, inputIndex };
  });
  return {
    request: {
      requestId: nativeRequestId,
      operation: 'composition.render',
      inputs: [...byAsset.keys()].map((assetId) => ({ assetId })),
      parameters: {
        resolution: draft.resolution,
        aspectRatio: draft.aspectRatio,
        durationSeconds,
        tracks: draft.tracks,
        items,
      },
    },
    business: {
      context: {
        projectId: scope.projectId,
        contextType: 'drama_composition',
        contextId: composition.id,
      },
      output: { role: 'primary' },
      sourceLabel: '漫剧成片',
      sourceSnapshot: {
        name: draft.name,
        renderId,
        episodeId: composition.episodeId,
        compositionId: composition.id,
        baseRevision: row.baseRevision,
        version: row.version,
        aspectRatio: draft.aspectRatio,
        resolution: draft.resolution,
      },
    },
  };
}

function projectRender(
  scope: DramaScope,
  input: SourceIndex,
  original: LegacyComposition,
  composition: MigrationComposition,
  row: OldRender,
): MigrationRender {
  const output = row.resultId === null ? undefined : input.get('result', row.resultId);
  if (
    !output ||
    output.ownerId !== scope.ownerId ||
    output.source.domain !== 'drama_composition' ||
    output.source.projectId !== scope.sourceId ||
    output.source.contextId !== original.id ||
    output.mediaType !== 'video' ||
    output.outputKind !== 'export' ||
    output.state !== 'succeeded'
  )
    return invalid(row.id, 'COMPOSITION_RENDER_OUTPUT_BINDING');
  const asset = scope.media.asset(scope.ownerId, output.assetId, row.id, 'video');
  const { id, ...sourceIdentity } = identity('composition-render', row, output);
  const requestId = stableId('composition-render-request', row.id);
  const nativeRequestId = stableId('composition-media-request', row.id);
  if (asset !== null) holdDrama(scope, `episode/${composition.episodeId}/render/${id}`, [asset.id]);
  return {
    ...sourceIdentity,
    id,
    episodeId: composition.episodeId,
    compositionId: composition.id,
    baseRevision: row.baseRevision,
    version: row.version,
    requestId,
    nativeRequestId,
    snapshot: renderSnapshot(scope, composition, row, id, nativeRequestId),
    assetId: asset?.id ?? null,
    state: 'succeeded',
    createdAt: requiredTime(row.createdAt, row.id),
    completedAt: reconciledCompletion(
      output.completedAt?.instant,
      row.completedAt?.instant,
      row.id,
    ),
  };
}

export function transformCompositions(
  project: LegacyDrama,
  scope: DramaScope,
  input: SourceIndex,
  episodes: ReadonlyMap<string, { id: string }>,
) {
  unique(project.compositions, (row) => row.id, project.id);
  const compositions: MigrationComposition[] = [];
  const renders: MigrationRender[] = [];
  for (const row of project.compositions) {
    const episode = episodes.get(row.episodeId);
    if (!episode) return invalid(row.id, 'COMPOSITION_EPISODE_BINDING');
    const id = identity('drama_composition', row);
    const draft = projectDraft(scope, row, id.id);
    const composition = {
      ...id,
      episodeId: episode.id,
      revision: row.revision,
      draft,
      createdAt: requiredTime(row.createdAt, row.id),
      updatedAt: requiredTime(row.updatedAt, row.id),
    };
    compositions.push(composition);
    holdDrama(scope, `episode/${episode.id}/composition/${id.id}`, compositionAssetIds(draft));
    const done = row.renders.filter((item) => item.state === 'succeeded');
    unique(done, (item) => String(item.version), row.id);
    for (const render of done) renders.push(projectRender(scope, input, row, composition, render));
  }
  return { compositions, renders };
}
