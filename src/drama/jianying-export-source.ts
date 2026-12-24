import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { loadProjectMedia } from '../asset-library/project-files.ts';
import { AssetLibraryError } from '../asset-library/contracts.ts';
import { compositionTimeline } from '../compute/media/composition.ts';
import type { JianyingExportInput } from './composition-contracts.ts';
import type { CompositionStore } from './composition-store.ts';
import { DramaError } from './contracts.ts';
import { checkRevision } from './database.ts';
import type { JianyingAsset, JianyingDraft } from './jianying-export.ts';
import { checkJianyingTextBudget } from './jianying-export-draft.ts';
import type { JianyingShotListRow } from './jianying-export-draft.ts';
import {
  latestShotSpeechClips,
  projectMediaSubjects,
  shotMediaDialogues,
} from './shot-media-plan.ts';
import type { StoryboardStore } from './storyboard-store.ts';

type BoardDraft = Pick<JianyingDraft, 'name' | 'resolution' | 'aspectRatio'>;
type DirectShot = Pick<
  Awaited<ReturnType<StoryboardStore['shotsWithFinalAssets']>>[number],
  'durationSeconds' | 'finalImageAssetId' | 'finalVideoAssetId'
> & {
  readonly audioClips: readonly { assetId: string; durationMs: number | null }[];
  readonly text?: Pick<JianyingShotListRow, 'shotNumber' | 'description' | 'dialogue'>;
};
export type ExportSnapshot = {
  readonly assets: readonly JianyingAsset[];
  readonly format?: JianyingExportInput['format'];
} & (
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
    const sources = await loadProjectMedia(
      client,
      ownerId,
      { type: 'drama_project', id: projectId },
      assetIds,
    );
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
  const { name, resolution, aspectRatio } = row.draft;
  const draft = { name, resolution, aspectRatio, ...compositionTimeline(row.draft) };
  const ids = new Set(draft.items.flatMap(({ assetId }) => (assetId ? [assetId] : [])));
  const assets = await media(client, ownerId, row.projectId, [...ids]);
  return {
    projectId: row.projectId,
    snapshot: { draft, assets, source: 'composition' } satisfies ExportSnapshot,
  };
}

type DraftItem = JianyingDraft['items'][number];

function shotTimeline(shots: readonly DirectShot[], assets: readonly JianyingAsset[]) {
  const sources = new Map(assets.map(({ assetId, sourceRanges }) => [assetId, sourceRanges]));
  const items: DraftItem[] = [];
  const shotList: JianyingShotListRow[] = [];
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
    const span = Math.max(visualDuration, audioDuration);
    if (span > 0 && shot.text !== undefined) {
      const start = { track: 0, startSeconds: cursor, durationSeconds: span };
      if (shot.text.dialogue) items.push({ kind: 'subtitle', ...start, text: shot.text.dialogue });
      shotList.push({
        ...shot.text,
        kind: shot.finalVideoAssetId !== null ? 'video' : visual === null ? 'audio' : 'image',
        assetId: visual ?? shot.audioClips[0]!.assetId,
        startSeconds: cursor,
        durationSeconds: span,
      });
    }
    cursor += span;
  }
  return { items, shotList };
}

export async function storyboardExportSource(
  client: PoolClient,
  boards: StoryboardStore,
  ownerId: string,
  episodeId: string,
  input: Pick<JianyingExportInput, 'baseRevision' | 'format'>,
) {
  const loaded = await boards.taskSnapshot(client, ownerId, episodeId);
  if (loaded === null) throw new DramaError(HTTP_STATUS.NOT_FOUND, 'EPISODE_NOT_FOUND');
  const { project, episode, current } = loaded;
  if (project.status === 'archived') throw new DramaError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
  if (input.baseRevision !== undefined && current?.revision !== input.baseRevision)
    throw new DramaError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
  const shots = current === null ? [] : await boards.shotsWithFinalAssets(client, current.shots);
  const speech = shots.some(({ dialogues }) => dialogues.length)
    ? await latestShotSpeechClips(
        client,
        project,
        shotMediaDialogues(shots, project, await projectMediaSubjects(client, project)),
        'export',
      )
    : null;
  const ids = new Set<string>();
  let annotationBytes = 0;
  const frozenShots = shots.map(
    ({
      id,
      shotNumber,
      description,
      dialogues,
      durationSeconds,
      finalImageAssetId,
      finalVideoAssetId,
    }) => {
      const visual = finalVideoAssetId ?? finalImageAssetId;
      if (visual !== null) ids.add(visual);
      const audioClips = Array.from(speech?.get(id)?.values() ?? [], ({ assetId, durationMs }) => {
        ids.add(assetId);
        return { assetId, durationMs };
      });
      const shot = { durationSeconds, finalImageAssetId, finalVideoAssetId, audioClips };
      if (input.format !== 'jypack' || (visual === null && audioClips.length === 0)) return shot;
      const dialogue = dialogues
        .map(({ text }) => text.trim())
        .filter(Boolean)
        .join('\n');
      annotationBytes += Buffer.byteLength(description) + Buffer.byteLength(dialogue);
      checkJianyingTextBudget(annotationBytes);
      return { ...shot, text: { shotNumber, description, dialogue } };
    },
  );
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
      shots: frozenShots,
    } satisfies ExportSnapshot,
  };
}

export function exportDraft(
  snapshot: ExportSnapshot,
  assets: readonly JianyingAsset[],
): JianyingDraft {
  if (snapshot.source === 'composition') return snapshot.draft;
  const { items, shotList } = shotTimeline(snapshot.shots, assets);
  const tracks: JianyingDraft['tracks'] = [
    ...(items.some(({ kind }) => kind === 'image' || kind === 'video')
      ? [{ kind: 'video' as const, index: 0 }]
      : []),
    ...(items.some(({ kind }) => kind === 'audio') ? [{ kind: 'audio' as const, index: 0 }] : []),
    ...(items.some(({ kind }) => kind === 'subtitle')
      ? [{ kind: 'subtitle' as const, index: 0 }]
      : []),
  ];
  return { ...snapshot.draft, tracks, items, ...(shotList.length ? { shotList } : {}) };
}
