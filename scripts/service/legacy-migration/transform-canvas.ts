import { parseCanvasDocument } from '../../../src/canvas/document.ts';
import type { CanvasDocument } from '../../../src/canvas/contracts.ts';
import type { LegacyCanvas } from './extract-canvas.ts';
import { invalid } from './input-primitives.ts';
import type { JsonObject, JsonValue } from './input-primitives.ts';
import type {
  MigrationCanvas,
  MigrationCanvasProject,
  MigrationCanvasResult,
  MigrationHistory,
  MigrationMaterial,
} from './load-model.ts';
import { requiredTime } from './time.ts';
import {
  archive,
  identity,
  issue,
  nativeId,
  orderedText,
  stableId,
  unique,
} from './transform-core.ts';
import type { SourceIndex, TransformEvidence } from './transform-core.ts';
import type { MigrationMedia } from './transform-media.ts';

type Attachment = LegacyCanvas['attachments'][number];
type LegacyBatch = LegacyCanvas['batches'][number];
type LegacyOutput = LegacyBatch['outputs'][number];
type Node = MigrationCanvas['nodes'][number];

const url =
  /\b(?:https?|blob|data):|\b[a-z][a-z0-9+.-]*:\/\/|(?:^|[\s"'(])\/\/[a-z0-9[]|\/(?:uploads\/|api\/v1\/(?:assets\/|compute\/media\/[^\s]*\/hls))/i;
const formerMedia =
  /(?:url|uri)$|(?:asset|material)_?ids?$|^(?:src|file|file_?path|asset|nodeResults|resultAssetViews|results|currentResultId|outputVersion|batches|usedInputs|creation_session_id|client_save_id|base_revision|is_favorite|is_starred)$/i;

function clean(value: JsonValue, onRemove: () => void): JsonValue | undefined {
  if (typeof value === 'string' && url.test(value)) {
    onRemove();
    return undefined;
  }
  if (Array.isArray(value)) return value.map((item: JsonValue) => clean(item, onRemove) ?? null);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, child]: [string, JsonValue]) => {
      if (formerMedia.test(key) || url.test(key)) {
        onRemove();
        return [];
      }
      const checked = clean(child, onRemove);
      return checked === undefined ? [] : [[key, checked]];
    }),
  );
}

function setAttachment(
  current: JsonValue,
  path: readonly (string | number)[],
  selection: JsonObject,
  anchor: string,
): JsonValue {
  const segment = path[0];
  if (segment === undefined) {
    if (current === null) return selection;
    if (
      typeof current !== 'object' ||
      Array.isArray(current) ||
      'assetId' in current ||
      'materialId' in current
    )
      return invalid(anchor, 'CANVAS_ATTACHMENT_POSITION_INVALID');
    return { ...current, ...selection };
  }
  if (typeof segment === 'number') {
    if (!Array.isArray(current) || segment >= current.length)
      return invalid(anchor, 'CANVAS_ATTACHMENT_POSITION_INVALID');
    // clean() already copied all containers before any attachment is installed.
    const items = current as JsonValue[];
    items[segment] = setAttachment(items[segment]!, path.slice(1), selection, anchor);
    return items;
  }
  if (
    !current ||
    typeof current !== 'object' ||
    Array.isArray(current) ||
    formerMedia.test(segment) ||
    url.test(segment)
  )
    return invalid(anchor, 'CANVAS_ATTACHMENT_POSITION_INVALID');
  const object = current as Record<string, JsonValue>;
  object[segment] = setAttachment(object[segment] ?? null, path.slice(1), selection, anchor);
  return object;
}

function selection(
  row: LegacyCanvas,
  input: Attachment | LegacyOutput,
  media: MigrationMedia,
  materials: ReadonlyMap<string, MigrationMaterial>,
  evidence: TransformEvidence,
  expected?: Node['nodeType'],
) {
  if (expected === 'clip') return invalid(row.id, 'CANVAS_ATTACHMENT_POSITION_INVALID');
  if (input.asset !== null) {
    if (expected === 'text') return invalid(row.id, 'CANVAS_TEXT_MEDIA_CONFLICT');
    const asset = media.resolve(row.ownerId, input.asset, expected ?? ['image', 'video', 'audio']);
    return asset === null ? null : { assetId: asset.id };
  }
  if (input.materialId !== null) {
    const item = materials.get(input.materialId);
    if (item && item.ownerId !== row.ownerId)
      return invalid(row.id, 'CANVAS_MATERIAL_OWNER_BINDING');
    if (!item || item.state !== 'active') {
      issue(evidence.residuals, 'CANVAS_MATERIAL_UNAVAILABLE', row.id);
      return null;
    }
    if (expected !== undefined && expected !== 'image') {
      issue(evidence.residuals, 'CANVAS_MATERIAL_TYPE_MISMATCH', row.id);
      return null;
    }
    return { materialId: item.id };
  }
  return null;
}

