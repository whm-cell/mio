import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import { createLogger } from '@mio/foundation/logging';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { lockAssetOwner } from '../asset-library/references.ts';
import { transaction } from '../generations/transaction.ts';
import {
  checkEditor,
  lockManagedProject,
  type Editor,
  type ManagedProject,
  type Management,
} from './edit-lease.ts';
import { CanvasError } from './contracts.ts';
import {
  advanceCanvasOrder,
  insertProject,
  insertCanvas,
  ownedProject,
  requireActiveProject,
} from './project-store.ts';
import type { CanvasDocument, PageInput } from './contracts.ts';
import { grantedSourceOwners, lockCanvasOwners } from './granted-assets.ts';
import { startCanvasOperations } from './operations.ts';
import { emptyCanvasDocument } from './document.ts';
import { checkCanvasSchema } from './schema.ts';
import { canvasSummary, projectSummary, resultJsonSQL } from './rows.ts';
import type { CanvasDetailRow, CanvasRow, NodeRow, ProjectRow } from './rows.ts';

const log = createLogger('app', 'canvas');
const canvasOrder = 'COALESCE(c.sort_order,c.list_order)';
const canvasColumns = (order = canvasOrder) =>
  `c.id,c.project_id,c.title,c.revision,${order} AS list_order,c.created_at,c.updated_at,c.archived_at`;
type Query = Pick<Pool, 'query'>;
type PageRow = { readonly list_order: string };

