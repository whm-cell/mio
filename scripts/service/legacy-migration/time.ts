import { choice, invalid, maybe, nullable, object, text } from './input-primitives.ts';
import type { Reader } from './input-primitives.ts';

const declaredTime = object({
  column: text(128, 1),
  writer: choice('offset', 'utc-naive', 'shanghai-naive', 'unknown'),
  value: nullable(text(40, 1)),
});

const iso = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})?$/;
const sourceColumn = /^[a-z_][a-z_0-9]*(?:\.[a-z_][a-z_0-9]*){0,2}$/;
const completionColumn =
  /(?:^|\.)(?:completed_at|finished_at|rendered_at|succeeded_at|settled_at|exported_at)$/;

export type LegacyTime = ReturnType<typeof declaredTime> & { readonly instant: string | null };

function instant(value: string, writer: Exclude<LegacyTime['writer'], 'unknown'>, path: string) {
  const parsed = iso.exec(value);
  const local = parsed?.[1];
  const suppliedOffset = parsed?.[3];
  if (
    !local ||
    local.startsWith('0000') ||
    (writer === 'offset') !== (suppliedOffset !== undefined)
  )
    return invalid(path, 'INVALID_TIMESTAMP');
  const localDate = new Date(local + 'Z');
  if (Number.isNaN(+localDate) || localDate.toISOString().slice(0, 19) !== local)
    return invalid(path, 'INVALID_TIMESTAMP');
  // The source application is newer than the last Shanghai daylight-saving transition.
  if (writer === 'shanghai-naive' && local < '1992') return invalid(path, 'INVALID_TIMESTAMP');
  const offset = suppliedOffset ?? (writer === 'shanghai-naive' ? '+08:00' : 'Z');
  const utc = new Date(local + offset);
  if (Number.isNaN(+utc)) return invalid(path, 'INVALID_TIMESTAMP');
  const normalized = utc.toISOString();
  if (normalized.length !== 24 || normalized.startsWith('0000'))
    return invalid(path, 'INVALID_TIMESTAMP');
  return normalized.slice(0, 19) + '.' + (parsed?.[2] ?? '').padEnd(6, '0') + 'Z';
}

/**
 * Raw database columns have mixed writers even within one table. The exporter identifies
 * the verified writer for each occurrence. An offset is literal; UTC-naive denotes a
 * confirmed UTC writer; Shanghai-naive denotes a confirmed UTC+8 session/local writer.
 */
const time: Reader<LegacyTime> = (value, path) => {
  const input = declaredTime(value, path);
  if (!sourceColumn.test(input.column)) return invalid(path, 'INVALID_SOURCE_COLUMN');
  if (input.writer === 'unknown') {
    if (input.value !== null) return invalid(path, 'UNVERIFIED_TIMESTAMP');
    return { ...input, instant: null };
  }
  if (input.value === null) return invalid(path, 'INVALID_TIMESTAMP');
  return { ...input, instant: instant(input.value, input.writer, path) };
};

/** Output completion uses a verified terminal-write column; audit of that writer belongs to Extract. */
const terminalTime: Reader<LegacyTime> = (value, path) => {
  const input = time(value, path);
  if (input.instant !== null && !completionColumn.test(input.column))
    return invalid(path, 'UNVERIFIED_COMPLETION_COLUMN');
  return input;
};

export const completedTime = maybe(terminalTime);
/**
 * Qualified names below and at each JSONL field are v1 exporter roles. Extract only
 * declares one after verifying the corresponding old column and writer definition.
 */
export function bindTime(input: LegacyTime | null, columns: readonly string[], path: string): void {
  if (input !== null && !columns.includes(input.column)) invalid(path, 'TIMESTAMP_SOURCE_MISMATCH');
}

export function sourceTime(...columns: readonly string[]): Reader<LegacyTime> {
  return (value, path) => {
    const input = time(value, path);
    bindTime(input, columns, path);
    return input;
  };
}

export const optionalTime = (...columns: readonly string[]) => maybe(sourceTime(...columns));

export const resultCompletionColumns = {
  canvas: ['canvas_outputs.completed_at', 'canvas_outputs.finished_at'],
  drama_subject: ['subject_outputs.completed_at', 'subject_outputs.finished_at'],
  drama_shot: ['shot_outputs.completed_at', 'shot_outputs.finished_at'],
  drama_composition: [
    'composition_renders.completed_at',
    'composition_renders.rendered_at',
    'composition_renders.exported_at',
  ],
  workbench: ['creation_outputs.completed_at', 'creation_outputs.finished_at'],
  standalone: [
    'asset_outputs.completed_at',
    'asset_outputs.finished_at',
    'asset_outputs.exported_at',
  ],
} as const;

/**
 * Project/workbench/canvas timestamps, object creation, auth/provider/material rows,
 * immutable script history, uploaded sources, candidate and batch creation retain the
 * audited source column. This is not completion time. PostgreSQL's required business
 * timestamps cannot be resolved from the import clock.
 */
export function requiredTime(value: LegacyTime | null, path: string): string {
  return value?.instant ?? invalid(path, 'REQUIRED_TIMESTAMP_UNKNOWN');
}
