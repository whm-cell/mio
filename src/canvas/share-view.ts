import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { compositionDimensions, isCompositionRatio } from '@mio/compute-contracts';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import type { AssetObjectStore } from '../assets/contracts.ts';
import type { NormalizedTransform } from '../compute/media/composition.ts';
import { CanvasError } from './contracts.ts';
import type {
  CanvasDocument,
  CanvasRecord,
  ClipProject,
  ClipSegment,
  NodeKind,
} from './contracts.ts';
import { topLevelInputPositionId } from './document.ts';
import { videoDerivatives } from './video-derivatives.ts';

type Query = Pick<Pool, 'query'>;

export function isShareToken(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(value);
}

function shareNotFound(): never {
  throw new CanvasError(HTTP_STATUS.NOT_FOUND, 'SHARE_NOT_FOUND');
}

export async function shareState(database: Query, owner: string, canvasId: string) {
  const { rows } = await database.query<{ token: string }>(
    'SELECT token FROM mio_canvas_shares WHERE owner_id=$1 AND canvas_id=$2',
    [owner, canvasId],
  );
  const token = rows[0]?.token ?? null;
  return { enabled: token !== null, token };
}

export async function writeShare(
  client: PoolClient,
  owner: string,
  canvasId: string,
  enabled: boolean,
  rotate: boolean,
) {
  if (!enabled) {
    await client.query('DELETE FROM mio_canvas_shares WHERE owner_id=$1 AND canvas_id=$2', [
      owner,
      canvasId,
    ]);
    return { enabled: false, token: null };
  }
  if (!rotate) {
    const current = await shareState(client, owner, canvasId);
    if (current.enabled) return current;
  }
  const token = randomBytes(32).toString('base64url');
  await client.query(
    `INSERT INTO mio_canvas_shares(owner_id,canvas_id,token) VALUES($1,$2,$3)
    ON CONFLICT(owner_id,canvas_id) DO UPDATE SET token=EXCLUDED.token`,
    [owner, canvasId, token],
  );
  return { enabled: true, token };
}

const activeShare = `SELECT c.id,c.owner_id,c.title,c.document
  FROM mio_canvas_shares s
  JOIN mio_canvases c ON c.owner_id=s.owner_id AND c.id=s.canvas_id
  JOIN mio_canvas_projects p ON p.owner_id=c.owner_id AND p.id=c.project_id
  WHERE s.token=$1 AND c.archived_at IS NULL AND p.archived_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM mio_closed_accounts a WHERE a.user_id=c.owner_id)`;

export async function activeShareSource(database: Query, token: string) {
  const { rows } = await database.query<{ id: string; owner_id: string }>(
    `SELECT id,owner_id FROM (${activeShare}) s`,
    [token],
  );
  return rows[0] ?? shareNotFound();
}

// The public asset endpoint and the canvas share payload derive visibility from the same saved rows.
// Local certification and author-only parameters are never read into either projection.
const visibility = `WITH shared AS (${activeShare}), candidates AS (
  SELECT n.node_id,n.current_result_id,o.id AS result_id,o.text_body,o.asset_id,o.output_index
  FROM shared c JOIN mio_canvas_nodes n ON n.owner_id=c.owner_id AND n.canvas_id=c.id AND NOT n.removed
  JOIN mio_canvas_results sel ON sel.id=n.current_result_id AND sel.owner_id=n.owner_id
    AND sel.canvas_id=n.canvas_id AND sel.node_id=n.node_id
  JOIN mio_canvas_results o ON o.owner_id=n.owner_id AND o.canvas_id=n.canvas_id
    AND o.node_id=n.node_id AND o.batch_id=sel.batch_id
  LEFT JOIN mio_assets a ON a.id=o.asset_id AND a.owner_id=c.owner_id
  WHERE (o.text_body IS NOT NULL AND n.node_type='text')
    OR (a.state='ready' AND a.raw_key IS NOT NULL AND lower(a.content_type) LIKE n.node_type||'/%'
      AND EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id
        AND h.holder_type='canvas:'||c.id::text AND h.holder_id='result:'||o.id::text)
      AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
        AND gc.state IN ('pending','deleting','deleted')))
), visible_results AS (
  SELECT * FROM candidates c
  WHERE EXISTS(SELECT 1 FROM candidates sel WHERE sel.node_id=c.node_id AND sel.result_id=c.current_result_id)
), visible_inputs AS (
  SELECT DISTINCT i.node_id,i.asset_id FROM shared c
  CROSS JOIN LATERAL jsonb_array_elements(c.document->'records') rec
  JOIN mio_canvas_inputs i ON i.owner_id=c.owner_id AND i.canvas_id=c.id AND i.node_id=rec->>'id'
    AND i.asset_id::text=rec->'props'->>'assetId'
  JOIN mio_canvas_nodes n ON n.owner_id=i.owner_id AND n.canvas_id=i.canvas_id AND n.node_id=i.node_id
    AND NOT n.removed AND n.current_result_id IS NULL
  JOIN mio_assets a ON a.id=i.asset_id AND a.owner_id=i.owner_id
  WHERE a.state='ready' AND a.raw_key IS NOT NULL AND lower(a.content_type) LIKE (rec->'props'->>'nodeType')||'/%'
    AND EXISTS(SELECT 1 FROM mio_asset_holders h WHERE h.owner_id=a.owner_id AND h.asset_id=a.id
      AND h.holder_type='canvas:'||c.id::text AND h.holder_id=i.position_id)
    AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
      AND gc.state IN ('pending','deleting','deleted'))
)`;

