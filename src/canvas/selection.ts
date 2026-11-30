import type { PoolClient } from 'pg';
import { personalAncestrySQL } from '../asset-library/personal-ancestry.ts';
import type { ResultSource } from './result-input.ts';

export type CanvasSelection = {
  source_kind: ResultSource['kind'];
  source_id: string;
  asset_id: string;
  name: string;
  content_type: string;
  size_bytes: string;
};
export function canvasSelectionKey(source: ResultSource) {
  return (
    source.kind +
    ':' +
    (source.kind === 'generation_history'
      ? source.historyId
      : source.kind === 'personal_library'
        ? source.libraryItemId
        : source.assetId)
  );
}

/** One selection snapshot. Callers acquire asset locks before requesting source SHARE locks. */
export async function readCanvasSelections(
  client: PoolClient,
  owner: string,
  sources: readonly ResultSource[],
  lockSources: boolean,
) {
  const kinds = new Set(sources.map((s) => s.kind));
  const inputs = sources.map((s) => ({
    kind: s.kind,
    id:
      s.kind === 'generation_history'
        ? s.historyId
        : s.kind === 'personal_library'
          ? s.libraryItemId
          : s.assetId,
  }));
  const ctes: string[] = [];
  const add = (sql: string, locks: string) =>
    ctes.push(
      `source${ctes.length} AS MATERIALIZED (${sql}${lockSources ? ' FOR SHARE OF ' + locks : ''})`,
    );
  const original = 'a.id AS asset_id,a.content_type,a.size_bytes';
  if (kinds.has('generation_history'))
    add(
      `SELECT 'generation_history'::text AS source_kind,h.id AS source_id,h.display_name AS name,${original}
     FROM mio_library_history h JOIN mio_library_outputs o
       ON o.id=h.output_id AND o.owner_id=h.owner_id AND o.asset_id=h.asset_id
     JOIN mio_assets a ON a.id=h.asset_id AND a.owner_id=h.owner_id
     JOIN jsonb_to_recordset($2::jsonb) s(kind text,id uuid) ON s.kind='generation_history' AND s.id=h.id
     WHERE h.owner_id=$1 AND h.deleted_at IS NULL AND a.state='ready' AND a.raw_key IS NOT NULL
       AND h.media_type=split_part(a.content_type,'/',1)`,
      'h,o',
    );
  if (kinds.has('personal_library')) {
    const present = (
      await client.query<{ present: boolean }>(
        "SELECT to_regclass('mio_personal_items') IS NOT NULL AND to_regclass('mio_personal_folders') IS NOT NULL AS present",
      )
    ).rows[0]!.present;
    if (present)
      add(
        `SELECT 'personal_library'::text AS source_kind,i.id AS source_id,i.name,${original}
       FROM mio_personal_items i JOIN mio_assets a ON a.id=i.asset_id AND a.owner_id=i.owner_id
       JOIN jsonb_to_recordset($2::jsonb) s(kind text,id uuid) ON s.kind='personal_library' AND s.id=i.id
       CROSS JOIN LATERAL (${personalAncestrySQL}) p
       WHERE i.owner_id=$1 AND i.deleted_at IS NULL AND a.state='ready' AND a.raw_key IS NOT NULL
         AND EXISTS (SELECT 1 FROM mio_library_references r WHERE r.owner_id=i.owner_id
           AND r.asset_id=i.asset_id AND r.consumer_kind='personal-library-item'
           AND r.resource_id=i.id::text AND r.position_key='source')`,
        'i',
      );
  }
  if (kinds.has('direct_upload'))
    add(
      `SELECT 'direct_upload'::text AS source_kind,d.asset_id AS source_id,a.filename AS name,${original}
     FROM mio_asset_direct_uploads d JOIN mio_assets a ON a.id=d.asset_id AND a.owner_id=d.owner_id
     JOIN jsonb_to_recordset($2::jsonb) s(kind text,id uuid) ON s.kind='direct_upload' AND s.id=d.asset_id
     WHERE d.owner_id=$1 AND a.state='ready' AND a.raw_key IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM mio_asset_upload_policies p WHERE p.asset_id=d.asset_id)`,
      'd',
    );
  if (!ctes.length) return new Map<string, CanvasSelection>();
  const rows = (
    await client.query<CanvasSelection>(
      'WITH ' +
        ctes.join(',') +
        ' ' +
        ctes.map((_, i) => 'SELECT * FROM source' + i).join(' UNION ALL '),
      [owner, JSON.stringify(inputs)],
    )
  ).rows;
  return new Map(rows.map((r) => [r.source_kind + ':' + r.source_id, r]));
}
