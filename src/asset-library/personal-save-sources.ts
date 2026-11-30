import type { PoolClient } from 'pg';
import { dramaPositionsSQL, dramaPositionTables } from './drama-positions.ts';
import { PersonalFolderError } from './personal-contracts.ts';
import { personalSaveSourceKey } from './personal-save-input.ts';
import type { PersonalSaveSource } from './personal-save-input.ts';

type SaveSource = {
  source_key: string;
  asset_id: string;
  display_name: string;
  source_kind: string;
  source_id: string;
  project_id: string | null;
  canvas_id: string | null;
};
const canvasIdentity = `JOIN mio_canvases c ON c.id=s.canvas_id AND c.owner_id=$1
  JOIN mio_canvas_projects p ON p.id=c.project_id AND p.owner_id=c.owner_id`;
const resultIdentity = `JOIN mio_canvas_nodes n ON n.canvas_id=c.id AND n.owner_id=c.owner_id AND n.active
  JOIN mio_canvas_results r ON r.node_instance_id=n.instance_id AND r.canvas_id=n.canvas_id AND r.owner_id=n.owner_id
  JOIN mio_library_references h ON h.owner_id=r.owner_id AND h.asset_id=r.asset_id
    AND h.consumer_kind='canvas-result' AND h.resource_id=r.canvas_id::text AND h.position_key=r.id::text`;

/** Exact saved business locations authorize reuse; arbitrary reference rows never do. */
export async function readPersonalSaveSources(
  client: PoolClient,
  owner: string,
  sources: readonly PersonalSaveSource[],
  lockSources: boolean,
) {
  const input = sources.map((source) => ({
    key: personalSaveSourceKey(source),
    kind: source.kind,
    id:
      source.kind === 'generation_history'
        ? source.historyId
        : source.kind === 'business_reference'
          ? source.resultId
          : source.assetId,
    canvas_id:
      source.kind === 'generation_history' || source.kind === 'drama_result'
        ? null
        : source.canvasId,
    project_id: source.kind === 'drama_result' ? source.projectId : null,
  }));
  const ctes: string[] = [];
  if (sources.some((s) => s.kind === 'generation_history'))
    ctes.push(`history AS MATERIALIZED (
    SELECT s.key AS source_key,a.id AS asset_id,h.display_name,'generation_history'::text AS source_kind,h.id AS source_id,
      NULL::uuid AS project_id,NULL::uuid AS canvas_id
    FROM jsonb_to_recordset($2::jsonb) s(key text,kind text,id uuid,canvas_id uuid)
    JOIN mio_library_history h ON s.kind='generation_history' AND h.id=s.id AND h.owner_id=$1 AND h.deleted_at IS NULL
    JOIN mio_library_outputs o ON o.id=h.output_id AND o.owner_id=h.owner_id AND o.asset_id=h.asset_id
    JOIN mio_assets a ON a.id=h.asset_id AND a.owner_id=h.owner_id AND a.state='ready' AND a.raw_key IS NOT NULL AND a.raw_key<>''
      AND h.media_type=split_part(a.content_type,'/',1)
    ${lockSources ? 'ORDER BY a.id,h.id FOR SHARE OF h,o' : ''})`);
  if (sources.some((s) => s.kind === 'business_reference' || s.kind === 'project_upload')) {
    const present = (
      await client.query<{
        present: boolean;
      }>(`SELECT to_regclass('mio_canvas_projects') IS NOT NULL
      AND to_regclass('mio_canvases') IS NOT NULL AND to_regclass('mio_canvas_nodes') IS NOT NULL
      AND to_regclass('mio_canvas_results') IS NOT NULL AS present`)
    ).rows[0]!.present;
    if (present && sources.some((s) => s.kind === 'business_reference'))
      ctes.push(`business AS MATERIALIZED (
      SELECT s.key AS source_key,a.id AS asset_id,a.filename AS display_name,'canvas_result'::text AS source_kind,r.id AS source_id,
        p.id AS project_id,c.id AS canvas_id
      FROM jsonb_to_recordset($2::jsonb) s(key text,kind text,id uuid,canvas_id uuid)
      ${canvasIdentity} ${resultIdentity}
      JOIN mio_assets a ON a.id=r.asset_id AND a.owner_id=r.owner_id AND a.state='ready' AND a.raw_key IS NOT NULL AND a.raw_key<>''
      WHERE s.kind='business_reference' AND r.id=s.id AND r.node_type=n.node_type
        AND n.node_type=split_part(a.content_type,'/',1)
      ${lockSources ? 'ORDER BY c.id,r.id FOR SHARE OF n,r' : ''})`);
    if (present && sources.some((s) => s.kind === 'project_upload'))
      ctes.push(`uploads AS MATERIALIZED (
      SELECT s.key AS source_key,a.id AS asset_id,a.filename AS display_name,'canvas_upload'::text AS source_kind,c.id AS source_id,
        p.id AS project_id,c.id AS canvas_id
      FROM jsonb_to_recordset($2::jsonb) s(key text,kind text,id uuid,canvas_id uuid)
      ${canvasIdentity}
      JOIN mio_assets a ON a.id=s.id AND a.owner_id=c.owner_id AND a.state='ready' AND a.raw_key IS NOT NULL AND a.raw_key<>''
      JOIN mio_asset_direct_uploads d ON d.asset_id=a.id AND d.owner_id=a.owner_id
      WHERE s.kind='project_upload' AND NOT EXISTS (SELECT 1 FROM mio_asset_upload_policies u WHERE u.asset_id=a.id)
        AND EXISTS (SELECT 1 FROM mio_canvases v ${resultIdentity}
          WHERE v.id=c.id AND r.asset_id=a.id AND r.node_type=n.node_type
            AND n.node_type=split_part(a.content_type,'/',1))
      ${lockSources ? 'ORDER BY c.id,a.id FOR SHARE OF d' : ''})`);
  }
  if (sources.some((source) => source.kind === 'drama_result')) {
    const present = (
      await client.query<{ present: boolean }>(
        'SELECT bool_and(to_regclass(name) IS NOT NULL) AS present FROM unnest($1::text[]) name',
        [[...dramaPositionTables]],
      )
    ).rows[0]?.present;
    if (present)
      ctes.push(`drama AS MATERIALIZED (
      SELECT DISTINCT ON(s.key) s.key AS source_key,a.id AS asset_id,a.filename AS display_name,
        'drama_result'::text AS source_kind,a.id AS source_id,p.id AS project_id,NULL::uuid AS canvas_id
      FROM jsonb_to_recordset($2::jsonb) s(key text,kind text,id uuid,project_id uuid)
      JOIN mio_drama_projects p ON p.id=s.project_id AND p.owner_id=$1
      JOIN (${dramaPositionsSQL}) d ON d.project_id=p.id AND d.owner_id=p.owner_id AND d.asset_id=s.id
      JOIN mio_library_references r ON r.owner_id=d.owner_id AND r.asset_id=d.asset_id
        AND r.consumer_kind=d.kind AND r.resource_id=d.resource_id AND r.position_key=d.position_key
      JOIN mio_assets a ON a.id=d.asset_id AND a.owner_id=d.owner_id AND a.state='ready' AND a.raw_key<>''
      WHERE s.kind='drama_result' ORDER BY s.key,d.kind,d.resource_id,d.position_key)`);
    if (present && lockSources) {
      // Parent/asset locks are already held by the save transaction. Lock exact retained
      // positions through the owning project, then re-read this same snapshot below.
      const projects = [
        ...new Set(
          sources.flatMap((source) => (source.kind === 'drama_result' ? [source.projectId] : [])),
        ),
      ];
      await client.query(
        'SELECT id FROM mio_drama_projects WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE',
        [owner, projects],
      );
    }
  }
  if (!ctes.length) return new Map<string, SaveSource>();
  const names = ctes.map((c) => c.slice(0, c.indexOf(' ')));
  const rows = (
    await client.query<SaveSource>(
      'WITH ' + ctes.join(',') + ' ' + names.map((n) => 'SELECT * FROM ' + n).join(' UNION ALL '),
      [owner, JSON.stringify(input)],
    )
  ).rows;
  return new Map(rows.map((row) => [row.source_key, row]));
}

