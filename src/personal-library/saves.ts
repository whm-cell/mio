import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import {
  workPosition,
  workPositionSQL,
  exactWorkFilesSQL,
} from '../asset-library/project-files.ts';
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
    s.kind === 'generation_history' ? [] : [workPosition(s, index)],
  );
  const businessRows =
    positions.length === 0
      ? []
      : (
          await client.query<SourceRow & { index: number }>(
            `SELECT r.index,a.id,a.id AS asset_id,a.filename AS name,
      lower(split_part(a.content_type,'/',1)) AS media_type,a.state,
      m.width,m.height,m.duration_seconds,m.transcript
      ${exactWorkFilesSQL}
      LEFT JOIN LATERAL (SELECT width,height,duration_seconds,transcript FROM mio_asset_history
        WHERE owner_id=$1 AND asset_id=a.id ORDER BY completed_at DESC NULLS LAST,history_seq DESC LIMIT 1) m ON true
      WHERE ${(await workPositionSQL(client)).predicate} AND a.state='ready' AND a.raw_key IS NOT NULL
        AND a.content_type ~* '^(image|video|audio)/'`,
            [ownerId, JSON.stringify(positions)],
          )
        ).rows;
  const businessByIndex = new Map(businessRows.map((row) => [row.index, row]));
  // Missing work authority rejects the whole batch before an inactive history can mask it.
  if (businessByIndex.size !== positions.length)
    throw new PersonalLibraryError(HTTP_STATUS.NOT_FOUND, 'SOURCE_NOT_FOUND');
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
