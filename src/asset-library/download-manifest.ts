import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { DownloadError } from './download-contracts.ts';
import type { DownloadSource, ManifestSource } from './download-contracts.ts';
import { assignDownloadPaths } from './download-paths.ts';
import type { DownloadPathNode } from './download-paths.ts';
import {
  downloadOriginal,
  downloadSourceKey,
  readDownloadOriginals,
} from './download-originals.ts';
import { folderDetails } from './personal-folders.ts';

const maxNodes = 5000;
type FolderRow = { id: string; parent_id: string | null; name: string; valid: boolean };

function expansionLimit() {
  throw new DownloadError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_EXPANSION_LIMIT');
}

/** Caller owns one read-only snapshot. All preflight completes before any signing. */
export async function readDownloadManifest(
  client: PoolClient,
  owner: string,
  selections: readonly ManifestSource[],
) {
  const folderIds = new Set(
    selections.flatMap((s) => (s.kind === 'personal_folder' ? [s.folderId] : [])),
  );
  const explicit = new Map(
    selections.flatMap((s) =>
      s.kind === 'personal_folder' ? [] : [[downloadSourceKey(s), s] as const],
    ),
  );
  const originals = await readDownloadOriginals(client, owner, [...explicit.values()]);
  const ancestors = new Map<string, Awaited<ReturnType<typeof folderDetails>>>();
  const ancestry = async (id: string) => {
    let details = ancestors.get(id);
    if (!details) {
      details = await folderDetails(client, owner, id);
      ancestors.set(id, details);
    }
    return details;
  };
  const roots: string[] = [];
  for (const id of folderIds) {
    const details = await ancestry(id);
    if (!details.breadcrumbs.slice(0, -1).some((a) => folderIds.has(a.folderId))) roots.push(id);
  }
  // Validate explicit children even when a selected parent later absorbs their position.
  for (const row of originals.values()) {
    downloadOriginal(owner, row, true);
    if (row.folder_id) await ancestry(row.folder_id);
  }
  const folders = roots.length
    ? (
        await client.query<FolderRow>(
          `WITH RECURSIVE tree AS (
       SELECT id,parent_id,name,display_depth,ARRAY[id] AS path,true AS valid
       FROM mio_personal_folders WHERE owner_id=$1 AND id=ANY($2::uuid[]) AND deleted_at IS NULL
       UNION ALL
       SELECT f.id,f.parent_id,f.name,f.display_depth,t.path||f.id,
         f.display_depth=t.display_depth+1 AND NOT f.id=ANY(t.path) AND cardinality(t.path)<9 AS valid
       FROM mio_personal_folders f JOIN tree t ON f.parent_id=t.id
       WHERE f.owner_id=$1 AND f.deleted_at IS NULL AND t.valid
     ) SELECT id,parent_id,name,valid FROM tree LIMIT $3`,
          [owner, roots, maxNodes + 1],
        )
      ).rows
    : [];
  if (folders.length > maxNodes) expansionLimit();
  if (folders.some((f) => !f.valid))
    throw new DownloadError(HTTP_STATUS.CONFLICT, 'DOWNLOAD_SOURCE_UNAVAILABLE');
  if (folders.length + explicit.size > maxNodes) expansionLimit();
  const folderSet = new Set(folders.map((f) => f.id));
  // Do not join/filter original availability here: every active logical item must be checked.
  const extraIds = folders.length
    ? (
        await client.query<{ id: string }>(
          `SELECT id FROM mio_personal_items WHERE owner_id=$1 AND deleted_at IS NULL
       AND folder_id=ANY($2::uuid[]) AND NOT id=ANY($3::uuid[]) LIMIT $4`,
          [
            owner,
            [...folderSet],
            [...explicit.values()].flatMap((s) =>
              s.kind === 'personal_library' ? [s.libraryItemId] : [],
            ),
            maxNodes + 1 - folders.length - explicit.size,
          ],
        )
      ).rows
    : [];
  if (folders.length + explicit.size + extraIds.length > maxNodes) expansionLimit();
  const extraSources: DownloadSource[] = extraIds.map((f) => ({
    kind: 'personal_library',
    libraryItemId: f.id,
  }));
  const expanded = await readDownloadOriginals(client, owner, extraSources);
  for (const [key, row] of expanded) originals.set(key, row);
  for (const source of extraSources) explicit.set(downloadSourceKey(source), source);
  const nodes: DownloadPathNode[] = folders.map((f) => ({
    kind: 'folder',
    id: 'folder:' + f.id,
    parentId: f.parent_id && folderSet.has(f.parent_id) ? 'folder:' + f.parent_id : null,
    name: f.name,
  }));
  const files = [...explicit].map(([id, source]) => {
    const row = originals.get(id)!;
    const view = downloadOriginal(owner, row, true);
    nodes.push({
      kind: 'file',
      id,
      parentId: row.folder_id && folderSet.has(row.folder_id) ? 'folder:' + row.folder_id : null,
      name: row.logical_name,
      contentType: row.content_type,
    });
    return { id, source, objectKey: row.raw_key, ...view, sha256: row.sha256! };
  });
  const paths = assignDownloadPaths(nodes);
  const compare = (a: { path: string }, b: { path: string }) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  return {
    directories: folders
      .map((f) => ({
        path: paths.get('folder:' + f.id)!,
        source: { kind: 'personal_folder' as const, folderId: f.id },
      }))
      .sort(compare),
    files: files.map(({ id, ...file }) => ({ ...file, path: paths.get(id)! })).sort(compare),
  };
}
