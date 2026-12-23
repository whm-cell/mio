import { HttpError } from '@mio/foundation/errors';

export type MediaType = 'image' | 'video' | 'audio';
export type HistoryState = 'active' | 'recycled' | 'purged';
export interface ProjectHistoryContext {
  readonly projectId: string;
  readonly contextType: string;
  readonly contextId: string;
}
export type HistoryContext = ProjectHistoryContext;
export type HistorySource = 'workbench';
export interface HistoryRegistration {
  readonly ownerId: string;
  readonly producerKind: string;
  readonly businessTaskId: string;
  readonly outputIndex: number;
  readonly assetId: string;
  readonly mediaType: MediaType;
  /** Real per-output completion time supplied by the producing domain; never inferred. */
  readonly completedAt: string;
  readonly outputKind: 'generation' | 'edit' | 'export';
  readonly displayPrompt: string | null;
  readonly transcript: string | null;
  readonly displayName?: string;
  readonly sourceLabel: string;
  readonly sourceSnapshot: Readonly<Record<string, unknown>>;
  readonly context?: { readonly contextType: 'workbench' } | ProjectHistoryContext;
  readonly width: number | null;
  readonly height: number | null;
  readonly durationSeconds: number | null;
}
export interface AudioAssetEvent {
  readonly ownerId: string;
  readonly history?: HistoryRegistration;
  /** Only verified producer-owned outputs, never the user's input sample upload. */
  readonly bootstrapAssetIds?: readonly string[];
  readonly retireUnpublishedKeys?: readonly string[];
  readonly holders: readonly {
    readonly holderType: 'audio_record' | 'provider_voice' | 'audio_job';
    readonly holderId: string;
    readonly assetIds: readonly string[];
  }[];
}
export interface HistoryCursor {
  readonly ownerId: string;
  readonly source?: HistorySource | null;
  readonly mediaType: MediaType | null;
  readonly completedAt: string | null;
  readonly historySeq: string;
}
export interface HistoryQuery {
  readonly source?: HistorySource | null;
  readonly mediaType: MediaType | null;
  readonly limit: number;
  readonly cursor: HistoryCursor | null;
}
export interface HistoryDeletion {
  readonly requestId: string;
  readonly historyIds: readonly string[];
}
export interface HistoryClear {
  readonly requestId: string;
  readonly source: HistorySource;
  readonly mediaType: MediaType;
}
export interface ResolveContext {
  readonly type: 'canvas' | 'drama_project';
  readonly id: string;
}
export interface ResolveInput {
  readonly assetIds: readonly string[];
  readonly materialIds: readonly string[];
  readonly context: ResolveContext | null;
  readonly historyId?: string;
  readonly turnId?: string;
  /** Internal page projection only. The public turnId grants access to inputs alone. */
  readonly turnIds?: readonly string[];
}
export interface AssetPreview {
  readonly originalUrl: string;
  readonly downloadUrl: string;
  readonly thumbnailUrl: string | null;
  readonly posterUrl: string | null;
  readonly previewVideoUrl: string | null;
  readonly hlsUrl: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly durationSeconds: number | null;
  readonly transcript: string | null;
  readonly expiresIn: 600;
}
export type AssetLibraryErrorCode =
  | 'DOWNLOAD_EXPANSION_LIMIT'
  | 'DOWNLOAD_SOURCE_CHANGED'
  | 'PROJECT_NOT_FOUND'
  | 'RECYCLE_BATCH_NOT_FOUND'
  | 'RECYCLE_BATCH_NOT_OPEN'
  | 'RECYCLE_BATCH_EXPIRED'
  | 'HISTORY_NOT_FOUND'
  | 'HISTORY_NOT_ACTIVE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'ASSET_NOT_FOUND'
  | 'IMPORT_INVALID'
  | 'IMPORT_TOO_LARGE';
export class AssetLibraryError extends HttpError<AssetLibraryErrorCode> {}
