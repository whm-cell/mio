import type { PoolClient } from 'pg';
import { sha256Utf8 } from '@mio/foundation/hash';
import { createId } from '@mio/foundation/identifiers';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { canonicalImageValue } from '../generations/contracts.ts';
import type { ImageInput } from '../generations/contracts.ts';
import { GenerationError } from '../generations/errors.ts';
import { bindLibraryReference } from '../asset-library/store.ts';

type Intent = {
  id: string;
  owner_id: string;
  project_id: string;
  canvas_id: string;
  node_id: string;
  node_instance_id: string;
  generation_request_id: string;
  model_ref: string;
  parameters: Record<string, unknown>;
  input_snapshot: {
    originals?: { assetId: string; key: string; contentType: string; sizeBytes: number }[];
  };
  source_snapshot: Record<string, unknown>;
  expected_output_version: string;
  admitted_job_id: string | null;
  created_result_version: string | null;
};
type Node = {
  instance_id: string;
  node_type: string;
  active: boolean;
  output_version: string;
  current_result_id: string | null;
};

type Origin = { intent: Intent; node: Node | undefined; sourceSnapshot: Record<string, unknown> };

function conflict(): never {
  throw new GenerationError(HTTP_STATUS.CONFLICT, 'RESULT_CONFLICT');
}

/** Optional bridge: ordinary image deployments do not require any canvas tables. */
export async function lockCanvasImageAdmission(
  client: PoolClient,
  owner: string,
  requestId: string,
  inputHash: string,
  imageInput?: ImageInput,
): Promise<Origin | undefined> {
  const schema = await client.query<{ available: boolean }>(
    "SELECT to_regclass('mio_canvas_image_executions') IS NOT NULL AS available",
  );
  if (!schema.rows[0]!.available) return;
  const initial = (
    await client.query<Intent>(
      'SELECT * FROM mio_canvas_image_executions WHERE owner_id=$1 AND generation_request_id=$2',
      [owner, requestId],
    )
  ).rows[0];
  if (!initial) return;
  // Match graph/result writers: project -> canvas -> node -> intent -> assets.
  // Archive is permitted for an already frozen execution, unlike new client mutations.
  const project = await client.query(
    'SELECT id FROM mio_canvas_projects WHERE id=$1 AND owner_id=$2 FOR SHARE',
    [initial.project_id, owner],
  );
  const canvas = await client.query(
    'SELECT id FROM mio_canvases WHERE id=$1 AND owner_id=$2 AND project_id=$3 FOR UPDATE',
    [initial.canvas_id, owner, initial.project_id],
  );
  if (!project.rowCount || !canvas.rowCount) conflict();
  const node = (
    await client.query<Node>(
      `SELECT instance_id,node_type,active,output_version,current_result_id FROM mio_canvas_nodes
       WHERE canvas_id=$1 AND owner_id=$2 AND node_id=$3 FOR UPDATE`,
      [initial.canvas_id, owner, initial.node_id],
    )
  ).rows[0];
  const intent = (
    await client.query<Intent>(
      'SELECT * FROM mio_canvas_image_executions WHERE id=$1 AND owner_id=$2 AND generation_request_id=$3 FOR UPDATE',
      [initial.id, owner, requestId],
    )
  ).rows[0];
  if (
    !intent ||
    intent.project_id !== initial.project_id ||
    intent.canvas_id !== initial.canvas_id ||
    intent.node_id !== initial.node_id ||
    sha256Utf8(JSON.stringify([intent.model_ref, canonicalImageValue(intent.parameters)])) !==
      inputHash
  )
    conflict();
  if (imageInput) {
    const references = imageInput.images ?? (imageInput.image ? [imageInput.image] : []);
    const originals = intent.input_snapshot?.originals ?? [];
    if (
      !Array.isArray(originals) ||
      originals.length !== references.length ||
      imageInput.mask ||
      references.some((r, index) => {
        const expected = originals[index];
        return (
          !expected ||
          r.assetId !== expected.assetId ||
          r.key !== expected.key ||
          r.contentType !== expected.contentType ||
          r.sizeBytes !== expected.sizeBytes
        );
      })
    )
      conflict();
  }
  const source = intent.source_snapshot;
  if (
    !source ||
    source.module !== 'canvas' ||
    source.contextType !== 'canvas' ||
    source.projectId !== intent.project_id ||
    source.canvasId !== intent.canvas_id ||
    source.nodeId !== intent.node_id ||
    source.nodeInstanceId !== intent.node_instance_id ||
    typeof source.projectName !== 'string' ||
    !source.projectName ||
    typeof source.canvasName !== 'string' ||
    !source.canvasName ||
    source.contextName !== source.canvasName
  )
    conflict();
  // Copy only the server-frozen origin fields; operation labels come from the real command.
  const sourceSnapshot = {
    module: 'canvas',
    contextType: 'canvas',
    projectId: intent.project_id,
    canvasId: intent.canvas_id,
    nodeId: intent.node_id,
    nodeInstanceId: intent.node_instance_id,
    projectName: source.projectName,
    canvasName: source.canvasName,
    contextName: source.contextName,
  };
  return { intent, node, sourceSnapshot };
}

