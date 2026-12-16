import type { MediaFormat } from '../assets/media-formats.ts';
import { HttpError } from '@mio/foundation/errors';
import type { MediaType, ResolveContext } from '../asset-library/contracts.ts';

export const PERSONAL_SELECTION_LIMIT = 200;
export const PERSONAL_SUBTREE_LIMIT = 500;
export const PERSONAL_MAX_DEPTH = 10;
export const PERSONAL_UPLOAD_LIMIT = 20;
export const PERSONAL_UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
export interface PersonalUploadFile {
  readonly filename: string;
  readonly contentType: MediaFormat['canonicalMime'];
  readonly size: number;
}
export interface PersonalUploadInput {
  readonly targetFolderId: string | null;
  readonly files: readonly PersonalUploadFile[];
}
export type PersonalErrorCode =
  | 'FOLDER_NOT_FOUND'
  | 'ITEM_NOT_FOUND'
  | 'SOURCE_NOT_FOUND'
  | 'SOURCE_NOT_ACTIVE'
  | 'FOLDER_NOT_ACTIVE'
  | 'ITEM_NOT_ACTIVE'
  | 'REVISION_CONFLICT'
  | 'FOLDER_NAME_CONFLICT'
  | 'DEPTH_EXCEEDED'
  | 'TREE_CYCLE'
  | 'SUBTREE_LIMIT'
  | 'IDEMPOTENCY_CONFLICT';
export class PersonalLibraryError extends HttpError<PersonalErrorCode> {}
export interface Folder {
  readonly folderId: string;
  readonly parentId: string | null;
  readonly name: string;
  readonly displayDepth: number;
  readonly revision: number;
}
export interface LibraryItem {
  readonly libraryItemId: string;
  readonly folderId: string | null;
  readonly name: string;
  readonly assetId: string;
  readonly mediaType: MediaType;
  readonly revision: number;
}
export interface Breadcrumb {
  readonly folderId: string | null;
  readonly name: string;
  readonly displayDepth: number;
}
export type TreeSelection =
  | { readonly kind: 'folder'; readonly folderId: string }
  | { readonly kind: 'item'; readonly libraryItemId: string };
export type Selection = TreeSelection & { readonly baseRevision: number };
export interface TreeOperation {
  readonly requestId: string;
  readonly items: readonly Selection[];
  readonly targetFolderId: string | null;
}
export type SaveSource =
  | { readonly kind: 'generation_history'; readonly historyId: string }
  | {
      readonly kind: 'business_reference' | 'project_upload';
      readonly assetId: string;
      readonly context: ResolveContext;
      readonly positionId: string;
    };
export interface SaveInput {
  readonly requestId: string;
  readonly targetFolderId: string | null;
  readonly sources: readonly SaveSource[];
}
export interface PersonalCursor {
  readonly ownerId: string;
  readonly folderId: string | null;
  readonly q: string | null;
  readonly rank: 0 | 1;
  readonly name: string;
  readonly id: string;
}
export interface PersonalQuery {
  readonly folderId: string | null;
  readonly q: string | null;
  readonly cursor: PersonalCursor | null;
  readonly limit: number;
}
export interface FolderCreate {
  readonly parentId: string | null;
  readonly name: string;
}
export interface RenameInput {
  readonly name: string;
  readonly baseRevision: number;
}
export interface OperationResult {
  readonly folders: readonly Folder[];
  readonly items: readonly LibraryItem[];
  readonly recycleBatchIds: readonly string[];
}
