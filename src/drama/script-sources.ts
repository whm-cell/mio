import type { PoolClient } from 'pg';
import type { DramaImportKind } from '../asset-library/project-files.ts';
import { handoffAssetBootstrap } from '../asset-library/references.ts';
import { syncDramaReferences } from './references.ts';

export type ImportSummary =
  { readonly textBytes: number } | { readonly episodeCount: number; readonly shotCount: number };

export interface ScriptSource {
  readonly id: string;
  readonly assetId: string;
  readonly kind: DramaImportKind;
  readonly summary: ImportSummary;
  readonly createdAt: string;
  readonly filename: string;
  readonly contentType: string;
  readonly size: number;
}

const sourceColumns = `s.id,s.asset_id AS "assetId",s.kind,s.summary,
  to_char(s.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
  a.filename,a.content_type AS "contentType",a.size_bytes::integer AS size`;
const sourceAsset = 'JOIN mio_assets a ON a.id=s.asset_id AND a.owner_id=s.owner_id';
export const scriptSourcesQuery = `SELECT ${sourceColumns}
  FROM mio_drama_script_sources s ${sourceAsset}`;
export const copiedScriptSourcesQuery = `SELECT ${sourceColumns},s.episode_id AS "episodeId"
  FROM mio_drama_script_sources s ${sourceAsset}`;
export type CopiedScriptSource = ScriptSource & { readonly episodeId?: string | null };

export async function saveScriptSource(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  assetId: string,
  kind: DramaImportKind,
  summary: ImportSummary,
  episodeId?: string,
): Promise<ScriptSource> {
  const source = (
    await client.query<ScriptSource>(
      `WITH saved AS (
        INSERT INTO mio_drama_script_sources(owner_id,project_id,asset_id,kind,summary,episode_id)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING *
      ) SELECT ${sourceColumns} FROM saved s ${sourceAsset}`,
      [ownerId, projectId, assetId, kind, JSON.stringify(summary), episodeId ?? null],
    )
  ).rows[0]!;
  await syncDramaReferences(client, ownerId, projectId, [
    {
      position: {
        kind: 'source',
        id: source.id,
        ...(episodeId === undefined ? {} : { episodeId }),
      },
      assetIds: [assetId],
    },
  ]);
  if (episodeId !== undefined) await handoffAssetBootstrap(client, ownerId, [assetId]);
  return source;
}

export async function copyScriptSources(
  client: PoolClient,
  ownerId: string,
  projectId: string,
  sources: readonly CopiedScriptSource[],
): Promise<void> {
  if (sources.length === 0) return;
  await client.query(
    `INSERT INTO mio_drama_script_sources(id,owner_id,project_id,asset_id,kind,summary,created_at,episode_id)
    SELECT (value->>'id')::uuid,$1,$2,(value->>'assetId')::uuid,value->>'kind',value->'summary',
      (value->>'createdAt')::timestamptz,(value->>'episodeId')::uuid
    FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS entries(value,position)
    ORDER BY position`,
    [ownerId, projectId, JSON.stringify(sources)],
  );
}
