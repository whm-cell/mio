import type { PoolClient } from 'pg';
import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { createId } from '@mio/foundation/identifiers';
import {
  loadProjectMedia,
  readyDramaExportAsset,
  reserveDramaExportAsset,
  type PreparedDramaExport,
} from '../asset-library/project-files.ts';
import { addAssetHolders, lockAssetOwner } from '../asset-library/references.ts';
import { retireClipOutputs } from '../assets/gc.ts';
import { canonicalMedia } from '../compute/media/model.ts';
import {
  checkJianyingInputBudget,
  jianyingExportKey,
  type JianyingAsset,
  type JianyingDraft,
} from '../drama/jianying-export.ts';
import { jianyingDraftName } from '../drama/jianying-export-draft.ts';
import { withDramaTaskLock } from '../drama/media-task-lock.ts';
import { transaction } from '../generations/transaction.ts';
import type { clipRenderRequest } from './clip-composition.ts';
import { CanvasError, invalidBody } from './contracts.ts';
import { clipSnapshot } from './prepare-media.ts';
import { ownedCanvas, ownedNode, requireActive, type CanvasStore } from './store.ts';

export interface ExportInput {
  kind: 'mp4' | 'jypack';
  nodeId: string;
  baseRevision: number;
}

export type ClipSnapshot =
  | { kind: 'mp4'; name: string; request: ReturnType<typeof clipRenderRequest> }
  | { kind: 'jypack'; draft: JianyingDraft; assets: JianyingAsset[] };

export interface Job {
  id: string;
  owner_id: string;
  snapshot: ClipSnapshot;
  prepared: (PreparedDramaExport & { assetId: string }) | null;
  created_at: Date;
}

export type Outcome = { assetId: string; filename: string; etag?: string } | { error: string };

async function freeze(
  client: PoolClient,
  owner: string,
  canvasId: string,
  input: ExportInput,
  id: string,
): Promise<ClipSnapshot> {
  const canvas = await ownedCanvas(client, owner, canvasId);
  requireActive(canvas);
  if (canvas.revision !== input.baseRevision)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'REVISION_CONFLICT');
  const node = await ownedNode(client, owner, canvasId, input.nodeId);
  if (node.node_type !== 'clip') invalidBody();
  const { source, request } = await clipSnapshot(client, owner, canvas, id, input.nodeId);
  const label = source.props.label;
  const name = jianyingDraftName(typeof label === 'string' && label.trim() ? label : canvas.title);
  const ids = request.inputs.map(({ assetId }) => assetId);
  // Only original content saved in this canvas is exportable. A playback grant is insufficient.
  const assets = await loadProjectMedia(client, owner, { type: 'canvas', id: canvasId }, ids);
  await addAssetHolders(
    client,
    owner,
    [{ type: 'canvas_execution', id, assetIds: ids }],
    undefined,
    { ownerLocked: true, source: `canvas:${canvasId}` },
  );
  if (input.kind === 'mp4') return { kind: 'mp4', name, request };
  const { resolution, aspectRatio, tracks, items } = request.parameters;
  checkJianyingInputBudget(name, assets, items.length, 'jypack');
  return {
    kind: 'jypack',
    assets: assets.map((asset) => ({ ...asset, width: null, height: null, durationSeconds: null })),
    draft: {
      name,
      resolution,
      aspectRatio: aspectRatio ?? '16:9',
      tracks,
      shotList: [],
      items: items.map(({ inputIndex, ...item }) =>
        inputIndex === undefined ? item : { ...item, assetId: request.inputs[inputIndex]!.assetId },
      ),
    },
  };
}

interface Receipt {
  status: 'queued' | 'processing' | 'succeeded' | 'failed';
  error_code: string | null;
  expires_at: Date | null;
  filename: string;
  raw_key: string | null;
  source_etag: string;
  size_bytes: string;
  content_type: string;
}

export async function readClipExport(
  store: CanvasStore,
  owner: string,
  canvasId: string,
  kind: ExportInput['kind'],
  jobId: string,
) {
  requireActive(await ownedCanvas(store.pool, owner, canvasId));
  const row = (
    await store.pool.query<Receipt>(
      `SELECT e.status,e.error_code,e.expires_at,e.filename,a.raw_key,a.source_etag,a.size_bytes,a.content_type
       FROM mio_canvas_clip_exports e LEFT JOIN mio_assets a
         ON a.id=e.output_id AND a.owner_id=e.owner_id AND a.state='ready' AND a.storage_class='internal'
         AND EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=e.owner_id AND h.asset_id=a.id
           AND h.holder_type='clip_export_output' AND h.holder_id=e.id::text)
         AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects g WHERE g.object_key=a.raw_key AND g.state IN ('pending','deleting','deleted'))
       WHERE e.owner_id=$1 AND e.canvas_id=$2 AND e.kind=$3 AND e.id=$4
         AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=e.owner_id)`,
      [owner, canvasId, kind, jobId],
    )
  ).rows[0];
  if (!row) throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'CLIP_EXPORT_NOT_FOUND');
  return row;
}

