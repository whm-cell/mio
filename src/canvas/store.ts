import { createHmac, timingSafeEqual } from 'node:crypto';
import { createId } from '@mio/foundation/identifiers';
import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import {
  CanvasError,
  CanvasRevisionConflict,
  canvasCreation,
  canvasId,
  canvasPage,
} from './contracts.ts';
import type { CanvasPage } from './contracts.ts';
import { checkCanvasSchema } from './schema.ts';
import { canvasSave } from './save-input.ts';
import { lockCanvas, synchronizeCanvasNodes } from './nodes.ts';
import { createCanvasResults } from './results.ts';
import { createCanvasImageIntents } from './executions.ts';
import { canvasImportInput } from './import-input.ts';
import { importCanvasSources } from './imports.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';

type ProjectRow = {
  id: string;
  name: string;
  first_canvas_id: string;
  revision: string;
  sequence: string;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
};
type CanvasRow = {
  id: string;
  project_id: string;
  title: string;
  revision: string;
  sequence: string;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
};

const projectView = (row: ProjectRow) => ({
  projectId: row.id,
  name: row.name,
  firstCanvasId: row.first_canvas_id,
  revision: row.revision,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
  archivedAt: row.archived_at?.toISOString() ?? null,
});
const canvasView = (row: CanvasRow) => ({
  id: row.id,
  projectId: row.project_id,
  title: row.title,
  revision: row.revision,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
  archivedAt: row.archived_at?.toISOString() ?? null,
});
const projectColumns =
  'id,name,first_canvas_id,revision,sequence,created_at,updated_at,archived_at';
const canvasColumns = 'id,project_id,title,revision,sequence,created_at,updated_at,archived_at';
const emptyDocument = JSON.stringify({
  schemaVersion: 1,
  records: [],
  businessBindings: [],
  viewport: { x: 0, y: 0, zoom: 1 },
});

function cursorMAC(secret: string, owner: string, scope: string, body: string) {
  return createHmac('sha256', secret)
    .update(JSON.stringify(['canvas-page-v1', owner, scope, body]))
    .digest();
}
function pageAnchor(secret: string, owner: string, scope: string, page: CanvasPage) {
  if (page.cursor === null) return '0';
  try {
    const parts = page.cursor.split('.');
    if (parts.length !== 2 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part)))
      throw new Error();
    const [body, mac] = parts as [string, string];
    const bytes = Buffer.from(body, 'base64url'),
      actual = Buffer.from(mac, 'base64url');
    const expected = cursorMAC(secret, owner, scope, body);
    if (
      bytes.toString('base64url') !== body ||
      actual.toString('base64url') !== mac ||
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    )
      throw new Error();
    const data: unknown = JSON.parse(bytes.toString('utf8'));
    if (
      !Array.isArray(data) ||
      data.length !== 2 ||
      data[0] !== page.q ||
      typeof data[1] !== 'string' ||
      !/^[1-9][0-9]{0,18}$/.test(data[1]) ||
      BigInt(data[1]) > 9223372036854775807n
    )
      throw new Error();
    return data[1];
  } catch {
    throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'CURSOR_INVALID');
  }
}

