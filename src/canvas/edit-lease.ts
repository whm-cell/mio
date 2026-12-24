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
export type Editor = { canvasId: string; token: string | undefined };

// Evaluate expiry after the row lock has been granted, even if the transaction had to wait.
async function activeToken(
  database: Pick<Pool, 'query'>,
  owner: string,
  canvasId: string,
  lock: boolean,
) {
  const { rows } = await database.query<{ active: boolean; token: string | null }>(
    `WITH target AS MATERIALIZED (
      SELECT archived_at,edit_token,edit_until FROM mio_canvases
      WHERE owner_id=$1 AND id=$2 ${lock ? 'FOR UPDATE' : ''}
    ) SELECT archived_at IS NULL AS active,
        CASE WHEN edit_until>clock_timestamp() THEN edit_token END AS token FROM target`,
    [owner, canvasId],
  );
  const row = rows[0];
  if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
  if (!row.active) throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_ARCHIVED');
  return row.token;
}

export async function requireEditor(
  database: Pick<Pool, 'query'>,
  owner: string,
  editor: Editor,
  lock: boolean,
) {
  const token = await activeToken(database, owner, editor.canvasId, lock);
  if (token === null || token !== editor.token)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'CANVAS_EDIT_LOST');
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
    const current = await activeToken(client, owner, canvasId, true);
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
