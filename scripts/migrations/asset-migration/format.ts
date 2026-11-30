import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

export const ASSET_MIGRATION_FORMAT_VERSION = 1 as const;

const SOURCE_STATES = ['active', 'soft-deleted', 'recycled', 'retired'] as const;
const MEDIA_TYPES = ['image', 'video', 'audio'] as const;
const FORBIDDEN_KEYS = new Set([
  'apikey',
  'api_key',
  'credential',
  'credentials',
  'encryptionkey',
  'encryption_key',
  'mobile',
  'openid',
  'password',
  'passwordhash',
  'password_hash',
  'phone',
  'phonenumber',
  'phone_number',
  'secret',
  'secretkey',
  'secret_key',
  'wechatopenid',
  'wechat_openid',
]);

export type SourceState = (typeof SOURCE_STATES)[number];
export type MigrationMediaType = (typeof MEDIA_TYPES)[number];

interface CommonMedia {
  formatVersion: typeof ASSET_MIGRATION_FORMAT_VERSION;
  sourceId: string;
  ownerId: string;
  objectId: string;
  path: string;
  filename: string;
  contentType: string;
  sourceState: SourceState;
  expectedSha256?: string;
}

export interface MediaReferenceRecord extends CommonMedia {
  kind: 'media-reference';
  consumerKind: string;
  resourceId: string;
  positionKey: string;
}

export interface GeneratedOutputRecord extends CommonMedia {
  kind: 'generated-output';
  sourceState: 'active';
  sourceDomain: string;
  dedupeKey: string;
  businessTaskId: string;
  outputIndex: number;
  completedAt: string | null;
  displayName: string;
  mediaType: MigrationMediaType;
  sourceSnapshot: Record<string, unknown>;
}

export interface GeneratedTombstoneRecord {
  formatVersion: typeof ASSET_MIGRATION_FORMAT_VERSION;
  kind: 'generated-tombstone';
  sourceId: string;
  dedupeKey: string;
  ownerId: string;
  deletedAt: string;
}

export interface DeferredRecord {
  formatVersion: typeof ASSET_MIGRATION_FORMAT_VERSION;
  kind: 'deferred';
  sourceId: string;
  domain: string;
  reason: string;
}

export type MigrationRecord =
  MediaReferenceRecord | GeneratedOutputRecord | GeneratedTombstoneRecord | DeferredRecord;

export interface LoadedSnapshot {
  records: MigrationRecord[];
  fingerprint: string;
  lineCount: number;
}

export class SnapshotFormatError extends Error {
  readonly line: number;

  constructor(line: number, message: string) {
    super(`SNAPSHOT_LINE_${line}: ${message}`);
    this.name = 'SnapshotFormatError';
    this.line = line;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  line: number,
): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length)
    throw new SnapshotFormatError(line, `unknown fields: ${unknown.sort().join(',')}`);
  const missing = required.filter((key) => !(key in value));
  if (missing.length)
    throw new SnapshotFormatError(line, `missing fields: ${missing.sort().join(',')}`);
}

function text(value: unknown, field: string, line: number, maximum = 2048): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum)
    throw new SnapshotFormatError(
      line,
      `${field} must be a non-empty string of at most ${maximum} characters`,
    );
  return value;
}

function optionalText(
  value: unknown,
  field: string,
  line: number,
  maximum = 2048,
): string | undefined {
  return value === undefined ? undefined : text(value, field, line, maximum);
}

function sourceState(value: unknown, line: number, activeOnly = false): SourceState {
  if (activeOnly && value !== 'active')
    throw new SnapshotFormatError(
      line,
      'generated-output.sourceState must be active; deleted outputs belong in generated-tombstone',
    );
  if (typeof value !== 'string' || !SOURCE_STATES.includes(value as SourceState))
    throw new SnapshotFormatError(line, `sourceState must be one of ${SOURCE_STATES.join(', ')}`);
  return value as SourceState;
}

function isoTime(value: unknown, field: string, line: number, nullable: boolean): string | null {
  if (value === null && nullable) return null;
  const match =
    typeof value === 'string'
      ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(
          value,
        )
      : null;
  if (!match)
    throw new SnapshotFormatError(
      line,
      `${field} must be an ISO8601 timestamp with an offset${nullable ? ' or null' : ''}`,
    );
  const year = Number(match[1]),
    month = Number(match[2]),
    day = Number(match[3]),
    hour = Number(match[4]),
    minute = Number(match[5]),
    second = Number(match[6]),
    offsetHour = match[8] === undefined ? 0 : Number(match[8]),
    offsetMinute = match[9] === undefined ? 0 : Number(match[9]);
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  )
    throw new SnapshotFormatError(line, `${field} is not a real timestamp`);
  const parsed = new Date(value as string);
  if (Number.isNaN(parsed.valueOf()))
    throw new SnapshotFormatError(line, `${field} is not a real timestamp`);
  return parsed.toISOString();
}

