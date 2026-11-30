import { HTTP_STATUS } from '@mio/foundation/http-status';
import { CanvasError } from './contracts.ts';

export const CANVAS_SAVE_BODY_LIMIT = 8388608;

type Role = 'prompt' | 'material' | 'reference';
type ReferenceInput = { sourceId: string; slot: number };
type Props = {
  [key: string]: unknown;
  nodeType?: string;
  parentId?: string;
  referenceInputs?: ReferenceInput[];
  textSourceIds?: string[];
  imageSourceIds?: string[];
  videoSourceIds?: string[];
  audioSourceIds?: string[];
};
type CanvasRecord = {
  id: string;
  type: 'free-canvas-node' | 'canvasGroup';
  x: number;
  y: number;
  props: Props;
};
type BindingTuple = { fromId: string; toId: string; role: Role };

const nodeFields = [
  'nodeType',
  'label',
  'sequence',
  'prompt',
  'content',
  'model',
  'promptSnapshot',
  'generationMode',
  'ratio',
  'resolution',
  'textFlow',
  'count',
  'parentId',
  'assetId',
  'referenceInputs',
  'textSourceIds',
  'imageSourceIds',
  'videoSourceIds',
  'audioSourceIds',
] as const;
const groupFields = ['label', 'sequence', 'parentId', 'groupWidth', 'groupHeight', 'stacked'];
const sourceFields = [
  'textSourceIds',
  'imageSourceIds',
  'videoSourceIds',
  'audioSourceIds',
] as const;

function invalid(): never {
  throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'DOCUMENT_INVALID');
}

function tooLarge(): never {
  throw new CanvasError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'DOCUMENT_TOO_LARGE');
}

function object(value: unknown, allowed: readonly string[], required: readonly string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (
      typeof key !== 'string' ||
      !allowed.includes(key) ||
      !descriptor.enumerable ||
      !Object.hasOwn(descriptor, 'value')
    )
      invalid();
  }
  if (required.some((key) => !Object.hasOwn(value, key))) invalid();
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\u0000')) invalid();
  return value;
}

function identifier(value: unknown, maxBytes = 255): string {
  const id = text(value);
  if (!id || Buffer.byteLength(id) > maxBytes || /[\u0000-\u001f\u007f-\u009f]/u.test(id))
    invalid();
  return id;
}

function finite(value: unknown, positive = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || (positive && value <= 0)) invalid();
  return value;
}

function integer(value: unknown, minimum: number): number {
  const number = finite(value);
  if (!Number.isSafeInteger(number) || number < minimum) invalid();
  return number;
}

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') invalid();
  return value;
}

function inputs(value: unknown, budget: { positions: number }): unknown[] {
  if (!Array.isArray(value)) invalid();
  budget.positions += value.length;
  if (budget.positions > 100000) tooLarge();
  return value;
}

function references(value: unknown, budget: { positions: number }): ReferenceInput[] {
  const result: ReferenceInput[] = [];
  const seen = new Set<string>();
  for (const entry of inputs(value, budget)) {
    const input = object(entry, ['sourceId', 'slot'], ['sourceId', 'slot']);
    const sourceId = identifier(input.sourceId);
    const slot = integer(input.slot, 0);
    const key = JSON.stringify([sourceId, slot]);
    if (seen.has(key)) invalid();
    seen.add(key);
    result.push({ sourceId, slot });
  }
  return result;
}

function sourceIds(value: unknown, budget: { positions: number }): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of inputs(value, budget)) {
    const id = identifier(entry);
    if (seen.has(id)) invalid();
    seen.add(id);
    result.push(id);
  }
  return result;
}

function properties(value: unknown, group: boolean, budget: { positions: number }): Props {
  const fields = group ? groupFields : nodeFields;
  const input = object(value, fields, group ? [] : ['nodeType']);
  const props: Props = {};
  for (const key of fields) {
    if (!Object.hasOwn(input, key)) continue;
    const value = input[key];
    switch (key) {
      case 'nodeType': {
        const nodeType = text(value);
        if (!['text', 'image', 'video', 'audio'].includes(nodeType)) invalid();
        props.nodeType = nodeType;
        break;
      }
      case 'sequence':
        props[key] = integer(value, 0);
        break;
      case 'count':
        props[key] = integer(value, 1);
        break;
      case 'groupWidth':
      case 'groupHeight':
        props[key] = finite(value, true);
        break;
      case 'stacked':
        props[key] = boolean(value);
        break;
      case 'textFlow':
        props[key] = typeof value === 'boolean' ? value : text(value);
        break;
      case 'parentId':
        props.parentId = identifier(value);
        break;
      case 'assetId':
        if (value !== '') invalid();
        props.assetId = '';
        break;
      case 'referenceInputs':
        props.referenceInputs = references(value, budget);
        break;
      case 'textSourceIds':
      case 'imageSourceIds':
      case 'videoSourceIds':
      case 'audioSourceIds':
        props[key] = sourceIds(value, budget);
        break;
      default:
        props[key] = text(value);
    }
  }
  return props;
}

