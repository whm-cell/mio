import type { LegacyMediaLink } from './extract-media.ts';
import type { MigrationAsset, MigrationMediaType } from './load-model.ts';
import { identity, nativeId } from './transform-core.ts';
import type { TransformEvidence } from './transform-core.ts';
import { confirmedOutput } from './transform-history.ts';
import type { MigrationMedia } from './transform-media.ts';

export interface DramaScope {
  readonly ownerId: string;
  readonly projectId: string;
  readonly sourceId: string;
  readonly evidence: TransformEvidence;
  readonly media: MigrationMedia;
}

export function holdDrama(scope: DramaScope, position: string, assetIds: readonly string[]) {
  if (assetIds.length > 0)
    scope.evidence.references.push({
      ownerId: scope.ownerId,
      context: { type: 'drama_project', id: scope.projectId },
      positionId: position,
      assetIds: [...new Set(assetIds)],
    });
}

export function candidateSource(scope: DramaScope, link: LegacyMediaLink) {
  const result = scope.media.linkedResult(scope.ownerId, link);
  const confirmed = result !== null && confirmedOutput(result);
  return {
    source:
      link.origin === 'upload'
        ? ('project_upload' as const)
        : confirmed && result.outputKind === 'generation'
          ? ('generated' as const)
          : confirmed && result.outputKind === 'edit'
            ? ('edited' as const)
            : ('library_selected' as const),
    taskId: confirmed ? nativeId('legacy-production-task', result.businessTaskId) : null,
    outputIndex: confirmed ? result.outputIndex : null,
  };
}

export function candidate(
  scope: DramaScope,
  kind: string,
  row: { id: string; asset: LegacyMediaLink; displayPrompt: string | null },
  asset: MigrationAsset,
  createdAt: string,
) {
  return {
    ...identity(kind, row),
    ...candidateSource(scope, row.asset),
    assetId: asset.id,
    displayPrompt: row.displayPrompt,
    createdAt,
  };
}

export function validMedia(
  scope: DramaScope,
  link: LegacyMediaLink | null,
  type: MigrationMediaType,
) {
  return scope.media.resolve(scope.ownerId, link, type);
}
