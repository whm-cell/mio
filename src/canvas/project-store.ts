import type { Pool, PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import { CanvasError } from './contracts.ts';
import type { CanvasDocument } from './contracts.ts';
import type { ProjectRow } from './rows.ts';

export async function ownedProject(
  database: Pick<Pool, 'query'>,
  owner: string,
  projectId: string,
) {
  const row = (
    await database.query<ProjectRow>(
      `SELECT p.id,p.name,p.list_order,p.created_at,p.updated_at,p.archived_at,p.canvas_order_version,(
        SELECT id FROM mio_canvases WHERE owner_id=p.owner_id AND project_id=p.id AND archived_at IS NULL
        ORDER BY COALESCE(sort_order,list_order) LIMIT 1
      ) AS default_canvas_id FROM mio_canvas_projects p WHERE p.owner_id=$1 AND p.id=$2`,
      [owner, projectId],
    )
  ).rows[0];
  if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
  return row;
}

export function requireActiveProject(project: ProjectRow): void {
  if (project.archived_at !== null) throw new CanvasError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
}

export async function insertProject(client: PoolClient, owner: string, name: string) {
  const projectId = createId();
  await client.query('INSERT INTO mio_canvas_projects(id,owner_id,name) VALUES($1,$2,$3)', [
    projectId,
    owner,
    name,
  ]);
  return projectId;
}

export async function insertCanvas(
  client: PoolClient,
  owner: string,
  projectId: string,
  title: string,
  document: CanvasDocument,
) {
  const canvasId = createId();
  await client.query(
    'INSERT INTO mio_canvases(id,owner_id,project_id,title,document) VALUES($1,$2,$3,$4,$5::jsonb)',
    [canvasId, owner, projectId, title, JSON.stringify(document)],
  );
  return { canvasId, projectId, title, revision: 0 };
}

export async function advanceCanvasOrder(
  client: PoolClient,
  owner: string,
  projectId: string,
  orderChanged = false,
) {
  const { rows } = await client.query<{ canvas_order_version: number }>(
    `UPDATE mio_canvas_projects SET canvas_order_version=canvas_order_version+1,
      updated_at=CASE WHEN $3 THEN clock_timestamp() ELSE updated_at END
      WHERE owner_id=$1 AND id=$2 RETURNING canvas_order_version`,
    [owner, projectId, orderChanged],
  );
  return rows[0]!.canvas_order_version;
}

export async function writeCanvasOrder(
  client: PoolClient,
  owner: string,
  projectId: string,
  expectedOrderVersion: number,
  canvasIds: readonly string[],
) {
  const project = await ownedProject(client, owner, projectId);
  requireActiveProject(project);
  if (project.canvas_order_version !== expectedOrderVersion)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_ORDER_VERSION_CONFLICT');
  const active = await client.query<{ id: string }>(
    `SELECT id FROM mio_canvases WHERE owner_id=$1 AND project_id=$2 AND archived_at IS NULL
      ORDER BY COALESCE(sort_order,list_order)`,
    [owner, projectId],
  );
  const members = new Set(active.rows.map(({ id }) => id));
  if (members.size !== canvasIds.length || canvasIds.some((id) => !members.has(id)))
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_ORDER_MEMBERSHIP_CONFLICT');
  // Lock the project before its children, in the same order as edit leases.
  const orderChanged = active.rows.some((row, index) => row.id !== canvasIds[index]);
  const canvasOrderVersion = await advanceCanvasOrder(client, owner, projectId, orderChanged);
  // Assign the existing order slots so later canvas creation still appends after the sorted set.
  await client.query(
    `WITH slots AS (
       SELECT list_order,row_number() OVER (ORDER BY list_order) AS ordinal
       FROM mio_canvases WHERE owner_id=$1 AND project_id=$2 AND archived_at IS NULL
     )
     UPDATE mio_canvases c SET sort_order=slots.list_order
     FROM unnest($3::uuid[]) WITH ORDINALITY chosen(id,ordinal)
     JOIN slots USING(ordinal) WHERE c.owner_id=$1 AND c.project_id=$2 AND c.id=chosen.id`,
    [owner, projectId, canvasIds],
  );
  return { projectId, canvasOrderVersion, canvasIds };
}
