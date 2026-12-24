import { isNodeId } from '../../../src/canvas/document.ts';
import {
  array,
  boolean,
  choice,
  entity,
  flag,
  int,
  invalid,
  items,
  json,
  maybe,
  named,
  number,
  object,
  owned,
  plainText,
  revision,
  text,
  uuid,
} from './input-primitives.ts';
import type { Reader } from './input-primitives.ts';
import { link } from './extract-media.ts';
import { optionalTime, sourceTime } from './time.ts';

const nodeId: Reader<string> = (value, path) => {
  const name = text(128, 1)(value, path);
  if (!isNodeId(name)) return invalid(path);
  return name;
};
const attachmentPathStep: Reader<string | number> = (value, path) => {
  if (typeof value === 'number') return int(value, path);
  const key = text(128, 1)(value, path);
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(key) ||
    ['constructor', 'prototype', 'assetId', 'materialId'].includes(key)
  )
    return invalid(path);
  return key;
};

const rawAttachment = object({
  nodeId,
  path: items(attachmentPathStep),
  asset: maybe(link),
  materialId: maybe(uuid),
});
const attachment: Reader<ReturnType<typeof rawAttachment>> = (value, path) => {
  const record = rawAttachment(value, path);
  if ((record.asset === null) === (record.materialId === null)) return invalid(path);
  return record;
};

const rawOutput = object({
  ...entity,
  outputIndex: int,
  text: maybe(text()),
  asset: maybe(link),
  materialId: maybe(uuid),
  transcript: maybe(text()),
});
const output: Reader<ReturnType<typeof rawOutput>> = (value, path) => {
  const record = rawOutput(value, path);
  if ([record.text, record.asset, record.materialId].filter((entry) => entry !== null).length !== 1)
    return invalid(path);
  return record;
};

const record = object({
  id: nodeId,
  type: choice('free-canvas-node', 'canvasGroup'),
  x: number(),
  y: number(),
  props: json,
});
const binding = object({
  id: named(128),
  fromId: nodeId,
  toId: nodeId,
  role: choice('prompt', 'reference', 'material'),
  order: int,
  enabled: boolean,
});
const engineVersion: Reader<string> = (value, path) => {
  const version = text(14, 1)(value, path);
  if (!/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version)) return invalid(path);
  return version;
};

export const canvasProject = object({
  ...owned,
  name: named(100),
  archivedAt: optionalTime('projects.archived_at'),
  createdAt: sourceTime('projects.created_at'),
  updatedAt: sourceTime('projects.updated_at'),
});
export const canvas = object({
  ...owned,
  projectId: uuid,
  title: named(100),
  revision,
  sortOrder: maybe(int),
  archivedAt: optionalTime('canvas_documents.archived_at'),
  createdAt: sourceTime('canvas_documents.created_at'),
  updatedAt: sourceTime('canvas_documents.updated_at'),
  retiredDirectoryCount: maybe(int),
  isStarred: flag,
  document: object({
    engineVersion,
    records: array(record),
    businessBindings: items(binding),
    viewport: object({ x: number(), y: number(), zoom: number(Number.MIN_VALUE) }),
  }),
  attachments: items(attachment),
  batches: items(
    object({
      ...entity,
      nodeId,
      createdAt: sourceTime('canvas_node_batches.created_at'),
      usedInputs: items(object({ nodeId, resultId: uuid, outputVersion: int })),
      outputs: array(output),
    }),
  ),
  nodeStates: items(object({ nodeId, currentResultId: maybe(uuid), outputVersion: int })),
});
export const workbenchSession = object({
  ...owned,
  name: plainText,
  deleted: flag,
  createdAt: optionalTime('creation_sessions.created_at'),
});
export const workbenchShot = object({
  ...owned,
  sessionId: uuid,
  name: plainText,
  deleted: flag,
  createdAt: optionalTime('creation_shots.created_at'),
});

export type LegacyCanvas = ReturnType<typeof canvas>;
