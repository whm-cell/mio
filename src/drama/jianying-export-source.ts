import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { loadDramaProjectMedia } from '../asset-library/project-files.ts';
import { AssetLibraryError } from '../asset-library/contracts.ts';
import { compositionDraft } from './composition-model.ts';
import type { JianyingExportInput } from './composition-contracts.ts';
import type { CompositionStore } from './composition-store.ts';
import { DramaError } from './contracts.ts';
import { checkRevision } from './database.ts';
import type { JianyingAsset, JianyingDraft } from './jianying-export.ts';
import type { StoryboardStore } from './storyboard-store.ts';

type BoardDraft = Pick<JianyingDraft, 'name' | 'resolution' | 'aspectRatio'>;
type DirectShot = Pick<
  Awaited<ReturnType<StoryboardStore['shotViews']>>[number],
  'durationSeconds' | 'finalImageAssetId' | 'finalVideoAssetId'
> & { readonly audioClips: readonly { assetId: string; durationMs: number | null }[] };
export type ExportSnapshot = { readonly assets: readonly JianyingAsset[] } & (
  | { readonly draft: JianyingDraft; readonly source: 'composition' }
  | {
      readonly draft: BoardDraft;
      readonly source: 'storyboard';
      readonly shots: readonly DirectShot[];
    }
);

async function media(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  assetIds: readonly string[],
) {
  if (!assetIds.length) throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_MEDIA_REQUIRED');
  try {
    const sources = await loadDramaProjectMedia(client, ownerId, projectId, assetIds);
    return sources.map((asset) => ({ ...asset, width: null, height: null, durationSeconds: null }));
  } catch (error) {
    if (error instanceof AssetLibraryError && error.code === 'ASSET_NOT_FOUND')
      throw new DramaError(HTTP_STATUS.CONFLICT, 'JIANYING_ASSET_UNAVAILABLE');
    throw error;
  }
}

export async function compositionExportSource(
  client: PoolClient,
  compositions: CompositionStore,
  ownerId: string,
  episodeId: string,
  compositionId: string,
  baseRevision: number | undefined,
) {
  const row = await compositions.load(client, ownerId, compositionId);
  if (row.episodeId !== episodeId)
    throw new DramaError(HTTP_STATUS.NOT_FOUND, 'COMPOSITION_NOT_FOUND');
  await compositions.db.project(client, ownerId, row.projectId, true);
  if (baseRevision !== undefined) checkRevision(row.revision, baseRevision);
  const draft = compositionDraft(row.draft);
  const ids = new Set(draft.items.flatMap(({ assetId }) => (assetId ? [assetId] : [])));
  const assets = await media(client, ownerId, row.projectId, [...ids]);
  return {
    projectId: row.projectId,
    snapshot: { draft, assets, source: 'composition' } satisfies ExportSnapshot,
  };
}

type DraftItem = JianyingDraft['items'][number];

function shotTimeline(shots: readonly DirectShot[], assets: readonly JianyingAsset[]): DraftItem[] {
  const sources = new Map(assets.map(({ assetId, sourceRanges }) => [assetId, sourceRanges]));
  const items: DraftItem[] = [];
  let cursor = 0;
  for (const shot of shots) {
    const visual = shot.finalVideoAssetId ?? shot.finalImageAssetId;
    let visualDuration = 0;
    if (visual !== null) {
      const kind = shot.finalVideoAssetId === null ? 'image' : 'video';
      const source = kind === 'video' ? sources.get(visual)!.video! : null;
      visualDuration =
        source === null
          ? shot.durationSeconds
          : Math.min(shot.durationSeconds, source.end - source.start);
      items.push({
        kind,
        assetId: visual,
        track: 0,
        startSeconds: cursor,
        ...(source === null ? {} : { sourceStartSeconds: source.start }),
        durationSeconds: visualDuration,
      });
    }
    let audioDuration = 0;
    for (const clip of shot.audioClips) {
      const source = sources.get(clip.assetId)!.audio!;
      const duration = source.end - source.start;
      const durationSeconds =
        clip.durationMs === null ? duration : Math.min(duration, clip.durationMs / 1000);
      items.push({
        kind: 'audio',
        assetId: clip.assetId,
        track: 0,
        startSeconds: cursor + audioDuration,
        sourceStartSeconds: source.start,
        durationSeconds,
      });
      audioDuration += durationSeconds;
    }
    cursor += Math.max(visualDuration, audioDuration);
  }
  return items;
}

export async function storyboardExportSource(
  client: PoolClient,
  boards: StoryboardStore,
  ownerId: string,
  episodeId: string,
  baseRevision: JianyingExportInput['baseRevision'],
) {
  const loaded = await boards.taskSnapshot(client, ownerId, episodeId);
  if (loaded === null) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
  const { project, episode, current } = loaded;
  if (project.status === 'archived') throw new DramaError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
  if (baseRevision !== undefined && current?.revision !== baseRevision)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
  const shots = current === null ? [] : await boards.shotViews(client, current.shots);
  const ids = new Set<string>();
  for (const shot of shots) {
    const visual = shot.finalVideoAssetId ?? shot.finalImageAssetId;
    if (visual !== null) ids.add(visual);
    for (const clip of shot.audioClips) ids.add(clip.assetId);
  }
  const assets = await media(client, ownerId, project.id, [...ids]);
  const draft: BoardDraft = {
    name: episode.title,
    resolution: '1080p',
    aspectRatio: project.aspectRatio,
  };
  return {
    projectId: project.id,
    snapshot: {
      draft,
      assets,
      source: 'storyboard',
      shots: shots.map(({ durationSeconds, finalImageAssetId, finalVideoAssetId, audioClips }) => ({
        durationSeconds,
        finalImageAssetId,
        finalVideoAssetId,
        audioClips: audioClips.map(({ assetId, durationMs }) => ({ assetId, durationMs })),
      })),
    } satisfies ExportSnapshot,
  };
}

export function exportDraft(
  snapshot: ExportSnapshot,
  assets: readonly JianyingAsset[],
): JianyingDraft {
  if (snapshot.source === 'composition') return snapshot.draft;
  const items = shotTimeline(snapshot.shots, assets);
  const tracks: JianyingDraft['tracks'] = [
    ...(items.some(({ kind }) => kind === 'image' || kind === 'video')
      ? [{ kind: 'video' as const, index: 0 }]
      : []),
    ...(items.some(({ kind }) => kind === 'audio') ? [{ kind: 'audio' as const, index: 0 }] : []),
  ];
  return { ...snapshot.draft, tracks, items };
}
