import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { transaction } from '../generations/transaction.ts';
import { CanvasError } from './contracts.ts';

type Pool = Parameters<typeof transaction>[0];
export type LeaseInput = {
  action: 'acquire' | 'renew' | 'release' | 'takeover';
  token: string;
  expectedHolderId?: string;
};
export type Editor = { action: 'content' | 'rename'; canvasId: string; token: string | undefined };
export type Management = { scope: 'canvas' | 'project'; id: string; token: string | undefined };
export type ManagedProject = {
  id: string;
  archived_at: Date | null;
  canvases: readonly { id: string; archived_at: Date | null }[];
};

// Evaluate expiry after the row lock has been granted, even if the transaction had to wait.
async function activeToken(
  database: Pick<Pool, 'query'>,
  owner: string,
  canvasId: string,
  mode: 'check' | 'content' | 'rename',
) {
  const { rows } = await database.query<{ active: boolean; token: string | null }>(
    `WITH target AS MATERIALIZED (
      SELECT archived_at,edit_token,edit_until FROM mio_canvases
      WHERE owner_id=$1 AND id=$2 ${mode === 'check' ? '' : 'FOR UPDATE'}
    ) SELECT archived_at IS NULL AS active,
        CASE WHEN edit_until>clock_timestamp() THEN edit_token END AS token FROM target`,
    [owner, canvasId],
  );
  const row = rows[0];
  if (mode === 'rename') return row?.token ?? null;
  if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
  if (!row.active) throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_ARCHIVED');
  return row.token;
}

export async function checkEditor(
  database: Pick<Pool, 'query'>,
  owner: string,
  editor: Editor,
  mode: 'check' | 'lock',
) {
  const token = await activeToken(
    database,
    owner,
    editor.canvasId,
    mode === 'check' ? mode : editor.action,
  );
  if (editor.action === 'rename') {
    if (token !== null && token !== editor.token)
      throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_EDIT_OCCUPIED');
  } else if (token === null || token !== editor.token) {
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_EDIT_LOST');
  }
}

// A purged target may still have an idempotent receipt. Check that receipt before returning 404.
export async function lockManagedProject(
  client: Pick<Pool, 'query'>,
  owner: string,
  { scope, id, token }: Management,
): Promise<ManagedProject | undefined> {
  const projectId =
    scope === 'project'
      ? '$2'
      : '(SELECT project_id FROM mio_canvases WHERE owner_id=$1 AND id=$2)';
  const project = (
    await client.query<{ id: string; archived_at: Date | null }>(
      `SELECT id,archived_at FROM mio_canvas_projects WHERE owner_id=$1 AND id=${projectId} FOR UPDATE`,
      [owner, id],
    )
  ).rows[0];
  if (!project) return;
  const { rows } = await client.query<{ id: string; archived_at: Date | null; occupied: boolean }>(
    `WITH locked AS MATERIALIZED (
      SELECT id,archived_at,edit_token,edit_until FROM mio_canvases
      WHERE owner_id=$1 AND project_id=$2 ORDER BY id FOR UPDATE
    ) SELECT id,archived_at,archived_at IS NULL AND edit_token IS NOT NULL
      AND edit_until>clock_timestamp() AND edit_token IS DISTINCT FROM $3 AS occupied FROM locked`,
    [owner, project.id, token],
  );
  if (rows.some((row) => (scope === 'project' || row.id === id) && row.occupied))
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_EDIT_OCCUPIED');
  return { ...project, canvases: rows };
}

export function updateLease(pool: Pool, owner: string, canvasId: string, input: LeaseInput) {
  return transaction(pool, async (client) => {
    const { rows } = await client.query<{ active: boolean }>(
      `SELECT p.archived_at IS NULL AS active FROM mio_canvas_projects p
       JOIN mio_canvases c ON c.owner_id=p.owner_id AND c.project_id=p.id
       WHERE c.owner_id=$1 AND c.id=$2 FOR SHARE OF p`,
      [owner, canvasId],
    );
    if (!rows[0]) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
    if (!rows[0].active) throw new CanvasError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
    const current = await activeToken(client, owner, canvasId, 'content');
    const { action, token, expectedHolderId } = input;
    if (action === 'renew' || action === 'release') {
      if (current !== token) return { granted: false };
    } else if (current !== null) {
      const holderId = sha256Utf8(current);
      if (action === 'acquire' || (expectedHolderId !== undefined && expectedHolderId !== holderId))
        return { granted: false, holderId };
    }
    await client.query(
      `UPDATE mio_canvases SET edit_token=$3,
        edit_until=CASE WHEN $3::text IS NOT NULL THEN clock_timestamp()+interval '60 seconds' END
       WHERE owner_id=$1 AND id=$2`,
      [owner, canvasId, action === 'release' ? null : token],
    );
    return { granted: action !== 'release' };
  });
}
