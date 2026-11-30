import type { Breadcrumb } from '../personal-library/contracts.ts';

export interface RecycleCursor {
  readonly ownerId: string;
  readonly deletedAt: string;
  readonly batchId: string;
}
export interface RecycleQuery {
  readonly limit: number;
  readonly cursor: RecycleCursor | null;
}
export interface RecycleSelection {
  readonly requestId: string;
  readonly batchIds: readonly string[];
}
export interface RestoredPosition {
  readonly actualParentId: string | null;
  readonly actualPath: readonly Breadcrumb[];
  readonly actualName: string;
  readonly renamed: boolean;
  readonly fallbackToRoot: boolean;
}
