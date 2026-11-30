import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { lockAssetOwner } from '../asset-library/references.ts';
import { transaction } from '../generations/transaction.ts';
import { CanvasError } from './contracts.ts';
import type { CanvasDocument, PageInput } from './contracts.ts';
import { emptyCanvasDocument } from './document.ts';
import { checkCanvasSchema } from './schema.ts';
import { canvasSummary, projectSummary, resultJsonSQL } from './rows.ts';
import type { CanvasDetailRow, CanvasRow, NodeRow, ProjectRow } from './rows.ts';

const log = createLogger('app', 'canvas');
const canvasColumns =
  'c.id,c.project_id,c.title,c.revision,c.list_order,c.created_at,c.updated_at,c.archived_at';
type Query = Pick<Pool, 'query'>;
type PageRow = { readonly list_order: string };

export function page<Row extends PageRow, Item>(
  rows: readonly Row[],
  query: PageInput,
  view: (row: Row) => Item,
) {
  const items = rows.slice(0, query.limit).map(view);
  const last = rows[query.limit - 1];
  return {
    items,
    nextCursor:
      rows.length > query.limit && last
        ? Buffer.from(JSON.stringify({ scope: query.scope, after: last.list_order })).toString(
            'base64url',
          )
        : null,
  };
}

export function requireActive(canvas: CanvasRow): void {
  if (canvas.project_archived_at !== null)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
  if (canvas.archived_at !== null) throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_ARCHIVED');
}

export async function ownedCanvas(
  database: Query,
  owner: string,
  canvasId: string,
): Promise<CanvasRow> {
  const row = (
    await database.query<CanvasRow>(
      `SELECT ${canvasColumns},p.archived_at AS project_archived_at
        FROM mio_canvases c JOIN mio_canvas_projects p ON p.owner_id=c.owner_id AND p.id=c.project_id
        WHERE c.owner_id=$1 AND c.id=$2`,
      [owner, canvasId],
    )
  ).rows[0];
  if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
  return row;
}

export async function ownedNode(database: Query, owner: string, canvasId: string, nodeId: string) {
  const row = (
    await database.query<NodeRow>(
      `SELECT node_id,node_type,output_version,current_result_id,generation FROM mio_canvas_nodes
        WHERE owner_id=$1 AND canvas_id=$2 AND node_id=$3 AND NOT removed`,
      [owner, canvasId, nodeId],
    )
  ).rows[0];
  if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'NODE_NOT_FOUND');
  return row;
}

async function ownedProject(database: Query, owner: string, projectId: string) {
  const row = (
    await database.query<ProjectRow>(
      `SELECT p.id,p.name,p.list_order,p.created_at,p.updated_at,p.archived_at,(
        SELECT id FROM mio_canvases WHERE owner_id=p.owner_id AND project_id=p.id AND archived_at IS NULL
        ORDER BY list_order LIMIT 1
      ) AS default_canvas_id FROM mio_canvas_projects p WHERE p.owner_id=$1 AND p.id=$2`,
      [owner, projectId],
    )
  ).rows[0];
  if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
  return row;
}

export class CanvasStore {
  readonly pool: Pool;
  readonly materialsInstalled: boolean;
  readonly derivativesEnabled: boolean;

  constructor(pool: Pool, materialsInstalled: boolean, derivativesEnabled: boolean) {
    this.pool = pool;
    this.materialsInstalled = materialsInstalled;
    this.derivativesEnabled = derivativesEnabled;
  }

  async replay<T>(
    database: Query,
    owner: string,
    scope: string,
    requestId: string,
    fingerprint: string,
  ): Promise<T | undefined> {
    const previous = (
      await database.query<{ fingerprint: string; response: T }>(
        `SELECT fingerprint,response FROM mio_canvas_requests r
          WHERE owner_id=$1 AND scope=$2 AND request_id=$3
            AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=r.owner_id)`,
        [owner, scope, requestId],
      )
    ).rows[0];
    if (previous && previous.fingerprint !== fingerprint)
      throw new CanvasError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
    return previous?.response;
  }

