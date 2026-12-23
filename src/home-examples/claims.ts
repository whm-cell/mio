import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { transaction } from '../generations/transaction.ts';
import { lockAssetOwner } from '../asset-library/references.ts';
import { lockCanvasOwners } from '../canvas/granted-assets.ts';
import { copyGrantedProject } from '../canvas/copy-store.ts';
import { HOME_EXAMPLE_OWNER_ID as system } from './contracts.ts';
import type { AssetTransaction, MediaPool, Slot, VoiceBindings } from './contracts.ts';

interface Frozen {
  revision: number;
  example_project_id: string;
  drama_voice_bindings: VoiceBindings;
}
export interface DramaClaim {
  id: string;
  kind: 'claim_drama';
  slot: 'drama';
  actor_id: string;
  source_owner_id: string;
  source_project_id: string;
  example_revision: number;
}
export async function saveClaim(
  client: AssetTransaction,
  owner: string,
  slot: Slot,
  revision: number,
  id: string,
) {
  await client.query(
    `INSERT INTO mio_home_example_claims(owner_id,slot,example_revision,project_id) VALUES($1,$2,$3,$4)
 ON CONFLICT(owner_id,slot,example_revision) DO UPDATE SET project_id=excluded.project_id,created_at=now()`,
    [owner, slot, revision, id],
  );
}

async function existing(client: AssetTransaction, owner: string, slot: Slot, revision: number) {
  const sql =
    slot === 'canvas'
      ? `SELECT p.id AS "projectId",c.id AS "defaultCanvasId" FROM mio_home_example_claims h
   JOIN mio_canvas_projects p ON p.owner_id=h.owner_id AND p.id=h.project_id AND p.archived_at IS NULL
   JOIN mio_canvases c ON c.owner_id=p.owner_id AND c.project_id=p.id AND c.archived_at IS NULL
   WHERE h.owner_id=$1 AND h.slot=$2 AND h.example_revision=$3 ORDER BY COALESCE(c.sort_order,c.list_order) LIMIT 1`
      : `SELECT p.id AS "projectId" FROM mio_home_example_claims h
   JOIN mio_drama_projects p ON p.owner_id=h.owner_id AND p.id=h.project_id AND p.status='active'
   WHERE h.owner_id=$1 AND h.slot=$2 AND h.example_revision=$3`;
  return (
    await client.query<{ projectId: string; defaultCanvasId?: string }>(sql, [
      owner,
      slot,
      revision,
    ])
  ).rows[0];
}

export function admitClaim(pool: MediaPool, owner: string, slot: Slot) {
  return transaction(pool, async (client) => {
    if (slot === 'canvas') await lockCanvasOwners(client, owner, [system]);
    else await lockAssetOwner(client, owner);
    const row = (
      await client.query<Frozen>(
        'SELECT revision,example_project_id,drama_voice_bindings FROM mio_home_examples WHERE slot=$1 FOR SHARE',
        [slot],
      )
    ).rows[0];
    if (!row) throw new HttpError(HTTP_STATUS.NOT_FOUND, 'HOME_EXAMPLE_NOT_CONFIGURED');
    const prior = await existing(client, owner, slot, row.revision);
    if (prior) return { status: 'ready' as const, slot, ...prior, reused: true };
    if (slot === 'canvas') {
      const { projectId, canvasId } = await copyGrantedProject(
        client,
        owner,
        system,
        row.example_project_id,
      );
      await saveClaim(client, owner, slot, row.revision, projectId);
      return {
        status: 'ready' as const,
        slot,
        projectId,
        defaultCanvasId: canvasId,
        reused: false,
      };
    }
    const args = [owner, slot, row.revision];
    const active = (
      await client.query<{ id: string }>(
        `SELECT id FROM mio_home_example_jobs WHERE actor_id=$1 AND slot=$2 AND example_revision=$3
   AND kind='claim_drama' AND status IN ('pending','running')`,
        args,
      )
    ).rows[0];
    if (active) return { status: 'pending' as const, slot, jobId: active.id };
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO mio_home_example_jobs(kind,actor_id,slot,example_revision,source_owner_id,source_project_id)
   VALUES('claim_drama',$1,$2,$3,$4,$5) RETURNING id`,
      [...args, system, row.example_project_id],
    );
    return {
      status: 'pending' as const,
      slot,
      jobId: rows[0]!.id,
      bindings: row.drama_voice_bindings,
    };
  });
}

export async function claimJob(pool: MediaPool, owner: string, id: string) {
  const job = (
    await pool.query<{
      jobId: string;
      slot: 'drama';
      status: string;
      projectId: string | null;
      errorCode: string | null;
    }>(
      `SELECT id AS "jobId",slot,status,result_project_id AS "projectId",error_code AS "errorCode"
 FROM mio_home_example_jobs WHERE id=$1 AND kind='claim_drama' AND actor_id=$2`,
      [id, owner],
    )
  ).rows[0];
  if (!job) throw new HttpError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
  return job;
}
