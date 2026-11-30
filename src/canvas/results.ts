import { createHmac, timingSafeEqual } from 'node:crypto';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { Pool, PoolClient } from 'pg';
import type { AssetObjectStore } from '../assets/contracts.ts';
import { bindLibraryReference } from '../asset-library/store.ts';
import { CanvasError, canvasId } from './contracts.ts';
import { lockCanvas } from './nodes.ts';
import { CANVAS_SAVE_BODY_LIMIT } from './document.ts';
import { authorizeResultMedia } from './result-media.ts';
import {
  CanvasOutputConflict,
  nodeId,
  resultAssets,
  resultCreation,
  resultSelection,
} from './result-input.ts';

type Node = {
  instance_id: string;
  node_type: string;
  output_version: string;
  current_result_id: string | null;
};
type Result = {
  id: string;
  node_type: string;
  text_content: string | null;
  asset_id: string | null;
  batch_id: string;
  output_index: number;
  created_output_version: string;
  sequence: string;
  created_at: Date;
};
type Writer = <T>(
  owner: string,
  operation: string,
  input: { requestId: string },
  action: (client: PoolClient) => Promise<T>,
) => Promise<T>;
const resultColumns =
  'id,node_type,text_content,asset_id,batch_id,output_index,created_output_version::text,sequence::text,created_at';
const view = (r: Result) => ({
  resultId: r.id,
  nodeType: r.node_type,
  ...(r.asset_id === null ? { text: r.text_content! } : { assetId: r.asset_id }),
  batchId: r.batch_id,
  outputIndex: r.output_index,
  createdOutputVersion: r.created_output_version,
  createdAt: r.created_at.toISOString(),
});

/** Caller owns the node and has authorized media; result, hold, selection and version stay atomic. */
export async function publishCanvasResult(
  client: PoolClient,
  owner: string,
  canvas: string,
  n: Node,
  input: ({ text: string } | { assetId: string }) & { select: boolean },
) {
  const text = 'text' in input;
  const resultId = createId(),
    version = (BigInt(n.output_version) + 1n).toString();
  const r = (
    await client.query<Result>(
      `INSERT INTO mio_canvas_results(id,canvas_id,owner_id,node_instance_id,node_type,text_content,asset_id,batch_id,created_output_version)
           VALUES($1,$2,$3,$4,$5,$6,$7,$1,$8) RETURNING *`,
      [
        resultId,
        canvas,
        owner,
        n.instance_id,
        n.node_type,
        text ? input.text : null,
        text ? null : input.assetId,
        version,
      ],
    )
  ).rows[0]!;
  if (!text)
    await bindLibraryReference(client, {
      ownerId: owner,
      assetId: input.assetId,
      consumerKind: 'canvas-result',
      resourceId: canvas,
      positionKey: resultId,
    });
  const current = input.select ? resultId : n.current_result_id;
  await client.query(
    'UPDATE mio_canvas_nodes SET output_version=$2,current_result_id=$3 WHERE instance_id=$1',
    [n.instance_id, version, current],
  );
  return {
    nodeInstanceId: n.instance_id,
    outputVersion: version,
    currentResultId: current,
    result: view(r),
  };
}

async function writableNode(
  client: PoolClient,
  owner: string,
  canvas: string,
  id: string,
  version: string,
) {
  await lockCanvas(client, owner, canvas);
  const n = (
    await client.query<Node>(
      'SELECT instance_id,node_type,output_version,current_result_id FROM mio_canvas_nodes WHERE canvas_id=$1 AND owner_id=$2 AND node_id=$3 AND active FOR UPDATE',
      [canvas, owner, id],
    )
  ).rows[0];
  if (!n) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'NODE_NOT_FOUND');
  if (n.output_version !== version || version === '9223372036854775807')
    throw new CanvasOutputConflict(n.output_version);
  return n;
}

