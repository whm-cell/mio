import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { PERSONAL_SUBTREE_LIMIT, PersonalLibraryError } from './contracts.ts';
import type { Breadcrumb, Folder, LibraryItem, Selection, TreeSelection } from './contracts.ts';
import type { MediaType } from '../asset-library/contracts.ts';

export interface FolderRow {
  readonly id: string;
  readonly parent_id: string | null;
  readonly name: string;
  readonly display_depth: number;
  readonly revision: number;
  readonly state: 'active' | 'recycled' | 'purged';
}
export interface ItemRow {
  readonly id: string;
  readonly folder_id: string | null;
  readonly name: string;
  readonly asset_id: string;
  readonly media_type: MediaType;
  readonly revision: number;
  readonly state: 'active' | 'recycled' | 'purged';
  readonly source: Readonly<Record<string, unknown>>;
  readonly width: number | null;
  readonly height: number | null;
  readonly duration_seconds: number | null;
  readonly transcript: string | null;
}
export const folderView = (row: FolderRow): Folder => ({
  folderId: row.id,
  parentId: row.parent_id,
  name: row.name,
  displayDepth: row.display_depth,
  revision: row.revision,
});
export const itemView = (row: ItemRow): LibraryItem => ({
  libraryItemId: row.id,
  folderId: row.folder_id,
  name: row.name,
  assetId: row.asset_id,
  mediaType: row.media_type,
  revision: row.revision,
});
const rootBreadcrumb: Breadcrumb = { folderId: null, name: '我的资产', displayDepth: 1 };

/** Account accounting lock is already held by the writer; lock ancestry in stable ID order too. */
export async function folderAncestors(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  ids: readonly string[],
  lock = false,
): Promise<Map<string, FolderRow>> {
  const rows = await client.query<FolderRow>(
    `WITH RECURSIVE ancestors AS (
      SELECT * FROM mio_personal_folders WHERE owner_id=$1 AND id=ANY($2::uuid[])
      UNION SELECT p.* FROM mio_personal_folders p JOIN ancestors a ON p.id=a.parent_id AND p.owner_id=$1
    ) SELECT f.* FROM mio_personal_folders f JOIN ancestors a ON a.id=f.id
      WHERE f.owner_id=$1 ORDER BY f.id ${lock ? 'FOR UPDATE OF f' : ''}`,
    [ownerId, ids],
  );
  return new Map(rows.rows.map((row) => [row.id, row]));
}
export function activeFolder(rows: ReadonlyMap<string, FolderRow>, id: string): FolderRow {
  const row = rows.get(id);
  if (!row) throw new PersonalLibraryError(HTTP_STATUS.NOT_FOUND, 'FOLDER_NOT_FOUND');
  if (row.state !== 'active')
    throw new PersonalLibraryError(HTTP_STATUS.CONFLICT, 'FOLDER_NOT_ACTIVE');
  return row;
}
export function breadcrumbs(rows: ReadonlyMap<string, FolderRow>, id: string | null): Breadcrumb[] {
  const path: Breadcrumb[] = [];
  let current = id;
  while (current !== null) {
    const row = rows.get(current)!;
    path.push({ folderId: row.id, name: row.name, displayDepth: row.display_depth });
    current = row.parent_id;
  }
  return [rootBreadcrumb, ...path.reverse()];
}
export interface SelectedTree {
  readonly roots: readonly TreeSelection[];
  readonly folders: readonly FolderRow[];
  readonly items: readonly ItemRow[];
  readonly ancestors: ReadonlyMap<string, FolderRow>;
}

