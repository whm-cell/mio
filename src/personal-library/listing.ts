import type { Pool } from 'pg';
import type { Breadcrumb, PersonalQuery } from './contracts.ts';
import { activeFolder, breadcrumbs, folderAncestors, folderView, itemView } from './tree.ts';
import type { FolderRow, ItemRow } from './tree.ts';

interface FileNode extends ItemRow {
  readonly content_type: string;
  readonly size_bytes: string;
}
type NodeRow =
  | { readonly rank: 0; readonly id: string; readonly name: string; readonly node: FolderRow }
  | { readonly rank: 1; readonly id: string; readonly name: string; readonly node: FileNode };

/** Literal substring search: % and _ in a user's filename query are not LIKE wildcards. */
export const personalNodesSQL = `
  SELECT * FROM (
    SELECT 0 AS rank,f.id,f.name,to_jsonb(f) AS node FROM mio_personal_folders f
      WHERE f.owner_id=$1 AND f.state='active' AND $3::text IS NULL
        AND f.parent_id IS NOT DISTINCT FROM $2::uuid
    UNION ALL
    SELECT 1 AS rank,i.id,i.name,to_jsonb(i)||jsonb_build_object('content_type',a.content_type,'size_bytes',a.size_bytes::text) AS node
      FROM mio_personal_items i JOIN mio_assets a ON a.id=i.asset_id AND a.owner_id=i.owner_id
      WHERE i.owner_id=$1 AND i.state='active'
        AND (($3::text IS NULL AND i.folder_id IS NOT DISTINCT FROM $2::uuid)
          OR ($3::text IS NOT NULL AND i.name ILIKE $3 ESCAPE '\\'))
  ) n WHERE $4::integer IS NULL OR (rank,name COLLATE "C",id)>($4,$5::text COLLATE "C",$6::uuid)
  ORDER BY rank,name COLLATE "C",id LIMIT $7`;

/** One read snapshot keeps paths and cursor rows coherent with concurrent atomic subtree writes. */
export async function listNodes(pool: Pool, ownerId: string, query: PersonalQuery) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const pattern = query.q === null ? null : `%${query.q.replace(/[\\%_]/g, '\\$&')}%`;
    const result = await client.query<NodeRow>(personalNodesSQL, [
      ownerId,
      query.folderId,
      pattern,
      query.cursor?.rank ?? null,
      query.cursor?.name ?? null,
      query.cursor?.id ?? null,
      query.limit + 1,
    ]);
    const page = result.rows.slice(0, query.limit);
    const ids = page.flatMap((r) =>
      r.rank === 1 && r.node.folder_id !== null ? [r.node.folder_id] : [],
    );
    const ancestors = await folderAncestors(client, ownerId, [
      ...ids,
      ...(query.folderId === null ? [] : [query.folderId]),
    ]);
    const folder = query.folderId === null ? null : activeFolder(ancestors, query.folderId);
    const items = page.map((row) =>
      row.rank === 0
        ? { kind: 'folder' as const, ...folderView(row.node) }
        : {
            kind: 'item' as const,
            ...itemView(row.node),
            contentType: row.node.content_type,
            size: Number(row.node.size_bytes),
            width: row.node.width,
            height: row.node.height,
            durationSeconds: row.node.duration_seconds,
            transcript: row.node.transcript,
            path: breadcrumbs(ancestors, row.node.folder_id) as readonly Breadcrumb[],
          },
    );
    const last = page.at(-1);
    await client.query('COMMIT');
    return {
      folderId: query.folderId,
      displayDepth: folder === null ? 1 : folder.display_depth,
      breadcrumbs: breadcrumbs(ancestors, query.folderId),
      items,
      nextCursor:
        result.rows.length > query.limit && last
          ? Buffer.from(
              JSON.stringify({
                ownerId,
                folderId: query.folderId,
                q: query.q,
                rank: last.rank,
                name: last.name,
                id: last.id,
              }),
            ).toString('base64url')
          : null,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