/** Called only after the job and all its input holds exist in this same transaction. */
export async function admitCanvasImageJob(
  client: PoolClient,
  origin: Origin | undefined,
  jobId: string,
) {
  if (!origin) return;
  const intent = origin.intent;
  const changed = await client.query(
    `UPDATE mio_canvas_image_executions SET admitted_job_id=$2,admission_error_code=NULL,updated_at=clock_timestamp()
     WHERE id=$1 AND (admitted_job_id IS NULL OR admitted_job_id=$2)`,
    [intent.id, jobId],
  );
  if (!changed.rowCount) conflict();
  await client.query(
    `DELETE FROM mio_library_references WHERE owner_id=$1
     AND consumer_kind='canvas-image-execution-input' AND resource_id=$2`,
    [intent.owner_id, intent.id],
  );
}

/** Resolve through the actual job identity, never a caller-supplied source snapshot. */
export async function lockCanvasImagePublication(client: PoolClient, owner: string, jobId: string) {
  const job = (
    await client.query<{ request_id: string; input_hash: string; command: { input: ImageInput } }>(
      'SELECT request_id,input_hash,command FROM mio_image_jobs WHERE id=$1 AND owner_id=$2',
      [jobId, owner],
    )
  ).rows[0];
  if (!job) conflict();
  const origin = await lockCanvasImageAdmission(
    client,
    owner,
    job.request_id,
    job.input_hash,
    job.command.input,
  );
  if (origin && origin.intent.admitted_job_id !== jobId) conflict();
  return origin;
}

/** One reservation per execution; late partial outputs cannot override a later selection. */
export async function publishCanvasImageOutputs(
  client: PoolClient,
  origin: Origin | undefined,
  outputs: readonly { index: number; assetId: string }[],
) {
  if (!origin || !outputs.length) return;
  const { intent, node } = origin;
  if (
    !node ||
    !node.active ||
    node.node_type !== 'image' ||
    node.instance_id !== intent.node_instance_id
  ) {
    await client.query(
      "UPDATE mio_canvas_image_executions SET result_error_code='NODE_CHANGED',updated_at=clock_timestamp() WHERE id=$1",
      [intent.id],
    );
    return;
  }
  let version = intent.created_result_version;
  const firstBatch = version === null;
  if (firstBatch) {
    if (node.output_version === '9223372036854775807') {
      await client.query(
        "UPDATE mio_canvas_image_executions SET result_error_code='OUTPUT_VERSION_EXHAUSTED',updated_at=clock_timestamp() WHERE id=$1",
        [intent.id],
      );
      return;
    }
    version = (BigInt(node.output_version) + 1n).toString();
    await client.query(
      'UPDATE mio_canvas_image_executions SET created_result_version=$2,result_error_code=NULL,updated_at=clock_timestamp() WHERE id=$1',
      [intent.id, version],
    );
  }
  let firstResult: string | undefined;
  for (const output of outputs) {
    const result = (
      await client.query<{ id: string }>(
        `INSERT INTO mio_canvas_results(id,canvas_id,owner_id,node_instance_id,node_type,asset_id,batch_id,output_index,created_output_version)
         VALUES($1,$2,$3,$4,'image',$5,$6,$7,$8)
         ON CONFLICT(node_instance_id,batch_id,output_index) DO UPDATE SET id=mio_canvas_results.id
         WHERE mio_canvas_results.canvas_id=EXCLUDED.canvas_id AND mio_canvas_results.owner_id=EXCLUDED.owner_id
           AND mio_canvas_results.node_type='image' AND mio_canvas_results.asset_id=EXCLUDED.asset_id
           AND mio_canvas_results.created_output_version=EXCLUDED.created_output_version RETURNING id`,
        [
          createId(),
          intent.canvas_id,
          intent.owner_id,
          intent.node_instance_id,
          output.assetId,
          intent.id,
          output.index,
          version,
        ],
      )
    ).rows[0];
    if (!result) conflict();
    firstResult ??= result.id;
    await bindLibraryReference(client, {
      ownerId: intent.owner_id,
      assetId: output.assetId,
      consumerKind: 'canvas-result',
      resourceId: intent.canvas_id,
      positionKey: result.id,
    });
  }
  if (firstBatch) {
    await client.query(
      'UPDATE mio_canvas_nodes SET output_version=$2,current_result_id=$3 WHERE instance_id=$1',
      [
        node.instance_id,
        version,
        node.output_version === intent.expected_output_version
          ? firstResult
          : node.current_result_id,
      ],
    );
  }
}
