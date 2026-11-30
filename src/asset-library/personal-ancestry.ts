/** Correlated to personal item alias i; only complete active paths produce a row.
 * Search and generic selection must use the same visibility within their SQL snapshot. */
export const personalAncestrySQL = `
  WITH RECURSIVE ancestors AS (
    SELECT f.id,f.parent_id,f.name,f.display_depth,ARRAY[f.id] AS path
    FROM mio_personal_folders f
    WHERE f.id=i.folder_id AND f.owner_id=i.owner_id AND f.deleted_at IS NULL
    UNION ALL
    SELECT f.id,f.parent_id,f.name,f.display_depth,a.path||f.id
    FROM mio_personal_folders f JOIN ancestors a ON f.id=a.parent_id
    WHERE f.owner_id=i.owner_id AND f.deleted_at IS NULL AND f.display_depth=a.display_depth-1
      AND NOT f.id=ANY(a.path) AND cardinality(a.path)<9
  ) SELECT coalesce(jsonb_agg(jsonb_build_object('folderId',id,'name',name)
      ORDER BY display_depth),'[]'::jsonb) AS breadcrumbs FROM ancestors
  HAVING i.folder_id IS NULL OR bool_or(parent_id IS NULL AND display_depth=2)`;
