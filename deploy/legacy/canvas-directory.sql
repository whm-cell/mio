-- The caller loads src and bindings from a frozen, owner-checked source.
-- Recover only mixed image inputs. Require exact equality after applying the
-- same stable partition as the importer, including node and binding order.
CREATE TEMP TABLE selected ON COMMIT DROP AS
WITH split AS (
  SELECT s.id, n.node->>'id' AS node_id, n.pos, n.node,
         n.node->'props'->'imageSourceIds' AS original,
         parts.images, parts.prompts
  FROM src s
  JOIN bindings b USING (id,owner_id)
  CROSS JOIN LATERAL jsonb_array_elements(s.document->'records') WITH ORDINALITY n(node,pos)
  CROSS JOIN LATERAL (
    SELECT coalesce(jsonb_agg(i.ref ORDER BY i.idx) FILTER (WHERE r.item->'props'->>'nodeType'<>'text'), '[]') AS images,
           jsonb_agg(i.ref ORDER BY i.idx) FILTER (WHERE r.item->'props'->>'nodeType'='text') AS prompts
    FROM jsonb_array_elements(n.node->'props'->'imageSourceIds') WITH ORDINALITY i(ref,idx)
    JOIN jsonb_array_elements(s.document->'records') r(item) ON r.item->'id'=i.ref
  ) parts
  WHERE b.verified AND n.node->'props'->>'nodeType'='image'
    AND NOT (n.node->'props' ? 'textSourceIds') AND parts.prompts IS NOT NULL
    AND jsonb_array_length(parts.images)+jsonb_array_length(parts.prompts)
        =jsonb_array_length(n.node->'props'->'imageSourceIds')
), normalized AS (
  SELECT s.id, jsonb_object_agg(a.node_id,a.original) FILTER (WHERE a.node_id IS NOT NULL) AS image_inputs,
    array_agg(n.node->>'id' ORDER BY n.pos) FILTER (WHERE n.node#>>'{props,assetId}'='') AS empty_asset_nodes,
    jsonb_set(s.document,'{records}',jsonb_agg(
      CASE WHEN a.node_id IS NULL THEN
        CASE WHEN n.node#>>'{props,assetId}'='' THEN n.node #- '{props,assetId}' ELSE n.node END
      ELSE
        jsonb_set(jsonb_set(n.node,'{props,imageSourceIds}',a.images),'{props,textSourceIds}',a.prompts)
      END ORDER BY n.pos)) AS document
  FROM src s
  JOIN bindings b USING(id,owner_id)
  CROSS JOIN LATERAL jsonb_array_elements(s.document->'records') WITH ORDINALITY n(node,pos)
  LEFT JOIN split a ON a.id=s.id AND a.pos=n.pos
  WHERE b.verified
  GROUP BY s.id
)
SELECT s.id,s.owner_id,b.target_project,s.project_id,s.parent_canvas_id,s.root_id,s.creation_session_id,s.title,
       s.revision,s.sort_order,s.engine,s.engine_version,s.schema_version,s.created_at,s.updated_at,b.verified,n.image_inputs,n.empty_asset_nodes
FROM src s JOIN bindings b USING(id,owner_id)
JOIN mio_canvas_projects p ON p.id=b.target_project AND p.owner_id=s.owner_id AND p.archived_at IS NULL
LEFT JOIN mio_canvases c ON c.id=s.id
LEFT JOIN normalized n ON n.id=s.id
WHERE (s.project_id IS NULL OR s.project_id=p.id) AND
 ((b.verified AND c.owner_id=s.owner_id AND c.project_id=p.id AND c.archived_at IS NULL AND c.revision=s.revision
   AND c.document=coalesce(n.document,s.document) AND c.title=s.title) OR (NOT b.verified AND c.id IS NULL));

DO $$
BEGIN
  IF (SELECT count(*) FROM selected) <> (SELECT count(*) FROM src)
     OR (SELECT count(*) FROM selected) <> (SELECT count(*) FROM bindings)
  THEN RAISE EXCEPTION 'canvas source or native document mismatch'; END IF;
END $$;
INSERT INTO mio_legacy_canvas_directory SELECT * FROM selected ON CONFLICT (id) DO UPDATE SET
  verified=true,image_inputs=excluded.image_inputs,empty_asset_nodes=excluded.empty_asset_nodes
WHERE NOT mio_legacy_canvas_directory.verified AND excluded.verified
  AND mio_legacy_canvas_directory.owner_id=excluded.owner_id
  AND mio_legacy_canvas_directory.target_project=excluded.target_project;
DO $$
BEGIN
  IF EXISTS(SELECT * FROM selected EXCEPT SELECT * FROM mio_legacy_canvas_directory)
     OR EXISTS(SELECT * FROM mio_legacy_canvas_directory EXCEPT SELECT * FROM selected)
  THEN RAISE EXCEPTION 'canvas directory drift'; END IF;
END $$;