interface SharedResultRow {
  readonly node_id: string;
  readonly current_result_id: string;
  readonly result_id: string;
  readonly text_body: string | null;
  readonly asset_id: string | null;
  readonly output_index: number;
}

interface SharedCanvasRow {
  readonly id: string;
  readonly owner_id: string;
  readonly title: string;
  readonly document: CanvasDocument;
  readonly selected: readonly SharedResultRow[];
  readonly direct: readonly { node_id: string; asset_id: string }[];
}

type VisualClipSegment = Exclude<ClipSegment, { type: 'subtitle' }>;
type CoverSegment = VisualClipSegment & { readonly type: 'image' | 'video' };

interface ClipCover {
  readonly assetId: string;
  readonly transform?: NormalizedTransform;
  readonly key?: string;
  readonly contentType?: string;
}

interface ClipCoverCandidate {
  readonly nodeId: string;
  readonly type: 'image' | 'video';
  readonly key: string;
  readonly transform?: ClipCover['transform'];
}

type ShareOutput = { readonly resultId: string; readonly index: number } & (
  { readonly text: string } | { readonly assetId: string }
);

export interface SharedNode {
  readonly nodeId: string;
  readonly currentResultId: string | null;
  readonly outputs: readonly ShareOutput[];
}

function publicTransform(
  transform: NonNullable<VisualClipSegment['visualTransform']>,
): ClipCover['transform'] {
  if (transform.mode === 'manual')
    return {
      mode: 'manual',
      center_x: transform.center_x,
      center_y: transform.center_y,
      width: transform.width,
      height: transform.height,
    };
  return { mode: transform.mode };
}

function firstVisibleVisualSegment(clip: ClipProject) {
  let best: CoverSegment | undefined;
  for (const segment of clip.segments) {
    if (
      (segment.type !== 'image' && segment.type !== 'video') ||
      segment.hidden === true ||
      clip.trackSettings?.[segment.track]?.hidden === true
    )
      continue;
    const visual = segment as CoverSegment;
    if (
      best === undefined ||
      visual.start < best.start ||
      (visual.start === best.start && visual.track > best.track)
    )
      best = visual;
  }
  return best;
}

function publicAssetByNodeId(row: SharedCanvasRow): ReadonlyMap<string, string> {
  const nonClipNodeIds = new Set(
    row.document.records
      .filter((record) => record.type === 'free-canvas-node' && record.props.nodeType !== 'clip')
      .map((record) => record.id),
  );
  const assets = new Map<string, string>();
  for (const result of row.selected) {
    if (
      nonClipNodeIds.has(result.node_id) &&
      result.result_id === result.current_result_id &&
      result.asset_id !== null
    )
      assets.set(result.node_id, result.asset_id);
  }
  for (const input of row.direct)
    if (nonClipNodeIds.has(input.node_id) && !assets.has(input.node_id))
      assets.set(input.node_id, input.asset_id);
  return assets;
}

function selectClipCoverCandidates(row: SharedCanvasRow): readonly ClipCoverCandidate[] {
  const publicAssets = publicAssetByNodeId(row);
  const candidates: ClipCoverCandidate[] = [];
  for (const record of row.document.records) {
    if (record.type !== 'free-canvas-node' || record.props.nodeType !== 'clip') continue;
    const clip = record.props.clip;
    if (clip === undefined) continue;
    const first = firstVisibleVisualSegment(clip);
    if (first === undefined) continue;
    const source = clip.sources.find((item) => item.sourceId === first.sourceId);
    if (
      source?.key === null ||
      source === undefined ||
      publicAssets.get(first.sourceId) !== source.key
    )
      continue;
    candidates.push({
      nodeId: record.id,
      type: first.type,
      key: source.key,
      ...(first.visualTransform === undefined
        ? {}
        : { transform: publicTransform(first.visualTransform) }),
    });
  }
  return candidates;
}

