import {
  base64,
  boolean,
  choice,
  contentType,
  decodeJsonLine,
  entity,
  filename,
  flag,
  int,
  invalid,
  items,
  json,
  md5,
  maybe,
  named,
  number,
  object,
  optional,
  owned,
  plainText,
  positive,
  relativePath,
  sha256,
  text,
  uuid,
} from './input-primitives.ts';
import type { Reader } from './input-primitives.ts';
import { canvas, canvasProject, workbenchSession, workbenchShot } from './extract-canvas.ts';
import { dramaProject, style } from './extract-drama.ts';
import { link } from './extract-media.ts';
import {
  bindTime,
  completedTime,
  optionalTime,
  resultCompletionColumns,
  sourceTime,
} from './time.ts';
import type { LegacyCipher, LegacyFile } from './load-model.ts';

const user = object({
  ...entity,
  phone: maybe(text(64, 1)),
  wechatOpenid: maybe(text(128, 1)),
  nickname: plainText,
  displayId: maybe(text(128, 1)),
  avatar: maybe(link),
  isActive: boolean,
  disabledAt: optionalTime('users.disabled_at'),
  createdAt: sourceTime('users.created_at'),
  updatedAt: sourceTime('users.updated_at'),
});

const cipherEnvelope = object({
  format: choice('aes-256-gcm.v1'),
  nonce: base64(12, 12),
  ciphertext: base64(1, 64 * 1024),
  authTag: base64(16, 16),
  aad: maybe(base64(0, 4096)),
});
const encrypted: Reader<LegacyCipher> = (value, path) => {
  const { aad, ...cipher } = cipherEnvelope(value, path);
  return aad === null ? cipher : { ...cipher, aad };
};
const provider = object({
  ...owned,
  providerType: named(64),
  baseUrl: maybe(text(2048, 1)),
  enabled: boolean,
  defaultImageWatermark: flag,
  defaultVideoWatermark: flag,
  cipher: maybe(encrypted),
  createdAt: optionalTime('provider_configs.created_at'),
  updatedAt: optionalTime('provider_configs.updated_at'),
  lastTestedAt: optionalTime('provider_configs.last_tested_at'),
});
const storageObject = object({
  ...owned,
  relativePath,
  filename,
  contentType,
  sizeBytes: number(1, 1073741824, true),
  sha256: maybe(sha256),
  md5: maybe(md5),
  createdAt: sourceTime('storage_objects.created_at'),
  derived: flag,
});
const asset = object({
  ...owned,
  storageObjectId: maybe(uuid),
  deleted: flag,
  isFavorite: flag,
  isStarred: flag,
});

const materialGroup = object({
  ...owned,
  type: choice('AIGC', 'LivenessFace'),
  name: named(100),
  upstreamGroupId: named(256),
  createdAt: sourceTime('material_groups.created_at'),
  updatedAt: sourceTime('material_groups.updated_at'),
});
const material = object({
  ...owned,
  groupId: uuid,
  assetType: choice('image', 'video'),
  source: maybe(link),
  name: text(400, 0, 100),
  upstreamAssetId: named(256),
  upstreamStatus: choice('Active', 'Failed'),
  metadata: optional(json, {}),
  createdAt: sourceTime('materials.created_at'),
  updatedAt: sourceTime('materials.updated_at'),
});

const taskId: Reader<string> = (value, path) => {
  const key = text(128, 1)(value, path);
  return /^[a-zA-Z0-9_.:-]+$/.test(key) ? key : invalid(path);
};
const modelRef: Reader<string> = (value, path) => {
  const ref = text(270, 1)(value, path);
  const stablePrefix = 'onelink:model:';
  if (ref.startsWith(stablePrefix)) {
    uuid(ref.slice(stablePrefix.length), path);
    return ref;
  }
  const legacy = /^onelink:(?:chat|image|video|voice|music):(.+)$/s.exec(ref);
  if (!legacy || Buffer.byteLength(legacy[1]!) > 256 || /[\u0000-\u001f\u007f]/.test(ref))
    return invalid(path);
  return ref;
};
const source = object({
  domain: choice(
    'canvas',
    'drama_subject',
    'drama_shot',
    'drama_composition',
    'workbench',
    'standalone',
  ),
  deleted: flag,
  projectId: maybe(uuid),
  contextId: maybe(uuid),
  nodeId: maybe(text(128, 1)),
  sessionId: maybe(uuid),
  shotId: maybe(uuid),
  name: plainText,
  projectName: plainText,
  sessionName: plainText,
  shotName: plainText,
});

const readResult = object({
  ...owned,
  source,
  businessTaskId: taskId,
  outputIndex: int,
  outputKind: choice('generation', 'edit', 'export', 'unknown'),
  mediaType: choice('image', 'video', 'audio', 'text'),
  state: choice('succeeded', 'failed', 'pending', 'cancelled', 'unknown'),
  deleted: flag,
  assetId: maybe(uuid),
  inputAssetIds: items(uuid),
  modelRef: maybe(modelRef),
  completedAt: completedTime,
  displayName: maybe(filename),
  displayPrompt: maybe(text()),
  transcript: maybe(text()),
  width: maybe(positive),
  height: maybe(positive),
  durationSeconds: maybe(number(0)),
});

type ExtractResult = Omit<ReturnType<typeof readResult>, 'inputAssetIds' | 'modelRef'> & {
  readonly inputAssetIds?: readonly string[];
  readonly modelRef?: string;
};

const result: Reader<ExtractResult> = (value, path) => {
  const { inputAssetIds, modelRef, ...input } = readResult(value, path);
  bindTime(input.completedAt, resultCompletionColumns[input.source.domain], path + '.completedAt');
  // Empty additions must keep the same source and history digests as v1 snapshots.
  return {
    ...input,
    ...(inputAssetIds.length ? { inputAssetIds: [...new Set(inputAssetIds)] } : {}),
    ...(modelRef === null ? {} : { modelRef }),
  };
};

const readers = {
  user,
  provider,
  storageObject,
  asset,
  style,
  dramaProject,
  materialGroup,
  material,
  canvasProject,
  canvas,
  workbenchSession,
  workbenchShot,
  result,
};
type Kind = keyof typeof readers;
export type LegacyRecord = {
  [K in Kind]: {
    readonly version: 1;
    readonly kind: K;
    readonly data: ReturnType<(typeof readers)[K]>;
  };
}[Kind];
export type LegacyData<K extends Kind> = Extract<LegacyRecord, { kind: K }>['data'];

const row = object({ version: choice(1), kind: text(40, 1), data: (value) => value });

/** Each aggregate file uses this same closed, versioned JSONL envelope. */
export function parseLegacyJsonl(input: string): LegacyRecord[] {
  if (input.length === 0) return [];
  const lines = input.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines.map((line, index) => {
    const path = `line ${index + 1}`;
    const parsed = row(decodeJsonLine(line, path), path);
    if (!Object.hasOwn(readers, parsed.kind)) return invalid(path, 'UNKNOWN_RECORD_KIND');
    const kind = parsed.kind as Kind;
    const data = readers[kind](parsed.data, `${path}.${kind}`);
    return { version: 1, kind, data } as LegacyRecord;
  });
}
export const readLegacyFile: Reader<LegacyFile> = object({
  relativePath,
  sizeBytes: number(0, Number.MAX_SAFE_INTEGER, true),
  sha256,
  md5,
});
