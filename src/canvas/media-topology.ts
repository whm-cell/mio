import type { PoolClient } from 'pg';
import { createId } from '@mio/foundation/identifiers';
import type { BusinessBinding, CanvasDocument, CanvasRecord } from './contracts.ts';
import { MAX_BINDINGS, MAX_DOCUMENT_REQUEST_BYTES, MAX_RECORDS, sourceFields } from './document.ts';
import type { ClipTarget, ExecutionRow, MediaEditTarget } from './execution-contracts.ts';
import type { NodeRow } from './rows.ts';

type TopologyError =
  'CANVAS_MEDIA_TARGET_CHANGED' | 'CANVAS_MEDIA_DOCUMENT_LIMIT' | 'CANVAS_MEDIA_EDGE_CYCLE';
type MediaDestination = { node: NodeRow; expectedOutputVersion: number };

export async function materializeMediaTarget(
  client: PoolClient,
  execution: ExecutionRow,
  target: MediaEditTarget | ClipTarget,
): Promise<MediaDestination | TopologyError> {
  const { owner_id: owner, canvas_id: canvasId, node_id: sourceId } = execution;
  const detached = 'position' in target;
  const { rows } = await client.query<NodeRow & { removed: boolean }>(
    `SELECT node_id,node_type,current_result_id,output_version,generation,removed
      FROM mio_canvas_nodes WHERE owner_id=$1 AND canvas_id=$2 AND node_id=ANY($3::text[])`,
    [owner, canvasId, detached ? [target.nodeId] : [sourceId, target.nodeId]],
  );
  const destination = rows.find(({ node_id }) => node_id === target.nodeId);
  const create = detached || target.expectedOutputVersion === null;
  if (detached) {
    if (destination) return 'CANVAS_MEDIA_TARGET_CHANGED';
  } else {
    const source = rows.find(({ node_id }) => node_id === sourceId);
    if (!source || source.removed || source.generation !== execution.node_generation)
      return 'CANVAS_MEDIA_TARGET_CHANGED';
    if ((destination?.generation ?? null) !== target.generation)
      return 'CANVAS_MEDIA_TARGET_CHANGED';
    const active = destination !== undefined && !destination.removed;
    if (create ? active : !active || destination.node_type !== target.nodeType)
      return 'CANVAS_MEDIA_TARGET_CHANGED';
  }
  const { document, revision } = (
    await client.query<{ document: CanvasDocument; revision: number }>(
      'SELECT document,revision FROM mio_canvases WHERE owner_id=$1 AND id=$2',
      [owner, canvasId],
    )
  ).rows[0]!;
  const originalTarget = document.records.find(({ id }) => id === target.nodeId);
  // A group may have claimed a new target's ID while the job ran.
  if (create === Boolean(originalTarget)) return 'CANVAS_MEDIA_TARGET_CHANGED';
  let next: CanvasDocument | TopologyError;
  if (detached) {
    next = appendRenderedVideo(document, target);
  } else {
    const source = document.records.find(({ id }) => id === sourceId);
    if (!source) return 'CANVAS_MEDIA_TARGET_CHANGED';
    next = addMediaEdge(document, source, originalTarget, target);
  }
  if (typeof next === 'string') return next;
  if (next !== document) {
    const encoded = JSON.stringify(next);
    const envelope =
      JSON.stringify({
        requestId: '00000000-0000-4000-8000-000000000000',
        baseRevision: revision + 1,
        document: null,
      }).length - 4;
    if (envelope + Buffer.byteLength(encoded) > MAX_DOCUMENT_REQUEST_BYTES)
      return 'CANVAS_MEDIA_DOCUMENT_LIMIT';
    await client.query(
      `UPDATE mio_canvases SET document=$3::jsonb,revision=revision+1,updated_at=now()
        WHERE owner_id=$1 AND id=$2`,
      [owner, canvasId, encoded],
    );
  }
  const node = create
    ? (
        await client.query<NodeRow>(
          `INSERT INTO mio_canvas_nodes(owner_id,canvas_id,node_id,node_type) VALUES($1,$2,$3,$4)
          ON CONFLICT(owner_id,canvas_id,node_id) DO UPDATE SET removed=false,node_type=EXCLUDED.node_type
          RETURNING node_id,node_type,current_result_id,output_version,generation`,
          [owner, canvasId, target.nodeId, target.nodeType],
        )
      ).rows[0]!
    : destination!;
  return {
    node,
    expectedOutputVersion: detached ? 0 : (target.expectedOutputVersion ?? node.output_version),
  };
}

