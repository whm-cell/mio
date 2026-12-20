import type { PoolClient } from 'pg';
import {
  businessHolderType,
  replaceAssetHolders,
  releaseDeletedWorkBootstraps,
} from '../asset-library/references.ts';
import type { ExpectedReferenceMedia } from '../asset-library/references.ts';
import type { MediaType } from '../asset-library/contracts.ts';

/** Stable positions, relative to one project. Episode-scoped positions always share this prefix. */
export type DramaAssetPosition =
  | { readonly kind: 'cover' }
  | {
      readonly kind:
        | 'source'
        | 'subject'
        | 'shot-candidate'
        | 'creation-form'
        | 'shot-audio'
        | 'composition'
        | 'render'
        | 'export';
      readonly id: string;
      readonly episodeId?: string;
    };
export interface DramaReference {
  readonly position: DramaAssetPosition;
  readonly assetIds: readonly string[];
}
export function positionId(position: DramaAssetPosition): string {
  if (position.kind === 'cover') return 'cover';
  return `${position.episodeId === undefined ? '' : `episode/${position.episodeId}/`}${position.kind}/${position.id}`;
}

/** Asset ownership/readiness, GC exclusion and accounting belong exclusively to the library. */
export function syncDramaReferences(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  references: readonly DramaReference[],
  mediaType?: MediaType | readonly ExpectedReferenceMedia[],
  options?: { ownerLocked?: boolean },
): Promise<void> {
  const work = { type: 'drama_project', id: projectId } as const;
  const type = businessHolderType(work);
  return replaceAssetHolders(
    client,
    ownerId,
    references.map((reference) => ({
      type,
      id: positionId(reference.position),
      assetIds: reference.assetIds,
    })),
    mediaType,
    { ...options, work },
  );
}

/** Omit the episode only when the entire project is being purged, before its row is removed. */
export async function releaseDramaReferences(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  episodeId?: string,
): Promise<void> {
  const type = businessHolderType({ type: 'drama_project', id: projectId });
  const { rows } = await client.query<{ holder_id: string; asset_id: string }>(
    `DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type=$2
      AND ($3::text IS NULL OR holder_id LIKE $3)
      RETURNING holder_id,asset_id`,
    [ownerId, type, episodeId === undefined ? null : `episode/${episodeId}/%`],
  );
  await releaseDeletedWorkBootstraps(client, ownerId, rows);
}

export function releaseEpisodeReferences(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  episodeId: string,
) {
  return releaseDramaReferences(client, ownerId, projectId, episodeId);
}