export function createCanvasResults(
  pool: Pool,
  secret: string,
  write: Writer,
  objects?: Pick<AssetObjectStore, 'downloadUrl'>,
) {
  const mac = (owner: string, canvas: string, id: string, body: string) =>
    createHmac('sha256', secret)
      .update(JSON.stringify(['canvas-results-v1', owner, canvas, id, body]))
      .digest();
  return {
    async createResult(owner: string, valueCanvas: string, valueNode: string, value: unknown) {
      const canvas = canvasId(valueCanvas),
        id = nodeId(valueNode),
        input = resultCreation(value);
      return write(
        owner,
        JSON.stringify(['canvas-result-create', canvas, id]),
        input,
        async (client) => {
          const n = await writableNode(client, owner, canvas, id, input.expectedOutputVersion);
          const text = 'text' in input;
          if (text !== (n.node_type === 'text'))
            throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'RESULT_TYPE_INVALID');
          if (!text)
            await authorizeResultMedia(client, owner, input.assetId, n.node_type, input.source);
          return publishCanvasResult(client, owner, canvas, n, input);
        },
      );
    },
    async selectResult(owner: string, valueCanvas: string, valueNode: string, value: unknown) {
      const canvas = canvasId(valueCanvas),
        id = nodeId(valueNode),
        input = resultSelection(value);
      return write(
        owner,
        JSON.stringify(['canvas-result-select', canvas, id]),
        input,
        async (client) => {
          const n = await writableNode(client, owner, canvas, id, input.expectedOutputVersion);
          const r = (
            await client.query<Result>(
              'SELECT * FROM mio_canvas_results WHERE id=$1 AND node_instance_id=$2 AND canvas_id=$3 AND owner_id=$4',
              [input.resultId, n.instance_id, canvas, owner],
            )
          ).rows[0];
          if (!r) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'RESULT_NOT_FOUND');
          const version = (BigInt(n.output_version) + 1n).toString();
          await client.query(
            'UPDATE mio_canvas_nodes SET output_version=$2,current_result_id=$3 WHERE instance_id=$1',
            [n.instance_id, version, r.id],
          );
          return {
            nodeInstanceId: n.instance_id,
            outputVersion: version,
            currentResultId: r.id,
            result: view(r),
          };
        },
      );
    },
    async listResults(
      owner: string,
      valueCanvas: string,
      valueNode: string,
      query: URLSearchParams,
    ) {
      const canvas = canvasId(valueCanvas),
        id = nodeId(valueNode);
      for (const key of query.keys())
        if (!['limit', 'cursor'].includes(key) || query.getAll(key).length !== 1)
          throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const rawLimit = query.get('limit') ?? '50';
      if (!/^(?:[1-9]|[1-9][0-9]|100)$/.test(rawLimit))
        throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const limit = Number(rawLimit);
      let anchor: string | null = null,
        instance: string | undefined;
      if (query.has('cursor')) {
        try {
          const cursor = query.get('cursor')!;
          if (cursor.length > 2048) throw new Error();
          const parts = cursor.split('.');
          if (parts.length !== 2 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p)))
            throw new Error();
          const body = parts[0]!,
            bytes = Buffer.from(body, 'base64url'),
            actual = Buffer.from(parts[1]!, 'base64url'),
            expected = mac(owner, canvas, id, body);
          if (
            bytes.toString('base64url') !== body ||
            actual.toString('base64url') !== parts[1] ||
            actual.length !== expected.length ||
            !timingSafeEqual(actual, expected)
          )
            throw new Error();
          const data: unknown = JSON.parse(bytes.toString('utf8'));
          if (
            !Array.isArray(data) ||
            data.length !== 2 ||
            typeof data[0] !== 'string' ||
            typeof data[1] !== 'string' ||
            !/^[1-9][0-9]{0,18}$/.test(data[1]) ||
            BigInt(data[1]) > 9223372036854775807n
          )
            throw new Error();
          instance = canvasId(data[0]);
          anchor = data[1];
        } catch {
          throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'CURSOR_INVALID');
        }
      }
      // Bound transport pages before JSON aggregation: <=6 escaped bytes per UTF8 byte plus
      // 2048 metadata bytes is conservative. Always return one complete result, never truncate.
      // One snapshot includes current selection once even if it falls outside the result page.
      const n = (
        await pool.query<Node & { items: Result[]; current: Result | null; has_more: boolean }>(
          `WITH node AS (
           SELECT n.instance_id,n.node_type,n.output_version,n.current_result_id FROM mio_canvas_nodes n
           JOIN mio_canvases v ON v.id=n.canvas_id AND v.owner_id=n.owner_id
           WHERE n.canvas_id=$1 AND n.owner_id=$2 AND n.node_id=$3 AND n.active
         ), candidates AS MATERIALIZED (
           SELECT ${resultColumns} FROM mio_canvas_results
           WHERE node_instance_id=(SELECT instance_id FROM node) AND ($4::bigint IS NULL OR sequence<$4::bigint)
           ORDER BY mio_canvas_results.sequence DESC LIMIT $5
         ), sizes AS (
           SELECT sequence,row_number() OVER (ORDER BY sequence::bigint DESC) AS position,
             sum(coalesce(octet_length(text_content),0)::bigint*6+2048)
               OVER (ORDER BY sequence::bigint DESC) AS bytes FROM candidates
         ), page AS (
           SELECT c.* FROM candidates c JOIN sizes s USING(sequence)
           WHERE s.position<$5 AND (s.position=1 OR s.bytes<=$6)
         ) SELECT node.*,
           (SELECT row_to_json(c) FROM (SELECT ${resultColumns} FROM mio_canvas_results
             WHERE id=node.current_result_id AND node_instance_id=node.instance_id) c) AS current,
           coalesce((SELECT json_agg(r ORDER BY r.sequence::bigint DESC) FROM page r),'[]'::json) AS items,
           (SELECT count(*) FROM candidates)>(SELECT count(*) FROM page) AS has_more
         FROM node`,
          [canvas, owner, id, anchor, limit + 1, CANVAS_SAVE_BODY_LIMIT],
        )
      ).rows[0];
      if (!n) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'NODE_NOT_FOUND');
      if (instance !== undefined && instance !== n.instance_id)
        throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'CURSOR_INVALID');
      const results = n.items,
        visible = results.slice(0, limit),
        last = visible.at(-1);
      const body =
        last && Buffer.from(JSON.stringify([n.instance_id, last.sequence])).toString('base64url');
      // row_to_json returns timestamp strings, unlike direct pg timestamp columns.
      const jsonView = (r: Result) => view({ ...r, created_at: new Date(r.created_at) });
      return {
        nodeInstanceId: n.instance_id,
        nodeType: n.node_type,
        outputVersion: n.output_version,
        currentResultId: n.current_result_id,
        currentResult: n.current ? jsonView(n.current) : null,
        items: visible.map(jsonView),
        nextCursor:
          n.has_more && body
            ? body + '.' + mac(owner, canvas, id, body).toString('base64url')
            : null,
      };
    },
    async resolveCanvasAssets(owner: string, valueCanvas: string, value: unknown) {
      const canvas = canvasId(valueCanvas),
        ids = resultAssets(value);
      const rows = (
        await pool.query<{
          id: string | null;
          filename: string;
          content_type: string;
          size_bytes: string;
          raw_key: string;
        }>(
          `SELECT a.* FROM mio_canvases c LEFT JOIN LATERAL (
         SELECT a.id,a.filename,a.content_type,a.size_bytes,a.raw_key FROM mio_assets a
         WHERE a.id=ANY($3::uuid[]) AND a.owner_id=$2 AND a.state='ready' AND a.raw_key IS NOT NULL
           AND EXISTS (SELECT 1 FROM mio_canvas_nodes n JOIN mio_canvas_results r ON r.node_instance_id=n.instance_id
             AND r.canvas_id=n.canvas_id AND r.owner_id=n.owner_id
             JOIN mio_library_references h ON h.owner_id=r.owner_id AND h.asset_id=r.asset_id
               AND h.consumer_kind='canvas-result' AND h.resource_id=r.canvas_id::text AND h.position_key=r.id::text
             WHERE n.canvas_id=c.id AND n.owner_id=c.owner_id AND n.active AND r.asset_id=a.id)
         ) a ON true WHERE c.id=$1 AND c.owner_id=$2`,
          [canvas, owner, ids],
        )
      ).rows;
      if (!rows.length) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
      const byId = new Map(rows.filter((r) => r.id !== null).map((r) => [r.id, r]));
      return {
        items: ids.map((assetId) => {
          const row = byId.get(assetId);
          if (row && objects) {
            try {
              return {
                assetId,
                available: true as const,
                filename: row.filename,
                contentType: row.content_type,
                size: Number(row.size_bytes),
                downloadUrl: objects.downloadUrl(row.raw_key),
              };
            } catch {
              /* Per-item signing failure is retryable without granting a hold. */
            }
          }
          return { assetId, available: false as const };
        }),
      };
    },
  };
}