export async function resolveClipCovers(
  database: Query,
  row: SharedCanvasRow,
): Promise<ReadonlyMap<string, ClipCover>> {
  const candidates = selectClipCoverCandidates(row);
  const videoKeys = [
    ...new Set(
      candidates
        .filter((candidate) => candidate.type === 'video')
        .map((candidate) => candidate.key),
    ),
  ];
  const derivatives = await videoDerivatives(database, videoKeys);
  const derivativeBySource = new Map<string, (typeof derivatives)[number]>();
  for (const derivative of derivatives) {
    if (
      derivative.sourceOwnerId !== row.owner_id ||
      (derivative.role !== 'poster' && derivative.role !== 'thumbnail')
    )
      continue;
    const current = derivativeBySource.get(derivative.sourceId);
    if (current === undefined || (derivative.role === 'poster' && current.role === 'thumbnail'))
      derivativeBySource.set(derivative.sourceId, derivative);
  }
  const covers = new Map<string, ClipCover>();
  for (const candidate of candidates) {
    const derivative =
      candidate.type === 'video' ? derivativeBySource.get(candidate.key) : undefined;
    const assetId = candidate.type === 'image' ? candidate.key : derivative?.assetId;
    if (assetId === undefined) continue;
    covers.set(candidate.nodeId, {
      assetId,
      ...(derivative === undefined
        ? {}
        : { key: derivative.key, contentType: derivative.contentType }),
      ...(candidate.transform === undefined ? {} : { transform: candidate.transform }),
    });
  }
  return covers;
}

function sharedLayout(
  input: CanvasRecord,
  ids: ReadonlyMap<string, string>,
  assetId: string | undefined,
  cover: ClipCover | undefined,
): CanvasRecord {
  const props: Record<string, unknown> = {};
  const label = input.props.label;
  if (typeof label === 'string') props.label = label;
  const parentId = input.props.parentId;
  if (typeof parentId === 'string') props.parentId = ids.get(parentId);
  for (const name of ['width', 'height', 'groupWidth', 'groupHeight']) {
    const dimension = input.props[name];
    if (typeof dimension === 'number') props[name] = dimension;
  }
  if (input.type === 'free-canvas-node' && input.props.nodeType === 'clip') {
    const clip = input.props.clip;
    if (
      (input.props.width === undefined || input.props.height === undefined) &&
      clip?.aspectRatio !== undefined &&
      isCompositionRatio(clip.aspectRatio)
    ) {
      const size = compositionDimensions(clip.resolution ?? '1080p', clip.aspectRatio);
      if (input.props.width === undefined) props.width = size.width;
      if (input.props.height === undefined) props.height = size.height;
    }
    if (cover !== undefined) {
      props.coverAssetId = cover.assetId;
      if (cover.transform !== undefined) props.coverTransform = cover.transform;
    }
  }
  const id = ids.get(input.id)!;
  const { x, y } = input;
  if (input.type === 'canvasGroup') return { id, type: 'canvasGroup', x, y, props };
  if (assetId !== undefined) props.assetId = assetId;
  return {
    id,
    type: 'free-canvas-node',
    x,
    y,
    props: { ...props, nodeType: input.props.nodeType },
  };
}

