import type { MediaPool, AssetTransaction } from './contracts.ts';
import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { lockAssetOwner } from '../asset-library/references.ts';
import { transaction } from '../generations/transaction.ts';
import { HOME_EXAMPLE_OWNER_ID as system } from './contracts.ts';
import type { RestoredProject, Slot, VoiceBindings } from './contracts.ts';

export interface PublishInput {
  userId: string;
  projectId: string;
  expectedRevision: number;
  title?: string;
}
interface SlotRow {
  slot: Slot;
  revision: number;
  example_project_id: string;
  cover_asset_id: string | null;
}

export async function requireSource(
  db: Pick<MediaPool, 'query'>,
  slot: Slot,
  owner: string,
  id: string,
) {
  const { rows } = await db.query<{ active: boolean }>(
    slot === 'canvas'
      ? 'SELECT archived_at IS NULL AS active FROM mio_canvas_projects WHERE owner_id=$1 AND id=$2'
      : "SELECT status='active' AS active FROM mio_drama_projects WHERE owner_id=$1 AND id=$2",
    [owner, id],
  );
  if (!rows[0]) throw new HttpError(HTTP_STATUS.NOT_FOUND, 'PROJECT_NOT_FOUND');
  if (!rows[0].active) throw new HttpError(HTTP_STATUS.CONFLICT, 'PROJECT_ARCHIVED');
}

async function current(client: AssetTransaction, slot: Slot, expected: number, admission: boolean) {
  // The usage row serializes writers even before the first slot INSERT.
  await lockAssetOwner(client, system);
  if (
    admission &&
    (
      await client.query(
        "SELECT 1 FROM mio_home_example_jobs WHERE slot=$1 AND kind='publish' AND status IN ('pending','running')",
        [slot],
      )
    ).rowCount
  )
    throw new HttpError(HTTP_STATUS.CONFLICT, 'HOME_EXAMPLE_PUBLISH_IN_PROGRESS');
  const row = (
    await client.query<SlotRow>(
      'SELECT slot,revision,example_project_id,cover_asset_id FROM mio_home_examples WHERE slot=$1 FOR UPDATE',
      [slot],
    )
  ).rows[0];
  if ((row?.revision ?? 0) !== expected)
    throw new HttpError(HTTP_STATUS.CONFLICT, 'HOME_EXAMPLE_REVISION_CONFLICT');
  return row;
}

export function enqueuePublish(pool: MediaPool, actor: string, slot: Slot, input: PublishInput) {
  return transaction(pool, async (client) => {
    await current(client, slot, input.expectedRevision, true);
    await requireSource(client, slot, input.userId, input.projectId);
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO mio_home_example_jobs(kind,slot,actor_id,source_owner_id,source_project_id,expected_revision,title_override)
    VALUES('publish',$1,$2,$3,$4,$5,$6) RETURNING id`,
      [slot, actor, input.userId, input.projectId, input.expectedRevision, input.title],
    );
    return { jobId: rows[0]!.id, slot, status: 'pending' as const };
  });
}

async function retire(client: AssetTransaction, row: SlotRow) {
  await client.query(
    `INSERT INTO mio_home_example_retired_projects(slot,project_id,cover_asset_id) VALUES($1,$2,$3)`,
    [row.slot, row.example_project_id, row.cover_asset_id],
  );
  if (row.cover_asset_id)
    await client.query(
      `DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='home_example_cover' AND holder_id=$2 AND asset_id=$3`,
      [system, row.slot, row.cover_asset_id],
    );
}

export function clearExample(pool: MediaPool, slot: Slot, expected: number) {
  return transaction(pool, async (client) => {
    const row = await current(client, slot, expected, true);
    if (!row) throw new HttpError(HTTP_STATUS.NOT_FOUND, 'HOME_EXAMPLE_NOT_CONFIGURED');
    await retire(client, row);
    await client.query('DELETE FROM mio_home_examples WHERE slot=$1', [slot]);
    return { slot, cleared: true, revision: row.revision + 1 };
  });
}

export interface Publication {
  id: string;
  slot: Slot;
  actor_id: string;
  source_owner_id: string;
  source_project_id: string;
  expected_revision: number;
  title_override: string | null;
}
export async function publish(
  client: AssetTransaction,
  job: Publication,
  restore: () => Promise<RestoredProject>,
  title: string,
  coverId: string | null,
  bindings: VoiceBindings,
) {
  const old = await current(client, job.slot, job.expected_revision, false);
  // A cleared slot accepts expectedRevision=0, but must never reuse an earlier claim identity.
  const revision = old
    ? old.revision + 1
    : (
        await client.query<{ next: number }>(
          `SELECT COALESCE(max(example_revision)+2,1) AS next FROM mio_home_example_jobs WHERE slot=$1 AND kind='publish' AND status='succeeded'`,
          [job.slot],
        )
      ).rows[0]!.next;
  const { projectId, canvasDisplayMeta, dramaFilms = [] } = await restore();
  if (old) await retire(client, old);
  if (coverId)
    await client.query(
      "INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id) VALUES($1,$2,'home_example_cover',$3)",
      [system, coverId, job.slot],
    );
  await client.query(
    `INSERT INTO mio_home_examples(slot,revision,example_project_id,source_owner_id,source_project_id,title,cover_asset_id,drama_voice_bindings,updated_by,canvas_display_meta,drama_films)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
 ON CONFLICT(slot) DO UPDATE SET revision=excluded.revision,example_project_id=excluded.example_project_id,
 source_owner_id=excluded.source_owner_id,source_project_id=excluded.source_project_id,title=excluded.title,cover_asset_id=excluded.cover_asset_id,
 drama_voice_bindings=excluded.drama_voice_bindings,canvas_display_meta=excluded.canvas_display_meta,
 drama_films=excluded.drama_films,updated_by=excluded.updated_by,updated_at=now()`,
    [
      job.slot,
      revision,
      projectId,
      job.source_owner_id,
      job.source_project_id,
      job.title_override ?? title,
      coverId,
      bindings,
      job.actor_id,
      canvasDisplayMeta ?? {},
      JSON.stringify(dramaFilms),
    ],
  );
  return { projectId, revision };
}
