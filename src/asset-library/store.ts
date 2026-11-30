import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';

export interface LibraryOutput {
  ownerId: string;
  sourceKind: string;
  businessTaskId: string;
  outputIndex: number;
  assetId: string;
  completedAt: Date | null;
  displayName: string;
  mediaType: 'image' | 'video' | 'audio';
  sourceSnapshot: Record<string, unknown>;
}

export interface LibraryReference {
  ownerId: string;
  assetId: string;
  consumerKind: string;
  resourceId: string;
  positionKey: string;
}

/** Allocate a display sequence without using a prompt as a storage identity. */
export async function generatedDisplayName(
  client: PoolClient,
  label: string,
  fallback: string,
  extension: string,
  date: Date,
) {
  const number = (
    await client.query<{ value: string }>(
      "SELECT nextval('mio_library_display_name_sequence')::text AS value",
    )
  ).rows[0]!.value;
  const prefix =
    Array.from(label.replace(/[\u0000-\u001f\u007f-\u009f/\\]/gu, '').trim())
      .slice(0, 4)
      .join('') || fallback;
  return `${prefix}_${date.toISOString().slice(0, 10).replaceAll('-', '')}_${number}.${extension}`;
}

/** The consumer authorizes selection, then writes its location and reference in the same transaction. */
export async function bindLibraryReference(client: PoolClient, input: LibraryReference) {
  const asset = await client.query(
    "SELECT id FROM mio_assets WHERE id=$1 AND owner_id=$2 AND state='ready' AND raw_key IS NOT NULL AND raw_key<>'' FOR UPDATE",
    [input.assetId, input.ownerId],
  );
  if (!asset.rowCount) throw new Error('LIBRARY_ASSET_NOT_FOUND');
  const reference = await client.query<{ id: string }>(
    `INSERT INTO mio_library_references(id,owner_id,asset_id,consumer_kind,resource_id,position_key)
     VALUES($1,$2,$3,$4,$5,$6)
     ON CONFLICT(owner_id,consumer_kind,resource_id,position_key)
     DO UPDATE SET asset_id=EXCLUDED.asset_id
     WHERE mio_library_references.asset_id=EXCLUDED.asset_id RETURNING id`,
    [
      createId(),
      input.ownerId,
      input.assetId,
      input.consumerKind,
      input.resourceId,
      input.positionKey,
    ],
  );
  if (!reference.rowCount) throw new Error('LIBRARY_REFERENCE_CONFLICT');
  return reference.rows[0]!.id;
}

/** Release only the exact committed location and asset; stale requests cannot unbind a replacement. */
export async function releaseLibraryReference(client: PoolClient, input: LibraryReference) {
  const result = await client.query(
    `DELETE FROM mio_library_references WHERE owner_id=$1 AND asset_id=$2
     AND consumer_kind=$3 AND resource_id=$4 AND position_key=$5`,
    [input.ownerId, input.assetId, input.consumerKind, input.resourceId, input.positionKey],
  );
  return Boolean(result.rowCount);
}

/** Called inside the producer's transaction after its media object is ready. */
export async function registerLibraryOutput(client: PoolClient, input: LibraryOutput) {
  const asset = await client.query(
    "SELECT id FROM mio_assets WHERE id=$1 AND owner_id=$2 AND state='ready' AND raw_key IS NOT NULL AND raw_key<>'' FOR SHARE",
    [input.assetId, input.ownerId],
  );
  if (!asset.rowCount) throw new Error('LIBRARY_ASSET_NOT_FOUND');
  await client.query(
    `INSERT INTO mio_library_outputs(id,owner_id,source_kind,business_task_id,output_index,asset_id,completed_at)
     VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(source_kind,business_task_id,output_index) DO NOTHING`,
    [
      createId(),
      input.ownerId,
      input.sourceKind,
      input.businessTaskId,
      input.outputIndex,
      input.assetId,
      input.completedAt,
    ],
  );
  const output = await client.query<{
    id: string;
    owner_id: string;
    asset_id: string;
    completed_at: Date | null;
  }>(
    `SELECT id,owner_id,asset_id,completed_at FROM mio_library_outputs
     WHERE source_kind=$1 AND business_task_id=$2 AND output_index=$3 FOR UPDATE`,
    [input.sourceKind, input.businessTaskId, input.outputIndex],
  );
  const row = output.rows[0]!;
  if (row.owner_id !== input.ownerId || row.asset_id !== input.assetId)
    throw new Error('LIBRARY_OUTPUT_CONFLICT');
  const tombstone = await client.query(
    'SELECT 1 FROM mio_library_history_tombstones WHERE output_id=$1',
    [row.id],
  );
  if (tombstone.rowCount) return { outputId: row.id, historyId: null };
  const history = await client.query<{ id: string }>(
    `INSERT INTO mio_library_history(id,owner_id,output_id,asset_id,display_name,media_type,completed_at,source_snapshot)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
     ON CONFLICT(output_id) DO UPDATE SET output_id=EXCLUDED.output_id
     WHERE mio_library_history.owner_id=EXCLUDED.owner_id
       AND mio_library_history.asset_id=EXCLUDED.asset_id
     RETURNING id`,
    [
      createId(),
      input.ownerId,
      row.id,
      input.assetId,
      input.displayName,
      input.mediaType,
      row.completed_at,
      JSON.stringify(input.sourceSnapshot),
    ],
  );
  if (!history.rows[0]) throw new Error('LIBRARY_OUTPUT_CONFLICT');
  return { outputId: row.id, historyId: history.rows[0].id };
}