export function page<Row extends PageRow, Item>(
  rows: readonly Row[],
  query: PageInput,
  view: (row: Row) => Item,
  orderVersion?: number,
) {
  const items = rows.slice(0, query.limit).map(view);
  const last = rows[query.limit - 1];
  return {
    items,
    nextCursor:
      rows.length > query.limit && last
        ? Buffer.from(
            JSON.stringify({ scope: query.scope, after: last.list_order, orderVersion }),
          ).toString('base64url')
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
      `SELECT ${canvasColumns()},p.archived_at AS project_archived_at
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

export class CanvasStore {
  readonly pool: Pool;
  readonly materialsInstalled: boolean;
  readonly mediaInstalled: boolean;
  readonly derivativesEnabled: boolean;
  readonly operations: ReturnType<typeof startCanvasOperations>;

  constructor(
    pool: Pool,
    materialsInstalled: boolean,
    derivativesEnabled: boolean,
    mediaInstalled = derivativesEnabled,
  ) {
    this.pool = pool;
    this.materialsInstalled = materialsInstalled;
    this.mediaInstalled = mediaInstalled;
    this.derivativesEnabled = derivativesEnabled;
    this.operations = startCanvasOperations(pool, materialsInstalled);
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
    action: (client: PoolClient, project?: ManagedProject) => Promise<T>,
    {
      grantCanvasId,
      grantProjectId,
      editor,
    }: { grantCanvasId?: string; grantProjectId?: string; editor?: Editor | Management } = {},
  ): Promise<T> {
    return transaction(this.pool, async (client) => {
      if (grantCanvasId === undefined && grantProjectId === undefined)
        await lockAssetOwner(client, owner);
      else {
        const sources = await grantedSourceOwners(client, owner, grantCanvasId, grantProjectId);
        await lockCanvasOwners(client, owner, sources);
        // A concurrent copy may have added a canvas to the project while we waited.
        if (grantProjectId) {
          const locked = new Set(sources);
          const current = await grantedSourceOwners(client, owner, undefined, grantProjectId);
          if (current.some((source) => !locked.has(source)))
            throw new CanvasError(HTTP_STATUS.CONFLICT, 'ASSET_SOURCE_CHANGED');
        }
      }
      let project: ManagedProject | undefined;
      if (editor) {
        if ('scope' in editor) project = await lockManagedProject(client, owner, editor);
        else await checkEditor(client, owner, editor, 'lock');
      }
      const previous = await this.replay<T>(client, owner, scope, requestId, fingerprint);
      if (previous !== undefined) return previous;
      const result = await action(client, project);
      await client.query(
        `INSERT INTO mio_canvas_requests(owner_id,scope,request_id,fingerprint,response)
          VALUES($1,$2,$3,$4,$5::jsonb)`,
        [owner, scope, requestId, fingerprint, JSON.stringify(result)],
      );
      return result;
    });
  }

  projects(owner: string, query: PageInput, search: string | null, archived = false) {
    return this.pool
      .query<ProjectRow & { last_activity_at: Date }>(
        `WITH candidates AS (
          SELECT id,name,list_order,created_at,updated_at,archived_at FROM mio_canvas_projects
          WHERE owner_id=$1 AND (archived_at IS NOT NULL)=$5 AND ($2::bigint IS NULL OR list_order < $2)
            AND ($3::text IS NULL OR position(lower($3) IN lower(name))>0)
          ORDER BY list_order DESC LIMIT ($4::int + 1)
        ), page AS (
          SELECT id FROM candidates ORDER BY list_order DESC LIMIT $4
        ), canvases AS (
          SELECT c.project_id,MAX(c.updated_at) AS updated_at
          FROM page JOIN mio_canvases c ON c.project_id=page.id
          WHERE c.owner_id=$1 AND c.archived_at IS NULL GROUP BY c.project_id
        ), history AS (
          SELECT h.project_id,MAX(h.completed_at) AS completed_at
          FROM page JOIN mio_asset_history h ON h.project_id=page.id
          WHERE h.owner_id=$1 AND h.state='active' GROUP BY h.project_id
        )
        SELECT p.*,GREATEST(p.updated_at,c.updated_at,h.completed_at) AS last_activity_at
        FROM candidates p
        LEFT JOIN canvases c ON c.project_id=p.id
        LEFT JOIN history h ON h.project_id=p.id
        ORDER BY p.list_order DESC`,
        [owner, query.after, search, query.limit, archived],
      )
      .then(({ rows }) =>
        page(rows, query, (row) => ({
          ...projectSummary(row),
          lastActivityAt: row.last_activity_at.toISOString(),
        })),
      );
  }

  async project(owner: string, projectId: string) {
    const row = await ownedProject(this.pool, owner, projectId);
    return {
      ...projectSummary(row),
      defaultCanvasId: row.default_canvas_id,
      canvasOrderVersion: row.canvas_order_version,
    };
  }

  async createProject(
    client: PoolClient,
    owner: string,
    name: string,
    document = emptyCanvasDocument,
  ) {
    const projectId = await insertProject(client, owner, name);
    const first = await insertCanvas(client, owner, projectId, '画布1', document);
    return { projectId, firstCanvasId: first.canvasId };
  }

  async renameProject(client: PoolClient, owner: string, projectId: string, name: string) {
    const row = await ownedProject(client, owner, projectId);
    requireActiveProject(row);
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
      canvasOrderVersion: row.canvas_order_version,
    };
  }

  async archiveProject(client: PoolClient, owner: string, projectId: string) {
    const row = (
      await client.query<{ archived_at: Date }>(
        `UPDATE mio_canvas_projects SET archived_at=COALESCE(archived_at,now()),
          canvas_order_version=canvas_order_version+(archived_at IS NULL)::int
          WHERE owner_id=$1 AND id=$2 RETURNING archived_at`,
        [owner, projectId],
      )
    ).rows[0];
    if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
    await client.query(
      'UPDATE mio_canvases SET edit_token=NULL,edit_until=NULL WHERE owner_id=$1 AND project_id=$2 AND edit_token IS NOT NULL',
      [owner, projectId],
    );
    return { id: projectId, archivedAt: row.archived_at.toISOString() };
  }

  async createCanvas(client: PoolClient, owner: string, projectId: string, title: string) {
    const project = await ownedProject(client, owner, projectId);
    requireActiveProject(project);
    const canvas = await insertCanvas(client, owner, projectId, title, emptyCanvasDocument);
    await advanceCanvasOrder(client, owner, projectId);
    return canvas;
  }

  async canvases(owner: string, projectId: string, query: PageInput, archived = false) {
    const order = archived ? 'c.list_order' : canvasOrder;
    const { rows } = await this.pool.query<
      (CanvasRow | { readonly id: null }) & { readonly canvas_order_version: number }
    >(
      `SELECT c.*,p.archived_at AS project_archived_at,p.canvas_order_version
      FROM mio_canvas_projects p LEFT JOIN LATERAL (
        SELECT ${canvasColumns(order)} FROM mio_canvases c
        WHERE c.owner_id=p.owner_id AND c.project_id=p.id
          AND (c.archived_at IS NOT NULL OR p.archived_at IS NOT NULL)=$5
          AND ($3::bigint IS NULL OR ${order}>$3)
        ORDER BY ${order} LIMIT $4
      ) c ON true
      WHERE p.owner_id=$1 AND p.id=$2 ORDER BY c.list_order`,
      [owner, projectId, query.after, query.limit + 1, archived],
    );
    const project = rows[0];
    if (!project) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
    const version = project.canvas_order_version;
    if (query.orderVersion !== undefined && query.orderVersion !== version)
      throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_ORDER_VERSION_CONFLICT');
    return page(
      rows.filter((row) => row.id !== null),
      query,
      canvasSummary,
      version,
    );
  }

  async canvas(owner: string, canvasId: string) {
    const row = (
      await this.pool.query<CanvasDetailRow>(
        `SELECT ${canvasColumns()},c.document,p.archived_at AS project_archived_at,COALESCE((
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
        `UPDATE mio_canvases c SET archived_at=now(),edit_token=NULL,edit_until=NULL
          WHERE c.owner_id=$1 AND c.id=$2 AND EXISTS(
            SELECT 1 FROM mio_canvases other WHERE other.owner_id=c.owner_id
              AND other.project_id=c.project_id AND other.id<>c.id AND other.archived_at IS NULL
          ) RETURNING archived_at`,
        [owner, canvasId],
      )
    ).rows[0];
    if (!row) throw new CanvasError(HTTP_STATUS.CONFLICT, 'LAST_ACTIVE_CANVAS');
    await advanceCanvasOrder(client, owner, canvas.project_id, true);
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

  async close(): Promise<void> {
    await this.operations.close();
    await this.pool.end();
  }
}

export async function openCanvasStore(
  databaseURL: string,
  derivativesEnabled: boolean,
): Promise<CanvasStore | undefined> {
  const pool = new Pool({
    connectionString: databaseURL,
    max: 10,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 8000,
    application_name: 'mio-canvas',
  });
  pool.on('error', () => log.error('CANVAS_DATABASE_CONNECTION_ERROR'));
  try {
    if (await checkCanvasSchema(pool)) {
      const installations = await pool.query<{ materials: boolean; media: boolean }>(
        `SELECT to_regclass('mio_materials') IS NOT NULL AND to_regclass('mio_material_groups') IS NOT NULL AS materials,
                to_regclass('mio_media_jobs') IS NOT NULL AND to_regclass('mio_media_files') IS NOT NULL AS media`,
      );
      const { materials, media } = installations.rows[0]!;
      return new CanvasStore(pool, materials, derivativesEnabled, media);
    }
  } catch (error) {
    await pool.end();
    throw error;
  }
  await pool.end();
  return undefined;
}
