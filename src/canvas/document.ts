import { sha256Utf8 } from '@mio/foundation/hash';
import { isUuidV4 } from '@mio/foundation/identifiers';
import { invalidBody } from './contracts.ts';
import type {
  BusinessBinding,
  CanvasDocument,
  CanvasProps,
  CanvasRecord,
  InputPosition,
  NodeKind,
  ParsedDocument,
} from './contracts.ts';

export const MAX_DOCUMENT_REQUEST_BYTES = 2 * 1024 * 1024;
export const MAX_RECORDS = 2400;
export const MAX_BINDINGS = 4800;
// Keep document serialization within the safe nesting depth of the JS and PG JSON encoders.
const MAX_PROPS_DEPTH = 512;
const nodeIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const urlContent =
  /\b(?:https?|blob|data):|\b[a-z][a-z0-9+.-]*:\/\/|(?:^|[\s"'(])\/\/[a-z0-9[]|\/api\/v1\/(?:assets\/|compute\/media\/[^\s]*\/hls)/i;
const forbiddenProp =
  /(?:url|uri)$|^(?:src|file|file_?path|asset|nodeResults|resultAssetViews|currentResultId|outputVersion|batches|usedInputs|creation_session_id|client_save_id|base_revision)$/i;
const mediaIdKey = /(?:asset|material)_?ids?$/i;

export const emptyCanvasDocument: CanvasDocument = {
  schemaVersion: 1,
  engine: 'xyflow',
  engineVersion: '12.11.2',
  records: [],
  businessBindings: [],
  viewport: { x: 0, y: 0, zoom: 1 },
};

export function isNodeId(value: unknown): value is string {
  return typeof value === 'string' && nodeIdPattern.test(value);
}

function object(value: unknown): value is CanvasProps {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function allowedFields(value: CanvasProps, fields: readonly string[]): boolean {
  return Object.keys(value).every((key) => fields.includes(key));
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function nodeKind(value: unknown): value is NodeKind {
  return value === 'text' || value === 'image' || value === 'video' || value === 'audio';
}

export function isStorableText(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0');
}

function urlFreeText(value: unknown): value is string {
  return isStorableText(value) && !urlContent.test(value);
}

interface PositionPath {
  readonly parent: PositionPath | null;
  readonly segment: string | number;
  readonly depth: number;
  digest?: string;
}

function positionDigest(path: PositionPath): string {
  if (path.digest === undefined) {
    const parent = path.parent === null ? null : positionDigest(path.parent);
    path.digest = sha256Utf8(JSON.stringify([parent, path.segment]));
  }
  return path.digest;
}

/** Public projections already know a slot is a top-level ordinary asset on a validated node. */
export function topLevelInputPositionId(nodeId: string): string {
  return 'input:' + positionDigest({ parent: null, segment: nodeId, depth: 0 });
}

function scanProps(
  value: unknown,
  path: PositionPath,
  record: CanvasRecord,
  inputs: InputPosition[],
): void {
  if (path.depth > MAX_PROPS_DEPTH) invalidBody();
  if (typeof value === 'string') {
    if (!urlFreeText(value)) invalidBody();
    return;
  }
  if (typeof value === 'number') {
    if (!finite(value)) invalidBody();
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      scanProps(
        value[index],
        { parent: path, segment: index, depth: path.depth + 1 },
        record,
        inputs,
      );
    }
    return;
  }
  if (!object(value)) return;

  const asset = Object.hasOwn(value, 'assetId');
  const material = Object.hasOwn(value, 'materialId');
  if (asset || material) {
    const id = asset ? value.assetId : value.materialId;
    if (
      asset === material ||
      typeof id !== 'string' ||
      !isUuidV4(id) ||
      record.type === 'canvasGroup' ||
      record.props.nodeType === 'text'
    )
      invalidBody();
    inputs.push({
      nodeId: record.id,
      positionId: 'input:' + positionDigest(path),
      selection: asset ? { assetId: id } : { materialId: id },
      mediaType: path.depth === 0 ? record.props.nodeType : null,
    });
  }
  // Named positions have the same order before and after PostgreSQL canonicalizes JSON objects.
  for (const key of Object.keys(value).sort()) {
    const child = value[key];
    if (key === 'assetId' || key === 'materialId') continue;
    if (!urlFreeText(key) || forbiddenProp.test(key) || mediaIdKey.test(key)) invalidBody();
    scanProps(child, { parent: path, segment: key, depth: path.depth + 1 }, record, inputs);
  }
}

function parseRecord(value: unknown): CanvasRecord {
  if (
    !object(value) ||
    !allowedFields(value, ['id', 'type', 'x', 'y', 'props']) ||
    !isNodeId(value.id) ||
    !finite(value.x) ||
    !finite(value.y) ||
    !object(value.props) ||
    (Object.hasOwn(value.props, 'parentId') && !isNodeId(value.props.parentId))
  )
    invalidBody();
  if (value.type === 'canvasGroup' && !Object.hasOwn(value.props, 'nodeType'))
    return value as unknown as CanvasRecord;
  if (value.type === 'free-canvas-node' && nodeKind(value.props.nodeType))
    return value as unknown as CanvasRecord;
  return invalidBody();
}

function checkParents(records: ReadonlyMap<string, CanvasRecord>): void {
  const settled = new Set<string>();
  for (const record of records.values()) {
    if (settled.has(record.id)) continue;
    const chain = new Set<string>();
    let current = record;
    while (!settled.has(current.id)) {
      if (chain.has(current.id)) invalidBody();
      chain.add(current.id);
      if (current.props.parentId === undefined) break;
      const parent = records.get(current.props.parentId as string);
      if (parent?.type !== 'canvasGroup') invalidBody();
      current = parent;
    }
    for (const id of chain) settled.add(id);
  }
}

function unsignedInt(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 2147483647;
}

function allowsConnection(from: NodeKind, to: NodeKind): boolean {
  return (
    from === 'text' || to === 'video' || (to === 'image' && (from === 'image' || from === 'video'))
  );
}

function parseBindings(
  values: readonly unknown[],
  nodes: ReadonlyMap<string, NodeKind>,
): ReadonlyMap<string, ReadonlyMap<string, BusinessBinding>> {
  const ids = new Set<string>();
  const byTarget = new Map<string, Map<string, BusinessBinding>>();
  for (const value of values) {
    if (
      !object(value) ||
      !allowedFields(value, ['id', 'fromId', 'toId', 'role', 'order', 'enabled']) ||
      !urlFreeText(value.id) ||
      value.id.length === 0 ||
      value.id.length > 300 ||
      !isNodeId(value.fromId) ||
      !isNodeId(value.toId) ||
      value.fromId === value.toId ||
      !unsignedInt(value.order) ||
      typeof value.enabled !== 'boolean' ||
      ids.has(value.id)
    )
      invalidBody();
    const from = nodes.get(value.fromId);
    const to = nodes.get(value.toId);
    if (
      !from ||
      !to ||
      !allowsConnection(from, to) ||
      value.role !== (from === 'text' ? 'prompt' : 'reference')
    )
      invalidBody();
    ids.add(value.id);
    let sources = byTarget.get(value.toId);
    if (!sources) byTarget.set(value.toId, (sources = new Map()));
    if (sources.has(value.fromId)) invalidBody();
    sources.set(value.fromId, value as unknown as BusinessBinding);
  }
  return byTarget;
}

export const sourceFields = {
  referenceInputs: null,
  textSourceIds: 'text',
  imageSourceIds: 'image',
  videoSourceIds: null,
  audioSourceIds: 'audio',
} as const;

function checkSlots(
  record: CanvasRecord,
  edges: ReadonlyMap<string, BusinessBinding> | undefined,
  nodes: ReadonlyMap<string, NodeKind>,
): void {
  if (record.type === 'canvasGroup') {
    if (Object.keys(sourceFields).some((field) => Object.hasOwn(record.props, field)))
      invalidBody();
    return;
  }
  const { props } = record;
  const sources = new Set<string>();
  let provided = false;
  for (const [field, type] of Object.entries(sourceFields)) {
    if (!Object.hasOwn(props, field)) continue;
    provided = true;
    const entries = props[field];
    if (!Array.isArray(entries) || entries.length > MAX_RECORDS) invalidBody();
    const slots = new Set<number>();
    const fieldSources = new Set<string>();
    for (const [index, entry] of entries.entries()) {
      const item: unknown = entry;
      let sourceId: unknown = item;
      if (field === 'referenceInputs') {
        if (
          !object(item) ||
          !allowedFields(item, ['sourceId', 'slot']) ||
          !unsignedInt(item.slot) ||
          slots.has(item.slot)
        )
          invalidBody();
        if (props.nodeType !== 'image' && props.nodeType !== 'video') invalidBody();
        slots.add(item.slot);
        sourceId = item.sourceId;
      }
      if (!isNodeId(sourceId) || fieldSources.has(sourceId)) invalidBody();
      fieldSources.add(sourceId);
      const from = nodes.get(sourceId);
      const edge = edges?.get(sourceId);
      if (
        !edge?.enabled ||
        (type !== null && from !== type) ||
        (field === 'referenceInputs' && from === 'text') ||
        (field === 'videoSourceIds' && props.nodeType !== 'video')
      )
        invalidBody();
      // The xyflow serializer de-duplicates sources across fields in this same order.
      if (!sources.has(sourceId) && edge.order !== index) invalidBody();
      sources.add(sourceId);
    }
  }
  if (
    provided &&
    edges &&
    [...edges.values()].some((edge) => edge.enabled && !sources.has(edge.fromId))
  )
    invalidBody();
}

export function parseCanvasDocument(value: unknown): ParsedDocument {
  if (
    !object(value) ||
    !allowedFields(value, [
      'schemaVersion',
      'engine',
      'engineVersion',
      'records',
      'businessBindings',
      'viewport',
    ]) ||
    value.schemaVersion !== 1 ||
    value.engine !== 'xyflow' ||
    typeof value.engineVersion !== 'string' ||
    !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(value.engineVersion) ||
    !Array.isArray(value.records) ||
    value.records.length > MAX_RECORDS ||
    !Array.isArray(value.businessBindings) ||
    value.businessBindings.length > MAX_BINDINGS ||
    !object(value.viewport) ||
    !allowedFields(value.viewport, ['x', 'y', 'zoom']) ||
    !finite(value.viewport.x) ||
    !finite(value.viewport.y) ||
    !finite(value.viewport.zoom) ||
    value.viewport.zoom <= 0
  )
    invalidBody();
  const records = new Map<string, CanvasRecord>();
  const nodes = new Map<string, NodeKind>();
  const inputs: InputPosition[] = [];
  for (const entry of value.records) {
    const record = parseRecord(entry);
    if (records.has(record.id)) invalidBody();
    records.set(record.id, record);
    if (record.type === 'free-canvas-node') nodes.set(record.id, record.props.nodeType);
    scanProps(record.props, { parent: null, segment: record.id, depth: 0 }, record, inputs);
  }
  checkParents(records);
  const bindings = parseBindings(value.businessBindings, nodes);
  for (const record of records.values()) checkSlots(record, bindings.get(record.id), nodes);
  return { document: value as unknown as CanvasDocument, nodes, inputs };
}
