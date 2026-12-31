import type { PoolClient } from 'pg';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { markHistorySourcesDeleted } from '../asset-library/history.ts';
import { retireClipOutputs } from '../assets/gc.ts';
import type { ManagedProject } from './edit-lease.ts';
import { advanceCanvasOrder } from './project-store.ts';
import { handoffAssetBootstrap } from '../asset-library/references.ts';
import type { InputPosition, NodeKind, ParsedDocument } from './contracts.ts';
import { CanvasError } from './contracts.ts';
import { authorizeCanvasMedia, enqueueCanvasDerivatives } from './media-bindings.ts';
import { pruneGrantedAssets } from './granted-assets.ts';
import { replaceCanvasPositionHolders } from './result-holders.ts';
import { requestTextCancellation } from './text-state.ts';

interface ExistingInput {
  readonly position_id: string;
  readonly position_order: number;
  readonly asset_id: string | null;
  readonly material_id: string | null;
  readonly granted_asset_id: string | null;
}

async function syncNodes(
  client: PoolClient,
  owner: string,
  canvasId: string,
  nodes: ReadonlyMap<string, NodeKind>,
) {
  const current = (
    await client.query<{ node_id: string; node_type: NodeKind }>(
      'SELECT node_id,node_type FROM mio_canvas_nodes WHERE owner_id=$1 AND canvas_id=$2 AND NOT removed',
      [owner, canvasId],
    )
  ).rows;
  const removed: string[] = [];
  const stored = new Set<string>();
  for (const row of current) {
    const kind = nodes.get(row.node_id);
    if (kind === undefined) removed.push(row.node_id);
    else if (kind !== row.node_type)
      throw new CanvasError(HTTP_STATUS.CONFLICT, 'NODE_TYPE_CONFLICT');
    stored.add(row.node_id);
  }
  const added = [...nodes].filter(([id]) => !stored.has(id));
  if (added.length > 0) {
    await client.query(
      `INSERT INTO mio_canvas_nodes(owner_id,canvas_id,node_id,node_type)
        SELECT $1,$2,id,kind FROM unnest($3::text[],$4::text[]) n(id,kind)
        ON CONFLICT(owner_id,canvas_id,node_id) DO UPDATE SET removed=false,node_type=EXCLUDED.node_type,
          output_version=CASE WHEN EXCLUDED.node_type='clip' THEN 0 ELSE mio_canvas_nodes.output_version END`,
      [owner, canvasId, added.map(([id]) => id), added.map(([, kind]) => kind)],
    );
  }
  return removed;
}

async function removeNodeResults(
  client: PoolClient,
  owner: string,
  canvasId: string,
  removed: readonly string[],
) {
  if (removed.length === 0) return [];
  const args = [owner, canvasId, removed];
  const { rows } = await client.query<{ id: string; has_own_media: boolean }>(
    `DELETE FROM mio_canvas_results WHERE owner_id=$1 AND canvas_id=$2 AND node_id=ANY($3::text[])
      RETURNING id,(asset_id IS NOT NULL OR material_id IS NOT NULL) AS has_own_media`,
    args,
  );
  await client.query(
    'DELETE FROM mio_canvas_result_batches WHERE owner_id=$1 AND canvas_id=$2 AND node_id=ANY($3::text[])',
    args,
  );
  return rows.flatMap((result) => (result.has_own_media ? ['result:' + result.id] : []));
}

