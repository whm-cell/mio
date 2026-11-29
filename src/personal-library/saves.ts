import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { businessHolderType } from '../asset-library/references.ts';
import type { MediaType } from '../asset-library/contracts.ts';
import { PersonalLibraryError } from './contracts.ts';
import type { SaveInput } from './contracts.ts';
import { activeFolder, folderAncestors, itemView } from './tree.ts';
import { insertItems } from './operations.ts';

interface SourceRow {
  readonly id: string;
  readonly asset_id: string;
  readonly name: string;
  readonly media_type: MediaType;
  readonly state: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly duration_seconds: number | null;
  readonly transcript: string | null;
}

/** Save only existing visible histories or exact, owner-authorized persisted business positions. */
export async function saveSources(client: PoolClient, ownerId: string, input: SaveInput) {
  if (input.targetFolderId !== null) {
    const ancestors = await folderAncestors(client, ownerId, [input.targetFolderId], true);
    activeFolder(ancestors, input.targetFolderId);
  }
  const historyIds = input.sources.flatMap((s) =>
    s.kind === 'generation_history' ? [s.historyId] : [],
  );
  const histories = (
    await client.query<SourceRow>(
      `SELECT id,asset_id,display_name AS name,media_type,state,width,height,duration_seconds,transcript
      FROM mio_asset_history WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE`,
      [ownerId, historyIds],
    )
  ).rows;
  const historyById = new Map(histories.map((h) => [h.id, h]));
  const positions = input.sources.flatMap((s, index) =>
    s.kind === 'generation_history'
      ? []
      : [
          {
            index,
            asset_id: s.assetId,
            holder_type: businessHolderType(s.context),
            holder_id: s.positionId,
          },
        ],
  );
  const businessRows = (
    await client.query<SourceRow & { index: number }>(
      `SELECT r.index,a.id,a.id AS asset_id,a.filename AS name,
      lower(split_part(a.content_type,'/',1)) AS media_type,a.state,
      h.width,h.height,h.duration_seconds,h.transcript
      FROM jsonb_to_recordset($2::jsonb) r(index integer,asset_id uuid,holder_type text,holder_id text)
      JOIN mio_asset_holders p ON p.owner_id=$1 AND p.asset_id=r.asset_id AND p.holder_type=r.holder_type AND p.holder_id=r.holder_id
      JOIN mio_assets a ON a.owner_id=p.owner_id AND a.id=p.asset_id AND a.state='ready' AND a.raw_key IS NOT NULL
        AND a.content_type ~* '^(image|video|audio)/'
      LEFT JOIN LATERAL (SELECT width,height,duration_seconds,transcript FROM mio_asset_history
        WHERE owner_id=$1 AND asset_id=a.id ORDER BY completed_at DESC NULLS LAST,history_seq DESC LIMIT 1) h ON true`,
      [ownerId, JSON.stringify(positions)],
    )
  ).rows;
  const businessByIndex = new Map(businessRows.map((row) => [row.index, row]));
  const records = input.sources.map((source, index) => {
    const row =
      source.kind === 'generation_history'
        ? historyById.get(source.historyId)
        : businessByIndex.get(index);
    if (!row) throw new PersonalLibraryError(HTTP_STATUS.NOT_FOUND, 'SOURCE_NOT_FOUND');
    if (source.kind === 'generation_history' && row.state !== 'active')
      throw new PersonalLibraryError(HTTP_STATUS.CONFLICT, 'SOURCE_NOT_ACTIVE');
    return {
      id: createId(),
      folder_id: input.targetFolderId,
      name: row.name,
      asset_id: row.asset_id,
      media_type: row.media_type,
      source,
      width: row.width,
      height: row.height,
      duration_seconds: row.duration_seconds,
      transcript: row.transcript,
    };
  });
  const rows = await insertItems(client, ownerId, records);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return { items: records.map((row) => itemView(byId.get(row.id)!)) };
}
