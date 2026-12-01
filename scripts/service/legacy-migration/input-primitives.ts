import { parseTree, type Node, type ParseError } from 'jsonc-parser';

export type Reader<T> = (value: unknown, path: string) => T;
export type JsonValue = null | string | boolean | number | readonly JsonValue[] | JsonObject;
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

export function invalid(path: string, code = 'INVALID_FIELD'): never {
  throw new Error(`LEGACY_MIGRATION_${code} ${path}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function safeKey(value: string): boolean {
  return value !== '__proto__' && value !== 'constructor' && value !== 'prototype';
}
function validString(value: string): boolean {
  return value.isWellFormed() && !value.includes('\0');
}

interface Fields {
  [key: string]: Reader<unknown>;
}
type ReadFields<T extends Fields> = {
  readonly [K in keyof T]: ReturnType<T[K]>;
};

export function object<T extends Fields>(fields: T): Reader<ReadFields<T>> {
  const entries = Object.entries(fields);
  return (value, path) => {
    if (!isObject(value) || Object.keys(value).some((key) => !Object.hasOwn(fields, key)))
      return invalid(path);
    return Object.fromEntries(
      entries.map(([key, read]) => [
        key,
        read(Object.hasOwn(value, key) ? value[key] : undefined, `${path}.${key}`),
      ]),
    ) as ReadFields<T>;
  };
}

export function array<T>(read: Reader<T>): Reader<readonly T[]> {
  return (value, path) => {
    if (!Array.isArray(value)) return invalid(path);
    return value.map((item: unknown, index) => read(item, `${path}[${index}]`));
  };
}

export const optional =
  <T>(read: Reader<T>, fallback: NoInfer<T>): Reader<T> =>
  (value, path) =>
    value === undefined ? fallback : read(value, path);
export const nullable =
  <T>(read: Reader<T>): Reader<T | null> =>
  (value, path) =>
    value === null ? null : read(value, path);
export const maybe = <T>(read: Reader<T>): Reader<T | null> => optional(nullable(read), null);
export const items = <T>(read: Reader<T>): Reader<readonly T[]> => optional(array(read), []);

export function choice<const T extends readonly (string | number)[]>(
  ...choices: T
): Reader<T[number]> {
  return (value, path) =>
    choices.some((candidate) => candidate === value) ? (value as T[number]) : invalid(path);
}

export function text(
  maxBytes = 4 * 1024 * 1024,
  min = 0,
  maxCharacters = maxBytes,
): Reader<string> {
  return (value, path) => {
    if (
      typeof value !== 'string' ||
      !validString(value) ||
      Buffer.byteLength(value) > maxBytes ||
      value.trim().length < min ||
      (value.length > maxCharacters && Array.from(value).length > maxCharacters)
    )
      return invalid(path);
    return value;
  };
}
export const plainText = optional(text(), '');
export const named = (maximum: number): Reader<string> => text(maximum * 4, 1, maximum);

export const boolean: Reader<boolean> = (value, path) =>
  typeof value === 'boolean' ? value : invalid(path);
export const flag = optional(boolean, false);

export function number(min = -Infinity, max = Infinity, integer = false): Reader<number> {
  return (value, path) =>
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max &&
    (!integer || Number.isSafeInteger(value))
      ? value
      : invalid(path);
}

export const int = number(0, 2147483647, true);
export const positive = number(1, 2147483647, true);
export const revision = optional(positive, 1);

export const legacyUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const uuid: Reader<string> = (value, path) =>
  typeof value === 'string' && legacyUuid.test(value) ? value : invalid(path);

export const entity = { id: uuid } as const;
export const owned = { ...entity, ownerId: uuid } as const;

const hashOf = (size: number): Reader<string> => {
  const pattern = new RegExp(`^[0-9a-f]{${size}}$`);
  return (value, path) =>
    typeof value === 'string' && pattern.test(value) ? value : invalid(path);
};
export const sha256 = hashOf(64);
export const md5 = hashOf(32);

export const relativePath: Reader<string> = (value, path) => {
  const name = text(4096, 1)(value, path);
  if (
    /^[a-z]+:/i.test(name) ||
    /[\\\x00-\x1f\x7f]/u.test(name) ||
    name.split('/').some((part) => part === '' || part === '.' || part === '..')
  )
    return invalid(path);
  return name;
};

export const filename: Reader<string> = (value, path) => {
  const name = text(255, 1)(value, path);
  if (/[\\\\/\x00-\x1f\x7f]/u.test(name) || name === '.' || name === '..') return invalid(path);
  return name;
};

export const contentType: Reader<string> = (value, path) => {
  const name = text(127, 1)(value, path);
  if (!/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(name)) return invalid(path);
  return name;
};

export function base64(min: number, max: number): Reader<string> {
  return (value, path) => {
    const encoded = text(4 * Math.ceil(max / 3))(value, path);
    const decoded = Buffer.from(encoded, 'base64');
    if (decoded.length < min || decoded.length > max || decoded.toString('base64') !== encoded)
      return invalid(path);
    return encoded;
  };
}

function jsonValue(value: unknown, path: string, depth: number): JsonValue {
  if (depth > 128) return invalid(path);
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string' && validString(value)) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map((entry: unknown) => jsonValue(entry, path, depth + 1));
  if (!isObject(value)) return invalid(path);
  return readProperties(value, path, depth);
}

function readProperties(value: Record<string, unknown>, path: string, depth: number): JsonObject {
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      if (!safeKey(key) || !validString(key)) return invalid(path);
      return [key, jsonValue(child, path, depth + 1)];
    }),
  );
}

export const json: Reader<JsonObject> = (value, path) =>
  isObject(value) ? readProperties(value, path, 0) : invalid(path);

function requireUniqueObjectKeys(tree: Node, path: string): void {
  const stack = [tree];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === 'object') {
      const names = new Set<string>();
      for (const property of node.children ?? []) {
        const name = property.children![0]!.value as string;
        if (names.has(name)) return invalid(path, 'DUPLICATE_JSON_KEY');
        names.add(name);
      }
    }
    for (const child of node.children ?? []) stack.push(child);
  }
}

export function decodeJsonLine(line: string, path: string): unknown {
  let value: unknown;
  let tree: Node | undefined;
  const errors: ParseError[] = [];
  try {
    value = JSON.parse(line) as unknown;
    tree = parseTree(line, errors, { disallowComments: true, allowTrailingComma: false });
  } catch {
    return invalid(path, 'INVALID_JSON');
  }
  if (!tree || errors.length) return invalid(path, 'INVALID_JSON');
  requireUniqueObjectKeys(tree, path);
  return value;
}