function appendRenderedVideo(
  document: CanvasDocument,
  target: ClipTarget,
): CanvasDocument | TopologyError {
  if (document.records.length >= MAX_RECORDS) return 'CANVAS_MEDIA_DOCUMENT_LIMIT';
  // Successive exports share a frozen origin. Keep each new card visible without moving existing nodes.
  const { x, y } = target.position;
  const occupied = new Set<number>();
  for (const record of document.records) {
    if (record.props.parentId !== undefined || Math.abs(record.x - x) >= 320) continue;
    const slot = (record.y - y) / 360;
    occupied.add(Math.floor(slot));
    occupied.add(Math.ceil(slot));
  }
  let slot = 0;
  while (occupied.has(slot)) slot++;
  const record: CanvasRecord = {
    id: target.nodeId,
    type: 'free-canvas-node',
    x,
    y: y + slot * 360,
    props: { nodeType: 'video' },
  };
  return { ...document, records: [...document.records, record] };
}

function addMediaEdge(
  document: CanvasDocument,
  source: CanvasRecord,
  previous: CanvasRecord | undefined,
  target: MediaEditTarget,
): CanvasDocument | TopologyError {
  const edge = document.businessBindings.find(
    ({ fromId, toId }) => fromId === source.id && toId === target.nodeId,
  );
  if (edge?.enabled) return document;
  if (previous && reaches(document.businessBindings, target.nodeId, source.id))
    return 'CANVAS_MEDIA_EDGE_CYCLE';
  if (
    (!previous && document.records.length >= MAX_RECORDS) ||
    (!edge && document.businessBindings.length >= MAX_BINDINGS)
  )
    return 'CANVAS_MEDIA_DOCUMENT_LIMIT';

  let record: CanvasRecord = previous ?? {
    id: target.nodeId,
    type: 'free-canvas-node',
    x: source.x + 320,
    y: source.y,
    props: {
      nodeType: target.nodeType,
      ...(source.props.parentId === undefined ? {} : { parentId: source.props.parentId }),
    },
  };
  let order = edge?.order ?? 0;
  if (previous && Object.keys(sourceFields).some((field) => Object.hasOwn(previous.props, field))) {
    // An explicitly slotted target must keep the new edge and the source slot in sync.
    const refs = (previous.props.referenceInputs ?? []) as readonly {
      sourceId: string;
      slot: number;
    }[];
    const used = new Set(refs.map(({ slot }) => slot));
    let slot = 2;
    while (used.has(slot)) slot++;
    order = refs.length;
    record = {
      ...record,
      props: { ...record.props, referenceInputs: [...refs, { sourceId: source.id, slot }] },
    } as CanvasRecord;
  } else if (previous && !edge) {
    for (const binding of document.businessBindings)
      if (binding.toId === previous.id)
        order = Math.min(2147483647, Math.max(order, binding.order + 1));
  }
  const binding: BusinessBinding = {
    id: edge?.id ?? createId(),
    fromId: source.id,
    toId: target.nodeId,
    role: 'reference',
    enabled: true,
    order,
  };
  return {
    ...document,
    records: !previous
      ? [...document.records, record]
      : previous === record
        ? document.records
        : document.records.map((value) => (value === previous ? record : value)),
    businessBindings: edge
      ? document.businessBindings.map((value) => (value === edge ? binding : value))
      : [...document.businessBindings, binding],
  };
}

function reaches(bindings: readonly BusinessBinding[], start: string, stop: string): boolean {
  const outgoing = new Map<string, string[]>();
  for (const { fromId, toId, enabled } of bindings) {
    if (!enabled) continue;
    const edges = outgoing.get(fromId);
    if (edges) edges.push(toId);
    else outgoing.set(fromId, [toId]);
  }
  const seen = new Set([start]);
  const pending = [start];
  while (pending.length > 0) {
    const node = pending.pop()!;
    for (const next of outgoing.get(node) ?? []) {
      if (next === stop) return true;
      if (seen.has(next)) continue;
      seen.add(next);
      pending.push(next);
    }
  }
  return false;
}