function relativePath(value: unknown, line: number): string {
  const path = text(value, 'path', line);
  if (path.includes('\\')) throw new SnapshotFormatError(line, 'path must use forward slashes');
  if (
    path.startsWith('/') ||
    path.endsWith('/') ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw new SnapshotFormatError(line, 'path must be a normalized relative file path');
  return path;
}

function sha256(value: unknown, field: string, line: number): string {
  const digest = text(value, field, line, 64);
  if (!/^[0-9a-f]{64}$/.test(digest))
    throw new SnapshotFormatError(line, `${field} must be lowercase SHA-256`);
  return digest;
}

function assertNoSensitiveKeys(value: unknown, location: string, line: number): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSensitiveKeys(item, `${location}[${index}]`, line));
    return;
  }
  if (!isObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key.replaceAll('-', '_').toLowerCase()))
      throw new SnapshotFormatError(
        line,
        `${location}.${key} is forbidden in a normalized snapshot`,
      );
    assertNoSensitiveKeys(child, `${location}.${key}`, line);
  }
}

function parseMedia(value: Record<string, unknown>, line: number): CommonMedia {
  const formatVersion = value.formatVersion;
  if (formatVersion !== ASSET_MIGRATION_FORMAT_VERSION)
    throw new SnapshotFormatError(line, `formatVersion must be ${ASSET_MIGRATION_FORMAT_VERSION}`);
  const expectedSha256 = optionalText(value.expectedSha256, 'expectedSha256', line, 64);
  if (expectedSha256 !== undefined) sha256(expectedSha256, 'expectedSha256', line);
  return {
    formatVersion: ASSET_MIGRATION_FORMAT_VERSION,
    sourceId: text(value.sourceId, 'sourceId', line),
    ownerId: text(value.ownerId, 'ownerId', line),
    objectId: text(value.objectId, 'objectId', line),
    path: relativePath(value.path, line),
    filename: text(value.filename, 'filename', line, 512),
    contentType: text(value.contentType, 'contentType', line, 255),
    sourceState: sourceState(value.sourceState, line, value.kind === 'generated-output'),
    ...(expectedSha256 === undefined ? {} : { expectedSha256 }),
  };
}