export async function saveCanvasPositions(
  client: PoolClient,
  owner: string,
  canvasId: string,
  parsed: ParsedDocument,
  materialsInstalled: boolean,
): Promise<readonly string[]> {
  const removedNodes = await syncNodes(client, owner, canvasId, parsed.nodes);
  const old = (
    await client.query<ExistingInput>(
      'SELECT position_id,position_order,asset_id,material_id,granted_asset_id FROM mio_canvas_inputs WHERE owner_id=$1 AND canvas_id=$2',
      [owner, canvasId],
    )
  ).rows;
  const oldById = new Map(old.map((row) => [row.position_id, row]));
  const changes: (InputPosition & { order: number; previousOwnMedia: boolean })[] = [];
  const moved: { id: string; order: number }[] = [];
  const replaced: string[] = [];
  for (const [order, input] of parsed.inputs.entries()) {
    const previous = oldById.get(input.positionId);
    if (
      !previous ||
      (previous.asset_id ?? previous.granted_asset_id) !== (input.selection.assetId ?? null) ||
      previous.material_id !== (input.selection.materialId ?? null)
    ) {
      changes.push({
        ...input,
        order,
        previousOwnMedia: previous !== undefined && previous.granted_asset_id === null,
      });
      if (previous) replaced.push(input.positionId);
    } else if (previous.position_order !== order) moved.push({ id: input.positionId, order });
    oldById.delete(input.positionId);
  }
  const removed = [...oldById.keys()];
  const media = await authorizeCanvasMedia(
    client,
    owner,
    canvasId,
    changes,
    materialsInstalled,
    'save',
  );
  const removedResults = await removeNodeResults(client, owner, canvasId, removedNodes);
  const holders = [
    ...changes.flatMap((position, index) => {
      const bound = media[index]!;
      return bound.grantedAssetId !== undefined && !position.previousOwnMedia
        ? []
        : [{ id: position.positionId, assetIds: bound.assetIds }];
    }),
    ...[
      ...removed.filter((id) => oldById.get(id)!.granted_asset_id === null),
      ...removedResults,
    ].map((id) => ({ id, assetIds: [] })),
  ];
  if (holders.length > 0) await replaceCanvasPositionHolders(client, owner, canvasId, holders);
  const bootstraps = media.flatMap((row) =>
    row.bootstrapAssetId === null ? [] : [row.bootstrapAssetId],
  );
  if (bootstraps.length > 0)
    await handoffAssetBootstrap(client, owner, bootstraps, { ownerLocked: true });
  await enqueueCanvasDerivatives(
    client,
    owner,
    media.flatMap((row) => (row.uploadedVideoId === null ? [] : [row.uploadedVideoId])),
  );

  replaced.push(...removed);
  if (replaced.length > 0) {
    await client.query(
      'DELETE FROM mio_canvas_inputs WHERE owner_id=$1 AND canvas_id=$2 AND position_id=ANY($3::text[])',
      [owner, canvasId, replaced],
    );
  }
  if (changes.length > 0) {
    await client.query(
      `INSERT INTO mio_canvas_inputs(owner_id,canvas_id,node_id,position_id,asset_id,material_id,position_order,granted_asset_id)
        SELECT $1,$2,node_id,position_id,asset_id,material_id,position_order,granted_asset_id
        FROM unnest($3::text[],$4::text[],$5::uuid[],$6::uuid[],$7::integer[],$8::uuid[]) p(node_id,position_id,asset_id,material_id,position_order,granted_asset_id)`,
      [
        owner,
        canvasId,
        changes.map((row) => row.nodeId),
        changes.map((row) => row.positionId),
        changes.map((row, index) =>
          media[index]!.grantedAssetId === undefined ? (row.selection.assetId ?? null) : null,
        ),
        changes.map((row) => row.selection.materialId ?? null),
        changes.map((row) => row.order),
        media.map((row) => row.grantedAssetId ?? null),
      ],
    );
  }
  if (removedNodes.length > 0 || replaced.length > 0)
    await pruneGrantedAssets(client, owner, canvasId);
  if (moved.length > 0)
    await client.query(
      `UPDATE mio_canvas_inputs i SET position_order=p.ordinal
        FROM unnest($3::text[],$4::integer[]) p(id,ordinal)
        WHERE i.owner_id=$1 AND i.canvas_id=$2 AND i.position_id=p.id`,
      [owner, canvasId, moved.map(({ id }) => id), moved.map(({ order }) => order)],
    );
  if (removedNodes.length > 0) {
    const stopped = await requestTextCancellation(client, owner, canvasId, {
      nodeIds: removedNodes,
    });
    await client.query(
      `UPDATE mio_canvas_nodes SET removed=true,current_result_id=NULL,output_version=output_version+1,generation=generation+1
        WHERE owner_id=$1 AND canvas_id=$2 AND node_id=ANY($3::text[])`,
      [owner, canvasId, removedNodes],
    );
    return stopped.map((row) => row.id);
  }
  return [];
}