/** Bounded recursive expansion; LIMIT is inside the recursive consumer, not after an unbounded sort. */
export async function selectTree(
  client: PoolClient,
  ownerId: string,
  selection: readonly (TreeSelection | Selection)[],
  targetId?: string | null,
): Promise<SelectedTree> {
  const write = targetId !== undefined;
  const folderIds = selection.flatMap((s) => (s.kind === 'folder' ? [s.folderId] : []));
  const itemIds = selection.flatMap((s) => (s.kind === 'item' ? [s.libraryItemId] : []));
  const selectedItems =
    itemIds.length === 0
      ? []
      : (
          await client.query<ItemRow>(
            `SELECT * FROM mio_personal_items WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id ${write ? 'FOR UPDATE' : ''}`,
            [ownerId, itemIds],
          )
        ).rows;
  const parentIds = [
    ...folderIds,
    ...(write || folderIds.length > 0
      ? selectedItems.flatMap((item) => (item.folder_id === null ? [] : [item.folder_id]))
      : []),
    ...(targetId == null ? [] : [targetId]),
  ];
  const ancestors =
    parentIds.length === 0
      ? new Map<string, FolderRow>()
      : await folderAncestors(client, ownerId, parentIds, write);
  if (targetId != null) activeFolder(ancestors, targetId);
  const itemById = new Map(selectedItems.map((row) => [row.id, row]));
  for (const s of selection) {
    const row = s.kind === 'folder' ? ancestors.get(s.folderId) : itemById.get(s.libraryItemId);
    if (!row || (!write && row.state === 'purged'))
      throw new PersonalLibraryError(
        HTTP_STATUS.NOT_FOUND,
        s.kind === 'folder' ? 'FOLDER_NOT_FOUND' : 'ITEM_NOT_FOUND',
      );
    if (row.state !== 'active')
      throw new PersonalLibraryError(
        HTTP_STATUS.CONFLICT,
        s.kind === 'folder' ? 'FOLDER_NOT_ACTIVE' : 'ITEM_NOT_ACTIVE',
      );
    if ('baseRevision' in s && row.revision !== s.baseRevision)
      throw new PersonalLibraryError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
  }
  const selectedFolders = new Set(folderIds);
  const roots =
    selectedFolders.size === 0
      ? selection
      : selection.filter((s) => {
          let parent =
            s.kind === 'folder'
              ? ancestors.get(s.folderId)!.parent_id
              : itemById.get(s.libraryItemId)!.folder_id;
          while (parent !== null) {
            if (selectedFolders.has(parent)) return false;
            parent = ancestors.get(parent)!.parent_id;
          }
          return true;
        });
  const rootsIds = roots.flatMap((s) => (s.kind === 'folder' ? [s.folderId] : []));
  const folders =
    rootsIds.length === 0
      ? []
      : (
          await client.query<FolderRow>(
            `WITH RECURSIVE subtree AS (
      SELECT * FROM mio_personal_folders WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND state='active'
      UNION ALL SELECT f.* FROM mio_personal_folders f JOIN subtree p ON f.parent_id=p.id
        WHERE f.owner_id=$1 AND f.state='active'
    ) SELECT * FROM subtree LIMIT $3`,
            [ownerId, rootsIds, PERSONAL_SUBTREE_LIMIT + 1],
          )
        ).rows;
  if (folders.length > PERSONAL_SUBTREE_LIMIT)
    throw new PersonalLibraryError(HTTP_STATUS.CONFLICT, 'SUBTREE_LIMIT');
  const items =
    folders.length === 0
      ? selectedItems
      : (
          await client.query<ItemRow>(
            `SELECT * FROM mio_personal_items WHERE owner_id=$1 AND state='active'
      AND (folder_id=ANY($2::uuid[]) OR id=ANY($3::uuid[])) LIMIT $4`,
            [
              ownerId,
              folders.map((f) => f.id),
              itemIds,
              PERSONAL_SUBTREE_LIMIT + 1 - folders.length,
            ],
          )
        ).rows;
  if (folders.length + items.length > PERSONAL_SUBTREE_LIMIT)
    throw new PersonalLibraryError(HTTP_STATUS.CONFLICT, 'SUBTREE_LIMIT');
  return { roots, folders, items, ancestors };
}
