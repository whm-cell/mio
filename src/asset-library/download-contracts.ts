import type { TreeSelection } from '../personal-library/contracts.ts';
import type { ResolveContext } from './contracts.ts';

export interface BusinessDownloadSource {
  readonly kind: 'business_reference';
  readonly context: ResolveContext;
  readonly positionId: string;
  readonly assetId: string;
}

export type DownloadSource =
  | { readonly kind: 'generation_history'; readonly historyId: string }
  | Extract<TreeSelection, { kind: 'item' }>
  | BusinessDownloadSource;

export type DownloadSelection = DownloadSource | Extract<TreeSelection, { kind: 'folder' }>;

export type DownloadManifest =
  { readonly items: readonly DownloadSelection[] } | { readonly dramaProjectId: string };

export interface DownloadFolder {
  readonly folderId: string;
  readonly parentId: string | null;
  readonly name: string;
}
export interface DownloadFile {
  readonly source: DownloadSource;
  readonly parentId: string | null;
  readonly name: string;
  readonly assetId: string;
  readonly key: string;
  readonly contentType: string;
  readonly size: number;
}
