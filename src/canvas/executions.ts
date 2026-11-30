import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { CanvasError, CanvasRevisionConflict, canvasId } from './contracts.ts';
import { CanvasOutputConflict, nodeId } from './result-input.ts';
import { canvasExecutionInput } from './execution-input.ts';
import { freezeCanvasImageInput } from './execution-snapshot.ts';
import { lockCanvas } from './nodes.ts';
import type { ImageRequestParameters } from '../generations/contracts.ts';

type Writer = <T>(
  owner: string,
  operation: string,
  input: { requestId: string },
  action: (client: PoolClient) => Promise<T>,
) => Promise<T>;
export type CanvasImageExecutionRecord = {
  id: string;
  owner_id: string;
  project_id: string;
  canvas_id: string;
  node_id: string;
  node_instance_id: string;
  generation_request_id: string;
  model_ref: string;
  parameters: ImageRequestParameters;
  input_snapshot: unknown;
  source_snapshot: unknown;
  expected_output_version: string;
  base_revision: string;
  admission_error_code: string | null;
  result_error_code: string | null;
  created_result_version: string | null;
  sequence: string;
  created_at: Date;
  job: {
    jobId: string;
    status: string;
    requestedCount: number;
    errorCode: string | null;
    canRecover: boolean;
    outputs: { index: number; assetId: string; resultId: string | null }[];
  } | null;
};
const states = [
  'pending',
  'admission_failed',
  'accepted',
  'submitted',
  'processing',
  'materializing',
  'completed',
  'partial',
  'materialization_failed',
  'unknown',
  'failed',
  'rejected',
];

