import type { ParseResult } from '../prompts/contracts.ts';

export type FieldPath = readonly (string | number)[];

export function exactFields(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

export function modelText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    !value.includes('\u0000') &&
    Buffer.byteLength(value) <= maxBytes
  );
}

export function invalidStructure(
  path: FieldPath,
  message: string,
  legalCandidates?: readonly string[],
): ParseResult<never> {
  return {
    ok: false,
    issues: [
      {
        path,
        code: 'STRUCTURE_INVALID',
        message,
        ...(legalCandidates === undefined ? {} : { legalCandidates }),
      },
    ],
  };
}