export function publicSnapshot(
  row: SharedCanvasRow,
  purpose: 'share' | 'import' | 'example',
  clipCovers?: ReadonlyMap<string, ClipCover>,
) {
  const { businessBindings, viewport, engineVersion } = row.document;
  // Only the share link shows clip layouts. Filter before assigning IDs to imports and examples.
  const records =
    purpose === 'share'
      ? row.document.records
      : row.document.records.filter((record) => record.props.nodeType !== 'clip');
  const ids = new Map(records.map((record, index) => [record.id, 'item-' + (index + 1)]));
  const direct = new Map(row.direct.map((input) => [input.node_id, input.asset_id]));
  const results = new Map<string, SharedResultRow[]>();
  for (const result of row.selected) {
    const batch = results.get(result.node_id);
    if (batch) batch.push(result);
    else results.set(result.node_id, [result]);
  }
  const publicRecords: CanvasRecord[] = [];
  const nodeStates: SharedNode[] = [];
  const nodeTypes = new Map<string, NodeKind>();
  const inputs: { nodeId: string; positionId: string; assetId: string }[] = [];
  for (const record of records) {
    const isClip = record.type === 'free-canvas-node' && record.props.nodeType === 'clip';
    const assetId = isClip ? undefined : direct.get(record.id);
    const layout = sharedLayout(
      record,
      ids,
      assetId,
      purpose === 'share' ? clipCovers?.get(record.id) : undefined,
    );
    publicRecords.push(layout);
    if (layout.type === 'canvasGroup') continue;
    if (purpose === 'import') {
      nodeTypes.set(layout.id, layout.props.nodeType);
      if (assetId !== undefined)
        inputs.push({ nodeId: layout.id, positionId: topLevelInputPositionId(layout.id), assetId });
    }
    const batch = results.get(record.id) ?? [];
    nodeStates.push({
      nodeId: layout.id,
      currentResultId: batch[0]?.current_result_id ?? null,
      outputs: batch.map((result) => ({
        resultId: result.result_id,
        index: result.output_index,
        ...(result.text_body !== null ? { text: result.text_body } : { assetId: result.asset_id! }),
      })),
    });
  }
  const document: CanvasDocument = {
    schemaVersion: 1,
    engine: 'xyflow',
    engineVersion,
    viewport: { x: viewport.x, y: viewport.y, zoom: viewport.zoom },
    records: publicRecords,
    businessBindings: businessBindings
      .filter(({ fromId, toId }) => ids.has(fromId) && ids.has(toId))
      .map((binding, index) => ({
        id: 'edge-' + (index + 1),
        fromId: ids.get(binding.fromId)!,
        toId: ids.get(binding.toId)!,
        role: binding.role,
        order: binding.order,
        enabled: binding.enabled,
      })),
  };
  return {
    snapshot: { title: row.title, document, nodeStates },
    nodeTypes,
    inputs,
    originals: records,
  };
}

async function readSharedCanvasRow(database: Query, token: string): Promise<SharedCanvasRow> {
  const { rows } = await database.query<SharedCanvasRow>(
    `${visibility}
    SELECT c.*, COALESCE((SELECT jsonb_agg(r ORDER BY r.node_id,r.output_index) FROM visible_results r),'[]') AS selected,
      COALESCE((SELECT jsonb_agg(i) FROM visible_inputs i),'[]') AS direct FROM shared c`,
    [token],
  );
  return rows[0] ?? shareNotFound();
}

export async function readShareSnapshot(database: Query, token: string, includeClone = false) {
  const row = await readSharedCanvasRow(database, token);
  const purpose = includeClone ? 'import' : 'share';
  const clipCovers = purpose === 'share' ? await resolveClipCovers(database, row) : undefined;
  const { snapshot, nodeTypes, inputs } = publicSnapshot(row, purpose, clipCovers);
  return {
    sourceOwnerId: row.owner_id,
    sourceCanvasId: row.id,
    snapshot,
    nodeTypes,
    inputs,
  };
}

export async function signShareAsset(
  database: Query,
  objects: AssetObjectStore | undefined,
  token: string,
  assetId: string,
) {
  const { rows } = await database.query<{
    raw_key: string | null;
    content_type: string | null;
    visible: boolean;
  }>(
    `${visibility}
    SELECT a.raw_key,a.content_type,
      (EXISTS(SELECT 1 FROM visible_results WHERE asset_id=a.id)
        OR EXISTS(SELECT 1 FROM visible_inputs WHERE asset_id=a.id)) AS visible
    FROM shared c
    LEFT JOIN mio_assets a ON a.owner_id=c.owner_id AND a.id=$2
      AND a.state='ready' AND a.raw_key IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM mio_asset_gc_objects gc WHERE gc.object_key=a.raw_key
        AND gc.state IN ('pending','deleting','deleted'))`,
    [token, assetId],
  );
  let row = rows[0];
  if (row === undefined) shareNotFound();
  if (row.visible && row.raw_key !== null && row.content_type !== null) {
    if (!objects?.originalUrl)
      throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_STORAGE_UNAVAILABLE');
    return { assetId, url: objects.originalUrl(row.raw_key, row.content_type), expiresIn: 600 };
  }
  {
    const shared = await readSharedCanvasRow(database, token);
    const covers = await resolveClipCovers(database, shared);
    const cover = [...covers.values()].find((item) => item.assetId === assetId);
    if (cover === undefined) shareNotFound();
    if (cover.key !== undefined && cover.contentType !== undefined) {
      row = { raw_key: cover.key, content_type: cover.contentType, visible: true };
    } else if (row.raw_key === null || row.content_type === null) {
      shareNotFound();
    }
  }
  if (row.raw_key === null || row.content_type === null) shareNotFound();
  if (!objects?.originalUrl)
    throw new CanvasError(HTTP_STATUS.SERVICE_UNAVAILABLE, 'CANVAS_STORAGE_UNAVAILABLE');
  return { assetId, url: objects.originalUrl(row.raw_key, row.content_type), expiresIn: 600 };
}