  /** The owner accounting lock precedes all canvas and asset mutations, including request replay. */
  write<T>(
    owner: string,
    scope: string,
    requestId: string,
    fingerprint: string,
    action: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    return transaction(this.pool, async (client) => {
      await lockAssetOwner(client, owner);
      const previous = await this.replay<T>(client, owner, scope, requestId, fingerprint);
      if (previous !== undefined) return previous;
      const result = await action(client);
      await client.query(
        `INSERT INTO mio_canvas_requests(owner_id,scope,request_id,fingerprint,response)
          VALUES($1,$2,$3,$4,$5::jsonb)`,
        [owner, scope, requestId, fingerprint, JSON.stringify(result)],
      );
      return result;
    });
  }

  projects(owner: string, query: PageInput, search: string | null) {
    return this.pool
      .query<ProjectRow>(
        `SELECT id,name,list_order,created_at,updated_at,archived_at FROM mio_canvas_projects
        WHERE owner_id=$1 AND archived_at IS NULL AND ($2::bigint IS NULL OR list_order < $2)
          AND ($3::text IS NULL OR position(lower($3) IN lower(name))>0)
        ORDER BY list_order DESC LIMIT $4`,
        [owner, query.after, search, query.limit + 1],
      )
      .then(({ rows }) => page(rows, query, projectSummary));
  }

  async project(owner: string, projectId: string) {
    const row = await ownedProject(this.pool, owner, projectId);
    return { ...projectSummary(row), defaultCanvasId: row.default_canvas_id };
  }

  async createProject(client: PoolClient, owner: string, name: string) {
    const projectId = createId();
    await client.query('INSERT INTO mio_canvas_projects(id,owner_id,name) VALUES($1,$2,$3)', [
      projectId,
      owner,
      name,
    ]);
    const first = await this.insertCanvas(client, owner, projectId, '画布1');
    return { projectId, firstCanvasId: first.canvasId };
  }

  async renameProject(client: PoolClient, owner: string, projectId: string, name: string) {
    const row = await ownedProject(client, owner, projectId);
    if (row.archived_at) throw new CanvasError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
    const updated = (
      await client.query<Pick<ProjectRow, 'updated_at'>>(
        `UPDATE mio_canvas_projects SET name=$3,updated_at=now() WHERE owner_id=$1 AND id=$2
          RETURNING updated_at`,
        [owner, projectId, name],
      )
    ).rows[0]!;
    return {
      ...projectSummary({ ...row, ...updated, name }),
      defaultCanvasId: row.default_canvas_id,
    };
  }

  async archiveProject(client: PoolClient, owner: string, projectId: string) {
    const row = (
      await client.query<{ archived_at: Date }>(
        `UPDATE mio_canvas_projects SET archived_at=COALESCE(archived_at,now())
          WHERE owner_id=$1 AND id=$2 RETURNING archived_at`,
        [owner, projectId],
      )
    ).rows[0];
    if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
    return { id: projectId, archivedAt: row.archived_at.toISOString() };
  }

  async createCanvas(client: PoolClient, owner: string, projectId: string, title: string) {
    const project = await ownedProject(client, owner, projectId);
    if (project.archived_at) throw new CanvasError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
    return this.insertCanvas(client, owner, projectId, title);
  }

  private async insertCanvas(client: PoolClient, owner: string, projectId: string, title: string) {
    const canvasId = createId();
    await client.query(
      'INSERT INTO mio_canvases(id,owner_id,project_id,title,document) VALUES($1,$2,$3,$4,$5::jsonb)',
      [canvasId, owner, projectId, title, JSON.stringify(emptyCanvasDocument)],
    );
    return { canvasId, projectId, title, revision: 0 };
  }

  async canvases(owner: string, projectId: string, query: PageInput) {
    const project = await ownedProject(this.pool, owner, projectId);
    const rows = project.archived_at
      ? []
      : (
          await this.pool.query<CanvasRow>(
            `SELECT ${canvasColumns},p.archived_at AS project_archived_at
          FROM mio_canvases c JOIN mio_canvas_projects p ON p.owner_id=c.owner_id AND p.id=c.project_id
          WHERE c.owner_id=$1 AND c.project_id=$2 AND c.archived_at IS NULL AND p.archived_at IS NULL
            AND ($3::bigint IS NULL OR c.list_order>$3)
          ORDER BY c.list_order LIMIT $4`,
            [owner, projectId, query.after, query.limit + 1],
          )
        ).rows;
    return page(rows, query, canvasSummary);
  }