export async function createCanvasProjects(
  databaseURL: string,
  secret: string,
  objects?: Pick<AssetObjectStore, 'downloadUrl'>,
) {
  const pool = new Pool({
    connectionString: databaseURL,
    max: 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 8000,
    lock_timeout: 3000,
    idle_in_transaction_session_timeout: 10000,
  });
  // pg removes failed idle clients; never surface connection details through HTTP.
  pool.on('error', () => {});
  try {
    await checkCanvasSchema(pool);
  } catch {
    await pool.end();
    throw new Error('CANVAS_SCHEMA: run canvas:migrate and check database access');
  }

  async function write<T>(
    owner: string,
    operation: string,
    input: { requestId: string },
    action: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    let connectionError: Error | undefined;
    const failed = (error: Error) => {
      connectionError = error;
    };
    client.on('error', failed);
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
        JSON.stringify(['canvas-request', owner, operation, input.requestId]),
      ]);
      const hash = sha256Utf8(JSON.stringify(input));
      const old = (
        await client.query<{ input_hash: string; response_body: string }>(
          'SELECT input_hash,response_body FROM mio_canvas_requests WHERE owner_id=$1 AND operation=$2 AND request_id=$3',
          [owner, operation, input.requestId],
        )
      ).rows[0];
      let response: T;
      if (old) {
        if (old.input_hash !== hash)
          throw new CanvasError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT');
        response = JSON.parse(old.response_body) as T;
      } else {
        response = await action(client);
        await client.query(
          'INSERT INTO mio_canvas_requests(owner_id,operation,request_id,input_hash,response_body) VALUES($1,$2,$3,$4,$5)',
          [owner, operation, input.requestId, hash, JSON.stringify(response)],
        );
      }
      if (connectionError) throw connectionError;
      await client.query('COMMIT');
      return response;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release(connectionError);
      client.off('error', failed);
    }
  }

  async function insertCanvas(
    client: PoolClient,
    owner: string,
    projectId: string,
    id: string,
    title: string,
    documentJSON = emptyDocument,
  ) {
    const row = (
      await client.query<CanvasRow>(
        `INSERT INTO mio_canvases(id,project_id,owner_id,title,title_key,document)
      VALUES($1,$2,$3,$4,$5,$6::jsonb) RETURNING ${canvasColumns}`,
        [id, projectId, owner, title, title.toLowerCase(), documentJSON],
      )
    ).rows[0]!;
    return canvasView(row);
  }
  async function insertProject(
    client: PoolClient,
    owner: string,
    name: string,
    documentJSON = emptyDocument,
  ) {
    const projectId = createId(),
      firstCanvasId = createId();
    const row = (
      await client.query<ProjectRow>(
        `INSERT INTO mio_canvas_projects(id,owner_id,name,name_key,first_canvas_id)
       VALUES($1,$2,$3,$4,$5) RETURNING ${projectColumns}`,
        [projectId, owner, name, name.toLowerCase(), firstCanvasId],
      )
    ).rows[0]!;
    await insertCanvas(client, owner, projectId, firstCanvasId, '画布1', documentJSON);
    return projectView(row);
  }
  function pageResult<T extends { sequence: string }, U>(
    owner: string,
    scope: string,
    page: CanvasPage,
    rows: T[],
    view: (row: T) => U,
  ) {
    const visible = rows.slice(0, page.limit),
      last = visible.at(-1);
    const body = last && Buffer.from(JSON.stringify([page.q, last.sequence])).toString('base64url');
    return {
      items: visible.map(view),
      nextCursor:
        rows.length > page.limit && body
          ? body + '.' + cursorMAC(secret, owner, scope, body).toString('base64url')
          : null,
    };
  }
  return {
    ...createCanvasResults(pool, secret, write, objects),
    ...createCanvasImageIntents(pool, secret, write),
    async createProject(owner: string, value: unknown) {
      const input = canvasCreation(value, 'project');
      return write(owner, 'project-create', input, (client) =>
        insertProject(client, owner, input.name),
      );
    },
    async importProject(owner: string, value: unknown) {
      const input = canvasImportInput(value);
      return write(owner, 'canvas-project-import', input, (client) =>
        importCanvasSources(client, owner, input, insertProject),
      );
    },
    async createCanvas(owner: string, value: unknown) {
      const input = canvasCreation(value, 'canvas');
      return write(owner, 'canvas-create', input, async (client) => {
        const project = await client.query(
          'SELECT id FROM mio_canvas_projects WHERE id=$1 AND owner_id=$2 AND archived_at IS NULL FOR UPDATE',
          [input.projectId, owner],
        );
        if (!project.rowCount) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
        return insertCanvas(client, owner, input.projectId!, createId(), input.name);
      });
    },
    async getProject(owner: string, id: string) {
      const row = (
        await pool.query<ProjectRow>(
          `SELECT ${projectColumns} FROM mio_canvas_projects WHERE id=$1 AND owner_id=$2`,
          [canvasId(id), owner],
        )
      ).rows[0];
      if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
      return projectView(row);
    },
    async getCanvas(owner: string, id: string) {
      const row = (
        await pool.query<CanvasRow & { document: unknown }>(
          `SELECT ${canvasColumns},document FROM mio_canvases WHERE id=$1 AND owner_id=$2`,
          [canvasId(id), owner],
        )
      ).rows[0];
      if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
      return { ...canvasView(row), document: row.document };
    },
    async saveCanvas(owner: string, valueId: string, value: unknown) {
      const id = canvasId(valueId),
        input = canvasSave(value);
      return write(owner, 'canvas-save:' + id, input, async (client) => {
        const row = await lockCanvas(client, owner, id);
        if (row.revision !== input.baseRevision || row.revision === '9223372036854775807')
          throw new CanvasRevisionConflict(row.revision);
        if (input.documentJSON !== undefined)
          await synchronizeCanvasNodes(client, owner, id, input.documentJSON);
        const saved = (
          await client.query<CanvasRow>(
            `UPDATE mio_canvases SET
          title=COALESCE($3,title),title_key=COALESCE($4,title_key),document=COALESCE($5::jsonb,document),
          revision=revision+1,updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2 RETURNING ${canvasColumns}`,
            [
              id,
              owner,
              input.title ?? null,
              input.title?.toLowerCase() ?? null,
              input.documentJSON ?? null,
            ],
          )
        ).rows[0]!;
        return canvasView(saved);
      });
    },
    async listProjects(owner: string, query: URLSearchParams) {
      const page = canvasPage(query, 'project'),
        scope = 'projects';
      const anchor = pageAnchor(secret, owner, scope, page);
      const rows = (
        await pool.query<ProjectRow>(
          `SELECT ${projectColumns} FROM mio_canvas_projects
        WHERE owner_id=$1 AND archived_at IS NULL AND sequence>$2::bigint AND strpos(name_key,$3)>0
        ORDER BY sequence LIMIT $4`,
          [owner, anchor, page.q, page.limit + 1],
        )
      ).rows;
      return pageResult(owner, scope, page, rows, projectView);
    },
    async listCanvases(owner: string, query: URLSearchParams) {
      const page = canvasPage(query, 'canvas'),
        scope = 'canvases:' + page.projectId;
      const anchor = pageAnchor(secret, owner, scope, page);
      // Keep project visibility and its children in one statement snapshot, including an empty page.
      const result = await pool.query<CanvasRow>(
        `SELECT c.* FROM mio_canvas_projects p
        LEFT JOIN LATERAL (SELECT ${canvasColumns} FROM mio_canvases WHERE owner_id=$1 AND project_id=$2
          AND archived_at IS NULL AND sequence>$3::bigint AND strpos(title_key,$4)>0
          ORDER BY sequence LIMIT $5) c ON true
        WHERE p.owner_id=$1 AND p.id=$2 AND p.archived_at IS NULL ORDER BY c.sequence`,
        [owner, page.projectId, anchor, page.q, page.limit + 1],
      );
      if (!result.rows[0]) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
      const rows = result.rows.filter((row) => row.id !== null);
      return pageResult(owner, scope, page, rows, canvasView);
    },
    close: () => pool.end(),
  };
}