function parseRecord(value: unknown, line: number): MigrationRecord {
  if (!isObject(value)) throw new SnapshotFormatError(line, 'record must be a JSON object');
  assertNoSensitiveKeys(value, 'record', line);
  if (value.formatVersion !== ASSET_MIGRATION_FORMAT_VERSION)
    throw new SnapshotFormatError(line, `formatVersion must be ${ASSET_MIGRATION_FORMAT_VERSION}`);
  if (value.kind === 'media-reference') {
    requiredKeys(
      value,
      [
        'formatVersion',
        'kind',
        'sourceId',
        'ownerId',
        'objectId',
        'path',
        'filename',
        'contentType',
        'sourceState',
        'consumerKind',
        'resourceId',
        'positionKey',
        'expectedSha256',
      ],
      [
        'formatVersion',
        'kind',
        'sourceId',
        'ownerId',
        'objectId',
        'path',
        'filename',
        'contentType',
        'sourceState',
        'consumerKind',
        'resourceId',
        'positionKey',
      ],
      line,
    );
    return {
      ...parseMedia(value, line),
      kind: 'media-reference',
      consumerKind: text(value.consumerKind, 'consumerKind', line, 128),
      resourceId: text(value.resourceId, 'resourceId', line),
      positionKey: text(value.positionKey, 'positionKey', line),
    };
  }
  if (value.kind === 'generated-output') {
    requiredKeys(
      value,
      [
        'formatVersion',
        'kind',
        'sourceId',
        'ownerId',
        'objectId',
        'path',
        'filename',
        'contentType',
        'sourceState',
        'sourceDomain',
        'dedupeKey',
        'businessTaskId',
        'outputIndex',
        'completedAt',
        'displayName',
        'mediaType',
        'sourceSnapshot',
        'expectedSha256',
      ],
      [
        'formatVersion',
        'kind',
        'sourceId',
        'ownerId',
        'objectId',
        'path',
        'filename',
        'contentType',
        'sourceState',
        'sourceDomain',
        'dedupeKey',
        'businessTaskId',
        'outputIndex',
        'completedAt',
        'displayName',
        'mediaType',
        'sourceSnapshot',
      ],
      line,
    );
    const businessTaskId = text(value.businessTaskId, 'businessTaskId', line, 36);
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        businessTaskId,
      )
    )
      throw new SnapshotFormatError(line, 'businessTaskId must be a UUID');
    if (!Number.isSafeInteger(value.outputIndex) || Number(value.outputIndex) < 0)
      throw new SnapshotFormatError(line, 'outputIndex must be a non-negative integer');
    if (
      typeof value.mediaType !== 'string' ||
      !MEDIA_TYPES.includes(value.mediaType as MigrationMediaType)
    )
      throw new SnapshotFormatError(line, 'mediaType must be image, video, or audio');
    if (!isObject(value.sourceSnapshot))
      throw new SnapshotFormatError(line, 'sourceSnapshot must be an object');
    return {
      ...parseMedia(value, line),
      kind: 'generated-output',
      sourceState: 'active',
      sourceDomain: text(value.sourceDomain, 'sourceDomain', line, 128),
      dedupeKey: text(value.dedupeKey, 'dedupeKey', line),
      businessTaskId: businessTaskId.toLowerCase(),
      outputIndex: Number(value.outputIndex),
      completedAt: isoTime(value.completedAt, 'completedAt', line, true),
      displayName: text(value.displayName, 'displayName', line, 512),
      mediaType: value.mediaType as MigrationMediaType,
      sourceSnapshot: value.sourceSnapshot,
    };
  }
  if (value.kind === 'generated-tombstone') {
    requiredKeys(
      value,
      ['formatVersion', 'kind', 'sourceId', 'dedupeKey', 'ownerId', 'deletedAt'],
      ['formatVersion', 'kind', 'sourceId', 'dedupeKey', 'ownerId', 'deletedAt'],
      line,
    );
    return {
      formatVersion: ASSET_MIGRATION_FORMAT_VERSION,
      kind: 'generated-tombstone',
      sourceId: text(value.sourceId, 'sourceId', line),
      dedupeKey: text(value.dedupeKey, 'dedupeKey', line),
      ownerId: text(value.ownerId, 'ownerId', line),
      deletedAt: isoTime(value.deletedAt, 'deletedAt', line, false)!,
    };
  }
  if (value.kind === 'deferred') {
    requiredKeys(
      value,
      ['formatVersion', 'kind', 'sourceId', 'domain', 'reason'],
      ['formatVersion', 'kind', 'sourceId', 'domain', 'reason'],
      line,
    );
    return {
      formatVersion: ASSET_MIGRATION_FORMAT_VERSION,
      kind: 'deferred',
      sourceId: text(value.sourceId, 'sourceId', line),
      domain: text(value.domain, 'domain', line, 128),
      reason: text(value.reason, 'reason', line),
    };
  }
  throw new SnapshotFormatError(
    line,
    'kind must be media-reference, generated-output, generated-tombstone, or deferred',
  );
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isObject(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

export function inputHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export async function loadSnapshot(path: string): Promise<LoadedSnapshot> {
  const records: MigrationRecord[] = [];
  const identities = new Set<string>();
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  let lineCount = 0;
  try {
    for await (const line of lines) {
      lineCount++;
      if (!line.trim()) continue;
      if (lineCount === 1 && line.startsWith('\uFEFF'))
        throw new SnapshotFormatError(1, 'UTF-8 BOM is not supported');
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        throw new SnapshotFormatError(lineCount, 'invalid JSON');
      }
      const record = parseRecord(parsed, lineCount);
      const identity = `${record.kind}:${record.sourceId}`;
      if (identities.has(identity))
        throw new SnapshotFormatError(
          lineCount,
          `duplicate sourceId for ${record.kind}: ${record.sourceId}`,
        );
      identities.add(identity);
      records.push(record);
    }
  } finally {
    lines.close();
  }
  if (!records.length) throw new Error('SNAPSHOT_EMPTY');
  records.sort((left, right) => {
    const a = `${left.kind}\0${left.sourceId}`;
    const b = `${right.kind}\0${right.sourceId}`;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return { records, fingerprint: inputHash(records), lineCount };
}