/** Context locks precede physical asset locks, matching canvas graph and result writes. */
export async function lockPersonalSaveCanvases(
  client: PoolClient,
  owner: string,
  sources: Map<string, SaveSource>,
) {
  const dramaProjects = [
    ...new Set(
      [...sources.values()]
        .filter((source) => source.source_kind === 'drama_result')
        .map((source) => source.project_id!),
    ),
  ];
  if (dramaProjects.length) {
    const locked = await client.query(
      'SELECT id FROM mio_drama_projects WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE',
      [owner, dramaProjects],
    );
    if (locked.rowCount !== dramaProjects.length) throw new PersonalFolderError('SOURCE_NOT_FOUND');
  }
  const rows = [...sources.values()].filter((s) => s.canvas_id !== null);
  if (!rows.length) return;
  const projects = [...new Set(rows.map((s) => s.project_id!))],
    canvases = [...new Set(rows.map((s) => s.canvas_id!))];
  const p = await client.query(
    'SELECT id FROM mio_canvas_projects WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE',
    [owner, projects],
  );
  const c = await client.query<{ id: string; project_id: string }>(
    'SELECT id,project_id FROM mio_canvases WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE',
    [owner, canvases],
  );
  const parents = new Map(c.rows.map((row) => [row.id, row.project_id]));
  if (
    p.rowCount !== projects.length ||
    c.rowCount !== canvases.length ||
    rows.some((row) => parents.get(row.canvas_id!) !== row.project_id)
  )
    throw new PersonalFolderError('SOURCE_NOT_FOUND');
}
