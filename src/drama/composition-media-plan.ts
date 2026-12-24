import type { PoolClient } from 'pg';
import { MEDIA_MAX_INPUTS, MEDIA_MAX_ITEMS } from '@mio/compute-contracts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import type { HistoryContext } from '../asset-library/contracts.ts';
import type { MediaBusinessContext, MediaBusinessRequest } from '../compute/media/model.ts';
import type { CompositionRow } from './composition-contracts.ts';
import { compositionDraft } from './composition-model.ts';
import { DramaError } from './contracts.ts';
import { syncDramaReferences } from './references.ts';

export interface RenderSnapshot {
  readonly request: Extract<MediaBusinessRequest, { operation: 'composition.render' }>;
  readonly business: MediaBusinessContext & { readonly context: HistoryContext };
}

export interface CompositionRenderRow {
  readonly id: string;
  readonly ownerId: string;
  readonly projectId: string;
  readonly episodeId: string;
  readonly compositionId: string;
  readonly baseRevision: number;
  readonly version: number;
  readonly requestId: string;
  readonly nativeRequestId: string;
  readonly nativeJobId: string | null;
  readonly snapshot: RenderSnapshot;
  readonly assetId: string | null;
  readonly state: 'pending' | 'running' | 'succeeded' | 'failed' | 'conflicted' | 'unknown';
  readonly errorCode: string | null;
  readonly createdAt: Date;
  readonly completedAt: Date | null;
}

export const renderColumns = `id,owner_id AS "ownerId",project_id AS "projectId",episode_id AS "episodeId",
  composition_id AS "compositionId",base_revision AS "baseRevision",version,request_id AS "requestId",
  native_request_id AS "nativeRequestId",native_job_id AS "nativeJobId",snapshot,asset_id AS "assetId",
  state,error_code AS "errorCode",created_at AS "createdAt",completed_at AS "completedAt"`;

export function renderView(row: CompositionRenderRow) {
  return {
    id: row.id,
    compositionId: row.compositionId,
    projectId: row.projectId,
    episodeId: row.episodeId,
    baseRevision: row.baseRevision,
    version: row.version,
    requestId: row.requestId,
    state: row.state,
    assetId: row.assetId,
    errorCode: row.errorCode,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

export function compositionHistoryContext(
  projectId: string,
  compositionId: string,
): HistoryContext {
  return { projectId, contextType: 'drama_composition', contextId: compositionId };
}

/** Stable input slots preserve shared originals when a video is also on an audio track. */
export function buildRenderSnapshot(
  composition: CompositionRow,
  renderId: string,
  version: number,
): RenderSnapshot {
  // Migrated timelines may exceed the worker contract even after a valid legacy save.
  if (composition.draft.timeline.length > MEDIA_MAX_ITEMS)
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'COMPOSITION_TIMELINE_LIMIT');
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
  if (byAsset.size === 0) throw new DramaError(HTTP_STATUS.CONFLICT, 'COMPOSITION_MEDIA_REQUIRED');
  if (byAsset.size > MEDIA_MAX_INPUTS)
    throw new DramaError(HTTP_STATUS.BAD_REQUEST, 'COMPOSITION_INPUT_LIMIT');
  return {
    request: {
      requestId: createId(),
      operation: 'composition.render',
      inputs: Array.from(byAsset.keys(), (assetId) => ({ assetId })),
      parameters: {
        resolution: draft.resolution,
        aspectRatio: draft.aspectRatio,
        durationSeconds,
        tracks: draft.tracks,
        items,
      },
    },
    business: {
      context: compositionHistoryContext(composition.projectId, composition.id),
      output: { role: 'primary' },
      sourceLabel: '漫剧成片',
      sourceSnapshot: {
        name: draft.name,
        renderId,
        episodeId: composition.episodeId,
        compositionId: composition.id,
        baseRevision: composition.revision,
        version,
        aspectRatio: draft.aspectRatio,
        resolution: draft.resolution,
      },
    },
  };
}

export function holdRenderInputs(client: PoolClient, row: CompositionRenderRow, release = false) {
  return syncDramaReferences(
    client,
    row.ownerId,
    row.projectId,
    [
      {
        position: { kind: 'render', id: `${row.id}/task/inputs`, episodeId: row.episodeId },
        assetIds: release ? [] : row.snapshot.request.inputs.map(({ assetId }) => assetId),
      },
    ],
    undefined,
    { ownerLocked: true },
  );
}
