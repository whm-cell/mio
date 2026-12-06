import type { ParseResult, ValidationIssue } from '../prompts/contracts.ts';

export type FieldPath = readonly (string | number)[];

function structureObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function exactFields(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return (
    structureObject(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

type StructureIssueCode =
  | 'STRUCTURE_OBJECT_INVALID'
  | 'STRUCTURE_EPISODES_INVALID'
  | 'STRUCTURE_FIELD_REQUIRED'
  | 'STRUCTURE_FIELD_UNEXPECTED'
  | 'STRUCTURE_EPISODE_NUMBER_INVALID'
  | 'STRUCTURE_TITLE_INVALID'
  | 'STRUCTURE_TEXT_INVALID'
  | 'STRUCTURE_PLOT_POINTS_INVALID'
  | 'STRUCTURE_CLIFFHANGER_INVALID'
  | 'STRUCTURE_SUBJECT_LIST_INVALID'
  | 'STRUCTURE_SUBJECT_UNKNOWN'
  | 'STRUCTURE_SUBJECT_DUPLICATE'
  | 'STRUCTURE_END_PART_INVALID';

const MAX_STRUCTURE_ISSUES = 20;

export function structureIssues(issues: ValidationIssue[], path: FieldPath, label: string) {
  const report = (
    field: FieldPath,
    code: StructureIssueCode,
    message: string,
    legalCandidates?: readonly string[],
  ): void => {
    if (issues.length >= MAX_STRUCTURE_ISSUES) return;
    issues.push({
      path: [...path, ...field],
      code,
      message: label + message,
      ...(legalCandidates === undefined ? {} : { legalCandidates }),
    });
  };
  return {
    get full() {
      return issues.length >= MAX_STRUCTURE_ISSUES;
    },
    report,
    checkFields(
      value: unknown,
      keys: readonly string[],
      subjectNames?: Readonly<Partial<Record<string, ReadonlySet<string>>>>,
    ): value is Record<string, unknown> {
      if (!structureObject(value)) {
        report([], 'STRUCTURE_OBJECT_INVALID', '必须是 JSON 对象。');
        return false;
      }
      for (const key of keys) {
        if (!Object.hasOwn(value, key)) {
          const legal = subjectNames?.[key];
          report(
            [key],
            'STRUCTURE_FIELD_REQUIRED',
            `缺少 ${key} 字段，请补齐。`,
            legal === undefined ? undefined : [...legal],
          );
        }
      }
      if (issues.length < MAX_STRUCTURE_ISSUES) {
        for (const key of Object.keys(value)) {
          if (issues.length >= MAX_STRUCTURE_ISSUES) break;
          if (!keys.includes(key))
            report([key], 'STRUCTURE_FIELD_UNEXPECTED', '有额外字段，请删除标记字段。');
        }
      }
      return true;
    },
  };
}

export function modelText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    !value.includes('\u0000') &&
    Buffer.byteLength(value) <= maxBytes
  );
}

export function invalidStructure(path: FieldPath, message: string): ParseResult<never> {
  return {
    ok: false,
    issues: [
      {
        path,
        code: 'STRUCTURE_INVALID',
        message,
      },
    ],
  };
}
