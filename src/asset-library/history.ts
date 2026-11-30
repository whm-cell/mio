import { deleteHistoryItems } from './deletions.ts';
import type { HistoryDeletionSelection } from './deletions.ts';
import { publicSource } from './source-view.ts';
import { listHistoryRecycle, restoreHistoryBatches } from './history-recycle.ts';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Pool } from 'pg';
import { HttpError } from '@mio/foundation/errors';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { createLogger } from '@mio/foundation/logging';
import { checkAssetLibrarySchema } from './schema.ts';
import { bindLibraryReference } from './store.ts';
import { personalAncestrySQL } from './personal-ancestry.ts';
import type { AssetObjectStore } from '../assets/contracts.ts';

const log = createLogger('app', 'asset-history');

export type HistoryMediaType = 'image' | 'video' | 'audio';

export class HistoryCursorError extends Error {
  constructor() {
    super('CURSOR_INVALID');
  }
}

export class HistoryContextError extends HttpError<string> {}

type HistoryPageOptions = { mediaType: HistoryMediaType | null; limit: number; cursor?: string };
type CanvasHistoryContext = { canvasId: string; projectId: string; nodeId: string | null };

function signature(
  secret: string,
  owner: string,
  body: string,
  context?: CanvasHistoryContext,
): Buffer {
  return createHmac('sha256', secret)
    .update(
      JSON.stringify(
        context
          ? ['asset-canvas-history-v1', owner, context.canvasId, context.nodeId, body]
          : ['asset-history-v1', owner, body],
      ),
    )
    .digest();
}

function decodeCursor(
  cursor: string,
  secret: string,
  owner: string,
  mediaType: HistoryMediaType | null,
  context?: CanvasHistoryContext,
): string {
  const parts = cursor.split('.');
  if (
    cursor.length > 512 ||
    parts.length !== 2 ||
    !/^[A-Za-z0-9_-]+$/.test(parts[0]!) ||
    !/^[A-Za-z0-9_-]+$/.test(parts[1]!)
  )
    throw new HistoryCursorError();
  const actual = Buffer.from(parts[1]!, 'base64url');
  const expected = signature(secret, owner, parts[0]!, context);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw new HistoryCursorError();
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 2 ||
      typeof parsed[0] !== 'string' ||
      !isUuidV4(parsed[0]) ||
      parsed[1] !== mediaType
    )
      throw new HistoryCursorError();
    return parsed[0];
  } catch {
    throw new HistoryCursorError();
  }
}

