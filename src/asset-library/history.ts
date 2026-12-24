import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { mediaExtension } from '../assets/contracts.ts';
import { AssetLibraryError } from './contracts.ts';
import type {
  HistoryRegistration,
  HistoryState,
  MediaType,
  ProjectHistoryContext,
} from './contracts.ts';
import { assetNameDay, defaultAssetName } from './naming.ts';
import { lockAssetOwner } from './references.ts';

/** Creation turn t identifies a producer independently of the output media type. */
export const turnHistorySQL = `h.owner_id=t.owner_id
  AND h.producer_kind=CASE WHEN t.task_kind='local' THEN 'creation.local_edit' ELSE t.task_kind END
  AND h.business_task_id=CASE WHEN t.task_kind='local' THEN t.id ELSE t.task_id END::text
  AND h.output_index<t.expected_count`;

export interface HistoryIdentity {
  readonly historyId: string;
  readonly state: HistoryState;
}

type HistoryOutput = Pick<HistoryRegistration, 'outputIndex' | 'assetId' | 'completedAt'> &
  Partial<Pick<HistoryRegistration, 'width' | 'height'>>;
type HistoryBatch = Omit<HistoryRegistration, 'outputIndex' | 'assetId' | 'completedAt'>;
type RegisteredOutput = { id: string; state: HistoryState; output_index: number };

async function historyOutputTypes(
  client: PoolClient,
  ownerId: string,
  outputs: readonly HistoryOutput[],
) {
  const assetIds = [...new Set(outputs.map(({ assetId }) => assetId))];
  const { rows } = await client.query<{ id: string; content_type: string; raw_key: string }>(
    `SELECT id,content_type,raw_key FROM mio_assets WHERE owner_id=$1 AND id=ANY($2::uuid[])
      AND state='ready' AND raw_key IS NOT NULL ORDER BY id FOR UPDATE`,
    [ownerId, assetIds],
  );
  if (rows.length !== assetIds.length)
    throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  const keys = rows.map(({ raw_key }) => raw_key);
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('mio:asset-gc:'||key,0)) FROM unnest($1::text[]) key ORDER BY key",
    [keys],
  );
  const claimed = await client.query(
    `SELECT 1 FROM mio_asset_gc_objects WHERE object_key=ANY($1::text[])
      AND state IN ('pending','deleting','deleted') LIMIT 1`,
    [keys],
  );
  if (claimed.rowCount) throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  return new Map(rows.map(({ id, content_type }) => [id, content_type]));
}

async function historyDisplayNames(
  client: PoolClient,
  input: HistoryBatch,
  outputs: readonly HistoryOutput[],
  contentTypes: ReadonlyMap<string, string>,
  prompt: string | null,
) {
  if (input.displayName !== undefined) return outputs.map(() => input.displayName!);
  const days = outputs.map(({ completedAt }) => assetNameDay(completedAt));
  const { rows } = await client.query<{ local_day: string; first_value: string }>(
    `WITH increments AS (
      SELECT day,count(*) AS amount FROM unnest($2::text[]) day GROUP BY day
    ), counters AS (
      INSERT INTO mio_asset_name_counters(owner_id,local_day,last_value)
      SELECT $1,day,amount FROM increments ORDER BY day
      ON CONFLICT(owner_id,local_day)
      DO UPDATE SET last_value=mio_asset_name_counters.last_value+EXCLUDED.last_value
      RETURNING local_day,last_value
    ) SELECT local_day,last_value-amount+1 AS first_value FROM counters JOIN increments ON local_day=day`,
    [input.ownerId, days],
  );
  const counters = new Map(
    rows.map(({ local_day, first_value }) => [local_day, BigInt(first_value)]),
  );
  return outputs.map(({ assetId }, index) => {
    const day = days[index]!;
    const next = counters.get(day)!;
    const extension = mediaExtension(contentTypes.get(assetId)!);
    if (extension === undefined) throw new Error('HISTORY_MEDIA_CONTENT_TYPE_UNSUPPORTED');
    counters.set(day, next + 1n);
    return defaultAssetName(prompt, input.sourceLabel, day, String(next), extension);
  });
}