export async function purgeCanvasScope(
  client: PoolClient,
  owner: string,
  id: string,
  wholeProject: boolean,
  project: ManagedProject | undefined,
) {
  if (!project)
    throw new CanvasError(
      HTTP_STATUS.NOT_FOUND,
      wholeProject ? 'PROJECT_NOT_FOUND' : 'CANVAS_NOT_FOUND',
    );
  const { id: projectId, canvases: rows } = project;
  if (
    !wholeProject &&
    !project.archived_at &&
    !rows.some((row) => row.id !== id && !row.archived_at)
  )
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'LAST_ACTIVE_CANVAS');
  const ids = wholeProject ? rows.map((row) => row.id) : [id];
  const busy = await client.query(
    `SELECT 1 FROM mio_canvas_executions WHERE owner_id=$1 AND canvas_id=ANY($2::uuid[])
        AND (status IN ('queued','running') OR (can_recover AND (recovery_until IS NULL OR recovery_until>statement_timestamp())))
       UNION ALL SELECT 1 FROM mio_canvas_clip_exports WHERE owner_id=$1 AND canvas_id=ANY($2::uuid[])
         AND status IN ('queued','processing')
       UNION ALL SELECT 1 FROM mio_canvas_operations WHERE status='queued' AND (
         (owner_id=$1 AND ((input->>'kind'='canvasCopy' AND input->>'sourceId'=ANY($2::text[]))
          OR (input->>'kind'='projectCopy' AND input->>'sourceId'=$3)))
         OR (input->>'kind'='shareImport' AND input->>'sourceOwnerId'=$1 AND input->>'sourceCanvasId'=ANY($2::text[])))
       LIMIT 1`,
    [owner, ids, projectId],
  );
  if (busy.rowCount)
    throw new CanvasError(HTTP_STATUS.CONFLICT, 'REQUEST_CONFLICT', undefined, {
      publicMessage: '画布仍有未结束或可恢复的任务，请处理后再删除',
    });
  // Revoke unadopted ready leases before removing their scope. Pending PUTs retain
  // their cleanup deadline, but can no longer complete.
  await client.query(
    `UPDATE mio_assets a SET state=CASE WHEN a.state='ready' THEN 'ready' ELSE 'expired' END,
        expires_at=CASE WHEN a.state='ready' THEN LEAST(a.expires_at,statement_timestamp()) ELSE a.expires_at END,
        lease_id=NULL,lease_until=NULL
      FROM mio_asset_holders h WHERE h.owner_id=$1 AND h.holder_type='upload_lease' AND h.holder_id=ANY($2::text[])
        AND a.owner_id=h.owner_id AND a.id=h.asset_id AND a.state IN ('pending','finalizing','ready')`,
    [owner, ids],
  );
  await client.query(
    "DELETE FROM mio_asset_holders WHERE owner_id=$1 AND holder_type='upload_lease' AND holder_id=ANY($2::text[])",
    [owner, ids],
  );
  await markHistorySourcesDeleted(client, owner, { projectId, contextType: 'canvas' }, ids);
  const exports = await client.query<{ id: string }>(
    `SELECT id FROM mio_canvas_clip_exports WHERE owner_id=$1 AND canvas_id=ANY($2::uuid[])
      AND output_id IS NOT NULL`,
    [owner, ids],
  );
  await retireClipOutputs(
    client,
    owner,
    exports.rows.map((row) => row.id),
  );
  for (const canvasId of ids) await purgeCanvasPositions(client, owner, canvasId);
  await client.query('DELETE FROM mio_canvases WHERE owner_id=$1 AND id=ANY($2::uuid[])', [
    owner,
    ids,
  ]);
  if (wholeProject)
    await client.query('DELETE FROM mio_canvas_projects WHERE owner_id=$1 AND id=$2', [owner, id]);
  else await advanceCanvasOrder(client, owner, projectId, true);
  return { id, purged: true };
}

async function purgeCanvasPositions(client: PoolClient, owner: string, canvasId: string) {
  const args = [owner, canvasId];
  const { rows } = await client.query<{ node_id: string }>(
    'SELECT node_id FROM mio_canvas_nodes WHERE owner_id=$1 AND canvas_id=$2',
    args,
  );
  const results = await removeNodeResults(
    client,
    owner,
    canvasId,
    rows.map((row) => row.node_id),
  );
  const inputs = await client.query<{ position_id: string }>(
    'DELETE FROM mio_canvas_inputs WHERE owner_id=$1 AND canvas_id=$2 RETURNING position_id',
    args,
  );
  const positions = [...results, ...inputs.rows.map((row) => row.position_id)];
  if (positions.length) {
    await replaceCanvasPositionHolders(
      client,
      owner,
      canvasId,
      positions.map((id) => ({ id, assetIds: [] })),
    );
  }
  await pruneGrantedAssets(client, owner, canvasId);
  await client.query('DELETE FROM mio_canvas_shares WHERE owner_id=$1 AND canvas_id=$2', args);
  await client.query('DELETE FROM mio_canvas_executions WHERE owner_id=$1 AND canvas_id=$2', args);
  await client.query('DELETE FROM mio_canvas_nodes WHERE owner_id=$1 AND canvas_id=$2', args);
}
