import {
  MEDIA_MAX_ITEMS,
  MEDIA_MAX_INPUTS,
  compositionDimensions,
  isCompositionRatio,
} from '@mio/compute-contracts';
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
  return (
    value === 'text' ||
    value === 'image' ||
    value === 'video' ||
    value === 'audio' ||
    value === 'clip'
  );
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
      record.props.nodeType === 'text' ||
      record.props.nodeType === 'clip'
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
    // The closed project schema checks its own fields. Its source keys are versions, never input positions.
    if (path.depth === 0 && record.props.nodeType === 'clip' && key === 'clip') continue;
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
  if (from === 'clip') return false;
  return (
    to === 'clip' ||
    from === 'text' ||
    to === 'video' ||
    (to === 'image' && (from === 'image' || from === 'video'))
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

function inRange(value: unknown, min: number, max: number): value is number {
  return finite(value) && value >= min && value <= max;
}

function checkStyle(value: unknown) {
  const colors = ['color', 'outlineColor', 'background'];
  const percentages = ['textOpacity', 'outlineOpacity', 'backgroundOpacity', 'x', 'y'];
  if (
    !object(value) ||
    !allowedFields(value, [
      ...colors,
      ...percentages,
      'fontFamily',
      'fontSize',
      'outline',
      'outlineOn',
      'backgroundOn',
      'align',
    ])
  )
    invalidBody();
  for (const field of colors) {
    const color = value[field];
    if (color !== undefined && (typeof color !== 'string' || !/^#[\da-f]{6}$/i.test(color)))
      invalidBody();
  }
  for (const field of percentages)
    if (value[field] !== undefined && !inRange(value[field], 0, 100)) invalidBody();
  if (
    (value.fontFamily !== undefined &&
      (!urlFreeText(value.fontFamily) || value.fontFamily.length > 128)) ||
    (value.fontSize !== undefined && !inRange(value.fontSize, 8, 240)) ||
    (value.outline !== undefined && !inRange(value.outline, 0, 12)) ||
    (value.backgroundOn !== undefined && typeof value.backgroundOn !== 'boolean') ||
    (value.outlineOn !== undefined && typeof value.outlineOn !== 'boolean') ||
    (value.align !== undefined &&
      value.align !== 'left' &&
      value.align !== 'center' &&
      value.align !== 'right')
  )
    invalidBody();
}

function checkTransform(value: unknown) {
  if (!object(value) || (value.version !== undefined && value.version !== 1)) invalidBody();
  if (value.mode === 'cover' || value.mode === 'legacy_contain') {
    if (!allowedFields(value, ['version', 'mode'])) invalidBody();
  } else if (
    value.mode !== 'manual' ||
    !allowedFields(value, ['version', 'mode', 'center_x', 'center_y', 'width', 'height']) ||
    !inRange(value.center_x, 0, 1) ||
    !inRange(value.center_y, 0, 1) ||
    !inRange(value.width, 0, 1) ||
    !inRange(value.height, 0, 1) ||
    !value.width ||
    !value.height
  )
    invalidBody();
}

function checkTracks(clip: CanvasProps) {
  const { trackSettings, mainTracks, resolution, aspectRatio } = clip;
  if (
    resolution !== undefined &&
    resolution !== '720p' &&
    resolution !== '1080p' &&
    resolution !== '4k'
  )
    invalidBody();
  if (aspectRatio !== undefined) {
    if (!isCompositionRatio(aspectRatio)) invalidBody();
    try {
      compositionDimensions(resolution ?? '1080p', aspectRatio);
    } catch (error) {
      if (error instanceof Error && error.message === 'MEDIA_INPUT_INVALID') invalidBody();
      throw error;
    }
  }
  if (mainTracks !== undefined) {
    if (!object(mainTracks) || !allowedFields(mainTracks, ['V', 'A', 'S'])) invalidBody();
    for (const [lane, track] of Object.entries(mainTracks))
      if (
        track !== null &&
        (typeof track !== 'string' || !/^[VAS][1-6]$/.test(track) || track[0] !== lane)
      )
        invalidBody();
  }
  if (trackSettings === undefined) return;
  if (!object(trackSettings)) invalidBody();
  for (const [track, settings] of Object.entries(trackSettings)) {
    if (
      !/^[VAS][1-6]$/.test(track) ||
      !object(settings) ||
      !allowedFields(settings, ['volume', 'hidden', 'locked', 'isMain', 'excludeGaps'])
    )
      invalidBody();
    for (const [field, value] of Object.entries(settings))
      if (field === 'volume' ? !inRange(value, 0, 2) : typeof value !== 'boolean') invalidBody();
  }
}

const segmentFields = [
  'id',
  'sourceId',
  'type',
  'track',
  'start',
  'duration',
  'offset',
  'hidden',
  'muted',
];

function checkSegment(
  segment: unknown,
  keys: ReadonlyMap<string, string | null>,
  nodes: ReadonlyMap<string, NodeKind>,
  ids: Set<string>,
  media: Set<string>,
) {
  if (
    !object(segment) ||
    !isNodeId(segment.id) ||
    !urlFreeText(segment.id) ||
    ids.has(segment.id) ||
    !inRange(segment.start, 0, 3600) ||
    !inRange(segment.duration, 0.001, 3600) ||
    segment.start + segment.duration > 3600 ||
    (segment.offset !== undefined && !inRange(segment.offset, 0, 3600)) ||
    (segment.hidden !== undefined && typeof segment.hidden !== 'boolean') ||
    (segment.muted !== undefined && typeof segment.muted !== 'boolean') ||
    typeof segment.track !== 'string' ||
    !/^[VAS][1-6]$/.test(segment.track)
  )
    invalidBody();
  ids.add(segment.id);
  const { sourceId, type, track } = segment;
  if (type === 'subtitle') {
    if (
      !allowedFields(segment, [...segmentFields, 'text', 'style']) ||
      track[0] !== 'S' ||
      !isStorableText(segment.text) ||
      segment.text.length > 4096 ||
      !segment.text.trim() ||
      (sourceId !== null &&
        (!isNodeId(sourceId) || !keys.get(sourceId) || nodes.get(sourceId) !== 'text'))
    )
      invalidBody();
    if (segment.style !== undefined) checkStyle(segment.style);
    return;
  }
  if (!isNodeId(sourceId) || (type !== 'image' && type !== 'video' && type !== 'audio'))
    invalidBody();
  const key = keys.get(sourceId);
  const sourceType = nodes.get(sourceId);
  if (
    !key ||
    (sourceType !== type && !(sourceType === 'video' && type === 'audio')) ||
    track[0] !== (type === 'audio' ? 'A' : 'V') ||
    !allowedFields(segment, [
      ...segmentFields,
      'speed',
      'volume',
      'visualTransform',
      'hasAudio',
      'useSourceEnd',
    ]) ||
    (segment.speed !== undefined && !inRange(segment.speed, 0.5, 4)) ||
    (segment.volume !== undefined && !inRange(segment.volume, 0, 2)) ||
    (segment.hasAudio !== undefined &&
      (type !== 'video' || typeof segment.hasAudio !== 'boolean')) ||
    (segment.useSourceEnd !== undefined &&
      (type !== 'audio' || typeof segment.useSourceEnd !== 'boolean'))
  )
    invalidBody();
  if (segment.visualTransform !== undefined) {
    if (type === 'audio') invalidBody();
    checkTransform(segment.visualTransform);
  }
  media.add(key);
}

function checkClip(
  props: CanvasProps,
  edges: ReadonlyMap<string, BusinessBinding> | undefined,
  nodes: ReadonlyMap<string, NodeKind>,
) {
  const { clip, referenceInputs = [] } = props;
  if (
    !object(clip) ||
    !allowedFields(clip, [
      'sources',
      'segments',
      'mainTracks',
      'trackSettings',
      'aspectRatio',
      'resolution',
    ]) ||
    !Array.isArray(clip.sources) ||
    !Array.isArray(clip.segments) ||
    clip.segments.length > MEDIA_MAX_ITEMS ||
    !Array.isArray(referenceInputs) ||
    referenceInputs.length !== clip.sources.length ||
    referenceInputs.length !== (edges?.size ?? 0) ||
    Object.keys(sourceFields).some(
      (field) => field !== 'referenceInputs' && Object.hasOwn(props, field),
    )
  )
    invalidBody();
  checkTracks(clip);
  const slots = new Set<number>();
  const keys = new Map<string, string | null>();
  for (const [index, input] of referenceInputs.entries()) {
    const source: unknown = clip.sources[index];
    if (
      !object(input) ||
      !allowedFields(input, ['sourceId', 'slot', 'manual']) ||
      !isNodeId(input.sourceId) ||
      keys.has(input.sourceId) ||
      !unsignedInt(input.slot) ||
      slots.has(input.slot) ||
      (input.manual !== undefined && typeof input.manual !== 'boolean') ||
      !object(source) ||
      !allowedFields(source, ['sourceId', 'key']) ||
      source.sourceId !== input.sourceId
    )
      invalidBody();
    const edge = edges?.get(input.sourceId);
    const key = source.key;
    if (
      !edge?.enabled ||
      edge.order !== index ||
      (key !== null &&
        (typeof key !== 'string' ||
          (nodes.get(input.sourceId) === 'text' ? !/^[0-9a-f]{16}$/.test(key) : !isUuidV4(key))))
    )
      invalidBody();
    slots.add(input.slot);
    keys.set(input.sourceId, key);
  }
  const ids = new Set<string>();
  const media = new Set<string>();
  for (const segment of clip.segments) checkSegment(segment, keys, nodes, ids, media);
  if (media.size > MEDIA_MAX_INPUTS) invalidBody();
}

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
  if (props.nodeType === 'clip') {
    checkClip(props, edges, nodes);
    return;
  }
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