function canvasDocument(
  row: LegacyCanvas,
  media: MigrationMedia,
  materials: ReadonlyMap<string, MigrationMaterial>,
  evidence: TransformEvidence,
) {
  const byNode = new Map<string, Attachment[]>();
  for (const input of row.attachments) {
    const entries = byNode.get(input.nodeId) ?? [];
    entries.push(input);
    byNode.set(input.nodeId, entries);
  }
  let removed = false;
  const records = row.document.records.map((record) => {
    let props = clean(record.props, () => {
      removed = true;
    }) as JsonObject;
    const inputs = byNode.get(record.id) ?? [];
    if (inputs.length > 0 && (record.type !== 'free-canvas-node' || props.nodeType === 'text'))
      return invalid(row.id, 'CANVAS_ATTACHMENT_NODE_INVALID');
    for (const input of inputs) {
      const type =
        input.path.length === 0 &&
        (props.nodeType === 'image' || props.nodeType === 'audio' || props.nodeType === 'video')
          ? props.nodeType
          : undefined;
      const ref = selection(row, input, media, materials, evidence, type);
      if (ref !== null) props = setAttachment(props, input.path, ref, row.id) as JsonObject;
      else
        archive(
          evidence,
          row.ownerId,
          row.id,
          input.asset?.id ??
            stableId('canvas-attachment', row.id, input.nodeId, JSON.stringify(input.path)),
          'canvas-attachment-unavailable',
          input,
        );
    }
    byNode.delete(record.id);
    return { ...record, props };
  });
  if (byNode.size) return invalid(row.id, 'CANVAS_ATTACHMENT_NODE_MISSING');
  if (removed) issue(evidence.adjustments, 'CANVAS_LEGACY_URL_STATE_RETIRED', row.id);
  const shape: Omit<CanvasDocument, 'records'> & { records: unknown[] } = {
    ...row.document,
    schemaVersion: 1,
    engine: 'xyflow',
    records,
  };
  try {
    return parseCanvasDocument(shape);
  } catch {
    return invalid(row.id, 'NATIVE_CANVAS_DOCUMENT_INVALID');
  }
}

function canvasOutput(
  row: LegacyCanvas,
  output: LegacyOutput,
  nodeType: Node['nodeType'],
  media: MigrationMedia,
  materials: ReadonlyMap<string, MigrationMaterial>,
  history: ReadonlyMap<string, MigrationHistory>,
  evidence: TransformEvidence,
): MigrationCanvasResult | null {
  if ((output.text !== null) !== (nodeType === 'text'))
    return invalid(output.id, 'CANVAS_RESULT_TYPE');
  const ref = selection(row, output, media, materials, evidence, nodeType);
  if (output.text === null && ref === null) {
    archive(evidence, row.ownerId, row.id, output.id, 'canvas-result-unavailable', output);
    return null;
  }
  const related = output.asset?.resultId;
  return {
    ...identity('canvas-result', output),
    outputIndex: output.outputIndex,
    assetId: ref?.assetId ?? null,
    materialId: ref?.materialId ?? null,
    text: output.text,
    transcript: output.transcript,
    historyId: related == null ? null : (history.get(related)?.id ?? null),
  };
}

function canvasBatches(
  row: LegacyCanvas,
  nodes: ReadonlyMap<string, Node['nodeType']>,
  media: MigrationMedia,
  materials: ReadonlyMap<string, MigrationMaterial>,
  history: ReadonlyMap<string, MigrationHistory>,
  evidence: TransformEvidence,
) {
  const declared = new Map<string, string>();
  const retained = new Map<string, MigrationCanvasResult>();
  unique(row.batches, (batch) => batch.id, row.id);
  const batches = row.batches.map((batch) => {
    const nodeType = nodes.get(batch.nodeId);
    if (!nodeType) return invalid(batch.id, 'CANVAS_RESULT_NODE_MISSING');
    unique(batch.outputs, (output) => String(output.outputIndex), batch.id);
    const outputs = batch.outputs.flatMap((output) => {
      if (declared.has(output.id)) return invalid(output.id, 'DUPLICATE_CANVAS_RESULT');
      declared.set(output.id, batch.nodeId);
      const result = canvasOutput(row, output, nodeType, media, materials, history, evidence);
      if (result === null) return [];
      retained.set(output.id, result);
      if (result.assetId !== null)
        evidence.references.push({
          ownerId: row.ownerId,
          context: { type: 'canvas', id: nativeId('canvas', row.id) },
          positionId: 'result:' + result.id,
          assetIds: [result.assetId],
        });
      return [result];
    });
    return { batch, outputs };
  });
  const converted = batches
    .flatMap(({ batch, outputs }) => {
      if (outputs.length === 0) return [];
      const usedInputs = batch.usedInputs.flatMap((input) => {
        if (declared.get(input.resultId) !== input.nodeId)
          return invalid(batch.id, 'CANVAS_USED_INPUT_BINDING');
        const result = retained.get(input.resultId);
        if (result === undefined) {
          issue(evidence.residuals, 'CANVAS_USED_INPUT_UNAVAILABLE', batch.id);
          return [];
        }
        return [{ ...input, resultId: result.id }];
      });
      return [
        {
          ...identity('canvas-result-batch', batch),
          nodeId: batch.nodeId,
          createdAt: requiredTime(batch.createdAt, batch.id),
          usedInputs,
          outputs,
        },
      ];
    })
    .sort((a, b) => orderedText(a.createdAt, b.createdAt) || orderedText(a.id, b.id));
  return { batches: converted, declared, retained };
}