async function historyPage(
  database: Pick<Pool, 'query'>,
  secret: string,
  owner: string,
  options: HistoryPageOptions,
  objects?: Pick<AssetObjectStore, 'downloadUrl'>,
  context?: CanvasHistoryContext,
) {
  const anchor = options.cursor
    ? decodeCursor(options.cursor, secret, owner, options.mediaType, context)
    : null;
  // Old library deployments may have neither canvas nor generation tables. Never
  // infer producer origin from editable snapshots or manually imported results.
  const tables = (
    await database.query<{ lineage: boolean; context: boolean }>(
      `SELECT to_regclass('mio_image_jobs') IS NOT NULL AND
       to_regclass('mio_canvas_image_executions') IS NOT NULL AS lineage,
       to_regclass('mio_canvas_projects') IS NOT NULL AND to_regclass('mio_canvases') IS NOT NULL AND
       to_regclass('mio_canvas_nodes') IS NOT NULL AS context`,
    )
  ).rows[0]!;
  if (context && !tables.lineage) {
    if (anchor) throw new HistoryCursorError();
    return { items: [], nextCursor: null };
  }
  const originJoins = tables.lineage
    ? `
    LEFT JOIN mio_image_jobs j ON o.source_kind='image' AND j.id=o.business_task_id AND j.owner_id=o.owner_id
    LEFT JOIN mio_canvas_image_executions e ON e.generation_request_id=j.request_id AND e.owner_id=j.owner_id`
    : '';
  const contextFilter = context
    ? 'e.canvas_id=$5 AND e.node_id=COALESCE($6::text,e.node_id) AND e.project_id=$7'
    : 'true';
  const parameters = [
    owner,
    options.mediaType,
    options.limit + 1,
    anchor,
    ...(context ? [context.canvasId, context.nodeId, context.projectId] : []),
  ];
  const sourceDeleted = !tables.lineage
    ? 'NULL::boolean'
    : `CASE WHEN e.id IS NULL THEN NULL ELSE ${
        tables.context
          ? `NOT EXISTS (
    SELECT 1 FROM mio_canvas_projects p JOIN mio_canvases c ON c.project_id=p.id AND c.owner_id=p.owner_id
    JOIN mio_canvas_nodes n ON n.canvas_id=c.id AND n.owner_id=c.owner_id
    WHERE p.id=e.project_id AND p.owner_id=e.owner_id AND c.id=e.canvas_id
      AND p.archived_at IS NULL AND c.archived_at IS NULL
      AND n.node_id=e.node_id AND n.instance_id=e.node_instance_id AND n.active)`
          : 'true'
      } END`;
  if (anchor) {
    const found = context
      ? await database.query(
          `SELECT 1 FROM mio_library_history h
       JOIN mio_library_outputs o ON o.id=h.output_id AND o.owner_id=h.owner_id AND o.asset_id=h.asset_id
       ${originJoins}
       WHERE h.id=$4 AND h.owner_id=$1 AND ($2::text IS NULL OR h.media_type=$2) AND ${contextFilter}
       LIMIT $3`,
          parameters,
        )
      : await database.query(
          'SELECT 1 FROM mio_library_history WHERE id=$1 AND owner_id=$2 AND ($3::text IS NULL OR media_type=$3)',
          [anchor, owner, options.mediaType],
        );
    if (!found.rowCount) throw new HistoryCursorError();
  }
  const result = await database.query<{
    id: string;
    asset_id: string;
    display_name: string;
    media_type: string;
    completed_at: Date | null;
    source_snapshot: unknown;
    source_deleted: boolean | null;
    revision: string;
    raw_key: string;
    content_type: string;
    size_bytes: string;
  }>(
    `WITH anchor AS (SELECT completed_at,sequence FROM mio_library_history WHERE id=$4 AND owner_id=$1)
     SELECT h.id,h.asset_id,h.display_name,h.media_type,h.completed_at,h.source_snapshot,h.revision,
       media.raw_key,media.content_type,media.size_bytes,${sourceDeleted} AS source_deleted
     FROM mio_library_history h
     JOIN mio_library_outputs o ON o.id=h.output_id AND o.owner_id=h.owner_id AND o.asset_id=h.asset_id
     JOIN mio_assets media ON media.id=h.asset_id AND media.owner_id=h.owner_id
       AND media.state='ready' AND media.raw_key IS NOT NULL AND media.raw_key<>''
     ${originJoins}
     LEFT JOIN anchor a ON true
     WHERE ${contextFilter} AND h.owner_id=$1 AND h.deleted_at IS NULL AND ($2::text IS NULL OR h.media_type=$2)
       AND ($4::uuid IS NULL OR (a.completed_at IS NOT NULL AND
         (h.completed_at IS NULL OR h.completed_at<a.completed_at OR (h.completed_at=a.completed_at AND h.sequence<a.sequence)))
         OR (a.completed_at IS NULL AND h.completed_at IS NULL AND h.sequence<a.sequence))
     ORDER BY h.completed_at DESC NULLS LAST,h.sequence DESC LIMIT $3`,
    parameters,
  );
  const hasMore = result.rows.length > options.limit;
  const rows = result.rows.slice(0, options.limit);
  const last = rows.at(-1);
  const body =
    hasMore && last
      ? Buffer.from(JSON.stringify([last.id, options.mediaType])).toString('base64url')
      : null;
  return {
    items: rows.map((row) => {
      let downloadUrl: string | null = null;
      try {
        if (objects) downloadUrl = objects.downloadUrl(row.raw_key);
      } catch {
        // A signing failure affects this address, not the history record.
      }
      const source: Record<string, string | boolean> = {
        ...publicSource(row.source_snapshot),
        ...(row.source_deleted === null ? {} : { sourceDeleted: row.source_deleted }),
      };
      return {
        historyId: row.id,
        assetId: row.asset_id,
        displayName: row.display_name,
        mediaType: row.media_type,
        completedAt: row.completed_at?.toISOString() ?? null,
        source,
        revision: row.revision,
        original: { contentType: row.content_type, sizeBytes: Number(row.size_bytes), downloadUrl },
        thumbnail: null,
      };
    }),
    nextCursor: body
      ? `${body}.${signature(secret, owner, body, context).toString('base64url')}`
      : null,
  };
}

export function listHistory(
  pool: Pool,
  secret: string,
  owner: string,
  options: HistoryPageOptions,
  objects?: Pick<AssetObjectStore, 'downloadUrl'>,
) {
  return historyPage(pool, secret, owner, options, objects);
}

