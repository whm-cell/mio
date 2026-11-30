import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { AssetLibraryError } from './contracts.ts';
import type { HistoryContext, HistoryRegistration, HistoryState, MediaType } from './contracts.ts';
import { assetNameDay, defaultAssetName } from './naming.ts';
import { lockAssetOwner } from './references.ts';

export interface HistoryIdentity {
  readonly historyId: string;
  readonly state: HistoryState;
}

/** A producer calls this in its existing confirmation transaction, after verifying the object. */
export async function registerAssetHistory(
  client: PoolClient,
  input: HistoryRegistration,
): Promise<HistoryIdentity> {
  await lockAssetOwner(client, input.ownerId);
  const identity = [input.ownerId, input.producerKind, input.businessTaskId, input.outputIndex];
  const previous = await client.query<{ id: string; state: HistoryState }>(
    `SELECT id,state FROM mio_asset_history WHERE owner_id=$1 AND producer_kind=$2
      AND business_task_id=$3 AND output_index=$4`,
    identity,
  );
  // The unique production identity wins even after permanent deletion or physical asset removal.
  if (previous.rows[0]) return { historyId: previous.rows[0].id, state: previous.rows[0].state };
  const asset = (
    await client.query<{ content_type: string; raw_key: string }>(
      `SELECT content_type,raw_key FROM mio_assets WHERE owner_id=$1 AND id=$2
      AND state='ready' AND raw_key IS NOT NULL FOR UPDATE`,
      [input.ownerId, input.assetId],
    )
  ).rows[0];
  if (!asset) throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('mio:asset-gc:'||$1,0))", [
    asset.raw_key,
  ]);
  if (
    (
      await client.query(
        `SELECT 1 FROM mio_asset_gc_objects WHERE object_key=$1
    AND state IN ('pending','deleting','deleted')`,
        [asset.raw_key],
      )
    ).rowCount
  )
    throw new AssetLibraryError(HTTP_STATUS.NOT_FOUND, 'ASSET_NOT_FOUND');
  const prompt = input.outputKind === 'generation' ? input.displayPrompt : null;
  let displayName = input.displayName;
  if (displayName === undefined) {
    const day = assetNameDay(input.completedAt);
    const counter = (
      await client.query<{ last_value: string }>(
        `INSERT INTO mio_asset_name_counters(owner_id,local_day,last_value) VALUES($1,$2,1)
        ON CONFLICT(owner_id,local_day) DO UPDATE SET last_value=mio_asset_name_counters.last_value+1
        RETURNING last_value`,
        [input.ownerId, day],
      )
    ).rows[0]!;
    displayName = defaultAssetName(
      prompt,
      input.sourceLabel,
      day,
      counter.last_value,
      extension(asset.content_type),
    );
  }
  const row = (
    await client.query<{ id: string; state: HistoryState }>(
      `INSERT INTO mio_asset_history(owner_id,producer_kind,business_task_id,output_index,asset_id,media_type,
      completed_at,display_prompt,transcript,display_name,source_snapshot,project_id,context_type,context_id,
      width,height,duration_seconds)
      SELECT $1,$2,$3,$4,$5,$6,$7::timestamptz,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17
      WHERE $7::timestamptz IS NOT NULL RETURNING id,state`,
      [
        ...identity,
        input.assetId,
        input.mediaType,
        input.completedAt,
        prompt,
        input.transcript,
        displayName,
        input.sourceSnapshot,
        input.context?.projectId ?? null,
        input.context?.contextType ?? null,
        input.context?.contextId ?? null,
        input.width,
        input.height,
        input.durationSeconds,
      ],
    )
  ).rows[0]!;
  await client.query(
    `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id)
    VALUES($1,$2,'history',$3)`,
    [input.ownerId, input.assetId, row.id],
  );
  return { historyId: row.id, state: row.state };
}

/** Business deletion annotates history, never recycles or removes generated media. */
export function markHistorySourceDeleted(
  client: PoolClient,
  ownerId: string,
  context: HistoryContext,
): Promise<void> {
  return markHistorySourcesDeleted(client, ownerId, context, [context.contextId]);
}

export async function markHistorySourcesDeleted(
  client: PoolClient,
  ownerId: string,
  context: Pick<HistoryContext, 'projectId' | 'contextType'>,
  contextIds: readonly string[],
): Promise<void> {
  if (contextIds.length === 0) return;
  await client.query(
    `UPDATE mio_asset_history SET source_deleted=true
    WHERE owner_id=$1 AND project_id=$2 AND context_type=$3 AND context_id=ANY($4::uuid[])`,
    [ownerId, context.projectId, context.contextType, contextIds],
  );
}

/** Known media MIME mapping at production registration, not filename guessing. */
function extension(contentType: string): string {
  const extensions: Readonly<Record<string, string>> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/flac': 'flac',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/m4a': 'm4a',
    'audio/aac': 'aac',
    'audio/ogg': 'ogg',
  };
  const value = extensions[contentType.toLowerCase()];
  if (value === undefined) throw new Error('HISTORY_MEDIA_CONTENT_TYPE_UNSUPPORTED');
  return value;
}

export interface HistoryRow {
  readonly id: string;
  readonly asset_id: string;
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