function projectCanvas(
  row: LegacyCanvas,
  project: MigrationCanvasProject,
  media: MigrationMedia,
  materials: ReadonlyMap<string, MigrationMaterial>,
  history: ReadonlyMap<string, MigrationHistory>,
  evidence: TransformEvidence,
): MigrationCanvas {
  const id = identity('canvas', row);
  const parsed = canvasDocument(row, media, materials, evidence);
  const { batches, declared, retained } = canvasBatches(
    row,
    parsed.nodes,
    media,
    materials,
    history,
    evidence,
  );
  const states = unique(row.nodeStates, (state) => state.nodeId, row.id);
  const nodes = [...parsed.nodes].map(([nodeId, nodeType]) => {
    const state = states.get(nodeId);
    states.delete(nodeId);
    const selected = state?.currentResultId ?? null;
    if (selected !== null && declared.get(selected) !== nodeId)
      return invalid(row.id, 'CANVAS_CURRENT_RESULT_BINDING');
    return {
      nodeId,
      nodeType,
      outputVersion: state?.outputVersion ?? 0,
      currentResultId: selected === null ? null : (retained.get(selected)?.id ?? null),
    };
  });
  if (states.size > 0) return invalid(row.id, 'CANVAS_STATE_NODE_MISSING');
  const inputs = parsed.inputs.map((input, positionOrder) => {
    if (input.selection.assetId !== undefined)
      evidence.references.push({
        ownerId: row.ownerId,
        context: { type: 'canvas', id: id.id },
        positionId: input.positionId,
        assetIds: [input.selection.assetId],
      });
    return {
      nodeId: input.nodeId,
      positionId: input.positionId,
      positionOrder,
      assetId: input.selection.assetId ?? null,
      materialId: input.selection.materialId ?? null,
    };
  });
  return {
    ...id,
    ownerId: row.ownerId,
    projectId: project.id,
    title: row.title,
    document: parsed.document,
    revision: row.revision,
    sortOrder: row.sortOrder,
    createdAt: requiredTime(row.createdAt, row.id),
    updatedAt: requiredTime(row.updatedAt, row.id),
    archivedAt: row.archivedAt?.instant ?? null,
    nodes,
    inputs,
    batches,
  };
}

export function transformCanvases(
  input: SourceIndex,
  media: MigrationMedia,
  materials: readonly MigrationMaterial[],
  history: readonly MigrationHistory[],
  evidence: TransformEvidence,
) {
  const materialMap = new Map(materials.map((row) => [row.sourceId, row]));
  const historyMap = new Map(history.map((row) => [row.sourceId, row]));
  const projects = input
    .all('canvasProject')
    .map((row): MigrationCanvasProject => {
      input.owner(row.ownerId, row.id);
      return {
        ...identity('canvas-project', row),
        ownerId: row.ownerId,
        name: row.name,
        createdAt: requiredTime(row.createdAt, row.id),
        updatedAt: requiredTime(row.updatedAt, row.id),
        archivedAt: row.archivedAt?.instant ?? null,
      };
    })
    .sort((a, b) => orderedText(a.createdAt, b.createdAt) || orderedText(a.id, b.id));
  const byId = new Map(projects.map((row) => [row.sourceId, row]));
  const canvases = input
    .all('canvas')
    .map((row) => {
      const project = byId.get(row.projectId);
      if (!project || project.ownerId !== row.ownerId)
        return invalid(row.id, 'CANVAS_PROJECT_BINDING');
      return projectCanvas(row, project, media, materialMap, historyMap, evidence);
    })
    .sort((a, b) => orderedText(a.createdAt, b.createdAt) || orderedText(a.id, b.id));
  return { canvasProjects: projects, canvases };
}
