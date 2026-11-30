import { createHash } from 'node:crypto';
import { isUuidV4 } from '@mio/foundation/identifiers';
import type { LegacyData, LegacyRecord } from './extract-format.ts';
import { invalid } from './input-primitives.ts';
import type {
  MigrationArchive,
  MigrationIdentity,
  MigrationIssue,
  MigrationReference,
} from './load-model.ts';

export function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function digest(value: unknown): string {
  return sha(
    JSON.stringify(value, (_key: string, entry: unknown) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return entry;
      const record = entry as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((name) => [name, record[name]]),
      );
    }),
  );
}

export function stableId(...parts: readonly (number | string)[]): string {
  const bytes = createHash('sha256')
    .update(JSON.stringify(['mio.legacy-migration.v1', ...parts]))
    .digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}
export function nativeId(kind: string, sourceId: string): string {
  return isUuidV4(sourceId) ? sourceId : stableId(kind, sourceId);
}

export function identity(
  kind: string,
  data: { readonly id: string },
  inputs?: unknown,
): MigrationIdentity {
  return {
    id: nativeId(kind, data.id),
    sourceId: data.id,
    sourceDigest: digest(inputs === undefined ? data : [data, inputs]),
  };
}

export function orderedText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function unique<T>(
  rows: readonly T[],
  keyOf: (row: T) => string,
  path: string,
): Map<string, T> {
  const index = new Map<string, T>();
  for (const row of rows) {
    const key = keyOf(row);
    if (index.has(key)) return invalid(path, 'DUPLICATE_SOURCE_IDENTITY');
    index.set(key, row);
  }
  return index;
}

type Kind = LegacyRecord['kind'];
export class SourceIndex {
  readonly rows = new Map<Kind, Map<string, LegacyRecord>>();
  constructor(records: readonly LegacyRecord[]) {
    for (const record of records) {
      let byId = this.rows.get(record.kind);
      if (!byId) this.rows.set(record.kind, (byId = new Map()));
      if (byId.has(record.data.id))
        invalid(`${record.kind} ${record.data.id}`, 'DUPLICATE_SOURCE_IDENTITY');
      byId.set(record.data.id, record);
    }
  }
  all<K extends Kind>(kind: K): LegacyData<K>[] {
    return [...(this.rows.get(kind)?.values() ?? [])]
      .map((row) => row.data as LegacyData<K>)
      .sort((left, right) => orderedText(left.id, right.id));
  }
  get<K extends Kind>(kind: K, id: string): LegacyData<K> | undefined {
    return this.rows.get(kind)?.get(id)?.data as LegacyData<K> | undefined;
  }
  owner(id: string, path: string): void {
    if (!this.get('user', id)) invalid(path, 'MISSING_OWNER');
  }
}

export interface TransformEvidence {
  readonly residuals: MigrationIssue[];
  readonly adjustments: MigrationIssue[];
  readonly archives: MigrationArchive[];
  readonly references: MigrationReference[];
}

export function archive(
  evidence: TransformEvidence,
  ownerId: string,
  scopeId: string,
  sourceId: string,
  kind: string,
  payload: Readonly<Record<string, unknown>>,
  assetIds: readonly string[] = [],
): string {
  const id = stableId('archive', kind, scopeId, sourceId);
  evidence.archives.push({
    id,
    sourceId,
    sourceDigest: digest([payload, assetIds]),
    ownerId,
    scopeId,
    kind,
    payload,
    assetIds,
  });
  return id;
}

export function issue(
  list: MigrationIssue[],
  code: string,
  sourceId: string,
  field?: string,
  sourceKind?: MigrationIssue['sourceKind'],
): void {
  list.push({
    code,
    sourceId,
    ...(sourceKind === undefined ? {} : { sourceKind }),
    ...(field === undefined ? {} : { field }),
  });
}