async function insertHistoryOutputs(
  client: PoolClient,
  input: HistoryBatch,
  outputs: readonly HistoryOutput[],
  names: readonly string[],
  prompt: string | null,
): Promise<RegisteredOutput[]> {
  const project = input.context && 'projectId' in input.context ? input.context : undefined;
  const records = outputs.map((output, position) => ({
    asset_id: output.assetId,
    completed_at: output.completedAt,
    output_index: output.outputIndex,
    display_name: names[position],
    width: output.width ?? input.width,
    height: output.height ?? input.height,
    position,
  }));
  const { rows } = await client.query<RegisteredOutput>(
    `WITH histories AS (
      INSERT INTO mio_asset_history(owner_id,producer_kind,business_task_id,output_index,asset_id,media_type,
        completed_at,display_prompt,transcript,display_name,source_snapshot,project_id,context_type,context_id,
        width,height,duration_seconds)
      SELECT $1,$2,$3,r.output_index,r.asset_id,$4,r.completed_at,$5,$6,r.display_name,$7,$8,$9,$10,r.width,r.height,$11
      FROM jsonb_to_recordset($12::jsonb) r(
        asset_id uuid,completed_at timestamptz,output_index integer,display_name text,width integer,height integer,position integer)
      WHERE r.completed_at IS NOT NULL ORDER BY r.position
      RETURNING id,state,output_index,asset_id
    ), holders AS (
      INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
      SELECT $1,asset_id,'history',id::text FROM histories
    ) SELECT id,state,output_index FROM histories`,
    [
      input.ownerId,
      input.producerKind,
      input.businessTaskId,
      input.mediaType,
      prompt,
      input.transcript,
      input.sourceSnapshot,
      project?.projectId ?? null,
      input.context?.contextType ?? null,
      project?.contextId ?? null,
      input.durationSeconds,
      JSON.stringify(records),
    ],
  );
  return rows;
}

/** A producer calls this in its existing confirmation transaction, after verifying the objects. */
export async function registerAssetHistories(
  client: PoolClient,
  input: HistoryBatch,
  outputs: readonly HistoryOutput[],
  options?: { ownerLocked?: boolean },
): Promise<HistoryIdentity[]> {
  if (!options?.ownerLocked) await lockAssetOwner(client, input.ownerId);
  const previous = await client.query<RegisteredOutput>(
    `SELECT id,state,output_index FROM mio_asset_history WHERE owner_id=$1 AND producer_kind=$2
      AND business_task_id=$3 AND output_index=ANY($4::integer[])`,
    [
      input.ownerId,
      input.producerKind,
      input.businessTaskId,
      outputs.map(({ outputIndex }) => outputIndex),
    ],
  );
  // The unique production identity wins even after permanent deletion or physical asset removal.
  const byIndex = new Map(previous.rows.map((row) => [row.output_index, row]));
  const pending = outputs.filter(({ outputIndex }) => !byIndex.has(outputIndex));
  if (pending.length) {
    const contentTypes = await historyOutputTypes(client, input.ownerId, pending);
    const prompt = input.outputKind === 'generation' ? input.displayPrompt : null;
    const names = await historyDisplayNames(client, input, pending, contentTypes, prompt);
    const inserted = await insertHistoryOutputs(client, input, pending, names, prompt);
    for (const row of inserted) byIndex.set(row.output_index, row);
  }
  return outputs.map(({ outputIndex }) => {
    const row = byIndex.get(outputIndex)!;
    return { historyId: row.id, state: row.state };
  });
}

export async function registerAssetHistory(
  client: PoolClient,
  input: HistoryRegistration,
  options?: { ownerLocked?: boolean },
): Promise<HistoryIdentity> {
  const [history] = await registerAssetHistories(client, input, [input], options);
  return history!;
}

/** Business deletion annotates history, never recycles or removes generated media. */
export function markHistorySourceDeleted(
  client: PoolClient,
  ownerId: string,
  context: ProjectHistoryContext,
): Promise<void> {
  return markHistorySourcesDeleted(client, ownerId, context, [context.contextId]);
}

export async function markHistorySourcesDeleted(
  client: PoolClient,
  ownerId: string,
  context: Pick<ProjectHistoryContext, 'projectId' | 'contextType'>,
  contextIds: readonly string[],
): Promise<void> {
  if (contextIds.length === 0) return;
  await client.query(
    `UPDATE mio_asset_history SET source_deleted=true
    WHERE owner_id=$1 AND project_id=$2 AND context_type=$3 AND context_id=ANY($4::uuid[])`,
    [ownerId, context.projectId, context.contextType, contextIds],
  );
}

export async function markDramaProjectDeleted(
  client: PoolClient,
  ownerId: string,
  projectId: string,
) {
  await client.query(
    `UPDATE mio_asset_history SET source_deleted=true WHERE owner_id=$1 AND project_id=$2
      AND context_type IN ('drama_subject','drama_shot','drama_composition','drama_waveform')
      AND state<>'purged' AND NOT source_deleted`,
    [ownerId, projectId],
  );
}

export interface HistoryRow {
  readonly id: string;
  readonly asset_id: string;
  readonly producer_kind: string;
  readonly business_task_id: string;
  readonly output_index: number;
  readonly media_type: MediaType;
  readonly completed_at: string | null;
  readonly history_seq: string;
  readonly display_prompt: string | null;
  readonly transcript: string | null;
  readonly display_name: string;
  readonly source_snapshot: Readonly<Record<string, unknown>>;
  readonly source_deleted: boolean;
  readonly width: number | null;
  readonly height: number | null;
  readonly duration_seconds: number | null;
}