  async canvas(owner: string, canvasId: string) {
    const row = (
      await this.pool.query<CanvasDetailRow>(
        `SELECT ${canvasColumns},c.document,p.archived_at AS project_archived_at,COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'nodeId',n.node_id,'outputVersion',n.output_version,'currentResultId',n.current_result_id,
            'currentResult',CASE WHEN r.id IS NULL THEN NULL ELSE ${resultJsonSQL} END,
            'usedInputs',COALESCE(b.used_inputs,'[]'::jsonb)) ORDER BY n.node_id)
          FROM mio_canvas_nodes n LEFT JOIN mio_canvas_results r
            ON r.id=n.current_result_id AND r.owner_id=n.owner_id AND r.canvas_id=n.canvas_id AND r.node_id=n.node_id
          LEFT JOIN mio_canvas_result_batches b ON b.id=r.batch_id
          WHERE n.owner_id=c.owner_id AND n.canvas_id=c.id AND NOT n.removed
        ),'[]'::jsonb) AS node_states
        FROM mio_canvases c JOIN mio_canvas_projects p ON p.owner_id=c.owner_id AND p.id=c.project_id
        WHERE c.owner_id=$1 AND c.id=$2`,
        [owner, canvasId],
      )
    ).rows[0];
    if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
    return { ...canvasSummary(row), document: row.document, nodeStates: row.node_states };
  }

  async saveCanvas(
    client: PoolClient,
    owner: string,
    canvas: CanvasRow,
    title?: string,
    document?: CanvasDocument,
  ) {
    const row = (
      await client.query<Pick<CanvasRow, 'title' | 'revision' | 'updated_at'>>(
        `UPDATE mio_canvases SET revision=revision+1,updated_at=now(),
          title=COALESCE($3,title),document=COALESCE($4::jsonb,document)
          WHERE owner_id=$1 AND id=$2 RETURNING title,revision,updated_at`,
        [owner, canvas.id, title ?? null, document === undefined ? null : JSON.stringify(document)],
      )
    ).rows[0]!;
    return canvasSummary({ ...canvas, ...row });
  }

  async archiveCanvas(client: PoolClient, owner: string, canvasId: string) {
    const canvas = await ownedCanvas(client, owner, canvasId);
    const archivedAt = canvas.archived_at ?? canvas.project_archived_at;
    if (archivedAt !== null) return { id: canvasId, archivedAt: archivedAt.toISOString() };
    const row = (
      await client.query<{ archived_at: Date }>(
        `UPDATE mio_canvases c SET archived_at=now()
          WHERE c.owner_id=$1 AND c.id=$2 AND EXISTS(
            SELECT 1 FROM mio_canvases other WHERE other.owner_id=c.owner_id
              AND other.project_id=c.project_id AND other.id<>c.id AND other.archived_at IS NULL
          ) RETURNING archived_at`,
        [owner, canvasId],
      )
    ).rows[0];
    if (!row) throw new CanvasError(HTTP_STATUS.CONFLICT, 'LAST_ACTIVE_CANVAS');
    return { id: canvasId, archivedAt: row.archived_at.toISOString() };
  }

  async materialPositions(owner: string, canvasId: string, materialIds: readonly string[]) {
    const { rows } = await this.pool.query<{ material_id: string }>(
      `SELECT material_id FROM mio_canvas_inputs
        WHERE owner_id=$1 AND canvas_id=$2 AND material_id=ANY($3::uuid[])
        UNION SELECT material_id FROM mio_canvas_results
        WHERE owner_id=$1 AND canvas_id=$2 AND material_id=ANY($3::uuid[])`,
      [owner, canvasId, materialIds],
    );
    return new Set(rows.map((row) => row.material_id));
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}

export async function openCanvasStore(
  databaseURL: string,
  derivativesEnabled: boolean,
): Promise<CanvasStore | undefined> {
  const pool = new Pool({
    connectionString: databaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 8000,
    application_name: 'mio-canvas',
  });
  pool.on('error', () => log.error('CANVAS_DATABASE_CONNECTION_ERROR'));
  try {
    if (await checkCanvasSchema(pool)) {
      const installations = await pool.query<{ materials: boolean }>(
        "SELECT to_regclass('mio_materials') IS NOT NULL AND to_regclass('mio_material_groups') IS NOT NULL AS materials",
      );
      return new CanvasStore(pool, installations.rows[0]!.materials, derivativesEnabled);
    }
  } catch (error) {
    await pool.end();
    throw error;
  }
  await pool.end();
  return undefined;
}