export async function admitClipExport(
  store: CanvasStore,
  owner: string,
  canvasId: string,
  requestId: string,
  input: ExportInput,
  available: boolean,
) {
  let created = false;
  const { jobId } = await store.write(
    owner,
    'POST clip-exports:' + canvasId,
    requestId,
    sha256Utf8(canonicalMedia(input)),
    async (client) => {
      const id = createId();
      const snapshot = await freeze(client, owner, canvasId, input, id);
      if (!available)
        throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_MEDIA_UNAVAILABLE');
      await client.query(
        `INSERT INTO mio_canvas_clip_exports(id,owner_id,canvas_id,kind,snapshot) VALUES($1,$2,$3,$4,$5)`,
        [id, owner, canvasId, input.kind, snapshot],
      );
      created = true;
      return { jobId: id };
    },
  );
  return { created, jobId };
}

export async function reserveArchive(
  store: CanvasStore,
  job: Job,
  archive: NonNullable<Job['prepared']>,
  signal: AbortSignal,
) {
  const { id, owner_id: owner } = job;
  const { assetId } = archive;
  return transaction(
    store.pool,
    async (client) => {
      await lockAssetOwner(client, owner);
      const saved = await client.query(
        `UPDATE mio_canvas_clip_exports SET prepared=$3
        WHERE id=$1 AND owner_id=$2 AND status='processing' AND prepared IS NULL`,
        [id, owner, archive],
      );
      if (!saved.rowCount) return false;
      await reserveDramaExportAsset(
        client,
        owner,
        assetId,
        jianyingExportKey(assetId),
        archive,
        'internal',
      );
      await client.query(
        `INSERT INTO mio_asset_holders(owner_id,asset_id,holder_type,holder_id) VALUES ($1,$2,'clip_export_output',$3)`,
        [owner, assetId, id],
      );
      return true;
    },
    signal,
  );
}

export async function recoveryRequested(store: CanvasStore, jobId: string) {
  const recovered = await store.pool.query(
    `SELECT 1 FROM mio_media_controls c JOIN mio_media_jobs j ON j.id=c.job_id AND j.attempt_id=c.attempt_id
       WHERE c.job_id=$1 AND c.action='recover'`,
    [jobId],
  );
  return Boolean(recovered.rowCount);
}

async function settle(store: CanvasStore, job: Job, result: Outcome, retention: number) {
  const { id, owner_id: owner } = job;
  await transaction(store.pool, async (client) => {
    await lockAssetOwner(client, owner);
    const failed = 'error' in result;
    const updated = await client.query(
      `UPDATE mio_canvas_clip_exports SET status=$3,error_code=$4,output_id=$5,filename=$6,
        snapshot=NULL, prepared=NULL,
        expires_at=CASE WHEN $3='succeeded' THEN now()+$7*interval '1 second' END,
        run_after=CASE WHEN $3='succeeded' THEN now()+$7*interval '1 second' END
       WHERE id=$1 AND owner_id=$2 AND status='processing'`,
      [
        id,
        owner,
        failed ? 'failed' : 'succeeded',
        failed ? result.error : null,
        failed ? null : result.assetId,
        failed ? null : result.filename,
        retention,
      ],
    );
    if (!updated.rowCount) return;
    if (!failed && result.etag) {
      await readyDramaExportAsset(client, owner, result.assetId, result.etag);
    }
    if (failed) await retireClipOutputs(client, owner, [id]);
    await client.query(
      `DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_id=$2
        AND holder_type='canvas_execution'`,
      [owner, id],
    );
  });
}

async function expire(store: CanvasStore, owner: string, id: string) {
  await transaction(store.pool, async (client) => {
    await lockAssetOwner(client, owner);
    const expired = await client.query(
      `UPDATE mio_canvas_clip_exports SET output_id=NULL,filename=NULL,run_after=NULL
       WHERE owner_id=$1 AND id=$2 AND status='succeeded' AND expires_at<=now()`,
      [owner, id],
    );
    // The existing media GC owns physical removal, including companion files and the manifest.
    if (expired.rowCount) await retireClipOutputs(client, owner, [id]);
  });
}

/** A session lock spans I/O and settlement. No write transaction spans object storage or compute. */
export async function runDueClipExports(
  store: CanvasStore,
  retention: number,
  signal: AbortSignal,
  run: (job: Job) => Promise<Outcome | null>,
) {
  const pool = store.pool;
  const due = await pool.query<{ id: string; owner_id: string; status: string }>(
    `SELECT id,owner_id,status FROM mio_canvas_clip_exports e
       WHERE run_after<=now() AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts c WHERE c.user_id=e.owner_id)
       ORDER BY run_after,id LIMIT 8`,
  );
  for (const { id, owner_id: owner, status } of due.rows) {
    if (signal.aborted) return;
    if (status === 'succeeded') {
      await expire(store, owner, id);
      continue;
    }
    await withDramaTaskLock(pool, id, async (session) => {
      const job = (
        await session.query<Job>(
          `UPDATE mio_canvas_clip_exports SET status='processing',run_after=now()+interval '1 second'
           WHERE id=$1 AND status IN ('queued','processing') AND run_after<=now()
           RETURNING id,owner_id,created_at,snapshot,prepared`,
          [id],
        )
      ).rows[0];
      if (!job) return;
      const result = await run(job);
      if (result) await settle(store, job, result, retention);
    });
  }
}

export async function postponeExport(store: CanvasStore, id: string) {
  await store.pool.query(
    "UPDATE mio_canvas_clip_exports SET run_after=now()+interval '5 seconds' WHERE id=$1 AND status='processing'",
    [id],
  );
}