/** Domain pool and receipt writer are shared with existing graph operations. */
export function createCanvasImageIntents(pool: Pool, secret: string, write: Writer) {
  const signature = (
    owner: string,
    canvas: string,
    node: string | null,
    state: string | null,
    body: string,
  ) =>
    createHmac('sha256', secret)
      .update(JSON.stringify(['canvas-image-page-v1', owner, canvas, node, state, body]))
      .digest();
  const hasJobs = async () =>
    Boolean(
      (
        await pool.query<{ present: boolean }>(
          "SELECT to_regclass('mio_image_jobs') IS NOT NULL AS present",
        )
      ).rows[0]!.present,
    );
  const selection = (
    jobs: boolean,
    detail: boolean,
  ) => `SELECT e.id,e.owner_id,e.project_id,e.canvas_id,e.node_id,e.node_instance_id,e.generation_request_id,
    e.model_ref,${detail ? "e.parameters,(e.input_snapshot-'originals') AS input_snapshot,e.source_snapshot" : "jsonb_build_object('n',e.parameters->'n') AS parameters,NULL::jsonb AS input_snapshot,NULL::jsonb AS source_snapshot"},
    e.expected_output_version::text,e.base_revision::text,e.admission_error_code,e.result_error_code,
    e.created_result_version::text,e.sequence::text,e.created_at,
    ${
      jobs
        ? `CASE WHEN j.id IS NULL THEN NULL ELSE jsonb_build_object('jobId',j.id,'status',j.state,
      'requestedCount',coalesce((j.command#>>'{input,n}')::integer,1),'errorCode',j.error_code,
      'canRecover',coalesce((j.state='materialization_failed' AND j.active_recovery_seq<2147483647 AND g.checkpoint IS NOT NULL)
        OR(j.state IN('failed','unknown') AND j.upstream_task_id IS NOT NULL AND j.query_attempt<j.async_max_queries
          AND j.async_deadline>statement_timestamp() AND to_timestamp((j.command->>'expiresAt')::double precision/1000)>statement_timestamp()),false),
      'outputs',coalesce((SELECT jsonb_agg(jsonb_build_object('index',o.output_index,'assetId',o.asset_id,'resultId',r.id) ORDER BY o.output_index)
        FROM mio_image_outputs o LEFT JOIN mio_canvas_results r ON r.owner_id=e.owner_id AND r.canvas_id=e.canvas_id
          AND r.node_instance_id=e.node_instance_id AND r.batch_id=e.id AND r.output_index=o.output_index AND r.asset_id=o.asset_id
        WHERE o.job_id=j.id),'[]'::jsonb)) END`
        : 'NULL::jsonb'
    } AS job
    FROM mio_canvas_image_executions e ${jobs ? 'LEFT JOIN mio_image_jobs j ON j.owner_id=e.owner_id AND j.request_id=e.generation_request_id LEFT JOIN mio_image_executions g ON g.job_id=j.id' : ''}`;
  return {
    async prepareImageExecution(owner: string, valueCanvas: string, value: unknown) {
      const canvas = canvasId(valueCanvas),
        input = canvasExecutionInput(value);
      return write(owner, 'canvas-image-execution:' + canvas, input, async (client) => {
        const c = await lockCanvas(client, owner, canvas);
        if (c.revision !== input.baseRevision) throw new CanvasRevisionConflict(c.revision);
        const n = (
          await client.query<{ instance_id: string; node_type: string; output_version: string }>(
            'SELECT instance_id,node_type,output_version FROM mio_canvas_nodes WHERE owner_id=$1 AND canvas_id=$2 AND node_id=$3 AND active FOR UPDATE',
            [owner, canvas, input.nodeId],
          )
        ).rows[0];
        if (!n) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'NODE_NOT_FOUND');
        if (n.node_type !== 'image')
          throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'RESULT_TYPE_INVALID');
        if (
          n.output_version !== input.expectedOutputVersion ||
          n.output_version === '9223372036854775807'
        )
          throw new CanvasOutputConflict(n.output_version);
        const source = (
          await client.query<{
            project_id: string;
            title: string;
            name: string;
            document: Parameters<typeof freezeCanvasImageInput>[4];
          }>(
            'SELECT c.project_id,c.title,c.document,p.name FROM mio_canvases c JOIN mio_canvas_projects p ON p.id=c.project_id AND p.owner_id=c.owner_id WHERE c.id=$1 AND c.owner_id=$2',
            [canvas, owner],
          )
        ).rows[0]!;
        const id = createId(),
          frozen = await freezeCanvasImageInput(client, owner, canvas, id, source.document, input);
        const snapshot = {
          module: 'canvas',
          contextType: 'canvas',
          projectId: source.project_id,
          canvasId: canvas,
          nodeId: input.nodeId,
          nodeInstanceId: n.instance_id,
          projectName: source.name,
          canvasName: source.title,
          contextName: source.title,
        };
        await client.query(
          `INSERT INTO mio_canvas_image_executions(id,owner_id,project_id,canvas_id,node_id,node_instance_id,request_id,input_hash,generation_request_id,
          base_revision,expected_output_version,model_ref,parameters,input_snapshot,source_snapshot)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [
            id,
            owner,
            source.project_id,
            canvas,
            input.nodeId,
            n.instance_id,
            input.requestId,
            input.inputHash,
            createId(),
            input.baseRevision,
            input.expectedOutputVersion,
            input.modelRef,
            JSON.stringify(frozen.parameters),
            JSON.stringify(frozen.inputSnapshot),
            JSON.stringify(snapshot),
          ],
        );
        return { executionId: id };
      });
    },
    async imageExecutionRecord(owner: string, valueCanvas: string, valueId: string) {
      const canvas = canvasId(valueCanvas),
        id = canvasId(valueId);
      const rows = await pool.query<CanvasImageExecutionRecord>(
        selection(await hasJobs(), true) +
          ` WHERE e.owner_id=$1 AND e.canvas_id=$2 AND e.id=$3
        AND EXISTS(SELECT 1 FROM mio_canvases c JOIN mio_canvas_projects p ON p.id=c.project_id AND p.owner_id=c.owner_id WHERE c.id=e.canvas_id AND c.owner_id=e.owner_id)`,
        [owner, canvas, id],
      );
      if (!rows.rows[0]) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'EXECUTION_NOT_FOUND');
      return rows.rows[0];
    },
    async imageExecutionPage(owner: string, valueCanvas: string, query: URLSearchParams) {
      const canvas = canvasId(valueCanvas);
      for (const key of query.keys())
        if (
          !['nodeId', 'status', 'cursor', 'limit'].includes(key) ||
          query.getAll(key).length !== 1
        )
          throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const node = query.has('nodeId') ? nodeId(query.get('nodeId')) : null,
        state = query.get('status');
      if (state !== null && !states.includes(state))
        throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const raw = query.get('limit') ?? '50';
      if (!/^(?:[1-9]|[1-9][0-9]|100)$/.test(raw))
        throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'QUERY_INVALID');
      const cursor = query.get('cursor');
      let anchor = '9223372036854775807';
      if (cursor !== null) {
        try {
          const [body, mac, ...extra] = cursor.split('.');
          if (
            !body ||
            !mac ||
            extra.length ||
            cursor.length > 512 ||
            !/^[A-Za-z0-9_-]+$/.test(body) ||
            !/^[A-Za-z0-9_-]+$/.test(mac)
          )
            throw new Error();
          const actual = Buffer.from(mac, 'base64url'),
            expected = signature(owner, canvas, node, state, body);
          if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
            throw new Error();
          const value: unknown = JSON.parse(Buffer.from(body, 'base64url').toString());
          if (
            typeof value !== 'string' ||
            !/^[1-9][0-9]{0,18}$/.test(value) ||
            BigInt(value) > 9223372036854775807n
          )
            throw new Error();
          anchor = value;
        } catch {
          throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'CURSOR_INVALID');
        }
      }
      const owned = await pool.query(
        'SELECT 1 FROM mio_canvases c JOIN mio_canvas_projects p ON p.id=c.project_id AND p.owner_id=c.owner_id WHERE c.id=$1 AND c.owner_id=$2',
        [canvas, owner],
      );
      if (!owned.rowCount) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'CANVAS_NOT_FOUND');
      const jobs = await hasJobs(),
        status = jobs
          ? "coalesce(j.state,CASE WHEN e.admission_error_code IS NULL THEN 'pending' ELSE 'admission_failed' END)"
          : "CASE WHEN e.admission_error_code IS NULL THEN 'pending' ELSE 'admission_failed' END";
      const rows = (
        await pool.query<CanvasImageExecutionRecord>(
          selection(jobs, false) +
            ` WHERE e.owner_id=$1 AND e.canvas_id=$2 AND ($3::text IS NULL OR e.node_id=$3)
        AND ($4::text IS NULL OR ${status}=$4) AND e.sequence<$5::bigint ORDER BY e.sequence DESC LIMIT $6`,
          [owner, canvas, node, state, anchor, Number(raw) + 1],
        )
      ).rows;
      const more = rows.length > Number(raw),
        items = rows.slice(0, Number(raw)),
        last = items.at(-1);
      const body =
        more && last ? Buffer.from(JSON.stringify(last.sequence)).toString('base64url') : null;
      return {
        records: items,
        nextCursor: body
          ? body + '.' + signature(owner, canvas, node, state, body).toString('base64url')
          : null,
      };
    },
    async imageAdmissionFailed(owner: string, id: string, code: string) {
      await pool.query(
        'UPDATE mio_canvas_image_executions SET admission_error_code=$3,updated_at=clock_timestamp() WHERE id=$1 AND owner_id=$2 AND admitted_job_id IS NULL',
        [id, owner, /^[A-Z][A-Z0-9_]{0,99}$/.test(code) ? code : 'COMPUTE_UNAVAILABLE'],
      );
    },
  };
}
