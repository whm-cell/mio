import { sha256Utf8 } from '@mio/foundation/hash';
import { HTTP_STATUS } from '@mio/foundation/http-status';
import { IMAGE_MAX_MESSAGE_BYTES } from '../generations/contracts.ts';
import { CanvasError, canvasId } from './contracts.ts';
import { nodeId } from './result-input.ts';

export const CANVAS_EXECUTION_BODY_LIMIT = IMAGE_MAX_MESSAGE_BYTES;

const fields = [
  'requestId',
  'nodeId',
  'baseRevision',
  'expectedOutputVersion',
  'operation',
  'modelRef',
  'parameters',
];
const stringParameters = [
  'background',
  'moderation',
  'quality',
  'size',
  'aspect_ratio',
  'output_format',
  'user',
] as const;
const parameterFields = ['prompt', 'async', 'n', ...stringParameters, 'output_compression'];
type Parameters = Partial<Record<(typeof stringParameters)[number], string>> & {
  prompt?: string;
  async?: boolean;
  n?: number;
  output_compression?: number;
};

function invalid(): never {
  throw new CanvasError(HTTP_STATUS.BAD_REQUEST, 'BODY_INVALID');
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
      !Object.hasOwn(descriptor, 'value') ||
      descriptor.value === undefined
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

function version(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !/^(?:0|[1-9][0-9]{0,18})$/.test(value) ||
    BigInt(value) > 9223372036854775807n
  )
    invalid();
  return value;
}

function parameters(value: unknown): Parameters {
  const body = object(value, parameterFields, []);
  const input: Parameters = {};
  if (Object.hasOwn(body, 'prompt')) {
    const prompt = text(body.prompt);
    if (prompt.length > 32_000) invalid();
    input.prompt = prompt;
  }
  if (Object.hasOwn(body, 'async')) {
    if (typeof body.async !== 'boolean') invalid();
    input.async = body.async;
  }
  if (Object.hasOwn(body, 'n')) {
    if (typeof body.n !== 'number' || !Number.isInteger(body.n) || body.n < 1 || body.n > 16)
      invalid();
    input.n = body.n;
  }
  for (const key of stringParameters) {
    if (Object.hasOwn(body, key)) input[key] = text(body[key]);
  }
  if (Object.hasOwn(body, 'output_compression')) {
    if (typeof body.output_compression !== 'number' || !Number.isFinite(body.output_compression))
      invalid();
    input.output_compression = body.output_compression;
  }
  // Route-specific enums, combinations and ranges remain in existing image admission.
  return input;
}

/** Copy only execution intent before any await; the server compiles media from the saved graph. */
export function canvasExecutionInput(value: unknown) {
  try {
    const body = object(value, fields, fields);
    if (body.operation !== 'image.generate') invalid();
    const modelRef = text(body.modelRef);
    if (!modelRef) invalid();
    const input = {
      requestId: canvasId(body.requestId),
      nodeId: nodeId(body.nodeId),
      baseRevision: version(body.baseRevision),
      expectedOutputVersion: version(body.expectedOutputVersion),
      operation: 'image.generate' as const,
      modelRef,
      parameters: parameters(body.parameters),
    };
    const canonical = JSON.stringify(input);
    if (Buffer.byteLength(canonical) > CANVAS_EXECUTION_BODY_LIMIT)
      throw new CanvasError(HTTP_STATUS.PAYLOAD_TOO_LARGE, 'BODY_TOO_LARGE');
    return { ...input, inputHash: sha256Utf8(canonical) };
  } catch (error) {
    if (error instanceof CanvasError && error.status === HTTP_STATUS.BAD_REQUEST) invalid();
    throw error;
  }
}