async function listCanvasHistory(
  pool: Pool,
  secret: string,
  owner: string,
  canvasId: string,
  options: HistoryPageOptions & { nodeId?: string },
  objects: Pick<AssetObjectStore, 'downloadUrl'>,
) {
  if (!isUuidV4(canvasId)) throw new HistoryContextError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const present = (
      await client.query<{ present: boolean }>(
        `SELECT to_regclass('mio_canvas_projects') IS NOT NULL AND to_regclass('mio_canvases') IS NOT NULL AS present`,
      )
    ).rows[0]!.present;
    const canvas = present
      ? (
          await client.query<{ project_id: string }>(
            `SELECT c.project_id FROM mio_canvases c JOIN mio_canvas_projects p ON p.id=c.project_id AND p.owner_id=c.owner_id
       WHERE c.id=$1 AND c.owner_id=$2`,
            [canvasId, owner],
          )
        ).rows[0]
      : undefined;
    if (!canvas) throw new HistoryContextError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
    const result = await historyPage(client, secret, owner, options, objects, {
      canvasId,
      projectId: canvas.project_id,
      nodeId: options.nodeId ?? null,
    });
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function createHistoryStore(
  databaseURL: string,
  secret: string,
  objects: Pick<AssetObjectStore, 'downloadUrl'>,
) {
  const pool = new Pool({ connectionString: databaseURL, max: 5, connectionTimeoutMillis: 5000 });
  pool.on('error', () => log.error('ASSET_HISTORY_DATABASE_CONNECTION_ERROR'));
  try {
    await checkAssetLibrarySchema(pool);
    return {
      holdConversationInputs: async (
        owner: string,
        conversationId: string,
        requestId: string,
        digest: string,
        assetIds: string[],
      ) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const inputs = assetIds.map((assetId, index) => ({ assetId, index }));
          inputs.sort((a, b) => a.assetId.localeCompare(b.assetId) || a.index - b.index);
          const resourceId = JSON.stringify([conversationId, requestId, digest]);
          for (const input of inputs)
            await bindLibraryReference(client, {
              ownerId: owner,
              assetId: input.assetId,
              consumerKind: 'conversation-image',
              resourceId,
              positionKey: `input:${input.index}`,
            });
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      },
      resolve: async (owner: string, assetIds: string[]) => {
        const tables = (
          await pool.query<{ materials: boolean; personal: boolean }>(
            "SELECT to_regclass('mio_materials') IS NOT NULL AS materials, to_regclass('mio_personal_items') IS NOT NULL AND to_regclass('mio_personal_folders') IS NOT NULL AS personal",
          )
        ).rows[0]!;
        const materialAuthorization = tables.materials
          ? `EXISTS (SELECT 1 FROM mio_library_references r JOIN mio_materials m
               ON m.id::text=r.resource_id AND m.owner_id=r.owner_id AND m.source_asset_id=r.asset_id
               WHERE r.owner_id=a.owner_id AND r.asset_id=a.id AND r.consumer_kind='material'
                 AND r.position_key='source' AND m.state<>'deleted')`
          : 'false';
        const personalAuthorization = tables.personal
          ? `EXISTS (SELECT 1 FROM mio_personal_items i JOIN mio_library_references r
               ON r.owner_id=i.owner_id AND r.asset_id=i.asset_id AND r.resource_id=i.id::text
               CROSS JOIN LATERAL (${personalAncestrySQL}) p
               WHERE i.owner_id=a.owner_id AND i.asset_id=a.id AND i.deleted_at IS NULL
                 AND r.consumer_kind='personal-library-item' AND r.position_key='source')`
          : 'false';
        const result = await pool.query<{
          id: string;
          filename: string;
          content_type: string;
          size_bytes: string;
          raw_key: string;
        }>(
          `SELECT a.id,a.filename,a.content_type,a.size_bytes,a.raw_key FROM mio_assets a
           WHERE a.owner_id=$1 AND a.id=ANY($2::uuid[]) AND a.state='ready' AND a.raw_key IS NOT NULL AND a.raw_key<>''
             AND (EXISTS (SELECT 1 FROM mio_library_history h JOIN mio_library_outputs o
               ON o.id=h.output_id AND o.owner_id=h.owner_id AND o.asset_id=h.asset_id
               WHERE h.owner_id=a.owner_id
               AND h.asset_id=a.id AND h.deleted_at IS NULL)
               OR ${materialAuthorization} OR ${personalAuthorization})`,
          [owner, assetIds],
        );
        const rows = new Map(result.rows.map((row) => [row.id, row]));
        return {
          items: assetIds.map((assetId) => {
            const row = rows.get(assetId);
            if (!row) return { assetId, available: false as const };
            return {
              assetId,
              available: true as const,
              filename: row.filename,
              contentType: row.content_type,
              size: Number(row.size_bytes),
              downloadUrl: objects.downloadUrl(row.raw_key),
            };
          }),
        };
      },
      list: (
        owner: string,
        options: { mediaType: HistoryMediaType | null; limit: number; cursor?: string },
      ) => listHistory(pool, secret, owner, options, objects),
      listCanvas: (
        owner: string,
        canvasId: string,
        options: HistoryPageOptions & { nodeId?: string },
      ) => listCanvasHistory(pool, secret, owner, canvasId, options, objects),
      listRecycle: (owner: string, options: { limit: number; cursor?: string }) =>
        listHistoryRecycle(pool, secret, owner, options),
      remove: (owner: string, requestId: string, items: HistoryDeletionSelection[]) =>
        deleteHistoryItems(pool, owner, requestId, items),
      restoreHistory: (owner: string, requestId: string, batchIds: string[]) =>
        restoreHistoryBatches(pool, owner, requestId, batchIds),
      close: () => pool.end(),
    };
  } catch (error) {
    await pool.end();
    throw new Error('ASSET_LIBRARY_SCHEMA: run asset-library:migrate and check database access', {
      cause: error,
    });
  }
}