function records(value: unknown): CanvasRecord[] {
  if (!Array.isArray(value)) invalid();
  if (value.length > 20000) tooLarge();
  const result: CanvasRecord[] = [];
  const ids = new Set<string>();
  const budget = { positions: 0 };
  for (const entry of value) {
    const input = object(
      entry,
      ['id', 'type', 'x', 'y', 'props'],
      ['id', 'type', 'x', 'y', 'props'],
    );
    const id = identifier(input.id);
    if (ids.has(id)) invalid();
    ids.add(id);
    const type = input.type;
    if (type !== 'free-canvas-node' && type !== 'canvasGroup') invalid();
    result.push({
      id,
      type,
      x: finite(input.x),
      y: finite(input.y),
      props: properties(input.props, type === 'canvasGroup', budget),
    });
  }
  return result;
}

// Both graph walks use an indexed queue, so flat documents can contain deep chains.
function acyclic(outgoing: number[][], incoming: number[]) {
  const queue: number[] = [];
  for (let index = 0; index < incoming.length; index++) {
    if (incoming[index] === 0) queue.push(index);
  }
  for (let head = 0; head < queue.length; head++) {
    for (const target of outgoing[queue[head]!]!) {
      incoming[target] = incoming[target]! - 1;
      if (incoming[target] === 0) queue.push(target);
    }
  }
  if (queue.length !== incoming.length) invalid();
}

function deriveBindings(records: CanvasRecord[]): BindingTuple[] {
  const indices = new Map(records.map((record, index) => [record.id, index]));
  const parents: number[][] = Array.from({ length: records.length }, () => []);
  const inputs: number[][] = Array.from({ length: records.length }, () => []);
  const parentCounts = Array<number>(records.length).fill(0);
  const inputCounts = Array<number>(records.length).fill(0);
  const tuples: BindingTuple[] = [];
  const seen = new Set<string>();

  function addInput(
    sourceId: string,
    target: CanvasRecord,
    targetIndex: number,
    reference: boolean,
  ) {
    const sourceIndex = indices.get(sourceId);
    if (sourceIndex === undefined || sourceIndex === targetIndex) invalid();
    const source = records[sourceIndex]!;
    if (source.type === 'canvasGroup' || target.type === 'canvasGroup') invalid();
    inputs[sourceIndex]!.push(targetIndex);
    inputCounts[targetIndex] = inputCounts[targetIndex]! + 1;
    const role = reference ? 'reference' : source.props.nodeType === 'text' ? 'prompt' : 'material';
    // Encode tuples, rather than joining IDs that may themselves contain delimiters.
    const key = JSON.stringify([sourceId, target.id, role]);
    if (!seen.has(key)) {
      seen.add(key);
      tuples.push({ fromId: sourceId, toId: target.id, role });
    }
  }

  for (const [index, record] of records.entries()) {
    if (record.props.parentId !== undefined) {
      const parent = indices.get(record.props.parentId);
      if (parent === undefined || parent === index || records[parent]!.type !== 'canvasGroup')
        invalid();
      parents[parent]!.push(index);
      parentCounts[index] = 1;
    }
    for (const reference of record.props.referenceInputs ?? []) {
      addInput(reference.sourceId, record, index, true);
    }
    for (const field of sourceFields) {
      for (const sourceId of record.props[field] ?? []) addInput(sourceId, record, index, false);
    }
  }
  acyclic(parents, parentCounts);
  acyclic(inputs, inputCounts);
  return tuples;
}

function bindings(value: unknown, expected: BindingTuple[]) {
  if (!Array.isArray(value) || value.length !== expected.length) invalid();
  const result = [];
  const ids = new Set<string>();
  const fields = ['id', 'fromId', 'toId', 'role', 'order', 'enabled'];
  for (const [index, entry] of value.entries()) {
    const input = object(entry, fields, fields);
    const id = identifier(input.id, 1024);
    const fromId = identifier(input.fromId);
    const toId = identifier(input.toId);
    const tuple = expected[index]!;
    if (
      ids.has(id) ||
      fromId !== tuple.fromId ||
      toId !== tuple.toId ||
      input.role !== tuple.role ||
      integer(input.order, 0) !== index ||
      input.enabled !== true
    )
      invalid();
    ids.add(id);
    result.push({ id, fromId, toId, role: tuple.role, order: index, enabled: true });
  }
  return result;
}

/** Validate and freeze an editable document without accepting result or media authority. */
export function canvasDocument(value: unknown): string {
  const required = ['schemaVersion', 'records', 'businessBindings', 'viewport'];
  const input = object(value, [...required, 'engine', 'engineVersion'], required);
  if (input.schemaVersion !== 1) invalid();
  const parsedRecords = records(input.records);
  const parsedBindings = bindings(input.businessBindings, deriveBindings(parsedRecords));
  const viewport = object(input.viewport, ['x', 'y', 'zoom'], ['x', 'y', 'zoom']);
  const output: Record<string, unknown> = {
    schemaVersion: 1,
    records: parsedRecords,
    businessBindings: parsedBindings,
    viewport: { x: finite(viewport.x), y: finite(viewport.y), zoom: finite(viewport.zoom, true) },
  };
  if (Object.hasOwn(input, 'engine')) output.engine = text(input.engine);
  if (Object.hasOwn(input, 'engineVersion')) output.engineVersion = text(input.engineVersion);
  return JSON.stringify(output);
}
